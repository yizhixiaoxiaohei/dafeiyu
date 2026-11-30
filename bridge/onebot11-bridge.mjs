// qfish-link.mjs — QQ 大肥鱼 ↔ DSH 大肥鱼 直通桥（零依赖，node 24+）
//
// 通道（全部实测）：
//   1. QQ → DSH：订阅 LLBot 的 OneBot v11 WS（默认 ws://127.0.0.1:3001）message 事件，
//      过滤牢大私聊 / 群里 @鱼 的消息，经 DSH /api/session/prompt 注入桥接会话。
//   2. DSH → QQ：WS /api/remote.mux follow 桥接会话，收集 turn/end 的
//      assistant 文本，回同一个 OneBot WS 发 send_private_msg / send_group_msg。
//   3. DSH 鉴权：用 ~/.dsh/.credentials.yaml 的 browser-session 密钥离线铸造
//      Cookie（v1.body.signature，HMAC-SHA256），本机实测通过。
//
// 设计要点：OneBot 通道既收事件又发 API 调用（带 echo），无需任何中间进程（不再依赖 Coopanion）。
//
// 用法：node qfish-link.mjs [config.json]

import { createHash, createHmac, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync, existsSync, appendFileSync, statSync, renameSync, mkdirSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import path from 'node:path'

// ── 配置 ────────────────────────────────────────────────────────────────
const CONFIG_PATH = process.argv[2] ?? path.join(import.meta.dirname, 'config.json')
const DEFAULT_CONFIG = {
  dshBase: '',                  // 空 = 启动时自动发现（DSH 每次重启端口会变）
  oneBotWs: 'ws://127.0.0.1:3001',
  selfId: 0,                    // 0 = 从 get_login_info 自动取
  bridgeSessionId: '',          // 空 = 启动时自动创建桥接会话
  bridgeCwd: process.cwd(),           // 桥的工作目录（默认取启动目录）
  qqOwners: [],                 // 填你自己的 QQ 号（私聊必转），或写进 config.json
  forwardPrivate: true,         // 转私聊
  forwardGroupAtMe: true,       // 转群里 @鱼 的消息
  replyToPrivate: true,         // DSH 回复发回私聊
  replyToGroup: true,           // DSH 回复发回群里（原群）
  replyPrefix: '',              // DSH 回复加前缀，如 '〔DSH〕'
  maxReplyChars: 1500,          // QQ 单条上限，超出截断
  dshPromptPrefix: '[QQ 转来] ',
  dshPromptSuffix: '\n（这是从 QQ 转来的消息，请直接以中文回复，简洁一点。想发语音条就用 [[语音:要说的话]]，想发表情就用 [[表情:情绪词]]，标记会从正文里剥掉，偶尔用就好。）',
  voice: {
    enabled: true,
    python: 'python',            // 仅 engine:'edge' 时需要
    voiceId: 'zh-CN-XiaoyiNeural',
    rate: '+8%',
    maxChars: 220,
  },
  sticker: {
    enabled: true,
    index: '',                   // 可选：表情库索引 json
    mediaDir: '',                // 可选：表情文件目录
    onlyGif: true,
  },
}
function loadConfig() {
  const cfg = { ...DEFAULT_CONFIG }
  if (existsSync(CONFIG_PATH)) Object.assign(cfg, JSON.parse(readFileSync(CONFIG_PATH, 'utf8')))
  return cfg
}
const cfg = loadConfig()
const LOG_PATH = path.join(import.meta.dirname, 'bridge.log')
try { if (existsSync(LOG_PATH) && statSync(LOG_PATH).size > 5 * 1024 * 1024) renameSync(LOG_PATH, LOG_PATH + '.1') } catch {}
function log(...a) {
  const line = new Date().toISOString().slice(11, 19) + ' ' + a.map((x) => (typeof x === 'string' ? x : String(x))).join(' ')
  try { console.log(line) } catch {}
  try { appendFileSync(LOG_PATH, line + '\n') } catch {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── DSH：Cookie 铸造 ─────────────────────────────────────────────────────
function readBrowserSessionSecret() {
  const s = readFileSync(path.join(homedir(), '.dsh', '.credentials.yaml'), 'utf8')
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
// ── DSH 端口自动发现 ─────────────────────────────────────────────────────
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

// ── OneBot v11（LLBot）：一条 WS 既收事件又发 API ─────────────────────────
const ob = { ws: null, apiSeq: 0, pending: new Map(), selfId: Number(cfg.selfId) || 0 }
const statusPath = path.join(import.meta.dirname, '.bridge-status.json')
function writeStatus(obj) {
  try { writeFileSync(statusPath, JSON.stringify({ updatedAt: new Date().toISOString(), ...obj }, null, 2)) } catch {}
}
function obConnect() {
  const ws = new WebSocket(cfg.oneBotWs)
  ob.ws = ws
  ws.onopen = async () => {
    log('onebot: connected', cfg.oneBotWs)
    try {
      const r = await obCall('get_login_info', {})
      if (r?.data?.user_id) { ob.selfId = r.data.user_id; log('onebot: self', ob.selfId, r.data.nickname) }
      writeStatus({ onebot: 'connected', selfId: ob.selfId, dsh: cfg.dshBase, session: cfg.bridgeSessionId })
    } catch (e) { log('onebot: login info failed', e.message) }
  }
  ws.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data) } catch { return }
    if (m.echo && ob.pending.has(m.echo)) { ob.pending.get(m.echo)(m); ob.pending.delete(m.echo); return }
    if (m.post_type === 'message') handleOneBotMessage(m).catch((e) => log('handle error:', e.message))
  }
  ws.onclose = () => { log('onebot: closed, reconnect in 5s'); ob.ws = null; setTimeout(obConnect, 5000) }
  ws.onerror = () => {}
}
function obCall(action, params, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const ws = ob.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return reject(new Error('onebot not connected'))
    const echo = String(++ob.apiSeq)
    const timer = setTimeout(() => { ob.pending.delete(echo); reject(new Error(`${action} timeout`)) }, timeoutMs)
    ob.pending.set(echo, (m) => { clearTimeout(timer); resolve(m) })
    ws.send(JSON.stringify({ action, params, echo }))
  })
}
async function qqSendPrivateSegments(userId, segments) {
  return obCall('send_private_msg', { user_id: Number(userId), message: segments }, 30000)
}
async function qqSendGroupSegments(groupId, segments) {
  return obCall('send_group_msg', { group_id: Number(groupId), message: segments }, 30000)
}
const textSeg = (text) => ({ type: 'text', data: { text } })
const fileUrl = (abs) => 'file:///' + abs.replaceAll('\\', '/')
async function qqSendPrivate(userId, text) { await qqSendPrivateSegments(userId, [textSeg(text)]) }
async function qqSendGroup(groupId, text) { await qqSendGroupSegments(groupId, [textSeg(text)]) }

