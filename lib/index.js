// local-tailnet-keep — proot 里的 tailscaled 守护 + 可视化登录/节点/服务管理 + CLI 命令层。
// 引擎启动即自检；掉线由看门狗补回；输入框上方一条状态，点开是四个面板。
// 同时注册 tailnet 工具，模型可以像 CLI 一样直接调用，不必绕 bash。
import { execFile } from 'node:child_process'
import path from 'node:path'
import { capabilities, defaultRuntimeDir, install, locateBins, pickMode, uninstall } from './provision.js'
import { logTail, paths as daemonPaths, runningPid, spawnDaemon, stopDaemon, waitReady } from './daemon.js'

export const name = 'local-tailnet-keep'

const TICK_MS = 45_000

// 全部可配；不写死任何本机路径，换机器/上架市场都只需改 config。
const DEFAULTS = {
  runtimeDir: '',
  stateDir: '',
  socketPath: '',
  version: 'latest',
  mode: 'auto',
  socksPort: 1055,
  httpPort: 1080,
  hostname: '',
  autoInstall: true,
  tailscaleBin: '',
  tailscaledBin: '',
}

let CFG = null
let P = null
let BINS = null
let TS = ''
let MODE = 'userspace'
let CAPS = null
const DEPLOY = { version: '', arch: '', dir: '', mode: '', socket: '', log: '', installing: false, error: '', from: '', stateFrom: '' }

const st = {
  backend: 'unknown',
  ip: '',
  dns: '',
  host: '',
  user: '',
  keyExpiry: '',
  health: [],
  peers: [],
  serve: null,
  funnel: null,
  busy: false,
  booted: false,
  loggedOut: false,
  wantRunning: true,
  lastOk: 0,
  lastTry: 0,
  lastError: '',
  repairs: 0,
  lastCmd: '',
  authURL: '',
  pingResult: {},
}

function run(file, args, ms) {
  if (!file) return Promise.resolve({ ok: false, out: '', err: 'tailscale 未安装' })
  let a = Array.isArray(args) ? args : []
  // 通用化：所有子命令都显式带 --socket，避免依赖 /var/run 默认路径
  if (file === TS && P && CFG.socketPath && a[0] !== '--socket=' + P.socket) a = ['--socket=' + P.socket, ...a]
  return new Promise((resolve) => {
    execFile(file, a, { timeout: ms, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || '') })
    })
  })
}

function resolveConfig(c) {
  const src = c && typeof c === 'object' ? c : {}
  const cfg = { ...DEFAULTS }
  for (const k of Object.keys(DEFAULTS)) {
    if (src[k] !== undefined && src[k] !== null && src[k] !== '') cfg[k] = src[k]
  }
  cfg.runtimeDir = path.resolve(String(cfg.runtimeDir || defaultRuntimeDir()))
  cfg.stateDir = path.resolve(String(cfg.stateDir || path.join(cfg.runtimeDir, 'state')))
  cfg.socksPort = Number(cfg.socksPort) || 1055
  cfg.httpPort = Number(cfg.httpPort) || 1080
  // 检查器/CI 里用 DSH_TAILNET_NO_AUTOINSTALL=1 避免真下载
  cfg.autoInstall = cfg.autoInstall !== false && process.env.DSH_TAILNET_NO_AUTOINSTALL !== '1'
  return cfg
}

async function adopt(bins) {
  if (!bins) return false
  BINS = bins
  TS = bins.tailscale
  DEPLOY.from = bins.from || ''
  const vm = /tailscale_([0-9.]+)_/.exec(bins.dir || '')
  if (vm) { DEPLOY.version = vm[1]; DEPLOY.arch = vm[2] || DEPLOY.arch }
  P = daemonPaths({ ...CFG, runtimeDir: CFG.runtimeDir, stateDir: CFG.stateDir, socketPath: CFG.socketPath })
  DEPLOY.socket = P.socket
  DEPLOY.log = P.log
  DEPLOY.mode = MODE
  st.installed = true
  return true
}

async function doInstall(force = false) {
  if (DEPLOY.installing) return '正在安装中'
  DEPLOY.installing = true
  DEPLOY.error = ''
  try {
    if (force) await stopDaemon(CFG)
    const r = await install(CFG)
    DEPLOY.version = r.version
    DEPLOY.arch = r.arch
    DEPLOY.dir = r.dir
    await adopt(r.bins)
    await ensure()
    return '已安装 tailscale ' + r.version + ' (' + r.arch + ') · 模式 ' + MODE
  } catch (e) {
    DEPLOY.error = String(e && e.message ? e.message : e).slice(0, 200)
    st.lastError = '安装失败：' + DEPLOY.error
    return '安装失败：' + DEPLOY.error
  } finally {
    DEPLOY.installing = false
  }
}

