#!/usr/bin/env node
// ts-nc — 经本机 SOCKS5（tailscaled --socks5-server 提供）建立双向 TCP 隧道。
// 用途：ssh -o ProxyCommand='node .../scripts/ts-nc.mjs %h %p'，在无 TUN 的容器/proot 里访问 tailnet。
// 环境变量：TS_SOCKS_HOST（默认 127.0.0.1）、TS_SOCKS_PORT（默认 1055）。
import net from 'node:net'

const die = (msg) => { process.stderr.write('ts-nc: ' + msg + '\n'); process.exit(1) }
const host = String(process.argv[2] || '').trim()
const portRaw = String(process.argv[3] || '').trim()
if (!host || !portRaw) die('用法: ts-nc HOST PORT')
const port = Number(portRaw)
if (!Number.isInteger(port) || port < 1 || port > 65535) die('端口无效: ' + portRaw)

const proxyHost = process.env.TS_SOCKS_HOST || '127.0.0.1'
const proxyPort = Number(process.env.TS_SOCKS_PORT || 1055)

const sock = net.connect(proxyPort, proxyHost)
sock.setNoDelay(true)
let phase = 'greet'
let buf = Buffer.alloc(0)
const timer = setTimeout(() => die('连接代理超时'), 15_000)

sock.on('error', (e) => die(e.message))
sock.on('connect', () => {
  sock.write(Buffer.from([5, 1, 0]))
})

sock.on('data', (d) => {
  if (phase === 'pipe') return
  buf = Buffer.concat([buf, d])

  if (phase === 'greet') {
    if (buf.length < 2) return
    if (buf[0] !== 5 || buf[1] !== 0) die('代理不接受无认证')
    buf = buf.subarray(2)
    const hp = Buffer.from(host, 'utf8')
    const req = Buffer.alloc(7 + hp.length)
    req[0] = 5; req[1] = 1; req[2] = 0; req[3] = 3; req[4] = hp.length
    hp.copy(req, 5)
    req.writeUInt16BE(port, 5 + hp.length)
    phase = 'reply'
    sock.write(req)
    return
  }

  if (phase === 'reply') {
    if (buf.length < 4) return
    if (buf[0] !== 5) die('代理回复版本错误')
    if (buf[1] !== 0) die('CONNECT 失败，code=' + buf[1])
    const at = buf[3]
    let need = 4
    if (at === 1) need += 4
    else if (at === 4) need += 16
    else if (at === 3) { if (buf.length < 5) return; need += 1 + buf[4] }
    else die('未知地址类型 ' + at)
    need += 2
    if (buf.length < need) return
    const rest = buf.subarray(need)
    clearTimeout(timer)
    phase = 'pipe'
    sock.removeAllListeners('data')
    sock.on('error', () => process.exit(0))
    sock.on('close', () => process.exit(0))
    process.stdout.on('error', () => process.exit(0))
    process.stdin.pipe(sock)
    sock.pipe(process.stdout)
    if (rest.length) process.stdout.write(rest)
  }
})

process.stdin.on('end', () => { try { sock.end() } catch {} })
process.stdin.on('error', () => process.exit(0))