// ── 语音（edge-tts → mp3，LLBot 侧经 ffmpeg 插件转 SILK）───────────────
const ttsDir = path.join(import.meta.dirname, 'tts-cache')
function ensureDir(d) { try { mkdirSync(d, { recursive: true }) } catch {} }
const TTS_SCRIPT = `import asyncio, sys, edge_tts
async def main():
    c = edge_tts.Communicate(sys.argv[1], sys.argv[2], rate=sys.argv[3])
    await c.save(sys.argv[4])
asyncio.run(main())
`
// 系统离线 TTS（Windows SAPI）：不依赖网络，优先使用
const SAPI_PS = 'Add-Type -AssemblyName System.Speech\r\n' +
  '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer\r\n' +
  'if ($env:QFSH_VOICE) { try { $s.SelectVoice($env:QFSH_VOICE) } catch {} }\r\n' +
  'if ($env:QFSH_RATE) { try { $s.Rate = [int]$env:QFSH_RATE } catch {} }\r\n' +
  '$text = Get-Content -LiteralPath $env:QFSH_TEXT -Raw -Encoding UTF8\r\n' +
  '$s.SetOutputToWaveFile($env:QFSH_OUT)\r\n' +
  '$s.Speak($text)\r\n' +
  '$s.Dispose()\r\n'

function runProc(cmd, args, env) {
  return new Promise((resolve) => {
    const cp = spawn(cmd, args, { windowsHide: true, env: { ...process.env, ...(env || {}) } })
    let err = ''
    cp.stderr.on('data', (d) => { err += String(d) })
    cp.on('error', (e) => resolve({ ok: false, err: String(e) }))
    cp.on('close', (code) => resolve({ ok: code === 0, err }))
  })
}

