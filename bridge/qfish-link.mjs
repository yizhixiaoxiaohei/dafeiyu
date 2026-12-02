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
import { homedir } from 'node:os'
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
  bridgeCwd: '',                  // 桥接会话工作目录（config.json 里填）
  qqOwners: [],                   // 允许唤醒机器人的 QQ 号（config.json 里填）
  forwardPrivate: true,         // 转私聊
  forwardGroupAtMe: true,       // 转群里 @鱼 的消息
  replyToPrivate: true,         // DSH 回复发回私聊
  replyToGroup: true,           // DSH 回复发回群里（原群）
  replyPrefix: '',              // DSH 回复加前缀，如 '〔DSH〕'
  maxReplyChars: 1500,          // QQ 单条上限，超出截断
  // 拟人化出站：去 Markdown/HTML、按语义切成多条气泡、条间按字数模拟打字停顿
  chat: {
    enabled: true,
    sanitize: true,             // 把 **粗体**、`代码`、<p> 等文档格式洗掉
    maxBubbleChars: 42,         // 单条气泡目标字数（真人 QQ 私聊多在 5~30 字）
    maxBubbles: 4,              // 一轮最多拆几条；超出部分并进最后一条，不丢内容
    typingMsPerChar: 90,        // 打字速度估算
    minDelayMs: 350,
    maxDelayMs: 2600,
  },
  dshPromptPrefix: '[QQ 转来] ',
  dshPromptSuffix: '\n（这是从 QQ 转来的消息，请直接以中文回复，简洁一点。想发语音条就用 [[语音:要说的话]]，想发表情就用 [[表情:情绪词]]，标记会从正文里剥掉，偶尔用就好。）',
  voice: {
    enabled: true,
    python: 'python',               // edge-tts 用的 python（config.json 可覆盖）
    voiceId: 'zh-CN-XiaoyiNeural',
    rate: '+8%',
    maxChars: 220,
  },
  sticker: {
    enabled: true,
    index: '',                       // 表情索引 JSON（config.json 里填）
    mediaDir: '',                    // 表情素材目录（config.json 里填）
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
  // 带本地日期：排障时「只有时分秒」分不清是昨天还是今天（2026-12-02 加的）
  const d = new Date()
  const p2 = (n) => String(n).padStart(2, '0')
  const stamp = `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`
  const line = stamp + ' ' + a.map((x) => (typeof x === 'string' ? x : String(x))).join(' ')
  try { console.log(line) } catch {}
  try { appendFileSync(LOG_PATH, line + '\n') } catch {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── DSH：Cookie 铸造 ─────────────────────────────────────────────────────
function readBrowserSessionSecret() {
  const credPath = process.env.DSH_CREDENTIALS ?? path.join(homedir(), '.dsh', '.credentials.yaml')
  const s = readFileSync(credPath, 'utf8')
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
const ob = { ws: null, apiSeq: 0, pending: new Map(), selfId: Number(cfg.selfId) || 0, delay: 3000 }
const statusPath = path.join(import.meta.dirname, '.bridge-status.json')
function writeStatus(obj) {
  try { writeFileSync(statusPath, JSON.stringify({ updatedAt: new Date().toISOString(), ...obj }, null, 2)) } catch {}
}
function obConnect() {
  const ws = new WebSocket(cfg.oneBotWs)
  ob.ws = ws
  ws.onopen = async () => {
    log('onebot: connected', cfg.oneBotWs)
    ob.delay = 3000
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
    if (m.post_type === 'notice') handleNotice(m).catch((e) => log('notice error:', e.message))
  }
  ws.onclose = () => {
    const d = ob.delay
    log(`onebot: closed, reconnect in ${d}ms`)
    ob.delay = Math.min(d * 2, 60000)
    ob.ws = null
    setTimeout(obConnect, d)
  }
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
const IMAGE_DIR = path.join(import.meta.dirname, 'qq-images')
const IMAGE_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' }
async function downloadInboundImages(segs) {
  const saved = []
  for (const s of segs) {
    if (s?.type !== 'image') continue
    const d = s.data ?? {}
    const url = d.url || (/^https?:/i.test(String(d.file ?? '')) ? String(d.file) : '')
    let buf = null
    let mime = ''
    let extHint = ''
    if (url) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(60000) })
        if (res.ok) {
          buf = Buffer.from(await res.arrayBuffer())
          mime = String(res.headers.get('content-type') ?? '').split(';')[0]
          extHint = url
        } else log('image download http', res.status)
      } catch (e) { log('image download failed:', e.message) }
    }
    if (!buf) {
      // 没有 URL 或下载失败 → 让 LLBot 把图片落成本地文件再读
      try {
        const r = await obCall('get_image', { file: String(d.file ?? d.file_id ?? '') })
        const local = r?.data?.file
        if (local && existsSync(local)) {
          buf = readFileSync(local)
          extHint = String(local)
          mime = String(r?.data?.mime_type ?? '')
          log('image via get_image', path.basename(local), buf.length + 'B')
        }
      } catch (e) { log('get_image fallback failed:', e.message) }
    }
    if (!buf) { log('image unavailable, seg keys:', Object.keys(d).join(',').slice(0, 80)); continue }
    try {
      mkdirSync(IMAGE_DIR, { recursive: true })
      const ext = IMAGE_EXT[mime] || (String(extHint).match(/\.(jpe?g|png|gif|webp)(\?|$)/i)?.[0] ?? '').replace(/\?.*$/, '').toLowerCase() || '.jpg'
      const abs = path.join(IMAGE_DIR, `qq-${Date.now()}-${saved.length}${ext}`)
      writeFileSync(abs, buf)
      saved.push(abs)
      log('image saved', path.basename(abs), buf.length + 'B')
    } catch (e) {
      log('image save failed:', e.message)
    }
  }
  return saved
}
async function messageContent(m) {
  const segs = Array.isArray(m.message) ? m.message : []
  const text = segs.filter((s) => s?.type === 'text').map((s) => s.data?.text ?? '').join('')
  const images = await downloadInboundImages(segs)
  return { text, images }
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
  const { text, images } = await messageContent(m)
  const body = text.trim()
  if (!body && !images.length) return
  const imgHint = images.length
    ? images.map((p) => `[图片附件] ${p}`).join('\n') +
      '\n（牢大发来了图片：先用 read_image 看；如果当前模型不支持看图片，就用 modlens_read_image 拿到文字描述，看完再回复，别凭猜测回答。）'
    : ''
  const payload = images.length ? `${body}${body ? '\n' : ''}${imgHint}` : body
  bufferInbound(target, payload, m.sender?.nickname ?? '')
}

