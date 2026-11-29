// onebot11-bridge.mjs — QQ 大肥鱼 ↔ DSH 大肥鱼 直通桥（零依赖，node 24+）
//
// 通道（全部实测）：
//   1. QQ → DSH：WS 连 OneBot11 正向服务端（ws://127.0.0.1:3001），收 message
//      事件，过滤牢大私聊 / 群里 @机器鱼，经 DSH session/prompt 注入桥接会话。
//   2. DSH → QQ：WS /api/remote.mux follow 桥接会话，收集 turn/end 的
//      assistant 文本，经 OneBot11 HTTP send_private_msg / send_group_msg 发回。
//   3. DSH 鉴权：用 ~/.dsh/.credentials.yaml 的 browser-session 密钥离线铸造
//      Cookie（v1.body.signature，HMAC-SHA256）。
//   4. 自愈：DSH 重启端口随机 → 桥周期健康检查 + 掉线重发现重连；OneBot WS
//      断线指数退避重连。常驻一次拉起，无需定时脚本反复重拉。
//
// 用法：node onebot11-bridge.mjs [config.json]

import { createHash, createHmac, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { homedir } from 'node:os'

// ── 配置 ────────────────────────────────────────────────────────────────
const NL = String.fromCharCode(10)
const CONFIG_PATH = process.argv[2] ?? path.join(import.meta.dirname, 'config.json')
const DEFAULT_CONFIG = {
  dshBase: '',                              // 空 = 启动时自动发现 DSH 端口
  onebotHttp: 'http://127.0.0.1:3000',      // OneBot11 HTTP（发消息）
  onebotWs: 'ws://127.0.0.1:3001',          // OneBot11 正向 WebSocket（收事件）
  bridgeSessionId: '',                      // 空 = 启动时自动创建桥接会话
  bridgeCwd: '.',                            // 桥接会话的工作目录（相对=桥所在目录）
  credentialsFile: path.join(homedir(), '.dsh', '.credentials.yaml'), // 铸造 Cookie 的密钥来源
  qqOwners: [],                             // 牢大 QQ 号列表（私聊必转；空=不转发）
  botQq: '',                                // 机器鱼号（判断群里 @鱼；空=不处理@）
  forwardPrivate: true,
  forwardGroupAtMe: true,
  replyToPrivate: true,
  replyToGroup: true,
  replyPrefix: '',
  maxReplyChars: 1500,
  dshPromptPrefix: '[QQ 转来] ',
  dshPromptSuffix: NL + '（这是从 QQ 转来的消息，请直接以中文回复，简洁一点。）',
}
function loadConfig() {
  const cfg = { ...DEFAULT_CONFIG }
  if (existsSync(CONFIG_PATH)) Object.assign(cfg, JSON.parse(readFileSync(CONFIG_PATH, 'utf8')))
  return cfg
}
const cfg = loadConfig()
const LOG_PATH = path.join(import.meta.dirname, 'bridge.out.log')
const log = (...a) => {
  const line = new Date().toISOString().slice(11, 19) + ' ' + a.join(' ')
  console.log(line)
  try { appendFileSync(LOG_PATH, line + NL) } catch {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── DSH：Cookie 铸造 ─────────────────────────────────────────────────────
function readBrowserSessionSecret() {
  const s = readFileSync(cfg.credentialsFile, 'utf8')
  const m = s.match(/client-connection\/browser-session:[\s\S]*?secret:\s*(\S+)/)
  if (!m) throw new Error('browser-session secret not found in ~/.dsh/.credentials.yaml')
  const decoded = Buffer.from(m[1].replaceAll('-', '+').replaceAll('_', '/'), 'base64')
  if (decoded.length !== 32) throw new Error('browser-session secret is not 32 bytes')
  return decoded
}
const b64url = (b) => Buffer.from(b).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
function mintCookie(baseUrl, secret, lifetimeMs = 3600_000) {
  const authority = new URL(baseUrl).host
  const issuedAt = Date.now()
  const expiresAt = issuedAt + lifetimeMs
  const body = b64url(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt, expiresAt })))
  const sig = b64url(createHmac('sha256', secret).update(body).digest())
  const name = 'dsh-auth-' + b64url(createHash('sha256').update(authority).digest())
  return `${name}=v1.${body}.${sig}`
}
// ── DSH 端口自动发现（DSH 每次重启端口随机，靠 host 进程 + 401 特征探测）──
function dshHostPid() {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
    "(Get-CimInstance Win32_Process -Filter \"Name='DeepSeek Harness.exe'\" | Where-Object { $_.CommandLine -match 'dsh-desktop-host' } | Select-Object -First 1 -ExpandProperty ProcessId)"],
    { encoding: 'utf8' }).trim()
  return out ? Number(out) : null
}
function hostLocalPorts(pid) {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `(Get-NetTCPConnection -State Listen -OwningProcess ${pid} | Where-Object LocalAddress -eq '127.0.0.1' | Select-Object -ExpandProperty LocalPort) -join ','`],
    { encoding: 'utf8' }).trim()
  return out.split(',').map((s) => s.trim()).filter(Boolean)
}
async function probeApiPort(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/session/list`, { signal: AbortSignal.timeout(1500) })
    const body = (await res.text()).trim()
    if (res.status === 401 && body === 'unauthorized') return `http://127.0.0.1:${port}`
  } catch {}
  return null
}
async function discoverDshBase() {
  const pid = dshHostPid()
  if (!pid) throw new Error('DSH host process not found (is DSH running?)')
  const ports = hostLocalPorts(pid)
  for (const p of ports) {
    const base = await probeApiPort(p)
    if (base) { log(`discovered DSH at ${base}`); return base }
  }
  throw new Error(`DSH API port not found among host ports: ${ports.join(', ')}`)
}

