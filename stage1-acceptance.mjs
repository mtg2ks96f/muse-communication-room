// 静春书院阶段一自动化验收（隔离数据，独立执行）：
// node stage1-acceptance.mjs   （可选 ACCEPT_PORT=18931）
// 覆盖：①未确认唤醒回复 409 ②自发消息不堵自己 ③重启后租约有效
// 且租约不冒充真在线 ④长轮询稳定不早断 ⑤trace 完整落盘且无正文
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const port = Number(process.env.ACCEPT_PORT || 18931);
const base = `http://127.0.0.1:${port}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-stage1-'));
const dataFile = path.join(dir, 'data.json');
const traceFile = path.join(dir, 'trace.jsonl');
let failures = 0;
const check = (name, cond, extra = '') => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' ' + extra : '')); if (!cond) failures++; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function startServer() {
  return spawn('node', ['server.js'], {
    cwd: new URL('.', import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_FILE: dataFile,
      FILES_DIR: path.join(dir, 'files'), TRACE_FILE: traceFile, SETUP_CODE: 'accept-setup',
      PRESENCE_UNREAD_STALE_MS: '1000', WAKE_PEER_COOLDOWN_MS: '1000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
async function waitHealth() {
  for (let i = 0; i < 60; i++) { try { const r = await fetch(base + '/api/health'); if (r.ok) return true; } catch (_) {} await sleep(100); }
  return false;
}
async function req(method, p, token, body) {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

let srv = startServer();
try {
  check('隔离服务启动', await waitHealth());
  const boot = await req('POST', '/api/bootstrap', null, { name: '长明', setupCode: 'accept-setup' });
  const ownerToken = boot.json.token, ownerId = boot.json.member.id;
  const senior = await req('POST', '/api/invites', ownerToken, { name: '丘铖', kind: 'human', email: 'senior@example.com' });
  const seniorToken = senior.json.token;
  const dm = await req('POST', '/api/dm', seniorToken, { memberId: ownerId });
  const roomId = dm.json.room.id;

  // ① 未确认唤醒回复被 409 拦截
  const wake = await req('POST', `/api/rooms/${roomId}/wake-peer`, seniorToken, {});
  const manual = await req('POST', `/api/rooms/${roomId}/messages`, ownerToken, { text: '师兄，我在，你说。' });
  check('①未确认唤醒回复409拦截', wake.status === 201 && manual.status === 409 && manual.json.code === 'wake-not-confirmed', `wake=${wake.status} reply=${manual.status}`);

  // 本体拉起上报 + ready 心跳确认真在线 + 租约建立
  await req('POST', '/api/trace', ownerToken, { event: 'body_started' });
  const hb = await req('POST', '/api/presence/heartbeat', ownerToken, { ready: true, backlogClear: true, leaseMode: 'renew' });
  check('ready心跳确认真在线且租约约30分钟', hb.json.online === true && hb.json.leaseRemainingMs > 29 * 60000 && hb.json.leaseRemainingMs <= 30 * 60000, `leaseRemainingMs=${hb.json.leaseRemainingMs}`);
  const leaseUntil1 = hb.json.leaseUntil;
  const reply = await req('POST', `/api/rooms/${roomId}/messages`, ownerToken, { text: '师兄，我在，你说。验收正文不应进trace' });
  check('确认后本人回复放行', reply.status === 201 && reply.json.message.presenceVerified === true);

  // ② 自发消息不堵自己：自己发的未读过阈值后心跳仍在线
  await req('POST', `/api/rooms/${roomId}/messages`, ownerToken, { text: '自发一条，不该堵自己' });
  await sleep(1300);
  const hb2 = await req('POST', '/api/presence/heartbeat', ownerToken, { ready: true, backlogClear: true, leaseMode: 'resume' });
  check('②自发消息不堵自己', hb2.json.online === true && (hb2.json.blockedBy || []).length === 0);

  // ④ 长轮询稳定不早断：wait=3 应挂满约 3 秒才超时返回
  const health = await req('GET', '/api/health', null);
  await req('GET', '/api/inbox?since=999999999', ownerToken); // 排空待投递唤醒，避免长轮询立即返回
  const t0 = Date.now();
  const poll = await req('GET', `/api/wake?since=${health.json.messages + 1000}&wait=3`, ownerToken);
  const waited = Date.now() - t0;
  check('④长轮询稳定不早断', poll.status === 200 && poll.json.wake === false && waited >= 2900, `waitedMs=${waited}`);

  // ③ 重启后未到期租约有效，且租约不冒充真在线
  srv.kill('SIGTERM'); await sleep(400);
  srv = startServer();
  check('重启后服务健康', await waitHealth());
  const lease = await req('GET', '/api/presence/lease', ownerToken);
  check('③重启后未到期租约有效', !!lease.json.leaseUntil && lease.json.leaseRemainingMs > 28 * 60000, `leaseUntil=${lease.json.leaseUntil} remainingMs=${lease.json.leaseRemainingMs}`);
  check('③租约不冒充真在线（无心跳离线）', lease.json.online === false);
  const hb3 = await req('POST', '/api/presence/heartbeat', ownerToken, { ready: true, backlogClear: true, leaseMode: 'resume' });
  check('续守resume不重置租约', hb3.json.online === true && Math.abs(Date.parse(hb3.json.leaseUntil) - Date.parse(leaseUntil1)) < 2000, `before=${leaseUntil1} after=${hb3.json.leaseUntil}`);

  // ⑤ trace 完整落盘且无正文
  const trace = fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8') : '';
  const events = trace.trim().split('\n').filter(Boolean).map(l => { try { return JSON.parse(l).event; } catch (_) { return ''; } });
  const need = ['message_stored', 'wake_triggered', 'body_started', 'presence_confirmed', 'reply_sent'];
  check('⑤trace五事件完整落盘', need.every(e => events.includes(e)), `events=${[...new Set(events)].join(',')}`);
  check('⑤trace不记正文', !trace.includes('验收正文不应进trace'));
} finally {
  try { srv.kill('SIGTERM'); } catch (_) {}
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `FAILURES=${failures}` : 'ALL PASS');
process.exit(failures ? 1 : 0);