const safeHost = (h) => (typeof h === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(h) ? h : '')
const safePort = (p) => {
  const n = Number(p)
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0
}

async function readStatus() {
  if (!TS) { st.backend = st.installed ? 'down' : 'uninstalled'; st.ip = ''; st.peers = []; return }
  const r = await run(TS, ['status', '--json'], 9000)
  if (!r.ok) {
    if (/refused|no tailscaled|not running/i.test(r.err)) {
      st.backend = 'down'; st.ip = ''; st.peers = []
    }
    return
  }
  try {
    const d = JSON.parse(r.out)
    st.backend = d.BackendState || 'unknown'
    const self = d.Self || {}
    st.ip = (self.TailscaleIPs || [])[0] || ''
    st.dns = String(self.DNSName || '').replace(/\.$/, '')
    st.host = self.HostName || st.host
    st.keyExpiry = self.KeyExpiry || ''
    const uid = self.UserID
    const user = (d.User || {})[String(uid)] || {}
    st.user = user.LoginName || ''
    st.health = Array.isArray(d.Health) ? d.Health : []
    const peers = []
    for (const p of Object.values(d.Peer || {})) {
      peers.push({ n: p.HostName || '?', os: p.OS || '', on: !!p.Online, ip: (p.TailscaleIPs || [])[0] || '', relay: p.Relay || '' })
    }
    peers.sort((a, b) => (a.on === b.on ? a.n.localeCompare(b.n) : a.on ? -1 : 1))
    st.peers = peers
    if (st.backend === 'Running' && st.ip) st.lastOk = Date.now()
  } catch {
    st.lastError = '状态解析失败'
  }
}

async function readPrefs() {
  const r = await run(TS, ['debug', 'prefs'], 8000)
  if (!r.ok) return
  try {
    const d = JSON.parse(r.out)
    st.loggedOut = !!d.LoggedOut
    st.wantRunning = !!d.WantRunning
  } catch {}
}

async function readServe() {
  const r = await run(TS, ['serve', 'status', '--json'], 8000)
  if (!r.ok) { st.serve = null; st.funnel = null; return }
  try {
    const d = JSON.parse(r.out)
    const web = d.Web || {}
    const cfg = Object.values(web)[0] || null
    st.serve = cfg ? JSON.stringify(cfg).slice(0, 300) : null
    const fun = d.AllowFunnel || {}
    st.funnel = fun && Object.keys(fun).length ? Object.keys(fun).join(', ') : null
  } catch {}
}

async function ensure() {
  if (st.busy || !CFG) return
  st.busy = true
  try {
    if (!BINS) {
      const found = await locateBins(CFG)
      if (found) await adopt(found)
      else if (CFG.autoInstall) {
        DEPLOY.installing = true
        try {
          const r = await install(CFG)
          DEPLOY.version = r.version; DEPLOY.arch = r.arch; DEPLOY.dir = r.dir
          await adopt(r.bins)
        } catch (e) {
          DEPLOY.error = String(e && e.message ? e.message : e).slice(0, 200)
          st.backend = 'uninstalled'
          st.lastError = '安装失败：' + DEPLOY.error
          return
        } finally { DEPLOY.installing = false }
      } else {
        st.backend = 'uninstalled'
        return
      }
      CAPS = await capabilities()
      MODE = pickMode(CFG.mode, CAPS)
      DEPLOY.mode = MODE
    }

    await readStatus()
    if (st.backend === 'Running' && st.ip) { st.lastOk = Date.now(); return }
    st.lastTry = Date.now()

    const probe = async () => { await readStatus(); return { ok: st.backend === 'Running' && !!st.ip } }
    const pid = await runningPid(P)
    if (!pid) {
      await stopDaemon(CFG)
      const sp = await spawnDaemon(CFG, BINS, MODE)
      if (sp && sp.migrated) DEPLOY.stateFrom = sp.migrated
      await waitReady(probe, 25_000)
    } else {
      const r = await run(TS, ['up'], 25_000)
      if (!r.ok && /refused|no tailscaled|not running/i.test(r.err)) {
        await stopDaemon(CFG)
        const sp = await spawnDaemon(CFG, BINS, MODE)
        if (sp && sp.migrated) DEPLOY.stateFrom = sp.migrated
        await waitReady(probe, 25_000)
      }
      await readStatus()
    }

    if (st.backend === 'Running' && st.ip) {
      st.lastOk = Date.now(); st.lastError = ''; st.repairs += 1
    } else if (!st.lastError) {
      const tail1 = (await logTail(CFG, 4)).split('\n').filter(Boolean).pop() || ''
      st.lastError = tail1.slice(0, 160) || '守护进程未连通'
    }
  } catch (e) {
    st.lastError = String(e && e.message ? e.message : e).slice(0, 160)
  } finally {
    st.busy = false; st.booted = true
  }
}