// ── 戳一戳（poke notice）────────────────────────────────────────────────
const pokeCooldown = new Map()
const POKE_REPLIES = [
  '哼！别戳本鱼的肚子，会漏 token 的！',
  '呜……戳一下就少一口白饭……',
  '才、才不是不理你！本鱼在思考人生……',
  '嘿嘿，戳到肚子了，软吧？',
  '再戳本鱼就要开始偷吃 token 了哦！',
  '（被戳得一晃）诶诶诶——稳住稳住！',
]
async function qqPoke(userId, groupId) {
  const params = { user_id: Number(userId) }
  if (groupId) params.group_id = Number(groupId)
  try { return await obCall('send_poke', params, 10000) } catch (e) { log('poke failed:', e.message); return null }
}
async function handleNotice(m) {
  if (m.notice_type !== 'notify' || m.sub_type !== 'poke') return
  const targetId = String(m.target_id ?? '')
  const fromId = String(m.user_id ?? m.sender_id ?? '')
  if (!targetId || !ob.selfId || targetId !== String(ob.selfId)) return
  if (!fromId || fromId === String(ob.selfId)) return
  const groupId = m.group_id ? String(m.group_id) : ''
  if (!groupId && !cfg.qqOwners.includes(fromId)) return
  const now = Date.now()
  if (now - (pokeCooldown.get(fromId) ?? 0) < 8000) return
  pokeCooldown.set(fromId, now)
  log(`poke from ${fromId}${groupId ? ' in group ' + groupId : ''}`)
  await qqPoke(fromId, groupId)
  const reply = POKE_REPLIES[Math.floor(Math.random() * POKE_REPLIES.length)]
  try {
    if (groupId) await qqSendGroup(groupId, reply)
    else await qqSendPrivate(fromId, reply)
  } catch (e) { log('poke reply failed:', e.message) }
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
        if (!done || repliedTurns.has(done.turn)) return
        if (!done.text) {
          // 被中断 / 纯工具轮：对应 target 必须出队，否则后续回复会错位到别人
          clearInflight()
          const dropped = pendingReplies.shift()
          log(`dsh turn ${done.turn} ended without text (${done.reason?.kind ?? '?'}) — dropped pending target ${dropped ? dropped.target.kind + ':' + dropped.target.id : 'none'}`)
          return
        }
        repliedTurns.add(done.turn)
        onDshTurnComplete(done.text).catch((e) => log('reply error:', e.message))
      }
    } catch (e) { log('mux frame error:', e.message) }
  }
  ws.onclose = async () => {
    const delay = muxReconnectDelay
    log(`dsh: mux closed, reconnect in ${delay}ms`)
    muxReconnectDelay = Math.min(muxReconnectDelay * 2, 10000)
    await sleep(delay)
    // DSH 换端口/重启时，一次探测经常扑空：这里最多找 60 秒再放弃，别把 53 秒的重探间隔带来
    for (let i = 0; i < 20; i++) {
      try {
        await ensureDshBase()
        setCookie(cfg.dshBase)
        break
      } catch (e) {
        if (i === 0) log('dsh base rediscover failed:', e.message)
        await sleep(3000)
      }
    }
    dshFollow(sessionId)
  }
  ws.onerror = () => {}
}