let cookie = null
const COOKIE_REFRESH_MS = 50 * 60 * 1000
function setCookie(base) {
  cookie = mintCookie(base, readBrowserSessionSecret())
  return cookie
}

// ── DSH：RPC ─────────────────────────────────────────────────────────────
const ARG_NAMES = { 'session/list': '_request', 'session/create': 'request', 'session/prompt': 'request', 'session/follow': 'request' }
async function dshRpc(method, args, argName = ARG_NAMES[method] ?? 'request') {
  const res = await fetch(`${cfg.dshBase}/api/${method.replaceAll('.', '/')}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args: { [argName]: args } } }),
  })
  const j = await res.json()
  if (!j?.result?.ok) throw new Error(`${method} failed: ${JSON.stringify(j?.result?.error ?? j).slice(0, 200)}`)
  return j.result.value
}

// ── OneBot11（LLBot）────────────────────────────────────────────────────
// 收事件：WS 连正向服务端；发消息：HTTP POST。
const onebot = { ws: null, reconnectDelay: 1000 }
function onebotConnect() {
  const ws = new WebSocket(cfg.onebotWs)
  onebot.ws = ws
  ws.onopen = () => { log('onebot: ws connected'); onebot.reconnectDelay = 1000 }
  ws.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data) } catch { return }
    handleOnebotEvent(m)
  }
  ws.onclose = () => {
    log('onebot: ws closed, reconnect in ' + onebot.reconnectDelay + 'ms')
    setTimeout(onebotConnect, onebot.reconnectDelay)
    onebot.reconnectDelay = Math.min(onebot.reconnectDelay * 2, 30000)
  }
  ws.onerror = () => {}
}
async function onebotSend(action, params) {
  const res = await fetch(cfg.onebotHttp + '/' + action, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(15000),
  })
  const j = await res.json()
  if (j && j.status === 'failed') throw new Error(action + ' failed: ' + (j.message || JSON.stringify(j)))
  return j
}
function extractText(message) {
  if (typeof message === 'string') return message
  if (!Array.isArray(message)) return ''
  let text = ''
  for (const seg of message) {
    if (seg && seg.type === 'text' && seg.data && typeof seg.data.text === 'string') text += seg.data.text
  }
  return text
}
function isAtMe(ev) {
  const msg = ev.message
  if (!Array.isArray(msg)) return false
  return msg.some((seg) => seg && seg.type === 'at' && String(seg.data && seg.data.qq) === String(cfg.botQq))
}
async function onebotSendPrivate(userId, text) {
  await onebotSend('send_private_msg', { user_id: Number(userId), message: [{ type: 'text', data: { text } }] })
}
async function onebotSendGroup(groupId, text) {
  await onebotSend('send_group_msg', { group_id: Number(groupId), message: [{ type: 'text', data: { text } }] })
}
// ── DSH：remote.mux follow + turn 收集 ───────────────────────────────────
const turnCollector = {
  turns: new Map(),
  push(event) {
    if (event.type === 'turn/start') { this.turns.set(event.data.turn, { text: '' }); return null }
    if (event.type === 'assistant/chunk') return null // 忽略分块，防文本翻倍
    if (event.type === 'assistant/message') {
      const t = this.turns.get(event.data.turn)
      if (!t) return null
      for (const b of event.data.message?.content ?? []) if (b?.type === 'text' && typeof b.text === 'string') t.text += b.text
      return null
    }
    if (event.type === 'turn/end') {
      const t = this.turns.get(event.data.turn)
      this.turns.delete(event.data.turn)
      if (!t) return null
      return { turn: event.data.turn, text: t.text.trim(), reason: event.data.reason }
    }
    return null
  },
}

const repliedTurns = new Set()
let followWs = null
let followEpoch = 0
let followBackoff = 1000
function startFollow(sessionId) {
  const epoch = ++followEpoch
  try { followWs?.close() } catch {}
  const url = new URL('/api/remote.mux', cfg.dshBase)
  url.protocol = 'ws:'
  const ws = new WebSocket(url, { headers: { cookie } })
  followWs = ws
  ws.onopen = () => {
    log(`dsh: mux open, follow ${sessionId.slice(0, 13)}…`)
    followBackoff = 1000
    ws.send(JSON.stringify({
      type: 'open', streamId: randomUUID(), endpoint: 'session/follow',
      payload: { args: { request: { address: { kind: 'session', sessionId }, maxMessages: 30 } } },
    }))
  }
  ws.onmessage = (ev) => {
    try {
      let m; try { m = JSON.parse(ev.data) } catch { return }
      if (m.type !== 'item' || !m.value) return
      const v = m.value
      if (v.type === 'snapshot') { /* 历史快照：忽略，防止旧 turn 重放 */ return }
      if (v.type === 'event' && v.event) {
        const done = turnCollector.push(v.event)
        if (done && done.text && !repliedTurns.has(done.turn)) {
          repliedTurns.add(done.turn)
          onDshTurnComplete(done.text).catch((e) => log('reply error:', e.message))
        }
      }
    } catch (e) { log('mux frame error:', e.message) }
  }
  ws.onclose = () => {
    if (epoch !== followEpoch) return  // 已被主动重建，忽略旧连接
    followWs = null
    log(`dsh: mux closed, reconnect in ${followBackoff}ms`)
    setTimeout(() => { reEnsureDsh().finally(() => startFollow(sessionId)) }, followBackoff)
    followBackoff = Math.min(followBackoff * 2, 30000)
  }
  ws.onerror = () => {}
}

// ── DSH 回复 → QQ ────────────────────────────────────────────────────────
async function onDshTurnComplete(text) {
  const cur = inflight
  inflight = null
  if (cur && cur.timer) clearTimeout(cur.timer)
  const target = cur ? cur.target : null
  if (target && text && text.trim()) {
    let body = text.slice(0, cfg.maxReplyChars)
    if (cfg.replyPrefix) body = cfg.replyPrefix + body
    log('dsh -> qq ' + target.kind + ':' + target.id + ' (' + body.length + ' chars)')
    try {
      if (target.kind === 'private' && cfg.replyToPrivate) await onebotSendPrivate(target.id, body)
      else if (target.kind === 'group' && cfg.replyToGroup) await onebotSendGroup(target.id, body)
    } catch (e) { log('reply error:', e.message) }
  }
  pump()
}
// ── OneBot11 事件 → DSH ─────────────────────────────────────────────────
const queue = []        // 待注入的 { target, text }
let inflight = null     // 等待 DSH 回复期间的目标（串行，一次只问一条）
const REPLY_TIMEOUT_MS = 120000
async function promptDsh(text) {
  const body = cfg.dshPromptPrefix + text + cfg.dshPromptSuffix
  await dshRpc('session/prompt', {
    requestId: randomUUID(),
    sessionId: cfg.bridgeSessionId,
    mode: 'queue',
    content: [{ type: 'text', text: body }],
  })
  log('qq -> dsh ' + text.slice(0, 60).replaceAll(String.fromCharCode(10), ' '))
}


function handleOnebotEvent(ev) {
  if (!ev || ev.post_type !== 'message') return
  const text = extractText(ev.message)
  if (!text.trim()) return
  if (ev.message_type === 'private') {
    const uid = String(ev.user_id)
    if (cfg.forwardPrivate && cfg.qqOwners.includes(uid)) enqueue({ kind: 'private', id: uid }, text)
  } else if (ev.message_type === 'group') {
    if (cfg.forwardGroupAtMe && isAtMe(ev)) enqueue({ kind: 'group', id: String(ev.group_id) }, text)
  }
}
function enqueue(target, text) {
  queue.push({ target, text })
  pump()
}
function pump() {
  if (inflight) return
  const item = queue.shift()
  if (!item) return
  inflight = { target: item.target, timer: null }
  inflight.timer = setTimeout(() => { inflight = null; pump() }, REPLY_TIMEOUT_MS)
  promptDsh(item.text).catch((e) => {
    log('prompt error:', e.message)
    clearTimeout(inflight && inflight.timer)
    inflight = null
    pump()
  })
}
// ── 启动 + DSH 连接监督 ──────────────────────────────────────────────────
async function probeDsh(base) {
  if (!base) return false
  try {
    setCookie(base)
    const res = await fetch(`${base}/api/session/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: 'session/list', payload: { args: { _request: {} } } }),
      signal: AbortSignal.timeout(3000),
    })
    const j = await res.json()
    return !!j?.result?.ok
  } catch { return false }
}
function persistDshBase() {
  try {
    const saved = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
    saved.dshBase = cfg.dshBase
    writeFileSync(CONFIG_PATH, JSON.stringify(saved, null, 2))
  } catch (e) { log('persist dshBase failed:', e.message) }
}
async function ensureDshBase() {
  if (await probeDsh(cfg.dshBase)) return
  if (cfg.dshBase) log(`configured DSH base ${cfg.dshBase} unreachable, rediscovering…`)
  cfg.dshBase = await discoverDshBase()
  if (!(await probeDsh(cfg.dshBase))) throw new Error(`DSH base ${cfg.dshBase} still unreachable`)
  persistDshBase()
}
// DSH 重启端口随机：掉线时先重发现再重连，保证「时刻联系」
async function reEnsureDsh() {
  if (await probeDsh(cfg.dshBase)) return true
  log('DSH base ' + cfg.dshBase + ' unreachable, rediscovering…')
  try {
    cfg.dshBase = await discoverDshBase()
    if (!(await probeDsh(cfg.dshBase))) { log('rediscovered base still unreachable'); return false }
    persistDshBase()
    return true
  } catch (e) { log('rediscover failed:', e.message); return false }
}
async function main() {
  await ensureDshBase()
  setInterval(() => setCookie(cfg.dshBase), COOKIE_REFRESH_MS)
  if (!cfg.bridgeSessionId) {
    log('no bridgeSessionId, creating one…')
    const created = await dshRpc('session/create', { cwd: cfg.bridgeCwd })
    cfg.bridgeSessionId = created.sessionId
    writeFileSync(CONFIG_PATH, JSON.stringify({ ...cfg }, null, 2))
    log('bridge session created:', cfg.bridgeSessionId)
  }
  log('bridge session:', cfg.bridgeSessionId)
  onebotConnect()
  startFollow(cfg.bridgeSessionId)
  // 周期健康检查：DSH 半开/端口变更时重建 follow
  setInterval(async () => {
    if (await probeDsh(cfg.dshBase)) return
    if (await reEnsureDsh()) startFollow(cfg.bridgeSessionId)
  }, 60000)
}
main().catch((e) => { console.error('fatal:', e); process.exit(1) })