const ago = (t) => {
  if (!t) return '—'
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (s < 60) return s + ' 秒前'
  if (s < 3600) return Math.round(s / 60) + ' 分钟前'
  if (s < 86400) return Math.round(s / 3600) + ' 小时前'
  return Math.round(s / 86400) + ' 天前'
}

const expiryText = () => {
  if (!st.keyExpiry) return '—'
  const t = Date.parse(st.keyExpiry)
  if (!t) return '—'
  const days = Math.round((t - Date.now()) / 86400000)
  if (days < 0) return '已过期'
  if (days === 0) return '今天到期'
  return days + ' 天后'
}

function loginState(zh) {
  if (st.backend === 'uninstalled' || DEPLOY.installing) return zh ? (DEPLOY.installing ? '安装中' : '未安装') : (DEPLOY.installing ? 'Installing' : 'Not installed')
  if (st.busy && !st.booted) return zh ? '连接中' : 'Connecting'
  if (st.backend === 'down') return zh ? '守护进程未运行' : 'Daemon down'
  if (st.backend === 'NeedsLogin' || st.loggedOut) return zh ? '需要登录' : 'Login required'
  if (st.backend === 'Running' && st.ip) return zh ? '已登录' : 'Signed in'
  if (st.backend === 'Stopped') return zh ? '已断开' : 'Disconnected'
  return st.backend
}

function stripText(zh) {
  if (DEPLOY.installing) return zh ? 'tailscale 安装中…' : 'Installing tailscale…'
  if (st.backend === 'uninstalled') return zh ? 'tailscale 未安装 · 点此安装' : 'tailscale not installed'
  const online = st.backend === 'Running' && !!st.ip
  if (online) return 'tailscale'
  if (st.backend === 'NeedsLogin' || st.loggedOut) return zh ? 'tailscale 需要登录' : 'tailscale login needed'
  if (st.busy) return zh ? 'tailscale 连接中…' : 'tailscale connecting…'
  return zh ? 'tailscale 离线' : 'tailscale offline'
}

function snapshot(zh) {
  return {
    state: loginState(zh),
    online: st.backend === 'Running' && !!st.ip,
    ip: st.ip || '—',
    user: st.user || '—',
    host: st.host || '—',
    expiry: expiryText(),
    peerOn: st.peers.filter((p) => p.on).length,
    peers: String(st.peers.length),
    lastOk: ago(st.lastOk),
    repairs: String(st.repairs),
    err: st.lastError,
    deploy: DEPLOY.version ? 'tailscale ' + DEPLOY.version + ' · ' + MODE : (DEPLOY.installing ? '安装中' : '未安装'),
    mode: MODE,
    runtimeDir: DEPLOY.dir || CFG.runtimeDir,
  }
}

// ── 命令层：CLI 与面板共用同一张表 ─────────────────────────
const CMDS = [
  ['status', '', '概览：登录态、地址、账号、密钥、对端、自愈'],
  ['peers', '', '设备列表，在线优先'],
  ['ping', '<host>', '测到某设备的延迟与路径'],
  ['serve', '', '查看 Serve 与 Funnel 配置'],
  ['serve-on', '[port]', '本机端口映射到 tailnet HTTPS，默认 8080'],
  ['serve-off', '', '关闭 Serve 配置'],
  ['funnel', '[port]', '暴露到公网，需 confirm: true'],
  ['up', '', '上线（保持登录）'],
  ['down', '', '断开隧道，不登出'],
  ['login', '', '生成一次性登录链接'],
  ['logout', '', '登出账号，需 confirm: true'],
  ['repair', '', '体检并补连守护进程'],
  ['install', '', '下载并安装 tailscale 静态包（自动识别架构与模式）'],
  ['version', '', '版本、架构、运行模式、安装目录'],
  ['logs', '', '守护进程日志尾部'],
  ['deploy', '', '部署详情与能力探测'],
  ['help', '', '列出全部命令'],
]

function helpText() {
  const w = Math.max(...CMDS.map(([c, a]) => (a ? c + ' ' + a : c).length)) + 2
  const body = CMDS.map(([c, a, d]) => '  ' + (a ? c + ' ' + a : c).padEnd(w) + d).join('\n')
  return 'tailnet <cmd> [args]\n\n' + body
}

