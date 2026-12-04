// daemon.js — 跨环境启动 tailscaled：有 CAP_NET_ADMIN 用 tun，否则用户态 netstack。
import { spawn } from 'node:child_process'
import { open, mkdir, readFile, writeFile, rm, copyFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function paths(cfg) {
  const stateDir = cfg.stateDir || path.join(cfg.runtimeDir || '', 'state')
  return {
    stateDir,
    state: path.join(stateDir, 'ts.state'),
    // 默认跟系统包一致，裸 tailscale / dshremote / 其它面板都能直接连上
    socket: cfg.socketPath || '/var/run/tailscale/tailscaled.sock',
    log: path.join(stateDir, 'tailscaled.log'),
    pid: path.join(stateDir, 'tailscaled.pid'),
  }
}

export async function runningPid(p) {
  try {
    const raw = (await readFile(p.pid, 'utf8')).trim()
    const pid = Number(raw)
    if (!Number.isInteger(pid) || pid <= 0) return 0
    try { process.kill(pid, 0); return pid } catch { return 0 }
  } catch { return 0 }
}

// 首次接管时继承已有的登录态：系统包、旧版手工脚本、TS_STATE_DIR 都可能留着身份。
// 只在目标 state 不存在时动，且只复制不移动，原文件保持原样。
export async function migrateLegacyState(cfg, log = () => {}) {
  const p = paths(cfg)
  if (existsSync(p.state)) return null
  const home = process.env.HOME || ''
  const candidates = [
    process.env.TS_STATE_DIR ? path.join(process.env.TS_STATE_DIR, 'ts.state') : '',
    home ? path.join(home, '.tailscale/ts.state') : '',
    '/root/.tailscale/ts.state',
    '/var/lib/tailscale/tailscaled.state',
    '/var/lib/tailscale/tailscaled.state.db',
  ].filter(Boolean)
  for (const c of candidates) {
    if (path.resolve(c) === path.resolve(p.state)) continue
    if (!existsSync(c)) continue
    await mkdir(p.stateDir, { recursive: true })
    await copyFile(c, p.state)
    log('继承旧登录态 ' + c)
    return c
  }
  return null
}

export async function spawnDaemon(cfg, bins, mode) {
  const p = paths(cfg)
  await mkdir(p.stateDir, { recursive: true })
  const migrated = await migrateLegacyState(cfg)
  const args = ['--state=' + p.state, '--port=0']
  if (cfg.socketPath) args.push('--socket=' + p.socket)
  if (mode === 'userspace') {
    args.push('--tun=userspace-networking')
    args.push('--socks5-server=127.0.0.1:' + cfg.socksPort)
    args.push('--outbound-http-proxy-listen=127.0.0.1:' + cfg.httpPort)
  } else {
    args.push('--tun=tailscale0')
  }
  if (cfg.hostname) args.push('--hostname=' + cfg.hostname)

  const fd = await open(p.log, 'a')
  const child = spawn(bins.tailscaled, args, {
    detached: true,
    stdio: ['ignore', fd.fd, fd.fd],
    env: { ...process.env, TS_DEBUG_FIREWALL_MODE: 'nofirewall' },
  })
  child.unref()
  await fd.close()
  if (child.pid) await writeFile(p.pid, String(child.pid))
  return { pid: child.pid, migrated }
}

export async function stopDaemon(cfg) {
  const p = paths(cfg)
  const pid = await runningPid(p)
  if (!pid) { await rm(p.pid, { force: true }); return false }
  try { process.kill(pid, 'SIGTERM') } catch {}
  for (let i = 0; i < 20; i++) {
    await sleep(200)
    try { process.kill(pid, 0) } catch { await rm(p.pid, { force: true }); return true }
  }
  try { process.kill(pid, 'SIGKILL') } catch {}
  await rm(p.pid, { force: true })
  return true
}

export async function waitReady(cliStatus, ms = 25_000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const s = await cliStatus()
    if (s && s.ok) return true
    await sleep(600)
  }
  return false
}

export async function logTail(cfg, lines = 12) {
  const p = paths(cfg)
  if (!existsSync(p.log)) return ''
  try {
    const txt = await readFile(p.log, 'utf8')
    return txt.trim().split('\n').slice(-lines).join('\n')
  } catch { return '' }
}