async function synthVoiceSapi(clean, v) {
  try {
    ensureDir(ttsDir)
    const stamp = Date.now() + '-' + randomUUID().slice(0, 6)
    const txt = path.join(ttsDir, 's-' + stamp + '.txt')
    const wav = path.join(ttsDir, 'v-' + stamp + '.wav')
    const ps1 = path.join(ttsDir, 'sapi.ps1')
    if (!existsSync(ps1)) writeFileSync(ps1, SAPI_PS, 'utf8')
    writeFileSync(txt, clean, 'utf8')
    const env = { QFSH_TEXT: txt, QFSH_OUT: wav }
    if (v.sapiVoice) env.QFSH_VOICE = v.sapiVoice
    if (typeof v.sapiRate === 'number') env.QFSH_RATE = String(v.sapiRate)
    const r = await runProc('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], env)
    if (!r.ok) { log('sapi tts failed:', r.err.slice(-160)); return null }
    return existsSync(wav) && statSync(wav).size > 2000 ? wav : null
  } catch (e) { log('sapi tts error:', e.message); return null }
}

async function synthVoiceEdge(clean, v) {
  ensureDir(ttsDir)
  const out = path.join(ttsDir, 'v-' + Date.now() + '-' + randomUUID().slice(0, 6) + '.mp3')
  const py = v.python || 'python'
  const r = await runProc(py, ['-c', TTS_SCRIPT, clean, v.voiceId || 'zh-CN-XiaoyiNeural', v.rate || '+0%', out])
  if (!r.ok) { log('edge tts failed:', r.err.slice(-160)); return null }
  return existsSync(out) ? out : null
}

async function synthVoice(text) {
  const v = cfg.voice ?? {}
  if (!v.enabled) return null
  const clean = String(text).replace(/[\r\n]+/g, ' ').replace(/[\[\]<>{}]/g, ' ').trim().slice(0, v.maxChars ?? 220)
  if (!clean) return null
  if (v.engine !== 'edge') {
    const wav = await synthVoiceSapi(clean, v)
    if (wav) return wav
  }
  return synthVoiceEdge(clean, v)
}

// ── 表情（从 Coopanion 贴图库挑一张）────────────────────────────────────
let stickerCache = null
function loadStickers() {
  if (stickerCache) return stickerCache
  const s = cfg.sticker ?? {}
  if (!s.enabled) return (stickerCache = [])
  const out = []
  // 1) 有标签信息的索引条目（文件必须真实存在）
  if (s.index) {
    try {
      const idx = JSON.parse(readFileSync(s.index, 'utf8'))
      const map = Array.isArray(idx) ? idx : Object.values(idx)
      for (const it of map) {
        if (!it || !it.file) continue
        if (s.onlyGif && !/\.gif$/i.test(String(it.file))) continue
        const abs = path.join(s.mediaDir, it.file)
        if (existsSync(abs)) out.push({ ...it, abs })
      }
    } catch (err) { log('sticker index load failed:', err.message) }
  }
  // 2) 直接用本地目录里的表情文件（不依赖索引，索引常与实际文件失配）
  for (const dir of [s.dir].filter(Boolean)) {
    try {
      for (const f of readdirSync(dir)) {
        if (!/\.(gif|png|jpe?g|webp)$/i.test(f)) continue
        if (s.onlyGif && !/\.gif$/i.test(f)) continue
        out.push({ file: f, tag: '', emotion: '', label: '', summary: '', count: 0, abs: path.join(dir, f) })
      }
    } catch (err) { log('sticker dir scan failed:', dir, err.message) }
  }
  stickerCache = out
  return stickerCache
}
// QQ 内置小黄脸：没有本地表情素材时用它，永不发错私人图片
const FACE_MAP = [
  [/开心|高兴|笑|嘿嘿|哈/, 14],
  [/呲牙|坏笑/, 13],
  [/委屈|哭|呜/, 9],
  [/流泪|难过|伤心/, 5],
  [/害羞|脸红/, 6],
  [/生气|怒|凶/, 11],
  [/调皮|俏皮/, 12],
  [/得意|嚣张/, 4],
  [/白眼|无语/, 23],
  [/汗|尴尬/, 32],
  [/憨笑|傻笑/, 33],
  [/偷笑/, 20],
  [/酷|帅/, 16],
  [/惊讶|震惊|吃惊/, 0],
  [/抓狂|崩溃/, 18],
  [/可爱|萌/, 21],
  [/抱|安慰/, 49],
  [/爱|喜欢|心/, 66],
  [/赞|棒|厉害/, 76],
  [/拜托|求/, 79],
  [/睡|困/, 8],
]
function pickFace(query) {
  const q = String(query || '')
  for (const [re, id] of FACE_MAP) if (re.test(q)) return id
  return 14
}
function pickSticker(query) {
  const all = loadStickers()
  if (!all.length) return null
  const q = String(query || '').trim()
  let pool = all
  if (q) {
    const hit = all.filter((it) => [it.tag, it.emotion, it.label, it.summary, it.file].some((f) => f && String(f).includes(q)))
    if (hit.length) pool = hit
  }
  pool = [...pool].sort((a, b) => (b.count ?? 0) - (a.count ?? 0)).slice(0, 24)
  if (!pool.length) return null
  const pick = pool[Math.floor(Math.random() * pool.length)]
  return pick.abs && existsSync(pick.abs) ? pick.abs : null
}

// ── DSH 回复里的控制标记 ────────────────────────────────────────────────
const MARK_RE = /\[\[(语音|voice|表情|sticker)\s*[:：]\s*([^\]]{1,300})\]\]/gi
function parseMarkers(text) {
  const actions = []
  let body = text
  for (const m of String(text).matchAll(MARK_RE)) {
    const kind = /^(语音|voice)$/i.test(m[1]) ? 'voice' : 'sticker'
    actions.push({ kind, value: m[2].trim() })
    body = body.replace(m[0], ' ')
  }
  return { body: body.replace(/\s{2,}/g, ' ').trim(), actions }
}