const tail = (r) => (r.err || r.out || '').trim().split('\n').slice(0, 3).join(' ').slice(0, 200)

async function execCmd(cmd, a = {}) {
  const c = String(cmd || '').trim().toLowerCase()
  if (!c || c === 'help' || c === '?') return helpText()
  await readStatus()
  switch (c) {
    case 'status': {
      await readPrefs(); await readServe()
      const s = snapshot(true)
      const lines = [
        '状态  ' + s.state + (st.backend && st.backend !== 'Running' ? ' (' + st.backend + ')' : ''),
        '地址  ' + s.ip,
        '设备  ' + s.host,
        '账号  ' + s.user,
        '密钥  ' + s.expiry,
        '对端  ' + s.peerOn + '/' + s.peers + ' 在线',
        '自愈  ' + s.repairs + ' 次 · 最近成功 ' + s.lastOk,
        'Serve ' + (st.serve ? '已配置' : '未配置') + (st.funnel ? ' · Funnel ' + st.funnel : ''),
      ]
      if (s.err) lines.push('错误  ' + s.err)
      if (st.health.length) lines.push('健康  ' + st.health.slice(0, 3).join(' | '))
      return lines.join('\n')
    }
    case 'peers': {
      if (!st.peers.length) return '没有对端设备'
      const w = Math.max(...st.peers.map((p) => p.n.length))
      return st.peers
        .map((p) => (p.on ? 'online  ' : 'offline ') + p.n.padEnd(w) + '  ' + (p.ip || '—').padEnd(16) + (p.os || '—'))
        .join('\n')
    }
    case 'ping': {
      const host = safeHost(a.host)
      if (!host) return '需要一个设备名或 tailnet 地址，例如 ping dsh-server'
      const r = await run(TS, ['ping', '-c', '3', host], 12_000)
      const blob = (r.out + '\n' + r.err).trim()
      const ms = blob.match(/in ([0-9.]+ ?m?s)/)
      const via = blob.match(/via ([^\s,]+)/)
      st.pingResult = { text: host + ' · ' + (ms ? ms[1] : r.ok ? '可达' : '无响应') }
      const path = via ? '  路径 ' + via[1] : ''
      return host + '  ' + (ms ? ms[1] : r.ok ? '可达' : '无响应') + path
    }
    case 'serve': {
      await readServe()
      return ['域名   ' + (st.dns || '—'), 'Serve  ' + (st.serve || '未配置'), 'Funnel ' + (st.funnel || '未开启')].join('\n')
    }
    case 'serve-on': {
      const port = safePort(a.port) || 8080
      const r = await run(TS, ['serve', '--bg', String(port)], 15_000)
      await readServe()
      return r.ok ? '已映射 https://' + (st.dns || '本机域名') + '/ → 127.0.0.1:' + port : '失败：' + tail(r)
    }
    case 'serve-off': {
      const r = await run(TS, ['serve', 'reset'], 12_000)
      await readServe()
      return r.ok ? 'Serve 已关闭' : '失败：' + tail(r)
    }
    case 'funnel': {
      if (a.confirm !== true) return 'Funnel 会把服务暴露到公网。确实要开，请带 confirm: true 再调一次。'
      const port = safePort(a.port) || 8080
      const r = await run(TS, ['funnel', '--bg', String(port)], 20_000)
      await readServe()
      return r.ok ? 'Funnel 已开启：https://' + (st.dns || '本机域名') + ' → 127.0.0.1:' + port : '失败：' + tail(r)
    }
    case 'up': {
      const r = await run(TS, ['up'], 25_000)
      await readStatus()
      return r.ok ? '已上线 · ' + (st.ip || '等待分配地址') : '失败：' + tail(r)
    }
    case 'down': {
      const r = await run(TS, ['down'], 10_000)
      await readStatus()
      return r.ok ? '已断开隧道，登录状态保留（up 可恢复）' : '失败：' + tail(r)
    }
    case 'login': {
      const r = await run(TS, ['up'], 25_000)
      const blob = r.out + '\n' + r.err
      const m = blob.match(/https:\/\/login\.tailscale\.com\/[^\s"'<>]+/)
      await readStatus()
      if (!m) return st.backend === 'Running' ? '当前已是登录状态 · ' + st.ip : '没拿到登录链接：' + tail(r)
      st.authURL = m[0]
      return '一次性登录链接，在浏览器打开并授权：\n' + m[0]
    }
    case 'logout': {
      if (a.confirm !== true) return '登出会清除本机身份，需要重新授权。确实要登出，请带 confirm: true。'
      const r = await run(TS, ['logout'], 12_000)
      st.loggedOut = true
      await readStatus()
      return r.ok ? '已登出，重新 login 才能回到 tailnet' : '失败：' + tail(r)
    }
    case 'repair': {
      st.busy = false
      await ensure()
      return st.backend === 'Running' && st.ip
        ? '已连通 · ' + st.ip + ' · 累计自愈 ' + st.repairs + ' 次'
        : '仍未连通：' + (st.lastError || '未知原因')
    }
    case 'install':
      return await doInstall(true)
    case 'version': {
      const v = await run(TS, ['version'], 6000)
      const first = v.ok ? (v.out.trim().split('\n')[0] || '') : ''
      return [
        'tailscale ' + (DEPLOY.version || first.replace(/^tailscale\s*/i, '') || '未知'),
        '架构      ' + (DEPLOY.arch || (CAPS && CAPS.arch) || process.arch),
        '模式      ' + (MODE || '—') + (MODE === 'userspace' ? '（无 CAP_NET_ADMIN，走用户态 netstack）' : ''),
        '运行目录  ' + (DEPLOY.dir || '—'),
        'Socket    ' + (P ? P.socket : '—'),
        '来源      ' + (DEPLOY.from || '—'),
      ].join('\n')
    }
    case 'logs':
      return (await logTail(CFG, 15)) || '（还没有日志）'
    case 'deploy': {
      const caps = CAPS || (await capabilities())
      return [
        '能力      CapEff ' + caps.capEff + (caps.netAdmin ? ' · CAP_NET_ADMIN 有' : ' · CAP_NET_ADMIN 无'),
        'TUN       ' + (caps.writableTun ? '可写' : caps.tunExists ? '存在但不可用' : '不存在'),
        '推荐模式  ' + pickMode('auto', caps),
        '当前模式  ' + MODE,
        '运行时    ' + CFG.runtimeDir,
        '状态目录  ' + CFG.stateDir,
        '状态来源  ' + (DEPLOY.stateFrom || '新建'),
        'SOCKS5    127.0.0.1:' + CFG.socksPort,
        'HTTP 代理 127.0.0.1:' + CFG.httpPort,
        '自动安装  ' + (CFG.autoInstall ? '开' : '关'),
        '失败原因  ' + (DEPLOY.error || '—'),
      ].join('\n')
    }
    default:
      return '未知命令 ' + c + '\n\n' + helpText()
  }
}

export function apply(ctx, config) {
  // 配置 → 守护：与 UI 无关，引擎里就该跑，不依赖 dshGo
  CFG = resolveConfig(config)
  if (CFG.hostname) st.host = CFG.hostname
  P = daemonPaths(CFG)
  DEPLOY.socket = P.socket
  DEPLOY.log = P.log
  DEPLOY.mode = CFG.mode
  void (async () => {
    try {
      CAPS = await capabilities()
      MODE = pickMode(CFG.mode, CAPS)
      DEPLOY.mode = MODE
    } catch {}
  })()
  setTimeout(() => { void ensure() }, 1200)
  const watchdog = setInterval(() => { void ensure() }, TICK_MS)
  const ticker = setInterval(() => { void readStatus() }, 20_000)
  if (typeof ctx.on === 'function') {
    ctx.on('dispose', () => { clearInterval(watchdog); clearInterval(ticker) })
  }

  // ── 给模型的 CLI ──────────────────────────────────────
  ctx.inject(['tools'], (ctx) => {
    ctx.tools.register({
      name: 'tailnet',
      description: 'Tailscale 控制台，像 CLI 一样操作本机 tailnet，不必走 bash；插件自带安装与守护，未装二进制时会自动下载官方静态包。命令：status / peers / ping <host> / serve / serve-on [port] / serve-off / funnel [port] / up / down / login / logout / repair / install / version / logs / deploy / help。funnel 与 logout 需 confirm: true。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          cmd: { type: 'string', description: 'status | peers | ping | serve | serve-on | serve-off | funnel | up | down | login | logout | repair | install | version | logs | deploy | help' },
          host: { type: 'string', description: 'ping 目标：设备名或 tailnet 地址' },
          port: { type: 'integer', description: 'serve / funnel 的本机端口，默认 8080' },
          confirm: { type: 'boolean', description: 'funnel 与 logout 必须显式 true' },
        },
        required: ['cmd'],
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } } },
        render: (_args, value) => [{ type: 'text', text: String(value && value.text ? value.text : '') }],
      },
      async execute(args) {
        try {
          return { text: await execCmd(args && args.cmd, args || {}) }
        } catch (e) {
          return { text: 'tailnet 执行失败：' + String(e && e.message ? e.message : e) }
        }
      },
    })
  })

  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.strip('net', (scope, emit, caps) => {
      const zh = !String(caps && caps.locale).startsWith('en')
      const push = () => emit({
        text: stripText(zh),
        icon: 'globe',
        tone: st.backend === 'Running' ? 'good' : st.backend === 'NeedsLogin' ? 'bad' : 'warn',
      })
      push()
      const t = setInterval(push, 12_000)
      return () => clearInterval(t)
    })

    // 加号面板里的两个顺手指令
    ctx.dshGo.on('diag', () => ({
      pending: { label: '正在体检', timeoutMs: 30_000 },
      result: async () => ({ copy: await execCmd('status'), toast: '诊断已复制' }),
    }))
    ctx.dshGo.on('mend', () => ({
      pending: { label: '正在补连', timeoutMs: 60_000 },
      result: async () => {
        st.busy = false
        await ensure()
        return { toast: st.backend === 'Running' ? '已连接 · ' + st.ip : '仍在重试' }
      },
    }))

    // ── 概览 ──────────────────────────────────────────────
    ctx.dshGo.panel('net-status', {
      view: (scope, caps) => {
        const zh = !String(caps && caps.locale).startsWith('en')
        return {
          type: 'stack',
          title: 'tailscale',
          children: [
            { type: 'metric', label: zh ? '登录状态' : 'Sign-in', value: { $: 'data.state' }, tone: { $: 'data.stateTone' } },
            { type: 'keyValue', items: [
              [zh ? '本机地址' : 'Address', { $: 'data.ip' }],
              [zh ? '账号' : 'Account', { $: 'data.user' }],
              [zh ? '设备名' : 'Device', { $: 'data.host' }],
              [zh ? '密钥有效期' : 'Key expiry', { $: 'data.expiry' }],
              [zh ? '对端在线' : 'Peers online', { $: 'data.peerLine' }],
              [zh ? '自动补连' : 'Auto repairs', { $: 'data.repairs' }],
              [zh ? '部署' : 'Deploy', { $: 'data.deploy' }],
            ] },
            { type: 'text', text: { $: 'data.health' }, tone: 'muted' },
            { type: 'actions', items: [
              { label: zh ? '登录与控制' : 'Sign-in', action: 'go-ctrl', icon: 'account', style: 'primary' },
              { label: zh ? '设备列表' : 'Devices', action: 'go-peers', icon: 'server' },
              { label: zh ? '服务入口' : 'Serve', action: 'go-serve', icon: 'link' },
            ] },
            { type: 'actions', items: [
              { label: zh ? '立即重连' : 'Reconnect', action: 'reconnect', icon: 'refresh' },
              { label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'retry' },
              { label: zh ? '复制命令表' : 'Copy cmds', action: 'copy-cmds', icon: 'copy' },
              { label: zh ? '安装/重装' : 'Install', action: 'install', icon: 'download' },
            ] },
            { type: 'text', text: zh
              ? '命令：status · peers · ping <设备> · serve-on 8080 · repair（工具名 tailnet）'
              : 'CLI: status · peers · ping <host> · serve-on 8080 · repair (tool: tailnet)', tone: 'muted' },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const zh = !String(caps && caps.locale).startsWith('en')
        const push = () => {
          const s = snapshot(zh)
          emit({
            ...s,
            stateTone: s.online ? 'good' : st.backend === 'NeedsLogin' ? 'bad' : 'warn',
            peerLine: s.peerOn + '/' + s.peers,
            health: st.health.length ? st.health.slice(0, 2).join(' · ') : '',
          })
        }
        push()
        const t = setInterval(push, 12_000)
        return () => clearInterval(t)
      },
      actions: {
        'go-ctrl': () => ({ open: 'panel:net-ctrl' }),
        'go-peers': () => ({ open: 'panel:net-peers' }),
        'go-serve': () => ({ open: 'panel:net-serve' }),
        reconnect: () => { st.busy = false; void ensure(); return { toast: '正在重连', refresh: true } },
        refresh: () => { void readStatus(); return { refresh: true } },
        'copy-cmds': () => ({ copy: helpText(), toast: '命令表已复制' }),
        install: async () => {
          const t = await doInstall(true)
          return { toast: t, copy: DEPLOY.error ? DEPLOY.error : '', refresh: true }
        },
      },
    })

    // ── 登录与控制 ────────────────────────────────────────
    ctx.dshGo.panel('net-ctrl', {
      view: (scope, caps) => {
        const zh = !String(caps && caps.locale).startsWith('en')
        return {
          type: 'stack',
          title: zh ? '登录与控制' : 'Sign-in & control',
          children: [
            { type: 'metric', label: zh ? '登录状态' : 'Sign-in', value: { $: 'data.state' }, tone: { $: 'data.stateTone' } },
            { type: 'keyValue', items: [
              [zh ? '账号' : 'Account', { $: 'data.user' }],
              [zh ? '设备' : 'Device', { $: 'data.host' }],
              [zh ? '隧道开关' : 'Want running', { $: 'data.want' }],
              [zh ? '已登出' : 'Logged out', { $: 'data.loggedOut' }],
              [zh ? '密钥' : 'Key expiry', { $: 'data.expiry' }],
            ] },
            { type: 'callout', text: { $: 'data.hint' }, tone: 'info' },
            { type: 'actions', items: [
              { label: zh ? '上线' : 'Up', action: 'up', icon: 'power', style: 'primary' },
              { label: zh ? '下线' : 'Down', action: 'down', icon: 'stop' },
              { label: zh ? '登录' : 'Sign in', action: 'login', icon: 'account' },
              { label: zh ? '同步' : 'Sync', action: 'refresh', icon: 'refresh' },
            ] },
            { type: 'actions', items: [
              { label: zh ? '安装/重装' : 'Install', action: 'install', icon: 'download' },
              { label: zh ? '复制日志' : 'Copy log', action: 'logs', icon: 'copy' },
              { label: zh ? '部署详情' : 'Deploy', action: 'deploy', icon: 'info' },
            ] },
            { type: 'confirm', id: 'logout', confirmLabel: zh ? '确认登出' : 'Sign out', cancelLabel: zh ? '取消' : 'Cancel' },
            { type: 'text', text: { $: 'data.lastCmd' }, tone: 'muted' },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const zh = !String(caps && caps.locale).startsWith('en')
        const push = () => {
          const s = snapshot(zh)
          emit({
            ...s,
            stateTone: s.online ? 'good' : st.backend === 'NeedsLogin' ? 'bad' : 'warn',
            want: st.wantRunning ? (zh ? '开启' : 'on') : (zh ? '关闭' : 'off'),
            loggedOut: st.loggedOut ? (zh ? '是' : 'yes') : (zh ? '否' : 'no'),
            hint: st.backend === 'NeedsLogin'
              ? (zh ? '点「登录」生成一次性登录链接，在浏览器里打开并授权。' : 'Tap Sign in to mint a one-time link.')
              : (zh ? '下线只断开本机隧道，不登出账号。' : 'Down only drops the tunnel.'),
            lastCmd: st.lastCmd,
          })
        }
        push()
        const t = setInterval(push, 12_000)
        return () => clearInterval(t)
      },
      actions: {
        up: async () => { await run(TS, ['up'], 20_000); await readStatus(); st.lastCmd = 'up 完成'; return { toast: '已上线', refresh: true } },
        down: async () => { await run(TS, ['down'], 8_000); await readStatus(); st.lastCmd = 'down 完成'; return { toast: '已下线', refresh: true } },
        login: async () => {
          const r = await run(TS, ['up'], 20_000)
          const blob = r.out + '\n' + r.err
          const m = blob.match(/https:\/\/login\.tailscale\.com\/[^\s"'<>]+/)
          if (!m) {
            await readStatus()
            return { toast: r.ok ? '当前已是登录状态' : '没拿到登录链接', refresh: true }
          }
          st.authURL = m[0]
          st.lastCmd = '登录链接已生成'
          return { copy: m[0], link: m[0], toast: '登录链接已复制' }
        },
        logout: async (scope, event) => {
          const ok = event && event.value && event.value.confirmed
          if (!ok) return { toast: '已取消' }
          await run(TS, ['logout'], 10_000)
          st.loggedOut = true
          await readStatus()
          return { toast: '已登出', refresh: true }
        },
        refresh: () => { void readStatus(); void readPrefs(); return { refresh: true } },
        install: async () => {
          const t = await doInstall(true)
          return { toast: t, refresh: true }
        },
        logs: async () => ({ copy: (await logTail(CFG, 30)) || '（还没有日志）', toast: '日志已复制' }),
        deploy: async () => ({ copy: await execCmd('deploy'), toast: '部署详情已复制' }),
      },
    })

    // ── 设备列表 ──────────────────────────────────────────
    ctx.dshGo.panel('net-peers', {
      view: (scope, caps) => {
        const zh = !String(caps && caps.locale).startsWith('en')
        return {
          type: 'stack',
          title: zh ? '设备' : 'Devices',
          children: [
            { type: 'list', items: { $: 'data.list' } },
            { type: 'text', text: { $: 'data.ping' }, tone: 'muted' },
            { type: 'actions', items: [{ label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'retry' }] },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const zh = !String(caps && caps.locale).startsWith('en')
        const push = () => {
          const list = st.peers.slice(0, 24).map((p) => ({
            title: p.n + (p.ip ? '  ' + p.ip : ''),
            subtitle: (p.on ? (zh ? '在线' : 'online') : (zh ? '离线' : 'offline')) + (p.os ? ' · ' + p.os : ''),
            icon: p.on ? 'check' : 'warning',
            tone: p.on ? 'good' : 'muted',
            action: { id: 'ping', args: { host: p.ip || p.n } },
          }))
          emit({ list, ping: st.pingResult.text || (zh ? '点设备可测延迟' : 'Tap a device to ping') })
        }
        push()
        const t = setInterval(push, 12_000)
        return () => clearInterval(t)
      },
      actions: {
        ping: async (scope, event) => {
          const host = safeHost(event && event.value && event.value.host)
          if (!host) return { toast: '地址无效' }
          const r = await run(TS, ['ping', '-c', '2', host], 10_000)
          const blob = (r.out + r.err).trim()
          const m = blob.match(/in ([0-9.]+ ?m?s)/)
          st.pingResult = { text: host + ' · ' + (m ? m[1] : r.ok ? '可达' : '无响应') }
          return { toast: st.pingResult.text, refresh: true }
        },
        refresh: () => { void readStatus(); return { refresh: true } },
      },
    })

    // ── 服务入口 ──────────────────────────────────────────
    ctx.dshGo.panel('net-serve', {
      view: (scope, caps) => {
        const zh = !String(caps && caps.locale).startsWith('en')
        return {
          type: 'stack',
          title: zh ? '服务入口' : 'Serve',
          children: [
            { type: 'metric', label: 'Serve', value: { $: 'data.serveState' }, tone: { $: 'data.serveTone' } },
            { type: 'keyValue', items: [
              [zh ? '本机域名' : 'DNS name', { $: 'data.dns' }],
              ['HTTPS', { $: 'data.serve' }],
              ['Funnel', { $: 'data.funnel' }],
            ] },
            { type: 'text', text: { $: 'data.note' }, tone: 'muted' },
            { type: 'actions', items: [
              { label: zh ? '开 443→8080' : 'Serve 8080', action: 'serve-on', icon: 'link', style: 'primary' },
              { label: zh ? '关 Serve' : 'Serve off', action: 'serve-off', icon: 'remove' },
              { label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'retry' },
            ] },
            { type: 'confirm', id: 'funnel', confirmLabel: zh ? '开启 Funnel' : 'Enable Funnel', cancelLabel: zh ? '取消' : 'Cancel' },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const zh = !String(caps && caps.locale).startsWith('en')
        const push = () => {
          emit({
            serveState: st.serve ? (zh ? '已配置' : 'configured') : (zh ? '未配置' : 'none'),
            serveTone: st.serve ? 'good' : 'warn',
            dns: st.dns || '—',
            serve: st.serve || '—',
            funnel: st.funnel || '—',
            note: zh ? 'Serve 把本机端口映射到 tailnet 内的 HTTPS 域名。' : 'Serve maps a local port to an HTTPS name.',
          })
        }
        push()
        const t = setInterval(push, 15_000)
        return () => clearInterval(t)
      },
      actions: {
        'serve-on': async () => {
          const r = await run(TS, ['serve', '--bg', '8080'], 12_000)
          await readServe()
          return { toast: r.ok ? '已映射 443 → 8080' : (r.err || '映射失败').slice(0, 40), refresh: true }
        },
        'serve-off': async () => {
          await run(TS, ['serve', 'reset'], 10_000)
          await readServe()
          return { toast: 'Serve 已关闭', refresh: true }
        },
        funnel: async (scope, event) => {
          if (!(event && event.value && event.value.confirmed)) return { toast: '已取消' }
          const r = await run(TS, ['funnel', '--bg', '8080'], 15_000)
          await readServe()
          return { toast: r.ok ? 'Funnel 已开启' : (r.err || '开启失败').slice(0, 40), refresh: true }
        },
        refresh: () => { void readStatus(); void readServe(); void readPrefs(); return { refresh: true } },
      },
    })

    setTimeout(() => { void readPrefs(); void readServe() }, 3000)
  })
}