// ── DSH 回复 → QQ ────────────────────────────────────────────────────────
// ── 拟人化出站：洗格式 + 切气泡 + 模拟打字停顿 ──────────────────────────
const chatOpt = () => ({
  enabled: true, sanitize: true, maxBubbleChars: 42, maxBubbles: 4,
  typingMsPerChar: 90, minDelayMs: 350, maxDelayMs: 2600, ...(cfg.chat ?? {}),
})

// QQ 不渲染 Markdown/HTML，留着就是「一眼 AI」。这里把文档格式还原成人话。
function sanitizeForIM(text) {
  let s = String(text ?? '').replace(/\r\n?/g, '\n')
  s = s.replace(/<br\s*\/?>/gi, '\n')
  s = s.replace(/<\/(p|div|li|h[1-6]|pre|blockquote|tr)>/gi, '\n')
  s = s.replace(/<li[^>]*>/gi, '· ')
  s = s.replace(/<[^>]{1,200}>/g, '')
  s = s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
  s = s.replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
  s = s.replace(/```[a-zA-Z0-9]*[ \t]*\n?/g, '').replace(/```/g, '')
  s = s.replace(/\*\*([^*\n]{1,160})\*\*/g, '$1').replace(/__([^_\n]{1,160})__/g, '$1')
  s = s.replace(/(^|[\s(（【])\*([^*\n]{1,100})\*/g, '$1$2')
  s = s.replace(/~~([^~\n]{1,120})~~/g, '$1')
  s = s.replace(/`([^`\n]{1,240})`/g, '$1')
  s = s.replace(/\[([^\]\n]{1,80})\]\((https?:\/\/[^)\s]+)\)/g, '$1 $2')
  s = s.replace(/^[ \t]*[-*+][ \t]+/gm, '')
  s = s.replace(/^[ \t]*>[ \t]?/gm, '')
  s = s.replace(/[ \t]+$/gm, '').replace(/[ \t]{2,}/g, ' ')
  s = s.replace(/\n{3,}/g, '\n\n')
  return s.replace(/^[\s\n]+/, '').trim()
}

// 不可切分的东西：单独一条的密钥/网址
const ATOMIC_RE = /^(dsh1\.[\w.-]+|https?:\/\/\S+)$/
function humanBubbles(text, opt) {
  const raw = String(text ?? '').trim()
  if (!raw) return []
  if (!opt.enabled) return [raw]
  const max = Math.max(12, opt.maxBubbleChars ?? 42)
  if (raw.length <= max) return [raw]
  if (ATOMIC_RE.test(raw) || !/\s/.test(raw)) return [raw]   // 整段就是密钥/链接
  const pieces = []
  let buf = ''
  const flush = () => { if (buf.trim()) { pieces.push(buf.trim()); buf = '' } }
  for (const s of raw.split(/(?<=[。！？!?…~～])\s*|\n+/).filter((x) => x && x.trim())) {
    if (!buf) buf = s
    else if ((buf + s).length <= max) buf += s
    else { flush(); buf = s }
  }
  flush()
  // 单句超长：先在逗号/分号处断开，实在断不开才硬切；一句能装下就别切碎词
  const hardMax = Math.round(max * 1.8)
  const out = []
  for (const p of pieces) {
    if (p.length <= hardMax || /https?:\/\/|dsh1\./.test(p)) { out.push(p); continue }
    let rest = p
    while (rest.length > hardMax) {
      let cut = -1
      for (const sep of ['，', '、', '；', '：', ', ', '; ']) {
        const i = rest.lastIndexOf(sep, hardMax)
        if (i > max * 0.5) { cut = i + sep.length; break }
      }
      if (cut < 0) cut = hardMax
      out.push(rest.slice(0, cut).trim())
      rest = rest.slice(cut).trim()
    }
    if (rest) out.push(rest)
  }
  if (out.length > (opt.maxBubbles ?? 4)) {
    const head = out.slice(0, opt.maxBubbles - 1)
    head.push(out.slice(opt.maxBubbles - 1).join(' '))
    return head
  }
  return out.length ? out : [raw]
}

function typingDelay(text, opt) {
  const per = opt.typingMsPerChar ?? 90
  const base = text.length * per * (0.7 + Math.random() * 0.8)
  return Math.round(Math.min(opt.maxDelayMs ?? 2600, Math.max(opt.minDelayMs ?? 350, base)))
}

const pendingReplies = []
let sendChain = Promise.resolve()           // 一轮多条气泡不许和下一轮交叉

// ── 真人节奏：连发合并 + 单轮串行 + 新消息打断旧轮 ──────────────────────
// 病根：每条 QQ 消息都单独排一轮 agent，一轮要跑几十秒到几分钟；
// 用户接着又说，就排成第二轮、第三轮，多轮同时跑 = 像两个人在说话，然后一起砸长文。
const inboundBuf = new Map()                // key -> { target, parts:[], timer, firstAt }
const chatInflight = { key: null, startedAt: 0 }
const chatOpt2 = () => cfg.chat ?? {}
const debounceMs = () => Math.max(500, Number(chatOpt2().debounceMs) || 2200)

function bufferInbound(target, payload, nick) {
  const key = `${target.kind}:${target.id}`
  let e = inboundBuf.get(key)
  const now = Date.now()
  if (!e) { e = { target, nick: nick ?? '', parts: [], timer: null, firstAt: now }; inboundBuf.set(key, e) }
  if (nick) e.nick = nick
  e.parts.push(payload)
  if (e.timer) clearTimeout(e.timer)
  // 只要还在连发就一直顺延，但最多攒 8 秒就先处理，免得一直不回
  const waited = now - e.firstAt
  const d = waited > 8000 ? 250 : debounceMs()
  e.timer = setTimeout(() => { flushInbound(key).catch((er) => log('flush error:', er.message)) }, d)
  log(`inbound buffered ${key} (${e.parts.length} part, flush in ${d}ms)`)
}

async function flushInbound(key) {
  const e = inboundBuf.get(key)
  if (!e) return
  inboundBuf.delete(key)
  if (e.timer) clearTimeout(e.timer)
  const target = e.target
  const merged = e.parts.length > 1
    ? e.parts.map((p, i) => `（连着发的第${i + 1}条）${p}`).join('\n')
    : e.parts[0]
  // 上一轮还没说完 → 直接掐掉，改用最新的话重来（真人不会对着空气念完旧的）
  if (chatInflight.key === key) {
    const age = Date.now() - chatInflight.startedAt
    log(`interrupt inflight turn (${age}ms) for ${key}`)
    chatInflight.key = null
    try { await dshRpc('session/cancel', { sessionId: cfg.bridgeSessionId }) } catch (er) { log('cancel failed:', er.message) }
    await sleep(500)
  }
  chatInflight.key = key
  chatInflight.startedAt = Date.now()
  scheduleAck(key, target)
  await promptDsh(merged, target, e.nick ?? '')
}

// 慢任务先垫一句：真人不会让你干等 7 分钟再砸一篇。
let ackTimer = null
const ACK_LINES = ['嗯，我看下', '我看一下', '稍等，我看下', '嗯嗯', '等一下哈']
function scheduleAck(key, target) {
  clearTimeout(ackTimer)
  const ms = Number(chatOpt2().ackMs ?? 9000)
  if (!ms) return
  ackTimer = setTimeout(() => {
    if (chatInflight.key !== key) return
    const line = ACK_LINES[Math.floor(Math.random() * ACK_LINES.length)]
    log(`ack: ${line} (still working on ${key})`)
    enqueueSend(() => sendTo(target, [textSeg(line)])).catch((e) => log('ack error:', e.message))
  }, ms)
}
function clearInflight() {
  chatInflight.key = null
  chatInflight.startedAt = 0
  clearTimeout(ackTimer)
  ackTimer = null
}
function enqueueSend(fn) {
  const p = sendChain.then(fn, fn)
  sendChain = p.catch(() => {})
  return p
}

function sendTo(target, segs) {
  if (target.kind === 'private') return cfg.replyToPrivate ? qqSendPrivateSegments(target.id, segs) : Promise.resolve()
  if (target.kind === 'group') return cfg.replyToGroup ? qqSendGroupSegments(target.id, segs) : Promise.resolve()
  return Promise.resolve()
}

async function onDshTurnComplete(rawText) {
  clearInflight()
  const entry = pendingReplies.shift()
  if (!entry) { log('dsh turn complete but no pending QQ target (skip)'); return Promise.resolve() }
  const target = entry.target
  return enqueueSend(() => deliverReply(target, rawText))
}

async function deliverReply(target, rawText) {
  const opt = chatOpt()
  const { body: parsed, actions } = parseMarkers(rawText)
  const clean = opt.sanitize === false ? String(parsed ?? '').trim() : sanitizeForIM(parsed)
  const bubbles = humanBubbles(clean, opt)
  const body = bubbles.join(' / ')

  const extra = []
  for (const act of actions) {
    if (act.kind === 'voice') {
      try {
        const mp3 = await synthVoice(act.value)
        if (mp3) { extra.push({ type: 'record', data: { file: fileUrl(mp3) } }); log('voice attached', path.basename(mp3)) }
        else extra.push(textSeg(act.value))
      } catch (e) { log('tts failed:', e.message); extra.push(textSeg(act.value)) }
    } else if (act.kind === 'sticker') {
      const img = pickSticker(act.value)
      if (img) { extra.push({ type: 'image', data: { file: fileUrl(img) } }); log('sticker attached', path.basename(img)) }
      else {
        const id = pickFace(act.value)
        extra.push({ type: 'face', data: { id: String(id) } })
        log('sticker → QQ face', id)
      }
    }
  }

  log(`dsh → QQ ${target.kind}:${target.id} (${body.length} chars, ${bubbles.length} bubble, ${extra.length} extra)`)
  writeStatus({ lastReply: { at: new Date().toISOString(), target, chars: body.length, bubbles: bubbles.length, segments: [...bubbles.map(() => 'text'), ...extra.map((s) => s.type)] } })

  let sentAny = false
  for (const b of bubbles) {
    if (!b.trim()) continue
    if (sentAny) await sleep(typingDelay(b, opt))   // 上一句「打字」完再发下一句
    await sendTo(target, [{ ...textSeg(cfg.replyPrefix && !sentAny ? cfg.replyPrefix + b : b) }])
    sentAny = true
  }
  if (extra.length) {
    if (sentAny) await sleep(500 + Math.random() * 900)
    await sendTo(target, extra)
    sentAny = true
  }
  if (!sentAny) await sendTo(target, [textSeg('（本鱼刚才想说什么忘了…）')])
}

async function promptDsh(text, target, nick) {
  const body = cfg.dshPromptPrefix + (nick ? `[${nick}] ` : '') + text + cfg.dshPromptSuffix
  // 先入队再请求：否则极快结束的 turn 会先于 push 触发 shift()，导致回复错位到别人
  const entry = { target }
  pendingReplies.push(entry)
  try {
    let lastErr = null
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await dshRpc('session/prompt', {
          requestId: randomUUID(),
          sessionId: cfg.bridgeSessionId,
          mode: 'queue',
          content: [{ type: 'text', text: body }],
        })
        lastErr = null
        break
      } catch (e) {
        lastErr = e
        log(`session/prompt attempt ${attempt} failed: ${e.message}`)
        if (attempt < 3) {
          await sleep(2000 * attempt)
          // DSH 重启会换端口：重试前先把 base 探一遍，别拿旧端口死磕
          try { await ensureDshBase(); setCookie(cfg.dshBase) } catch (e2) { log('dsh base recheck failed:', e2.message) }
        }
      }
    }
    if (lastErr) throw lastErr
  } catch (e) {
    const i = pendingReplies.indexOf(entry)
    if (i >= 0) pendingReplies.splice(i, 1)
    log(`qq → dsh FAILED, dropped (${target.kind}:${target.id}): ${e.message}`)
    throw e
  }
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