// ── 入站消息过滤与转发 ───────────────────────────────────────────────────
const forwardedIds = new Set()
function messageText(m) {
  const segs = Array.isArray(m.message) ? m.message : []
  return segs.filter((s) => s?.type === 'text').map((s) => s.data?.text ?? '').join('')
}
function groupAtMe(m) {
  if (m.atme === true) return true
  const segs = Array.isArray(m.message) ? m.message : []
  const self = String(ob.selfId)
  return segs.some((s) => s?.type === 'at' && String(s.data?.qq ?? '') === self)
}
function resolveTarget(m) {
  if (m.post_type !== 'message') return null
  const senderQq = String(m.user_id ?? m.sender?.user_id ?? '')
  if (senderQq && ob.selfId && senderQq === String(ob.selfId)) return null // 自己发的忽略
  if (m.message_type === 'private') {
    if (!cfg.forwardPrivate) return null
    if (!cfg.qqOwners.includes(senderQq)) return null
    return { kind: 'private', id: senderQq }
  }
  if (m.message_type === 'group') {
    if (!cfg.forwardGroupAtMe) return null
    if (!groupAtMe(m)) return null
    return { kind: 'group', id: String(m.group_id) }
  }
  return null
}
async function handleOneBotMessage(m) {
  const target = resolveTarget(m)
  if (!target) return
  const pid = m.message_id ?? m.message_seq
  const key = `${target.kind}:${target.id}:${pid}`
  if (pid != null && forwardedIds.has(key)) return
  if (pid != null) forwardedIds.add(key)
  const text = messageText(m).trim()
  if (!text) return
  await promptDsh(text, target, m.sender?.nickname ?? '')
}

