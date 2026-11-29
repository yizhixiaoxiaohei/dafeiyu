// mock-onebot.mjs —— 无 QQ 时验证桥全闭环的 mock OneBot11 服务端
// 用法：node mock-onebot.mjs [运行秒数，默认75]
// 占 127.0.0.1:3000(HTTP API 捕获 /send_*) + 127.0.0.1:3001(WS 推事件)
// 每次 WS 连接都推一条私聊事件，若桥闭环成功，会在 HTTP 侧收到 /send_private_msg 回发。
// 注意：本文件可独立运行，无需依赖；帧编码需正确处理 >125 字节的扩展长度（历史踩坑）。

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const runSec = Number(process.argv[2]) || 75;

function encodeFrame(payload) {
  const len = payload.length;
  let header;
  if (len < 126) { header = Buffer.alloc(2); header[0] = 0x81; header[1] = len; }
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, payload]);
}

const replies = [];
let connCount = 0;

const httpServer = createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    if (req.url.startsWith('/send_')) {
      console.log('>>> 捕获桥回发:', req.url, body.slice(0, 200));
      replies.push({ url: req.url, body, at: new Date().toISOString().slice(11, 19) });
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 1 } }));
  });
});

const wsServer = createServer();
wsServer.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  const n = ++connCount;
  const event = JSON.stringify({
    post_type: 'message', message_type: 'private', sub_type: 'friend',
    user_id: 10001,
    message: [{ type: 'text', data: { text: '桥测试：请只回复「桥通了」三个字。' } }],
    raw_message: '桥测试', self_id: 10002, time: Math.floor(Date.now() / 1000),
  });
  setTimeout(() => { socket.write(encodeFrame(Buffer.from(event, 'utf8'))); console.log('WS #' + n + ' 已发事件(' + Buffer.byteLength(event) + '字节)'); }, 500);
});

await new Promise((res, rej) => { httpServer.listen(3000, '127.0.0.1', res); httpServer.once('error', rej); });
await new Promise((res, rej) => { wsServer.listen(3001, '127.0.0.1', res); wsServer.once('error', rej); });
console.log('mock OneBot11 就绪（:3000 HTTP / :3001 WS），等桥走闭环（最长 ' + runSec + 's）...');

const start = Date.now();
while (Date.now() - start < runSec * 1000) {
  if (replies.length > 0) break;
  await new Promise(r => setTimeout(r, 500));
}

const bridgeLog = join(__dirname, '..', 'bridge.out.log');
console.log('\n=== 捕获到桥回发 ===');
console.log(JSON.stringify(replies, null, 2) || '(未收到)');
if (existsSync(bridgeLog)) {
  const log = readFileSync(bridgeLog, 'utf8').trim().split('\n');
  console.log('\n=== bridge.out.log 尾部 ===');
  console.log(log.slice(-8).join('\n'));
}

httpServer.close(); wsServer.close();
const pass = replies.some(r => r.url === '/send_private_msg');
console.log('\n' + (pass ? '✅ 桥闭环成功' : '❌ 未闭环（检查桥是否在跑、config 端口是否 3000/3001）'));
process.exit(pass ? 0 : 1);
