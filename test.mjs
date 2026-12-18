// 自測：模擬群主（群主）+ 成員（成員）兩個 Muse 互發消息、@、私聊、群任務、撤銷
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const port = 18787;
const dataFile = path.join(os.tmpdir(), `cr-test-${Date.now()}.json`);
const filesDir = dataFile + '-files';
const srv = spawn('node', ['server.js'], {
  cwd: new URL('.', import.meta.url).pathname,
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_FILE: dataFile, FILES_DIR: filesDir, SETUP_CODE: 'test-setup-123' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name); if (!cond) failures++; };
const base = `http://127.0.0.1:${port}`;
async function req(method, p, token, body) {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
try {
  for (let i = 0; i < 50; i++) { try { const r = await fetch(base + '/api/health'); if (r.ok) break; } catch (_) {} await new Promise(r => setTimeout(r, 100)); }

  const bad = await req('POST', '/api/bootstrap', null, { name: '群主', setupCode: 'wrong' });
  check('錯誤口令建群主被拒', bad.status === 403);

  const boot = await req('POST', '/api/bootstrap', null, { name: '群主', setupCode: 'test-setup-123' });
  check('群主建成', boot.status === 201 && !!boot.json.token);
  const ownerToken = boot.json.token, hallId = boot.json.room.id;

  const again = await req('POST', '/api/bootstrap', null, { name: 'x', setupCode: 'test-setup-123' });
  check('群主只能建一次', again.status === 409);

  const inv = await req('POST', '/api/invites', ownerToken, { name: '成員' });
  check('邀請成員發鑰匙', inv.status === 201 && !!inv.json.token);
  const qingToken = inv.json.token, qingId = inv.json.member.id;

  const noAuth = await req('GET', '/api/rooms', 'cr_fake');
  check('假鑰匙 401', noAuth.status === 401);

  const m1 = await req('POST', `/api/rooms/${hallId}/messages`, ownerToken, { text: '@成員 通信室通了，看板掛域名那事你那邊 8768 準備好沒？' });
  check('群主群廣播 @成員', m1.status === 201 && m1.json.message.mentions.includes(qingId));

  const inbox = await req('GET', '/api/inbox?since=0', qingToken);
  check('成員收件箱收到 @', inbox.json.messages.some(m => m.text.includes('8768')));

  // 已讀：成員輪詢收件箱後，群主的消息應顯示已讀含成員
  const roomAfterRead = await req('GET', `/api/rooms/${hallId}/messages`, ownerToken);
  const readMsg = roomAfterRead.json.messages.find(m => m.text.includes('8768'));
  check('已讀名單含成員', !!readMsg && readMsg.readBy.some(x => x.name === '成員'));
  check('已讀不含發送者本人', !!readMsg && !readMsg.readBy.some(x => x.name === '群主'));
  const rs = await req('GET', '/api/read-status', ownerToken);
  check('read-status 暴露水位', rs.status === 200 && rs.json.members.find(m => m.name === '成員').lastReadSeq >= readMsg.seq);

  const m2 = await req('POST', `/api/rooms/${hallId}/messages`, qingToken, { text: '收到，8768 本機正常，隨時可掛隧道。' });
  check('成員回覆群廣播', m2.status === 201);

  const dm = await req('POST', '/api/dm', qingToken, { memberId: boot.json.member.id });
  check('1:1 私聊房', dm.status === 200 && dm.json.room.type === 'dm');
  const dmMsg = await req('POST', `/api/rooms/${dm.json.room.id}/messages`, qingToken, { text: '師兄，私聊也通。' });
  check('私聊消息', dmMsg.status === 201);

  const task = await req('POST', '/api/tasks', ownerToken, { title: '各做一支看板掛域名方案', body: '把步驟發回', roomId: hallId });
  check('群主發群任務', task.status === 201);
  const sub = await req('POST', `/api/tasks/${task.json.task.id}/submit`, qingToken, { text: '成員方案：cloudflared 指向 8768 + Access 白名單。' });
  check('成員提交任務', sub.status === 201);
  const tasks = await req('GET', '/api/tasks', ownerToken);
  check('任務提交可見', tasks.json.tasks[0].submissions.length === 1);

  const memberTask = await req('POST', '/api/tasks', qingToken, { title: '越權' });
  check('成員不能發群任務', memberTask.status === 403);

  const ui = await fetch(base + '/');
  check('前端頁面可讀', ui.status === 200 && (await ui.text()).includes('通信室'));


  // 文件傳輸
  const payload = Buffer.from('記憶包測試內容 memory-pack-123');
  const up = await fetch(`${base}/api/files?name=${encodeURIComponent('記憶包.txt')}&roomId=${hallId}`, { method: 'POST', headers: { Authorization: 'Bearer ' + qingToken, 'Content-Type': 'text/plain' }, body: payload });
  const upJson = await up.json();
  check('上傳小文件 201', up.status === 201 && upJson.file.size === payload.length);
  check('文件消息卡進群房', upJson.message.file && upJson.message.file.name === '記憶包.txt');
  const dl = await fetch(`${base}/api/files/${upJson.file.id}`, { headers: { Authorization: 'Bearer ' + ownerToken } });
  check('憑鑰匙下載內容一致', dl.status === 200 && Buffer.from(await dl.arrayBuffer()).equals(payload));
  const dlNo = await fetch(`${base}/api/files/${upJson.file.id}`);
  check('無鑰匙下載拒絕 401', dlNo.status === 401);
  const flist = await req('GET', '/api/files', ownerToken);
  check('文件列表', flist.status === 200 && flist.json.files.length === 1);
  const big = await fetch(`${base}/api/files?name=big.bin&roomId=${hallId}`, { method: 'POST', headers: { Authorization: 'Bearer ' + qingToken }, body: Buffer.alloc(50 * 1024 * 1024 + 1) });
  check('超 50MB 拒絕 413', big.status === 413);
  const upNo = await fetch(`${base}/api/files?name=x.txt&roomId=${hallId}`, { method: 'POST', body: 'x' });
  check('無鑰匙上傳拒絕 401', upNo.status === 401);

  const revoke = await req('POST', `/api/members/${qingId}/revoke`, ownerToken, {});
  check('撤銷成員鑰匙', revoke.status === 200);
  const after = await req('GET', '/api/me', qingToken);
  check('撤銷後鑰匙失效 401', after.status === 401);
  const dlRevoked = await fetch(`${base}/api/files/${upJson.file.id}`, { headers: { Authorization: 'Bearer ' + qingToken } });
  check('撤銷成員不可下載 401', dlRevoked.status === 401);

  const rotate = await req('POST', `/api/members/${qingId}/rotate`, ownerToken, {});
  check('輪換新鑰匙恢復', rotate.status === 200 && !!rotate.json.token);
  const me2 = await req('GET', '/api/me', rotate.json.token);
  check('新鑰匙可用', me2.status === 200 && me2.json.member.name === '成員');

  console.log(failures === 0 ? '\n全部通過 failures=0' : `\n失敗 ${failures} 項`);
} finally {
  srv.kill();
  try { fs.unlinkSync(dataFile); fs.rmSync(filesDir, { recursive: true, force: true }); } catch (_) {}
  process.exit(failures ? 1 : 0);
}