// ── DSH：follow + turn 收集 ──────────────────────────────────────────────
const turnCollector = {
  turns: new Map(),
  push(event) {
    if (event.type === 'turn/start') { this.turns.set(event.data.turn, { text: '' }); return null }
    if (event.type === 'assistant/chunk') return null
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
let muxReconnectDelay = 1000
function dshFollow(sessionId) {
  const url = new URL('/api/remote.mux', cfg.dshBase)
  url.protocol = 'ws:'
  const ws = new WebSocket(url, { headers: { cookie } })
  ws.onopen = () => {
    log(`dsh: mux open, follow ${sessionId.slice(0, 13)}…`)
    muxReconnectDelay = 1000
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
      if (v.type === 'snapshot') return
      if (v.type === 'event' && v.event) {
        const done = turnCollector.push(v.event)
        if (done && done.text && !repliedTurns.has(done.turn)) {
          repliedTurns.add(done.turn)
          onDshTurnComplete(done.text).catch((e) => log('reply error:', e.message))
        }
      }
    } catch (e) { log('mux frame error:', e.message) }
  }
  ws.onclose = async () => {
    const delay = muxReconnectDelay
    log(`dsh: mux closed, reconnect in ${delay}ms`)
    muxReconnectDelay = Math.min(muxReconnectDelay * 2, 30000)
    await sleep(delay)
    try {
      await ensureDshBase()          // DSH 可能换端口，重新探测
      setCookie(cfg.dshBase)
    } catch (e) { log('dsh base rediscover failed:', e.message) }
    dshFollow(sessionId)
  }
  ws.onerror = () => {}
}

// ── DSH 回复 → QQ ────────────────────────────────────────────────────────
const pendingReplies = []
async function onDshTurnComplete(rawText) {
  const entry = pendingReplies.shift()
  if (!entry) { log('dsh turn complete but no pending QQ target (skip)'); return Promise.resolve() }
  const target = entry.target
  const { body: parsed, actions } = parseMarkers(rawText)
  let body = parsed.slice(0, cfg.maxReplyChars)
  if (cfg.replyPrefix && body) body = cfg.replyPrefix + body

  const segments = []
  if (body.trim()) segments.push(textSeg(body))
  for (const act of actions) {
    if (act.kind === 'voice') {
      try {
        const mp3 = await synthVoice(act.value)
        if (mp3) { segments.push({ type: 'record', data: { file: fileUrl(mp3) } }); log('voice attached', path.basename(mp3)) }
        else segments.push(textSeg(act.value))
      } catch (e) { log('tts failed:', e.message); segments.push(textSeg(act.value)) }
    } else if (act.kind === 'sticker') {
      const img = pickSticker(act.value)
      if (img) { segments.push({ type: 'image', data: { file: fileUrl(img) } }); log('sticker attached', path.basename(img)) }
      else {
        const id = pickFace(act.value)
        segments.push({ type: 'face', data: { id: String(id) } })
        log('sticker → QQ face', id)
      }
    }
  }
  if (!segments.length) segments.push(textSeg('（本鱼刚才想说什么忘了…）'))

  log(`dsh → QQ ${target.kind}:${target.id} (${body.length} chars, ${segments.length} seg)`)
  writeStatus({ lastReply: { at: new Date().toISOString(), target, chars: body.length, segments: segments.map((s) => s.type) } })
  if (target.kind === 'private' && cfg.replyToPrivate) return qqSendPrivateSegments(target.id, segments)
  if (target.kind === 'group' && cfg.replyToGroup) return qqSendGroupSegments(target.id, segments)
}

async function promptDsh(text, target, nick) {
  const body = cfg.dshPromptPrefix + (nick ? `[${nick}] ` : '') + text + cfg.dshPromptSuffix
  await dshRpc('session/prompt', {
    requestId: randomUUID(),
    sessionId: cfg.bridgeSessionId,
    mode: 'queue',
    content: [{ type: 'text', text: body }],
  })
  pendingReplies.push({ target })
  log(`qq → dsh (${target.kind}:${target.id}) ${text.slice(0, 60).replaceAll('\n', ' ')}…`)
}

// ── 启动 ─────────────────────────────────────────────────────────────────
async function ensureDshBase() {
  const probe = async (base) => {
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
  if (await probe(cfg.dshBase)) return
  if (cfg.dshBase) log(`configured DSH base ${cfg.dshBase} unreachable, rediscovering…`)
  cfg.dshBase = await discoverDshBase()
  if (!(await probe(cfg.dshBase))) throw new Error(`DSH base ${cfg.dshBase} still unreachable`)
  const saved = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
  saved.dshBase = cfg.dshBase
  writeFileSync(CONFIG_PATH, JSON.stringify(saved, null, 2))
}
async function sessionExists(sessionId) {
  try {
    const list = await dshRpc('session/list', {})
    const arr = Array.isArray(list) ? list : (list?.sessions ?? list?.items ?? [])
    return arr.some((s) => (s?.sessionId ?? s?.id) === sessionId)
  } catch { return false }
}
async function main() {
  await ensureDshBase()
  setInterval(() => setCookie(cfg.dshBase), COOKIE_REFRESH_MS)
  if (!cfg.bridgeSessionId || !(await sessionExists(cfg.bridgeSessionId))) {
    log('creating bridge session…')
    const created = await dshRpc('session/create', { cwd: cfg.bridgeCwd })
    cfg.bridgeSessionId = created.sessionId
    const saved = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
    saved.bridgeSessionId = cfg.bridgeSessionId
    writeFileSync(CONFIG_PATH, JSON.stringify(saved, null, 2))
    log('bridge session created:', cfg.bridgeSessionId)
  }
  log('bridge session:', cfg.bridgeSessionId)
  writeStatus({ startedAt: new Date().toISOString(), dsh: cfg.dshBase, session: cfg.bridgeSessionId, onebot: 'connecting' })
  obConnect()
  dshFollow(cfg.bridgeSessionId)
  // 保活：连接状态心跳
  for (;;) {
    await sleep(30000)
    const ok = !!ob.ws && ob.ws.readyState === WebSocket.OPEN
    if (!ok) log('onebot still down, waiting reconnect…')
  }
}
main().catch((e) => { console.error('fatal:', e); process.exit(1) })
