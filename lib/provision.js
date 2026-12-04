// provision.js — 通用化：探测环境、下载并解包 tailscale 静态包、定位二进制。
// 不写死任何本机路径；运行目录默认在插件目录下的 .runtime。
import { execFile } from 'node:child_process'
import { mkdir, writeFile, readdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'

export const ARCHES = { x64: 'amd64', arm64: 'arm64', arm: 'arm', ia32: '386' }
const STABLE = 'https://pkgs.tailscale.com/stable'

const sh = (file, args, ms = 60_000) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: ms, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
    if (err) reject(Object.assign(new Error(String(stderr || err.message).slice(0, 300)), { code: err.code }))
    else resolve(String(stdout || ''))
  })
})

export function pluginRoot() {
  return path.resolve(import.meta.dirname, '..')
}

export function defaultRuntimeDir() {
  return path.join(pluginRoot(), '.runtime')
}

// 读 CapEff，判断是否真的持有 CAP_NET_ADMIN（proot 里通常为 0）
export async function capabilities() {
  let capEff = 0n
  let hasCap = false
  try {
    const { readFile } = await import('node:fs/promises')
    const txt = await readFile('/proc/self/status', 'utf8')
    const m = txt.match(/^CapEff:\s*([0-9a-fA-F]+)/m)
    if (m) { capEff = BigInt('0x' + m[1]); hasCap = true }
  } catch {}
  const netAdmin = hasCap ? ((capEff >> 12n) & 1n) === 1n : false
  const tunExists = existsSync('/dev/net/tun')
  let writableTun = false
  if (tunExists) {
    try {
      const { open } = await import('node:fs/promises')
      const fh = await open('/dev/net/tun', 'r+')
      await fh.close()
      writableTun = true
    } catch {}
  }
  return {
    arch: ARCHES[process.arch] || '',
    capEff: '0x' + capEff.toString(16),
    netAdmin,
    tunExists,
    writableTun,
    userspaceOnly: !netAdmin || !writableTun,
  }
}

export function pickMode(requested, caps) {
  if (requested === 'userspace' || requested === 'tun') return requested
  return caps.userspaceOnly ? 'userspace' : 'tun'
}

export async function resolveVersion(version) {
  if (version && version !== 'latest') return String(version).replace(/^v/, '')
  const res = await fetch(STABLE + '/?mode=json', { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error('查询版本失败 HTTP ' + res.status)
  const j = await res.json()
  const arch = ARCHES[process.arch]
  const tar = (j.Tarballs || {})[arch]
  const m = /tailscale_([0-9.]+)_/.exec(tar || '')
  if (!m) throw new Error('官方源里没有 ' + process.arch + ' 的包')
  return m[1]
}

export function findLocalBins(dir) {
  const ts = path.join(dir, 'tailscale')
  const tsd = path.join(dir, 'tailscaled')
  return existsSync(ts) && existsSync(tsd) ? { tailscale: ts, tailscaled: tsd, from: dir } : null
}

// 依次找：配置指定 → 运行目录 → 系统 PATH
export async function locateBins(cfg) {
  if (cfg.tailscaleBin && cfg.tailscaledBin) {
    if (existsSync(cfg.tailscaleBin) && existsSync(cfg.tailscaledBin)) {
      return { tailscale: cfg.tailscaleBin, tailscaled: cfg.tailscaledBin, from: 'config' }
    }
  }
  const runtimeDir = cfg.runtimeDir || defaultRuntimeDir()
  const local = findLocalBins(runtimeDir)
  if (local) return local
  // 解包后可能是 tailscale_x.y.z_arch/ 子目录
  try {
    const names = await readdir(runtimeDir)
    for (const n of names) {
      if (!n.startsWith('tailscale_')) continue
      const hit = findLocalBins(path.join(runtimeDir, n))
      if (hit) return hit
    }
  } catch {}
  const sysTs = '/usr/bin/tailscale'
  const sysTsd = '/usr/bin/tailscaled'
  if (existsSync(sysTs) && existsSync(sysTsd)) return { tailscale: sysTs, tailscaled: sysTsd, from: 'system' }
  return null
}

export async function install(cfg, log = () => {}) {
  const caps = await capabilities()
  if (!caps.arch) throw new Error('不支持的 CPU 架构：' + process.arch)
  const runtimeDir = cfg.runtimeDir || defaultRuntimeDir()
  const ver = await resolveVersion(cfg.version)
  const name = 'tailscale_' + ver + '_' + caps.arch + '.tgz'
  const url = STABLE + '/' + name
  await mkdir(runtimeDir, { recursive: true })
  log('下载 ' + url)
  const res = await fetch(url, { signal: AbortSignal.timeout(180_000) })
  if (!res.ok) throw new Error('下载失败 HTTP ' + res.status)
  const buf = Buffer.from(await res.arrayBuffer())
  const tgz = path.join(runtimeDir, name)
  await writeFile(tgz, buf)
  log('已下载 ' + (buf.length / 1048576).toFixed(1) + ' MB，解包')
  await sh('tar', ['-xzf', tgz, '-C', runtimeDir], 120_000)
  await rm(tgz, { force: true })
  const sub = path.join(runtimeDir, 'tailscale_' + ver + '_' + caps.arch)
  const bins = findLocalBins(sub) || (await locateBins({ ...cfg, runtimeDir }))
  if (!bins) throw new Error('解包后没找到 tailscale / tailscaled')
  log('就绪 ' + ver + ' ' + caps.arch)
  return { version: ver, arch: caps.arch, dir: sub, bins }
}

export async function uninstall(cfg) {
  const runtimeDir = cfg.runtimeDir || defaultRuntimeDir()
  await rm(runtimeDir, { recursive: true, force: true })
  return runtimeDir
}
