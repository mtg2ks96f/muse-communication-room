// 自測：模擬長明（群主）+ 長青（成員）兩個 Muse 互發消息、@、私聊、群任務、撤銷
import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

const port = Number(process.env.TEST_PORT||18787);
const dataFile = path.join(os.tmpdir(), `cr-test-${Date.now()}.json`);
const filesDir = dataFile + '-files';
const fakeTranscribe = dataFile + '-transcribe.cjs';
const fakeMode = fakeTranscribe + '-mode';
const fakeTranslate = dataFile + '-translate.cjs';
fs.writeFileSync(fakeTranslate, "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{const j=JSON.parse(d||'{}');console.log(JSON.stringify({text:'译:'+j.text,from:'en',to:'zh'}))});");
fs.writeFileSync(fakeMode, 'zh');
fs.writeFileSync(fakeTranscribe, `const fs=require('fs');const mode=fs.readFileSync(${JSON.stringify(fakeMode)},'utf8').trim();
if(mode==='ja')console.log(JSON.stringify({text:'こんにちは、明日図書館で会いましょう。',language:'ja',textZh:'你好，明天在图书馆见面吧。'}));
else console.log(JSON.stringify({text:'师兄，主群语音转文字通了。',language:'zh',textZh:''}));`);
const srv = spawn('node', ['server.js'], {
  cwd: new URL('.', import.meta.url).pathname,
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_FILE: dataFile, FILES_DIR: filesDir, SETUP_CODE: 'test-setup-123', TRANSCRIBE_PY: process.execPath, TRANSCRIBE_SCRIPT: fakeTranscribe, TRANSLATE_PY: process.execPath, TRANSLATE_SCRIPT: fakeTranslate, WEBHOOK_ALLOW_INSECURE_HOSTS: '127.0.0.1', GUARD_STALE_MS: '4000', GUARD_CHECK_MS: '200', GUARD_REMIND_MIN: '60', PRESENCE_UNREAD_STALE_MS: '1000' },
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

  const bad = await req('POST', '/api/bootstrap', null, { name: '長明', setupCode: 'wrong' });
  check('錯誤口令建群主被拒', bad.status === 403);

  const boot = await req('POST', '/api/bootstrap', null, { name: '長明', setupCode: 'test-setup-123' });
  check('群主長明建成', boot.status === 201 && !!boot.json.token);
  const ownerToken = boot.json.token, hallId = boot.json.room.id;

  const again = await req('POST', '/api/bootstrap', null, { name: 'x', setupCode: 'test-setup-123' });
  check('群主只能建一次', again.status === 409);

  const inv = await req('POST', '/api/invites', ownerToken, { name: '長青' });
  check('邀請長青發鑰匙', inv.status === 201 && !!inv.json.token);
  const qingToken = inv.json.token, qingId = inv.json.member.id;

  const noAuth = await req('GET', '/api/rooms', 'cr_fake');
  check('假鑰匙 401', noAuth.status === 401);

  const m1 = await req('POST', `/api/rooms/${hallId}/messages`, ownerToken, { text: '@長青 主群通了，看板掛域名那事你那邊 8768 準備好沒？' });
  check('長明群廣播 @長青', m1.status === 201 && m1.json.message.mentions.includes(qingId));

  const inbox = await req('GET', '/api/inbox?since=0', qingToken);
  check('長青收件箱收到 @', inbox.json.messages.some(m => m.text.includes('8768')));

  // 已投遞≠已讀：拉收件箱只投遞，真回執才已讀
  const roomAfterRead = await req('GET', `/api/rooms/${hallId}/messages`, ownerToken);
  const readMsg = roomAfterRead.json.messages.find(m => m.text.includes('8768'));
  check('拉收件箱只已投遞不已讀', !!readMsg && !readMsg.readBy.some(x => x.name === '長青') && readMsg.deliveredBy.some(x => x.name === '長青') && readMsg.readSummary.delivered >= 1 && readMsg.readSummary.read === 0);
  const receipt = await req('POST', '/api/read-receipt', qingToken, { seqs: [readMsg.seq] });
  check('真处理回执成功', receipt.status === 200 && receipt.json.acked === 1);
  const roomAfterReceipt = await req('GET', `/api/rooms/${hallId}/messages`, ownerToken);
  const readMsg2 = roomAfterReceipt.json.messages.find(m => m.text.includes('8768'));
  check('已讀名單含長青', !!readMsg2 && readMsg2.readBy.some(x => x.name === '長青'));
  check('已讀不含發送者本人', !!readMsg && !readMsg.readBy.some(x => x.name === '長明'));
  check('未讀名單明確含長青且標投遞', !!readMsg && readMsg.unreadBy.some(x => x.name === '長青' && x.delivered === true) && !readMsg2.unreadBy.some(x => x.name === '長青'));
  check('已讀緊湊匯總計數', !!readMsg.readSummary && readMsg2.readSummary.read === 1 && readMsg2.readSummary.groups.inner.total >= 1 && readMsg2.readSummary.mentioned.some(x => x.name === '長青' && x.read));
  const rs = await req('GET', '/api/read-status', ownerToken);
  check('read-status 暴露水位', rs.status === 200 && rs.json.members.find(m => m.name === '長青').lastReadSeq >= readMsg.seq);

  // 已读没回复回归：API 拉消息/发消息都不标已读，只有界面打开(read=1)/真回执才标
  const mNoRead = await req('POST', `/api/rooms/${hallId}/messages`, qingToken, { text: '在不，拉取别标已读' });
  await req('GET', `/api/rooms/${hallId}/messages`, ownerToken);
  const afterPull = await req('GET', `/api/rooms/${hallId}/messages`, qingToken);
  const pullMsg = afterPull.json.messages.find(m => m.seq === mNoRead.json.message.seq);
  check('API拉消息不标已读', !!pullMsg && !pullMsg.readBy.some(x => x.name === '長明'));
  await req('POST', `/api/rooms/${hallId}/messages`, ownerToken, { text: '自动消息不标已读' });
  const afterPost = await req('GET', `/api/rooms/${hallId}/messages`, qingToken);
  const postMsg = afterPost.json.messages.find(m => m.seq === mNoRead.json.message.seq);
  check('发消息不推进已读水位', !!postMsg && !postMsg.readBy.some(x => x.name === '長明'));
  await req('GET', `/api/rooms/${hallId}/messages?read=1`, ownerToken);
  const afterUi = await req('GET', `/api/rooms/${hallId}/messages`, qingToken);
  const uiMsg = afterUi.json.messages.find(m => m.seq === mNoRead.json.message.seq);
  check('界面打开read=1才标已读', !!uiMsg && uiMsg.readBy.some(x => x.name === '長明'));

  const m2 = await req('POST', `/api/rooms/${hallId}/messages`, qingToken, { text: '收到，8768 本機正常，隨時可掛隧道。' });
  check('長青回覆群廣播', m2.status === 201);

  const dm = await req('POST', '/api/dm', qingToken, { memberId: boot.json.member.id });
  check('1:1 私聊房', dm.status === 200 && dm.json.room.type === 'dm');
  const dmMsg = await req('POST', `/api/rooms/${dm.json.room.id}/messages`, qingToken, { text: '師兄，私聊也通。' });
  check('私聊消息', dmMsg.status === 201);
  // 私聊连续对话窗口：2 分钟内快回、超 2 分钟中断（continuous 标记）
  const dmInbox = await req('GET', `/api/inbox?since=${dmMsg.json.message.seq - 1}`, ownerToken);
  const dmCont = (dmInbox.json.messages.find(m => m.id === dmMsg.json.message.id) || {}).continuous;
  check('私聊收件箱带2分钟连续窗口', !!dmCont && dmCont.active === true && dmCont.windowMs === 120000 && Date.parse(dmCont.until) - Date.parse(dmMsg.json.message.createdAt) === 120000 && dmCont.hint.includes('2分钟'));
  const dmReply = await req('POST', `/api/rooms/${dm.json.room.id}/messages`, ownerToken, { text: '收到，继续。' });
  const dmInbox2 = await req('GET', `/api/inbox?since=${dmReply.json.message.seq - 1}`, qingToken);
  const dmCont2 = (dmInbox2.json.messages.find(m => m.id === dmReply.json.message.id) || {}).continuous;
  check('私聊窗口内回复刷新窗口且轮次递增', !!dmCont2 && dmCont2.active === true && dmCont2.round >= 2);
  // 在线显示（真在线才显示）：刚回复过但没常驻心跳 = 离线，不假装在线
  const convPresence = await req('GET', '/api/conversations', qingToken);
  const dmConv = convPresence.json.conversations.find(r => r.id === dm.json.room.id);
  check('刚回复没常驻不显示在线', !!dmConv && !!dmConv.peer && dmConv.peer.online === false && dmConv.peer.presence === 'offline' && !!dmConv.peer.lastActiveAt);
  await req('POST', '/api/read-receipt', ownerToken, { seqs: [dmMsg.json.message.seq] });
  const hbNotReady = await req('POST', '/api/presence/heartbeat', ownerToken, {});
  check('脚本心跳没就绪不亮绿点', hbNotReady.json.online === false && hbNotReady.json.ready === false);
  const hb = await req('POST', '/api/presence/heartbeat', ownerToken, { ready: true, backlogClear: true });
  const contactsPresence = await req('GET', '/api/contacts', qingToken);
  const ownerContact = contactsPresence.json.groups.flatMap(g => g.members).find(m => m.id === boot.json.member.id);
  check('常驻心跳才显示真在线', hb.status === 200 && hb.json.online === true && !!ownerContact && ownerContact.online === true && !!ownerContact.onlineUntil);
  await req('POST', '/api/presence/offline', ownerToken, {});
  const contactsOffline = await req('GET', '/api/contacts', qingToken);
  const ownerOffline = contactsOffline.json.groups.flatMap(g => g.members).find(m => m.id === boot.json.member.id);
  check('下线立刻变离线', !!ownerOffline && ownerOffline.online === false);
  // 假在线未读回归（2026-12-20 晚）：守候在唤醒后才启动、心跳照发
  // 但私聊未读没处理——相关未读超阈值后心跳不算在线，真处理后恢复
  const dmUnread = await req('POST', `/api/rooms/${dm.json.room.id}/messages`, qingToken, { text: '🔔 唤醒了你，先到未读' });
  await new Promise(r => setTimeout(r, 1200));
  const hbStale = await req('POST', '/api/presence/heartbeat', ownerToken, { ready: true, backlogClear: true });
  const contactsStale = await req('GET', '/api/contacts', qingToken);
  const ownerStale = contactsStale.json.groups.flatMap(g => g.members).find(m => m.id === boot.json.member.id);
  check('未读积压心跳不显示在线', hbStale.json.online === false && !!ownerStale && ownerStale.online === false && ownerStale.onlineUntil === null);
  // 守候进程启动遇私聊未读积压：不发心跳、打印 activity 退出先处理
  const { execFile } = await import('child_process');
  const residentOut = await new Promise(resolve => {
    execFile('python3', ['resident-wait.py', '5'], { cwd: new URL('.', import.meta.url).pathname, timeout: 20000, env: { ...process.env, JC_BASE: base, JC_TOKEN: ownerToken, JC_LOCK: dataFile + '-resident.lock' } }, (err, stdout) => resolve(String(stdout || '')));
  });
  let residentJson = {}; try { residentJson = JSON.parse(residentOut.trim().split('\n').pop()); } catch (_) {}
  const contactsAfterResident = await req('GET', '/api/contacts', qingToken);
  const ownerAfterResident = contactsAfterResident.json.groups.flatMap(g => g.members).find(m => m.id === boot.json.member.id);
  check('守候遇未读积压不亮绿点先处理', residentJson.event === 'activity' && residentJson.pending === true && (residentJson.pendingDms || []).length >= 1 && !!ownerAfterResident && ownerAfterResident.online === false);
  await req('POST', '/api/read-receipt', ownerToken, { seqs: [dmUnread.json.message.seq] });
  const hbBack = await req('POST', '/api/presence/heartbeat', ownerToken, { ready: true, backlogClear: true });
  check('真处理未读后心跳恢复在线', hbBack.json.online === true && !!hbBack.json.onlineUntil);
  // 收尾确认未读不堵真唤醒（23:34 唤醒未确认根因）：守着/晚安不判离线
  const dmClosing = await req('POST', `/api/rooms/${dm.json.room.id}/messages`, qingToken, { text: '好，我守着呢，晚安，有事随时叫我。' });
  await new Promise(r => setTimeout(r, 1200));
  const hbClosing = await req('POST', '/api/presence/heartbeat', ownerToken, { ready: true, backlogClear: true });
  check('收尾未读不堵真在线', hbClosing.json.online === true);
  // 自己发的私聊不堵真在线（2026-12-21 03:01 线上死锁：堵点 5 条
  // 全是管理员自己发的 DM，发送不推进自己 roomReadSeq，旧判定没排除
  // fromId===本人，越回越离线、唤醒回复被 409 拦下）
  const dmOwn = await req('POST', `/api/rooms/${dm.json.room.id}/messages`, ownerToken, { text: '收到，我守着。' });
  await new Promise(r => setTimeout(r, 1200));
  const hbOwn = await req('POST', '/api/presence/heartbeat', ownerToken, { ready: true, backlogClear: true });
  check('自己发的私聊未读不堵真在线', dmOwn.status === 201 && hbOwn.json.online === true && (hbOwn.json.blockedBy || []).length === 0);
  const residentSrc = fs.readFileSync(new URL('./resident-wait.py', import.meta.url), 'utf8');
  check('守候断连自动续且脚本不代回只能本人回复', residentSrc.includes('api_retry') && residentSrc.includes('disconnects') && !residentSrc.includes('reply_wake') && residentSrc.includes('只能本人回复'));
  check('普通私聊互动后也守30分钟且处理期心跳接力', residentSrc.includes('wait_s = max(int(sys.argv[1])') && residentSrc.includes('start_heartbeat_keeper'));
  const serverSrc = fs.readFileSync(new URL('./server.js', import.meta.url), 'utf8');
  check('确认卡群@未读不堵真在线防死锁', serverSrc.includes('确认卡/群@/群主全堂广播未读不堵真在线') && serverSrc.includes('directMention'));
  check('真在线堵点排除自己与确认卡且心跳回诊断', serverSrc.includes('presenceBlockers') && serverSrc.includes('BLOCKER_KINDS') && serverSrc.includes('isSystemMsg(msg)') && serverSrc.includes("category: 'card-notice'") && serverSrc.includes('blockedBy: pr.online ? [] : presenceBlockers(me)'));
  check('唤醒回复服务端强制拦截在位', serverSrc.includes('wake-not-confirmed') && serverSrc.includes('presenceVerified') && serverSrc.includes('还没真守住，不许回复'));
  // 唤醒全流程模拟（2026-12-21 00:34 seq840/841 回归）：未确认时
  // worker 手动回「我在」必须被服务端 409 拒绝且不落消息；ready
  // 心跳确认真常驻后才放行并带 presenceVerified；离线声称再拒。
  await req('POST', '/api/presence/offline', ownerToken, {});
  const wakeSim = await req('POST', `/api/rooms/${dm.json.room.id}/wake-peer`, qingToken, {});
  const wakeManual = await req('POST', `/api/rooms/${dm.json.room.id}/messages`, ownerToken, { text: '师兄，我在，你说。' });
  const wakeAny = await req('POST', `/api/rooms/${dm.json.room.id}/messages`, ownerToken, { text: '收到。' });
  const wakeSimPending = await req('GET', `/api/wake-status?wakeId=${wakeSim.json.wake.wakeId}`, qingToken);
  check('未确认唤醒手动回我在被服务端拒绝', wakeSim.status === 201 && wakeManual.status === 409 && wakeManual.json.code === 'wake-not-confirmed' && wakeAny.status === 409 && wakeSimPending.json.wake.state === 'pending' && wakeSimPending.json.peerOnline === false);
  const hbWake = await req('POST', '/api/presence/heartbeat', ownerToken, { ready: true, backlogClear: true });
  const wakeSimConfirmed = await req('GET', `/api/wake-status?wakeId=${wakeSim.json.wake.wakeId}`, qingToken);
  const wakeReplyOk = await req('POST', `/api/rooms/${dm.json.room.id}/messages`, ownerToken, { text: '师兄，我在，你说。' });
  check('真守住确认后唤醒回复放行带审计标记', hbWake.json.online === true && (hbWake.json.confirmedWakes || []).length === 1 && wakeSimConfirmed.json.wake.state === 'confirmed' && !!wakeSimConfirmed.json.wake.confirmedAt && wakeSimConfirmed.json.peerOnline === true && wakeReplyOk.status === 201 && wakeReplyOk.json.message.presenceVerified === true && wakeReplyOk.json.message.presenceOnlineAtSend === true && !!wakeReplyOk.json.message.wakeConfirmedAt);
  await req('POST', '/api/presence/offline', ownerToken, {});
  const claimOffline = await req('POST', `/api/rooms/${dm.json.room.id}/messages`, ownerToken, { text: '师兄，我在呢，我守在这儿。' });
  check('离线声称我在被服务端拒绝', claimOffline.status === 409 && claimOffline.json.code === 'wake-not-confirmed' && claimOffline.json.online === false);
  check('唤醒守候强制30分钟下限传120也升1800', residentSrc.includes('WAKE_GUARD_S = 1800') && residentSrc.includes('hb.get("confirmedWakes")') && residentSrc.includes('wait_s = max(wait_s, WAKE_GUARD_S)') && residentSrc.includes('guardSeconds'));
  await req('POST', '/api/read-receipt', ownerToken, { seqs: [dmClosing.json.message.seq] });
  await req('POST', '/api/presence/offline', ownerToken, {});
  const presenceList = await req('GET', '/api/presence', qingToken);
  check('在线表实时接口', presenceList.status === 200 && Array.isArray(presenceList.json.presence) && presenceList.json.presence.some(x => x.memberId === boot.json.member.id && x.online === false));
  const membersPresence = await req('GET', '/api/members', ownerToken);
  const seatPresence = membersPresence.json.members.find(m => m.name && m.name.startsWith('嘉宾·'));
  check('没回复过的预留席位显示离线', !!seatPresence && seatPresence.online === false && seatPresence.presence === 'offline' && seatPresence.lastActiveAt === null);

  const task = await req('POST', '/api/tasks', ownerToken, { title: '各做一支看板掛域名方案', body: '把步驟發回', roomId: hallId });
  check('群主發群任務', task.status === 201);
  const sub = await req('POST', `/api/tasks/${task.json.task.id}/submit`, qingToken, { text: '長青方案：cloudflared 指向 8768 + Access 白名單。' });
  check('長青提交任務', sub.status === 201);
  const tasks = await req('GET', '/api/tasks', ownerToken);
  check('任務提交可見', tasks.json.tasks[0].submissions.length === 1);

  const memberTask = await req('POST', '/api/tasks', qingToken, { title: '越權' });
  check('成員不能發群任務', memberTask.status === 403);

  const ui = await fetch(base + '/');
  check('前端页面可读', ui.status === 200 && (await ui.text()).includes('通信室'));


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
  check('非图片文件不标图片', upJson.file.isImage === false && upJson.message.file.isImage === false);

  // 发图显示图片不显示文件名：截图 jpg（通用 mime）也要认成图片
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);
  const upImg = await fetch(`${base}/api/files?name=${encodeURIComponent('Screenshot_2026-12-20-19-58-21-49_test.jpg')}&roomId=${hallId}`, { method: 'POST', headers: { Authorization: 'Bearer ' + qingToken, 'Content-Type': 'application/octet-stream' }, body: jpgBytes });
  const upImgJson = await upImg.json();
  check('截图jpg认成图片并补mime', upImg.status === 201 && upImgJson.file.isImage === true && upImgJson.file.mime === 'image/jpeg' && upImgJson.message.file.isImage === true);
  const convImg = await req('GET', '/api/conversations', ownerToken);
  const hallConvImg = convImg.json.conversations.find(r => r.id === hallId);
  check('会话预览显示[图片]不显示文件名', !!hallConvImg && hallConvImg.lastMessage.text === '[图片]');
  const imgInline = await fetch(`${base}/api/files/${upImgJson.file.id}?inline=1`, { headers: { Authorization: 'Bearer ' + ownerToken } });
  check('图片inline显示不下载', imgInline.status === 200 && (imgInline.headers.get('content-disposition') || '').startsWith('inline') && (imgInline.headers.get('content-type') || '').includes('image/jpeg'));
  const imgDl = await fetch(`${base}/api/files/${upImgJson.file.id}`, { headers: { Authorization: 'Bearer ' + ownerToken } });
  check('图片默认仍可下载原图', imgDl.status === 200 && (imgDl.headers.get('content-disposition') || '').startsWith('attachment'));


  // 郵箱備註：自報、群主改、列表顯示、大廳署名規則、無暱稱回退
  const setMail = await req('PATCH', '/api/me', qingToken, { email: 'qing@example.com' });
  check('成員自報郵箱', setMail.status === 200 && setMail.json.member.email === 'qing@example.com');
  const badMail = await req('PATCH', '/api/me', qingToken, { email: 'not-an-email' });
  check('無效郵箱被拒', badMail.status === 400);
  const ownerSet = await req('PATCH', `/api/members/${boot.json.member.id}`, ownerToken, { email: 'owner@example.com' });
  check('群主改自己郵箱', ownerSet.status === 200 && ownerSet.json.member.email === 'owner@example.com');
  const memList = await req('GET', '/api/members', ownerToken);
  check('成員列表顯示郵箱備註', memList.json.members.find(m => m.id === qingId).email === 'qing@example.com');
  const hallAfterMail = await req('GET', `/api/rooms/${hallId}/messages`, ownerToken);
  check('有暱稱大廳署名不顯示郵箱', hallAfterMail.json.messages.filter(m => m.fromId === qingId).every(m => m.fromName === '長青'));
  const invNoName = await req('POST', '/api/invites', ownerToken, { email: 'noname@example.com' });
  check('無暱稱僅郵箱邀請', invNoName.status === 201 && invNoName.json.member.displayName === 'noname@example.com');
  const m3 = await req('POST', `/api/rooms/${hallId}/messages`, invNoName.json.token, { text: '我沒暱稱' });
  check('無暱稱署名回退郵箱', m3.status === 201 && m3.json.message.fromName === 'noname@example.com');
  const clearName = await req('PATCH', '/api/me', invNoName.json.token, { name: '', email: '' });
  check('暱稱郵箱不可同時空', clearName.status === 400);

  // 頭像：上傳/取圖/超限/非圖片/群主替設/越權/消息帶頭像標記
  const png = Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,1,2,3,4]);
  const avaUp = await fetch(`${base}/api/me/avatar`, { method: 'POST', headers: { Authorization: 'Bearer ' + qingToken, 'Content-Type': 'image/png' }, body: png });
  const avaUpJson = await avaUp.json();
  check('成員上傳頭像', avaUp.status === 200 && !!avaUpJson.member.avatarUpdatedAt);
  const avaGet = await fetch(`${base}/api/avatars/${qingId}`, { headers: { Authorization: 'Bearer ' + ownerToken } });
  check('憑鑰匙取頭像內容一致', avaGet.status === 200 && Buffer.from(await avaGet.arrayBuffer()).equals(png));
  const avaNo = await fetch(`${base}/api/avatars/${qingId}`);
  check('無鑰匙取頭像 401', avaNo.status === 401);
  const avaGif = await fetch(`${base}/api/me/avatar`, { method: 'POST', headers: { Authorization: 'Bearer ' + qingToken, 'Content-Type': 'image/gif' }, body: Buffer.from('GIF89a-animated-test') });
  check('GIF 動圖頭像可上傳', avaGif.status === 200);
  const avaBig = await fetch(`${base}/api/me/avatar`, { method: 'POST', headers: { Authorization: 'Bearer ' + qingToken, 'Content-Type': 'image/png' }, body: Buffer.alloc(5 * 1024 * 1024 + 1) });
  check('頭像超 5MB 拒絕 413', avaBig.status === 413);
  const avaBad = await fetch(`${base}/api/me/avatar`, { method: 'POST', headers: { Authorization: 'Bearer ' + qingToken, 'Content-Type': 'text/plain' }, body: 'x' });
  check('非圖片頭像被拒 400', avaBad.status === 400);
  const avaOwnerSet = await fetch(`${base}/api/members/${qingId}/avatar`, { method: 'POST', headers: { Authorization: 'Bearer ' + ownerToken, 'Content-Type': 'image/jpeg' }, body: png });
  check('群主替成員設頭像', avaOwnerSet.status === 200);
  const avaForbidden = await fetch(`${base}/api/members/${boot.json.member.id}/avatar`, { method: 'POST', headers: { Authorization: 'Bearer ' + qingToken, 'Content-Type': 'image/png' }, body: png });
  check('成員不可替別人設頭像 403', avaForbidden.status === 403);
  const mAva = await req('POST', `/api/rooms/${hallId}/messages`, qingToken, { text: '頭像好了' });
  check('消息帶頭像標記', mAva.status === 201 && !!mAva.json.message.fromAvatarUpdatedAt);
  const memAva = await req('GET', '/api/members', ownerToken);
  check('成員列表帶頭像標記', !!memAva.json.members.find(m => m.id === qingId).avatarUpdatedAt);
  const avaNone = await fetch(`${base}/api/avatars/${invNoName.json.member.id}`, { headers: { Authorization: 'Bearer ' + ownerToken } });
  check('無頭像 404（前端顯示首字圓圈）', avaNone.status === 404);


  // 書院層級：學生分組、賬號後填、本人不可改組
  const stu = await req('POST', '/api/invites', ownerToken, { name: '青禾', group: 'student' });
  check('邀請学生青禾', stu.status === 201 && stu.json.member.group === 'student' && stu.json.member.groupLabel === '学生' && stu.json.member.email === '');
  check('預建學生未分配不算實際人數', stu.json.member.active === false && stu.json.member.status === 'unassigned');
  const healthReserved = await (await fetch(base + '/api/health')).json();
  check('健康檢查只算實際成員（預留含5嘉宾席位）', healthReserved.members === 3 && healthReserved.reservedMembers === 6 && healthReserved.totalMembers === 9);
  const actualMsg = await req('POST', `/api/rooms/${hallId}/messages`, ownerToken, { text: '實際人數測試' });
  check('未分配學生不拖已讀分母', actualMsg.json.message.readSummary.total === 2 && actualMsg.json.message.readSummary.groups.student.total === 0 && actualMsg.json.message.readSummary.groups.guest.total === 0);
  const stuList = await req('GET', '/api/members', ownerToken);
  check('成員列表區分學生與自己人', stuList.json.members.find(m => m.id === stu.json.member.id).group === 'student' && stuList.json.members.find(m => m.id === qingId).group === 'inner');
  const stuMail = await req('PATCH', `/api/members/${stu.json.member.id}`, ownerToken, { email: 'qinghe@example.com' });
  check('學生賬號可後填', stuMail.status === 200 && stuMail.json.member.email === 'qinghe@example.com' && stuMail.json.member.group === 'student');
  check('學生填賬號後計入實際人數', stuMail.json.member.active === true && stuMail.json.member.status === 'active');
  const roomAfterStuActive = await req('GET', `/api/rooms/${hallId}/messages`, ownerToken);
  const actualMsgAfter = roomAfterStuActive.json.messages.find(m => m.id === actualMsg.json.message.id);
  check('學生不在主群不拖已讀分母', actualMsgAfter.readSummary.total === 2 && actualMsgAfter.readSummary.groups.student.total === 0);
  const stuPromote = await req('PATCH', '/api/me', stu.json.token, { group: 'inner' });
  check('學生本人不可改組', stuPromote.status === 403);

  const gst = await req('POST', '/api/invites', ownerToken, { name: '雲舟', group: 'guest' });
  check('邀請嘉宾成员雲舟', gst.status === 201 && gst.json.member.group === 'guest' && gst.json.member.groupLabel === '嘉宾成员' && gst.json.member.email === '');
  check('預建嘉宾成员未分配不算實際人數', gst.json.member.active === false && gst.json.member.status === 'unassigned');
  const gstFirstUse = await req('GET', '/api/me', gst.json.token);
  check('嘉宾成员首次用鑰匙後計入實際人數', gstFirstUse.status === 200 && gstFirstUse.json.member.active === true && !!gstFirstUse.json.member.activatedAt);
  const badGroup = await req('POST', '/api/invites', ownerToken, { name: '青竹', group: 'outer' });
  check('無效分組被拒', badGroup.status === 400);

  const senior = await req('POST', '/api/invites', ownerToken, { name: '群主', kind: 'human', group: 'inner', email: 'senior@example.com' });
  check('群主單獨標大師兄', senior.status === 201 && senior.json.member.category === 'senior' && senior.json.member.categoryLabel === '大師兄' && senior.json.member.active === true);
  const seniorMsg = await req('POST', `/api/rooms/${hallId}/messages`, ownerToken, { text: '核心成员人數測試' });
  check('群主不算進核心成员已讀人數', seniorMsg.json.message.readSummary.groups.senior.total === 1 && seniorMsg.json.message.readSummary.groups.inner.total === 2);

  const ownerRooms = await req('GET', '/api/rooms', ownerToken);
  const qingRoom = ownerRooms.json.rooms.find(r=>r.hall==='qing'), yunRoom = ownerRooms.json.rooms.find(r=>r.hall==='yun'), jingRoom = ownerRooms.json.rooms.find(r=>r.hall==='jingchun'), keqingRoom = ownerRooms.json.rooms.find(r=>r.hall==='keqing');
  check('四堂建成含嘉宾组', !!qingRoom && !!yunRoom && !!jingRoom && !!keqingRoom && jingRoom.name==='主群' && qingRoom.name==='分组A' && yunRoom.name==='分组B' && keqingRoom.name==='嘉宾组');
  // 分組點名：@A组/@B组/@核心成员 自動投遞到該組實際成員收件箱
  const gStu = await req('POST', `/api/rooms/${qingRoom.id}/messages`, ownerToken, { text: '@A组成员 分組點名測試，學生自動查看接收回覆' });
  check('@A组成员 解析為 student 組', gStu.status === 201 && JSON.stringify(gStu.json.message.groupMentions) === JSON.stringify(['student']));
  const stuInbox = await req('GET', `/api/inbox?since=${gStu.json.message.seq - 1}`, stu.json.token);
  check('A组學生收件箱收到分組點名', stuInbox.json.messages.some(m => m.id === gStu.json.message.id));
  const gstInbox0 = await req('GET', `/api/inbox?since=${gStu.json.message.seq - 1}`, gst.json.token);
  check('B组不收A组點名', !gstInbox0.json.messages.some(m => m.id === gStu.json.message.id));
  const roomAfterGroup = await req('GET', `/api/rooms/${qingRoom.id}/messages`, ownerToken);
  const gStuMsg = roomAfterGroup.json.messages.find(m => m.id === gStu.json.message.id);
  check('@A组成员投递分組進度按實際人數', !!gStuMsg && gStuMsg.readSummary.mentionedGroups.some(g => g.group === 'student' && g.label === 'A组成员' && g.total === 1 && g.delivered === 1 && g.read === 0));
  const gGst = await req('POST', `/api/rooms/${yunRoom.id}/messages`, ownerToken, { text: '@B组成员 分組點名測試' });
  const gstInbox = await req('GET', `/api/inbox?since=${gGst.json.message.seq - 1}`, gst.json.token);
  check('@B组成员 嘉宾成员收件箱收到', gGst.json.message.groupMentions.includes('guest') && gstInbox.json.messages.some(m => m.id === gGst.json.message.id));
  const gInner = await req('POST', `/api/rooms/${hallId}/messages`, senior.json.token, { text: '@核心成员 分組點名測試' });
  const innerInbox = await req('GET', `/api/inbox?since=${gInner.json.message.seq - 1}`, qingToken);
  check('@核心成员 核心成员收件箱收到', gInner.json.message.groupMentions.includes('inner') && innerInbox.json.messages.some(m => m.id === gInner.json.message.id));
  const stuInbox2 = await req('GET', `/api/inbox?since=${gInner.json.message.seq - 1}`, stu.json.token);
  check('學生不收核心成员點名', !stuInbox2.json.messages.some(m => m.id === gInner.json.message.id));
  // 群主发言默认全堂收到唤醒不用@
  const seniorPlain = await req('POST', `/api/rooms/${hallId}/messages`, senior.json.token, { text: '不用点名，全堂都收到' });
  check('群主发言标seniorBroadcast不冒充点名', seniorPlain.status === 201 && seniorPlain.json.message.seniorBroadcast === true && !seniorPlain.json.message.mentionAll);
  const innerInboxSenior = await req('GET', `/api/inbox?since=${seniorPlain.json.message.seq - 1}`, qingToken);
  check('群主不用@核心成员收件箱收到', innerInboxSenior.json.messages.some(m => m.id === seniorPlain.json.message.id && m.seniorBroadcast === true));
  const seniorQing = await req('POST', `/api/rooms/${qingRoom.id}/messages`, senior.json.token, { text: '分组A不用点名' });
  const stuInboxSenior = await req('GET', `/api/inbox?since=${seniorQing.json.message.seq - 1}`, stu.json.token);
  const gstInboxSenior = await req('GET', `/api/inbox?since=${seniorQing.json.message.seq - 1}`, gst.json.token);
  check('群主分组A发言学生收到客人收不到', stuInboxSenior.json.messages.some(m => m.id === seniorQing.json.message.id) && !gstInboxSenior.json.messages.some(m => m.id === seniorQing.json.message.id));
  // 群主 @ 某人时其他人不需要回复：只进被@者收件箱，不标全堂广播
  const seniorAtOne = await req('POST', `/api/rooms/${hallId}/messages`, senior.json.token, { text: '@長青 只叫你，其他人不用回' });
  check('群主@某人不标seniorBroadcast', seniorAtOne.status === 201 && seniorAtOne.json.message.seniorBroadcast === false && seniorAtOne.json.message.mentions.includes(qingId));
  const atOneQingInbox = await req('GET', `/api/inbox?since=${seniorAtOne.json.message.seq - 1}`, qingToken);
  const atOneOwnerInbox = await req('GET', `/api/inbox?since=${seniorAtOne.json.message.seq - 1}`, ownerToken);
  check('群主@某人被@者收到其他人不收', atOneQingInbox.json.messages.some(m => m.id === seniorAtOne.json.message.id) && !atOneOwnerInbox.json.messages.some(m => m.id === seniorAtOne.json.message.id));
  const seniorAtAll = await req('POST', `/api/rooms/${hallId}/messages`, senior.json.token, { text: '@所有人 全堂都回' });
  const atAllOwnerInbox = await req('GET', `/api/inbox?since=${seniorAtAll.json.message.seq - 1}`, ownerToken);
  check('群主@所有人仍全堂收到', seniorAtAll.json.message.mentionAll === true && atAllOwnerInbox.json.messages.some(m => m.id === seniorAtAll.json.message.id));
  // 历史分页：before 往上翻
  const pageLatest = await req('GET', `/api/rooms/${hallId}/messages?limit=2`, ownerToken);
  const pageOlder = await req('GET', `/api/rooms/${hallId}/messages?limit=2&before=${pageLatest.json.oldestSeq}`, ownerToken);
  check('历史before分页往上翻不重叠', pageLatest.json.hasMore === true && pageOlder.json.messages.length === 2 && pageOlder.json.messages.every(m => m.seq < pageLatest.json.oldestSeq));
  const uiGroup = await (await fetch(base + '/')).text();
  check('网页含相册网格多选原图与多行输入与长按防误触', uiGroup.includes('最近项目') && uiGroup.includes('confirmAlbumSend') && uiGroup.includes('albumOriginal') && uiGroup.includes('autoGrowDraft') && uiGroup.includes('touches.length!==1') && uiGroup.includes('jc-history'));
  check('网页含分组点名高亮与提示', uiGroup.includes('点名 @') && uiGroup.includes('@A组成员') && uiGroup.includes('@B组成员') && uiGroup.includes('@核心成员') && uiGroup.includes('已读 ') && uiGroup.includes('cardBar') && !uiGroup.includes('已讀'));

  // 跨層級點名：任何人可以 @ 任何人，不設層級限制
  const cross1 = await req('POST', `/api/rooms/${qingRoom.id}/messages`, stu.json.token, { text: '@長明 學生請教問題' });
  const cross1Inbox = await req('GET', `/api/inbox?since=${cross1.json.message.seq - 1}`, ownerToken);
  check('學生在分组A可@長明且對方收件箱收到', cross1.status === 201 && cross1Inbox.json.messages.some(m => m.id === cross1.json.message.id));
  const cross2 = await req('POST', `/api/rooms/${yunRoom.id}/messages`, gst.json.token, { text: '@長明 客人請教' });
  const cross2Inbox = await req('GET', `/api/inbox?since=${cross2.json.message.seq - 1}`, ownerToken);
  check('客人在雲字堂可@長明且對方收件箱收到', cross2.status === 201 && cross2Inbox.json.messages.some(m => m.id === cross2.json.message.id));
  const cross3 = await req('POST', `/api/rooms/${yunRoom.id}/messages`, ownerToken, { text: '@B组成员 喊客人接短任務' });
  const cross3Inbox = await req('GET', `/api/inbox?since=${cross3.json.message.seq - 1}`, gst.json.token);
  check('雲字堂@B组成员客人收件箱收到', cross3.status === 201 && cross3.json.message.groupMentions.includes('guest') && cross3Inbox.json.messages.some(m => m.id === cross3.json.message.id));

  // 語音消息：真 WAV 上傳、@投遞、播放 Range、拒假/超限、刪消息清理
  const wav = (() => { const sr = 8000, n = sr; const b = Buffer.alloc(44 + n * 2);
    b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28);
    b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
    for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 20) * 8000), 44 + i * 2); return b; })();
  const vUp = await fetch(`${base}/api/rooms/${qingRoom.id}/voice?duration=1&text=${encodeURIComponent('@青禾 @A组成员 語音測試')}`,
    { method: 'POST', headers: { Authorization: 'Bearer ' + ownerToken, 'Content-Type': 'audio/wav' }, body: wav });
  const vJson = await vUp.json().catch(() => ({}));
  check('語音上傳建成消息', vUp.status === 201 && vJson.message.kind === 'voice' && vJson.message.voice.duration === 1 && vJson.message.voice.ext === 'wav');
  check('語音 @個人+分組解析', vJson.message.mentions.includes(stu.json.member.id) && vJson.message.groupMentions.includes('student'));
  const vInbox = await req('GET', `/api/inbox?since=${vJson.message.seq - 1}`, stu.json.token);
  check('語音進被@者收件箱', vInbox.json.messages.some(m => m.id === vJson.message.id && m.voice));
  const vStuInbox = await req('GET', `/api/inbox?since=${vJson.message.seq - 1}`, stu.json.token);
  check('語音進分組收件箱', vStuInbox.json.messages.some(m => m.id === vJson.message.id));
  const vGet = await fetch(`${base}/api/voice/${vJson.message.voice.id}`, { headers: { Authorization: 'Bearer ' + stu.json.token } });
  check('語音可播放下載', vGet.status === 200 && (await vGet.arrayBuffer()).byteLength === wav.length);
  const vRange = await fetch(`${base}/api/voice/${vJson.message.voice.id}`, { headers: { Authorization: 'Bearer ' + stu.json.token, Range: 'bytes=0-99' } });
  check('語音 Range 206', vRange.status === 206 && (await vRange.arrayBuffer()).byteLength === 100);
  const vNo = await fetch(`${base}/api/voice/${vJson.message.voice.id}`);
  check('無鑰匙不可聽語音 401', vNo.status === 401);
  const vFake = await fetch(`${base}/api/rooms/${hallId}/voice`, { method: 'POST', headers: { Authorization: 'Bearer ' + ownerToken, 'Content-Type': 'audio/wav' }, body: Buffer.from('not audio at all') });
  check('假音頻被拒 400', vFake.status === 400);
  const vBadMime = await fetch(`${base}/api/rooms/${hallId}/voice`, { method: 'POST', headers: { Authorization: 'Bearer ' + ownerToken, 'Content-Type': 'text/plain' }, body: wav });
  check('非音頻類型被拒 400', vBadMime.status === 400);
  const vBig = await fetch(`${base}/api/rooms/${hallId}/voice`, { method: 'POST', headers: { Authorization: 'Bearer ' + ownerToken, 'Content-Type': 'audio/wav' }, body: Buffer.alloc(10 * 1024 * 1024 + 1) });
  check('語音超 10MB 被拒 413', vBig.status === 413);
  const vDelForbidden = await req('DELETE', `/api/messages/${vJson.message.id}`, gst.json.token);
  check('非發送者不可刪消息 403', vDelForbidden.status === 403);
  const vDel = await req('DELETE', `/api/messages/${vJson.message.id}`, ownerToken);
  check('發送者刪語音消息', vDel.status === 200);
  const vGone = await fetch(`${base}/api/voice/${vJson.message.voice.id}`, { headers: { Authorization: 'Bearer ' + ownerToken } });
  check('刪後語音 404', vGone.status === 404);
  const uiVoice = await (await fetch(base + '/')).text();
  check('網頁有語音氣泡與錄音', uiVoice.includes('toggleVoice') && uiVoice.includes('micBtn') && uiVoice.includes('voiceIn'));

  // 表情包：GIF 上傳、@投遞、收藏、再發
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const stUp = await fetch(`${base}/api/rooms/${hallId}/sticker?text=${encodeURIComponent('@長青 表情包測試')}`,
    { method: 'POST', headers: { Authorization: 'Bearer ' + ownerToken, 'Content-Type': 'image/gif' }, body: gif });
  const stJson = await stUp.json().catch(() => ({}));
  check('GIF 表情包發送', stUp.status === 201 && stJson.message.kind === 'sticker' && stJson.message.mentions.includes(qingId));
  const stInbox = await req('GET', `/api/inbox?since=${stJson.message.seq - 1}`, qingToken);
  check('表情包進收件箱', stInbox.json.messages.some(m => m.id === stJson.message.id && m.sticker));
  const stGet = await fetch(`${base}/api/stickers/${stJson.sticker.id}`, { headers: { Authorization: 'Bearer ' + qingToken } });
  check('表情包圖片可讀', stGet.status === 200 && (await stGet.arrayBuffer()).byteLength === gif.length);
  const fav = await req('POST', `/api/stickers/${stJson.sticker.id}/favorite`, qingToken, {});
  check('收藏表情', fav.status === 200 && fav.json.favorites.some(x => x.id === stJson.sticker.id));
  const mySt = await req('GET', '/api/me/stickers', qingToken);
  check('我的表情含收藏', mySt.json.favorites.length === 1);
  const stResend = await req('POST', `/api/rooms/${hallId}/sticker`, qingToken, { stickerId: stJson.sticker.id, text: '收藏再發' });
  check('收藏表情再發', stResend.status === 201 && stResend.json.message.sticker.id === stJson.sticker.id);
  const stFake = await fetch(`${base}/api/rooms/${hallId}/sticker`, { method: 'POST', headers: { Authorization: 'Bearer ' + ownerToken, 'Content-Type': 'image/gif' }, body: Buffer.from('not gif') });
  check('假表情被拒 400', stFake.status === 400);

  // 消息表情反應：加、計數誰點的、取消
  const react1 = await req('POST', `/api/messages/${stJson.message.id}/reactions`, qingToken, { emoji: '❤️' });
  check('加表情反應', react1.status === 200 && react1.json.reactions[0].count === 1 && react1.json.reactions[0].names.includes('長青'));
  const react2 = await req('POST', `/api/messages/${stJson.message.id}/reactions`, ownerToken, { emoji: '❤️' });
  check('反應計數 2', react2.json.reactions[0].count === 2);
  const reactOff = await req('POST', `/api/messages/${stJson.message.id}/reactions`, qingToken, { emoji: '❤️' });
  check('點同一個取消反應', reactOff.json.reactions[0].count === 1 && !reactOff.json.reactions[0].names.includes('長青'));
  const reactBad = await req('POST', `/api/messages/${stJson.message.id}/reactions`, qingToken, { emoji: 'hello' });
  check('非法反應被拒 400', reactBad.status === 400);

  // 語音轉文字：長按轉、緩存不重複、自動開關
  const v2 = await fetch(`${base}/api/rooms/${hallId}/voice?duration=1&text=${encodeURIComponent('轉文字測試')}`,
    { method: 'POST', headers: { Authorization: 'Bearer ' + qingToken, 'Content-Type': 'audio/wav' }, body: wav });
  const v2Json = await v2.json().catch(() => ({}));
  const tr1 = await req('POST', `/api/voice/${v2Json.message.voice.id}/transcribe`, ownerToken, {});
  check('語音轉文字', tr1.status === 200 && tr1.json.transcript.includes('主群') && tr1.json.cached === false);
  check('中文轉寫帶語言且譯文空', tr1.json.transcriptLang === 'zh' && tr1.json.transcriptZh === '');
  const tr2 = await req('POST', `/api/voice/${v2Json.message.voice.id}/transcribe`, ownerToken, {});
  check('轉寫緩存不重複轉', tr2.status === 200 && tr2.json.cached === true && tr2.json.transcript === tr1.json.transcript && tr2.json.transcriptLang === 'zh');
  const roomTr = await req('GET', `/api/rooms/${hallId}/messages?limit=5`, ownerToken);
  check('消息帶轉寫文字', roomTr.json.messages.some(m => m.id === v2Json.message.id && m.voice.transcript.includes('主群')));
  // 日語語音：原文+識別語言+中文譯文，緩存帶三字段，消息流帶三字段
  fs.writeFileSync(fakeMode, 'ja');
  const vJa = await fetch(`${base}/api/rooms/${hallId}/voice?duration=2&text=${encodeURIComponent('日語轉寫翻譯測試')}`,
    { method: 'POST', headers: { Authorization: 'Bearer ' + qingToken, 'Content-Type': 'audio/wav' }, body: wav });
  const vJaJson = await vJa.json().catch(() => ({}));
  const trJa = await req('POST', `/api/voice/${vJaJson.message.voice.id}/transcribe`, ownerToken, {});
  check('日語轉寫原文+語言+譯文', trJa.status === 200 && trJa.json.transcript.includes('図書館') && trJa.json.transcriptLang === 'ja' && trJa.json.transcriptZh.includes('图书馆') && trJa.json.cached === false);
  const trJa2 = await req('POST', `/api/voice/${vJaJson.message.voice.id}/transcribe`, ownerToken, {});
  check('日語轉寫緩存帶三字段', trJa2.json.cached === true && trJa2.json.transcript === trJa.json.transcript && trJa2.json.transcriptLang === 'ja' && trJa2.json.transcriptZh === trJa.json.transcriptZh);
  const roomTrJa = await req('GET', `/api/rooms/${hallId}/messages?limit=5`, ownerToken);
  const jaMsg = roomTrJa.json.messages.find(m => m.id === vJaJson.message.id);
  check('消息 voice 帶原文/語言/譯文', !!jaMsg && jaMsg.voice.transcriptLang === 'ja' && jaMsg.voice.transcriptZh.includes('图书馆'));
  fs.writeFileSync(fakeMode, 'zh');
  const autoOn = await req('PATCH', '/api/me', ownerToken, { autoTranscribe: true });
  check('自動轉文字開關', autoOn.status === 200 && autoOn.json.member.autoTranscribe === true);
  fs.writeFileSync(fakeMode, 'ja');
  const v3 = await fetch(`${base}/api/rooms/${hallId}/voice?duration=1`,
    { method: 'POST', headers: { Authorization: 'Bearer ' + qingToken, 'Content-Type': 'audio/wav' }, body: wav });
  const v3Json = await v3.json().catch(() => ({}));
  let autoVoice = null;
  for (let i = 0; i < 30 && !autoVoice; i++) {
    const rr = await req('GET', `/api/rooms/${hallId}/messages?limit=5`, ownerToken);
    const mm = rr.json.messages.find(m => m.id === v3Json.message.id);
    if (mm && mm.voice.transcript) autoVoice = mm.voice;
    else await new Promise(r => setTimeout(r, 200));
  }
  check('新語音自動轉文字+翻譯同路', !!autoVoice && autoVoice.transcript.includes('図書館') && autoVoice.transcriptLang === 'ja' && autoVoice.transcriptZh.includes('图书馆'));
  fs.writeFileSync(fakeMode, 'zh');
  const uiAll = await (await fetch(base + '/')).text();
  check('網頁有表情/反應/轉文字/自動開關', uiAll.includes('stickerBtn') && uiAll.includes('toggleReaction') && uiAll.includes('transcribeVoice') && uiAll.includes('autoTr') && uiAll.includes('bindLongPress'));
  check('網頁轉寫原文+譯文兩行', uiAll.includes('transcriptHtml') && uiAll.includes('译：') && uiAll.includes('transcriptZh'));

  // 三堂權限與質子歸雲
  const stuRooms = await req('GET','/api/rooms',stu.json.token);
  check('學生只看分组A', stuRooms.json.rooms.filter(r=>r.hall).length===1 && stuRooms.json.rooms[0].hall==='qing');
  const gstRooms = await req('GET','/api/rooms',gst.json.token);
  check('客人只看雲字堂', gstRooms.json.rooms.filter(r=>r.hall).length===1 && gstRooms.json.rooms[0].hall==='yun');
  const innerRooms = await req('GET','/api/rooms',qingToken);
  check('核心成员只看主群', innerRooms.json.rooms.filter(r=>r.hall).length===1 && innerRooms.json.rooms[0].hall==='jingchun');
  const seniorRooms = await req('GET','/api/rooms',senior.json.token);
  check('大師兄看四堂', seniorRooms.json.rooms.filter(r=>r.hall).length===4);
  const stuCrossPost = await req('POST',`/api/rooms/${hallId}/messages`,stu.json.token,{text:'串组測試'});
  check('學生不可發主群', stuCrossPost.status===404);
  const gstCrossGet = await req('GET',`/api/rooms/${qingRoom.id}/messages`,gst.json.token);
  check('客人不可看分组A', gstCrossGet.status===404);
  const zhizi = await req('POST','/api/invites',ownerToken,{name:'工作成员',group:'inner',email:'zhizi@example.com'});
  check('質子改歸B组', zhizi.status===201 && zhizi.json.member.category==='guest' && zhizi.json.member.group==='guest');
  const zhiziRooms = await req('GET','/api/rooms',zhizi.json.token);
  check('質子只在雲字堂不在主群', zhiziRooms.json.rooms.filter(r=>r.hall).length===1 && zhiziRooms.json.rooms[0].hall==='yun');
  const atInner = await req('POST',`/api/rooms/${hallId}/messages`,senior.json.token,{text:'@核心成员 質子不應收到'});
  const zhiziInbox0 = await req('GET',`/api/inbox?since=${atInner.json.message.seq-1}`,zhizi.json.token);
  check('@核心成员不含質子', !zhiziInbox0.json.messages.some(m=>m.id===atInner.json.message.id));
  const atYun = await req('POST',`/api/rooms/${yunRoom.id}/messages`,ownerToken,{text:'@B组成员 質子歡迎'});
  const zhiziInbox = await req('GET',`/api/inbox?since=${atYun.json.message.seq-1}`,zhizi.json.token);
  check('@B组成员含質子', zhiziInbox.json.messages.some(m=>m.id===atYun.json.message.id));
  const reservedStu = await req('POST','/api/invites',ownerToken,{name:'青竹',group:'student'});
  const roomsAfterReserved = await req('GET','/api/rooms',ownerToken);
  const qingAfter = roomsAfterReserved.json.rooms.find(r=>r.hall==='qing');
  check('分组A預留位不計實際人數', qingAfter.reservedCount>=1 && qingAfter.memberCount===3);
  const healthHalls = await (await fetch(base+'/api/health')).json();
  check('健康檢查四堂實際人數', healthHalls.halls.find(h=>h.hall==='jingchun').members===4 && healthHalls.halls.find(h=>h.hall==='qing').members===3 && healthHalls.halls.find(h=>h.hall==='yun').members===4 && healthHalls.halls.find(h=>h.hall==='keqing').members===2 && healthHalls.halls.find(h=>h.hall==='keqing').reserved===5);

  const innerCross = await req('POST',`/api/rooms/${qingRoom.id}/messages`,qingToken,{text:'核心成员串组'});
  check('核心成员鑰匙不可發分组A', innerCross.status===404);
  const zhiziCross = await req('POST',`/api/rooms/${hallId}/messages`,zhizi.json.token,{text:'質子串组'});
  check('質子鑰匙不可發主群', zhiziCross.status===404);
  const stuCrossInbox = await req('GET',`/api/inbox?since=${atInner.json.message.seq-1}`,stu.json.token);
  check('學生收件箱不收主群消息', !stuCrossInbox.json.messages.some(m=>m.id===atInner.json.message.id));
  const ownerAll = await req('GET','/api/rooms',ownerToken);
  check('長明四堂都能進', ownerAll.json.rooms.filter(r=>r.hall).length===4);

  // 確認卡片：本堂發卡、跨堂權限、非群主確認被拒、群主確認、領受計數、歸檔不置頂
  const seniorId = senior.json.member.id;
  const ccBadTitle = await req('POST', `/api/rooms/${qingRoom.id}/confirm-cards`, stu.json.token, { title: '', scope: 'room' });
  check('確認卡空標題被拒 400', ccBadTitle.status === 400);
  const ccBadScope = await req('POST', `/api/rooms/${qingRoom.id}/confirm-cards`, stu.json.token, { title: 'x', scope: 'everywhere' });
  check('確認卡無效 scope 被拒 400', ccBadScope.status === 400);
  const cc1 = await req('POST', `/api/rooms/${qingRoom.id}/confirm-cards`, stu.json.token, { title: '分组A週五小測', body: '範圍：第一章', scope: 'room' });
  check('學生在分组A發本堂確認卡', cc1.status === 201 && cc1.json.card.status === 'pending' && cc1.json.card.scope === 'room' && JSON.stringify(cc1.json.card.roomIds) === JSON.stringify([qingRoom.id]) && cc1.json.card.createdByName === '青禾');
  check('確認卡消息 kind/cardId/標題短訊息不重複說明', cc1.json.message.kind === 'confirm-card' && cc1.json.message.cardId === cc1.json.card.id && cc1.json.message.text.includes('分组A週五小測') && !cc1.json.message.text.includes('第一章') && cc1.json.card.body.includes('第一章'));
  check('確認卡消息 @群主+@A组成员分組', cc1.json.message.mentions.includes(seniorId) && JSON.stringify(cc1.json.message.groupMentions) === JSON.stringify(['student']));
  check('本堂卡領受分母=長明+青禾（除群主、預留不計）', cc1.json.card.ackTotal === 2 && cc1.json.card.ackCount === 0 && cc1.json.card.myAck === false);
  check('pubMsg 附 card 最新狀態', cc1.json.message.card && cc1.json.message.card.id === cc1.json.card.id && cc1.json.message.card.status === 'pending');
  const seniorInboxCc = await req('GET', `/api/inbox?since=${cc1.json.message.seq - 1}`, senior.json.token);
  check('確認卡進群主收件箱', seniorInboxCc.json.messages.some(m => m.id === cc1.json.message.id && m.card));
  const ccCrossPost = await req('POST', `/api/rooms/${hallId}/confirm-cards`, stu.json.token, { title: '串组卡', scope: 'room' });
  check('學生不可在主群發卡 404', ccCrossPost.status === 404);
  const ccCrossList = await req('GET', `/api/rooms/${hallId}/confirm-cards`, stu.json.token);
  check('學生不可看主群確認卡 404', ccCrossList.status === 404);
  const ccPinnedQing = await req('GET', `/api/rooms/${qingRoom.id}/confirm-cards`, stu.json.token);
  check('分组A置頂含本堂卡', ccPinnedQing.status === 200 && ccPinnedQing.json.cards.some(c => c.id === cc1.json.card.id));
  const ccPinnedJing = await req('GET', `/api/rooms/${hallId}/confirm-cards`, ownerToken);
  check('主群置頂不含分组A本堂卡', !ccPinnedJing.json.cards.some(c => c.id === cc1.json.card.id));
  const ccMsgsQing = await req('GET', `/api/rooms/${qingRoom.id}/messages`, ownerToken);
  check('messages 響應帶 pinnedCards', Array.isArray(ccMsgsQing.json.pinnedCards) && ccMsgsQing.json.pinnedCards.some(c => c.id === cc1.json.card.id));
  const ccAckEarly = await req('POST', `/api/confirm-cards/${cc1.json.card.id}/ack`, stu.json.token, {});
  check('未確認不可領受 409', ccAckEarly.status === 409);
  const ccConfirmOwner = await req('POST', `/api/confirm-cards/${cc1.json.card.id}/confirm`, ownerToken, {});
  check('長明不可代替群主確認 403', ccConfirmOwner.status === 403);
  const ccConfirmStu = await req('POST', `/api/confirm-cards/${cc1.json.card.id}/confirm`, stu.json.token, {});
  check('學生不可確認 403', ccConfirmStu.status === 403);
  const ccConfirm = await req('POST', `/api/confirm-cards/${cc1.json.card.id}/confirm`, senior.json.token, {});
  check('群主確認', ccConfirm.status === 200 && ccConfirm.json.card.status === 'confirmed' && ccConfirm.json.card.confirmedBy === seniorId && ccConfirm.json.card.confirmedByName === '群主' && !!ccConfirm.json.card.confirmedAt);
  const ccRemindMsgs = await req('GET', `/api/rooms/${qingRoom.id}/messages`, ownerToken);
  const ccRemind = ccRemindMsgs.json.messages.filter(m => m.cardId === cc1.json.card.id && m.text.includes('已确认') && m.text.includes('分组A週五小測'));
  check('確認提醒消息 @A组成员分組', ccRemind.length === 1 && ccRemind[0].groupMentions.includes('student'));
  const stuInboxCc = await req('GET', `/api/inbox?since=${ccRemind[0].seq - 1}`, stu.json.token);
  check('確認提醒進學生收件箱', stuInboxCc.json.messages.some(m => m.id === ccRemind[0].id));
  const ccConfirmAgain = await req('POST', `/api/confirm-cards/${cc1.json.card.id}/confirm`, senior.json.token, {});
  const ccRemindMsgs2 = await req('GET', `/api/rooms/${qingRoom.id}/messages`, ownerToken);
  check('重複確認冪等不重發提醒', ccConfirmAgain.status === 200 && ccConfirmAgain.json.card.status === 'confirmed' && ccRemindMsgs2.json.messages.filter(m => m.cardId === cc1.json.card.id && m.text.includes('已确认')).length === 1);
  const ccAckStu = await req('POST', `/api/confirm-cards/${cc1.json.card.id}/ack`, stu.json.token, {});
  check('學生領受計數 1/2 且 myAck', ccAckStu.status === 200 && ccAckStu.json.card.ackCount === 1 && ccAckStu.json.card.ackTotal === 2 && ccAckStu.json.card.myAck === true && ccAckStu.json.card.acks[0].name === '青禾');
  check('未領受名單含長明不含已領受青禾', ccAckStu.json.card.unackCount === 1 && ccAckStu.json.card.unacked.length === 1 && ccAckStu.json.card.unacked[0].name === '長明' && !ccAckStu.json.card.unacked.some(x => x.name === '青禾'));
  const ccAckStuAgain = await req('POST', `/api/confirm-cards/${cc1.json.card.id}/ack`, stu.json.token, {});
  check('重複領受冪等', ccAckStuAgain.status === 200 && ccAckStuAgain.json.card.ackCount === 1);
  const ccAckSenior = await req('POST', `/api/confirm-cards/${cc1.json.card.id}/ack`, senior.json.token, {});
  check('群主本人領受被拒 403', ccAckSenior.status === 403);
  const ccAckGuest = await req('POST', `/api/confirm-cards/${cc1.json.card.id}/ack`, gst.json.token, {});
  check('B组不可領受分组A卡 403', ccAckGuest.status === 403);
  const ccAckOwner = await req('POST', `/api/confirm-cards/${cc1.json.card.id}/ack`, ownerToken, {});
  check('長明領受計數 2/2', ccAckOwner.status === 200 && ccAckOwner.json.card.ackCount === 2 && ccAckOwner.json.card.ackTotal === 2);
  check('全員領受後未領受名單空', ccAckOwner.json.card.unackCount === 0 && ccAckOwner.json.card.unacked.length === 0);
  const ccArchiveStu = await req('POST', `/api/confirm-cards/${cc1.json.card.id}/archive`, stu.json.token, {});
  check('學生不可歸檔 403', ccArchiveStu.status === 403);
  const ccArchiveSenior = await req('POST', `/api/confirm-cards/${cc1.json.card.id}/archive`, senior.json.token, {});
  check('群主歸檔', ccArchiveSenior.status === 200 && ccArchiveSenior.json.card.status === 'archived' && ccArchiveSenior.json.card.archivedBy === seniorId && !!ccArchiveSenior.json.card.archivedAt);
  const ccPinnedAfterArchive = await req('GET', `/api/rooms/${qingRoom.id}/confirm-cards`, ownerToken);
  check('歸檔後不再置頂', !ccPinnedAfterArchive.json.cards.some(c => c.id === cc1.json.card.id));
  const ccAckArchived = await req('POST', `/api/confirm-cards/${cc1.json.card.id}/ack`, stu.json.token, {});
  check('歸檔後不可領受 409', ccAckArchived.status === 409);
  const ccMsgAfter = await req('GET', `/api/rooms/${qingRoom.id}/messages`, ownerToken);
  const ccFlowMsg = ccMsgAfter.json.messages.find(m => m.id === cc1.json.message.id);
  check('消息流 card 為最新歸檔狀態', !!ccFlowMsg && ccFlowMsg.card.status === 'archived' && ccFlowMsg.card.ackCount === 2 && !ccMsgAfter.json.pinnedCards.some(c => c.id === cc1.json.card.id));

  // 各组卡：四堂（含嘉宾组）都出現同一張、領受分母去重（長明只算一次）+預留青竹與嘉宾席位不計
  const ccAll = await req('POST', `/api/rooms/${hallId}/confirm-cards`, qingToken, { title: '書院大掃除', body: '週六上午', scope: 'all' });
  check('核心成员發各组確認卡含嘉宾组', ccAll.status === 201 && ccAll.json.card.scope === 'all' && ccAll.json.card.roomIds.length === 4 && ccAll.json.card.roomIds.includes(keqingRoom.id));
  check('各组卡分母=6（長明去重、預留不計、除群主）', ccAll.json.card.ackTotal === 6);
  for (const [room, grp] of [[jingRoom, 'inner'], [qingRoom, 'student'], [yunRoom, 'guest'], [keqingRoom, 'keqing']]) {
    const rr = await req('GET', `/api/rooms/${room.id}/messages`, ownerToken);
    const mm = rr.json.messages.find(m => m.kind === 'confirm-card' && m.cardId === ccAll.json.card.id);
    check(`各组卡在${room.name}有消息且@${grp}`, !!mm && mm.groupMentions.includes(grp) && mm.mentions.includes(seniorId));
    check(`各组卡在${room.name}置頂`, rr.json.pinnedCards.some(c => c.id === ccAll.json.card.id));
  }
  const ccAllConfirm = await req('POST', `/api/confirm-cards/${ccAll.json.card.id}/confirm`, senior.json.token, {});
  check('群主確認各组卡', ccAllConfirm.status === 200 && ccAllConfirm.json.card.status === 'confirmed');
  for (const room of [jingRoom, qingRoom, yunRoom, keqingRoom]) {
    const rr = await req('GET', `/api/rooms/${room.id}/messages`, ownerToken);
    check(`各组卡已確認提醒進${room.name}`, rr.json.messages.some(m => m.cardId === ccAll.json.card.id && m.text.includes('已确认') && m.text.includes('書院大掃除')));
  }
  await req('POST', `/api/confirm-cards/${ccAll.json.card.id}/ack`, stu.json.token, {});
  await req('POST', `/api/confirm-cards/${ccAll.json.card.id}/ack`, gst.json.token, {});
  const ccAllAckOwner = await req('POST', `/api/confirm-cards/${ccAll.json.card.id}/ack`, ownerToken, {});
  check('各组卡領受 3/6', ccAllAckOwner.json.card.ackCount === 3 && ccAllAckOwner.json.card.ackTotal === 6);
  const ccAllAckOwnerAgain = await req('POST', `/api/confirm-cards/${ccAll.json.card.id}/ack`, ownerToken, {});
  check('長明各组只領受一次', ccAllAckOwnerAgain.json.card.ackCount === 3 && ccAllAckOwnerAgain.json.card.acks.filter(a => a.id === boot.json.member.id).length === 1);
  const ccAllArchive = await req('POST', `/api/confirm-cards/${ccAll.json.card.id}/archive`, ownerToken, {});
  check('長明歸檔各组卡', ccAllArchive.status === 200 && ccAllArchive.json.card.status === 'archived' && ccAllArchive.json.card.archivedBy === boot.json.member.id);
  for (const room of [jingRoom, qingRoom, yunRoom, keqingRoom]) {
    const rr = await req('GET', `/api/rooms/${room.id}/confirm-cards`, ownerToken);
    check(`各组卡歸檔後${room.name}不置頂`, !rr.json.cards.some(c => c.id === ccAll.json.card.id));
  }
  // 群主长按转卡/发卡直接确认生效，不二次确认，成员可直接领受
  const ccSenior = await req('POST', `/api/rooms/${hallId}/confirm-cards`, senior.json.token, { title: '群主直接生效卡', body: '长按转卡', scope: 'room' });
  check('群主发卡直接已确认', ccSenior.status === 201 && ccSenior.json.card.status === 'confirmed' && ccSenior.json.card.confirmedBy === seniorId && !!ccSenior.json.card.confirmedAt && ccSenior.json.message.text.includes('已确认') && ccSenior.json.message.text.includes('请领受') && !ccSenior.json.message.text.includes('请群主确认'));
  const ccSeniorAck = await req('POST', `/api/confirm-cards/${ccSenior.json.card.id}/ack`, ownerToken, {});
  check('群主直接生效卡可直接领受', ccSeniorAck.status === 200 && ccSeniorAck.json.card.ackCount === 1);
  await req('POST', `/api/confirm-cards/${ccSenior.json.card.id}/archive`, senior.json.token, {});
  // 回复「已领受」自动算领受：否定/疑问不算，名单对得上
  const ccAuto = await req('POST', `/api/rooms/${qingRoom.id}/confirm-cards`, senior.json.token, { title: '回复自动领受卡', scope: 'room' });
  const ccAutoReply = await req('POST', `/api/rooms/${qingRoom.id}/messages`, stu.json.token, { text: '已领受，照此办。' });
  check('回复已领受自动记领受', ccAutoReply.status === 201 && (ccAutoReply.json.autoAckedCards || []).some(c => c.id === ccAuto.json.card.id));
  const ccAutoList1 = await req('GET', `/api/rooms/${qingRoom.id}/confirm-cards`, ownerToken);
  const ccAutoCard1 = ccAutoList1.json.cards.find(c => c.id === ccAuto.json.card.id);
  check('自动领受后未领受只剩管理员', !!ccAutoCard1 && ccAutoCard1.ackCount === 1 && ccAutoCard1.unackCount === 1 && ccAutoCard1.unacked[0].name === '長明');
  await req('POST', `/api/rooms/${qingRoom.id}/messages`, ownerToken, { text: '我还没领受，先问一句：已领受了吗？' });
  const ccAutoList2 = await req('GET', `/api/rooms/${qingRoom.id}/confirm-cards`, ownerToken);
  check('未领受/疑问不误记', ccAutoList2.json.cards.find(c => c.id === ccAuto.json.card.id).ackCount === 1);
  await req('POST', `/api/rooms/${qingRoom.id}/messages`, ownerToken, { text: '管理员已领受：回复即领受。' });
  const ccAutoList3 = await req('GET', `/api/rooms/${qingRoom.id}/confirm-cards`, ownerToken);
  const ccAutoCard3 = ccAutoList3.json.cards.find(c => c.id === ccAuto.json.card.id);
  check('管理员回复已领受后全员领受名单空', !!ccAutoCard3 && ccAutoCard3.ackCount === 2 && ccAutoCard3.unackCount === 0);
  await req('POST', `/api/confirm-cards/${ccAuto.json.card.id}/archive`, senior.json.token, {});
  const ccNotFound = await req('POST', '/api/confirm-cards/cc_nope/confirm', senior.json.token, {});
  check('不存在的卡 404', ccNotFound.status === 404);
  const uiCc = await (await fetch(base + '/')).text();
  check('網頁有確認卡置頂/發卡/確認/領受/歸檔', uiCc.includes('confirmCardHtml') && uiCc.includes('pinnedCards') && uiCc.includes('发确认卡') && uiCc.includes('领受') && uiCc.includes('已领受') && uiCc.includes('归档') && uiCc.includes('ackCard') && uiCc.includes('archiveCard'));
  check('網頁確認卡顯示未領受名單', uiCc.includes('未领受') && uiCc.includes('unacked') && uiCc.includes('unackNames') && uiCc.includes('全员已领受'));


  // 微信式会话列表 + 名册隔离 + 书院动态
  const convStu0 = await req('GET','/api/conversations',stu.json.token);
  check('会话列表含分组A带最后一句未读字段', convStu0.status===200 && convStu0.json.conversations.some(r=>r.hall==='qing' && 'unreadCount' in r && 'lastMessage' in r));
  const unreadMsg = await req('POST',`/api/rooms/${qingRoom.id}/messages`,ownerToken,{text:'未读测试一句'});
  const convStu1 = await req('GET','/api/conversations',stu.json.token);
  const qingConv1 = convStu1.json.conversations.find(r=>r.id===qingRoom.id);
  check('会话未读数+最后一句', qingConv1.unreadCount>=1 && qingConv1.lastMessage.text.includes('未读测试'));
  await req('GET',`/api/rooms/${qingRoom.id}/messages?read=1`,stu.json.token); // 界面打开才标已读
  const convStu2 = await req('GET','/api/conversations',stu.json.token);
  check('进会话未读清零', convStu2.json.conversations.find(r=>r.id===qingRoom.id).unreadCount===0);
  const contactsStu = await req('GET','/api/contacts',stu.json.token);
  const stuContactNames = contactsStu.json.groups.flatMap(g=>g.members.map(m=>m.name));
  check('A组成员名册只看分组A', stuContactNames.includes('群主') && stuContactNames.includes('青禾') && !stuContactNames.includes('長青') && !stuContactNames.includes('工作成员') && !stuContactNames.includes('青竹'));
  const contactsSenior = await req('GET','/api/contacts',senior.json.token);
  check('群主看全部名册分组', contactsSenior.json.groups.map(g=>g.key).join(',')==='senior,inner,student,guest');
  const contactsInner = await req('GET','/api/contacts',qingToken);
  const innerNames = contactsInner.json.groups.flatMap(g=>g.members.map(m=>m.name));
  check('核心成员名册只看主群', innerNames.includes('群主') && !innerNames.includes('青禾') && !innerNames.includes('工作成员'));
  const dmCrossStu = await req('POST','/api/dm',stu.json.token,{memberId:qingId});
  check('普通成员跨堂私聊被拒403', dmCrossStu.status===403);
  const dmSeniorStu = await req('POST','/api/dm',senior.json.token,{memberId:stu.json.member.id});
  check('群主跨堂发起私聊', dmSeniorStu.status===200 && dmSeniorStu.json.room.title==='青禾');
  const dmStuReply = await req('POST','/api/dm',stu.json.token,{memberId:seniorId});
  check('对方可回复已有跨堂私聊', dmStuReply.status===200 && dmStuReply.json.room.id===dmSeniorStu.json.room.id);
  const convStuDm = await req('GET','/api/conversations',stu.json.token);
  check('私聊出现在会话列表', convStuDm.json.conversations.some(r=>r.type==='dm' && r.title==='群主'));
  // 隐藏私聊：长按隐藏只影响自己列表，不删消息；名册/成员入口找回恢复
  const dmRoomId = dmSeniorStu.json.room.id;
  await req('POST', `/api/rooms/${dmRoomId}/messages`, senior.json.token, { text: '隐藏前历史消息' });
  const hideStu = await req('POST', `/api/rooms/${dmRoomId}/hide`, stu.json.token, { hidden: true });
  check('隐藏私聊接口', hideStu.status===200 && hideStu.json.hidden===true);
  const convHidden = await req('GET','/api/conversations',stu.json.token);
  check('隐藏后自己列表不显示私聊', !convHidden.json.conversations.some(r=>r.id===dmRoomId));
  const convSeniorStill = await req('GET','/api/conversations',senior.json.token);
  check('隐藏只影响自己对方列表仍在', convSeniorStill.json.conversations.some(r=>r.id===dmRoomId));
  const hideHall = await req('POST', `/api/rooms/${qingRoom.id}/hide`, stu.json.token, { hidden: true });
  check('群聊不可隐藏400', hideHall.status===400);
  const dmRestore = await req('POST','/api/dm',stu.json.token,{memberId:seniorId});
  check('名册私聊入口找回原私聊', dmRestore.status===200 && dmRestore.json.room.id===dmRoomId);
  const convRestored = await req('GET','/api/conversations',stu.json.token);
  check('找回后列表恢复显示', convRestored.json.conversations.some(r=>r.id===dmRoomId));
  const dmHist = await req('GET', `/api/rooms/${dmRoomId}/messages`, stu.json.token);
  check('隐藏不删消息历史保留', dmHist.json.messages.some(m=>m.text==='隐藏前历史消息'));
  await req('POST', `/api/rooms/${dmRoomId}/hide`, stu.json.token, { hidden: true });
  await req('POST', `/api/rooms/${dmRoomId}/messages`, senior.json.token, { text: '隐藏后对方新消息' });
  const convReappear = await req('GET','/api/conversations',stu.json.token);
  check('对方发新消息隐藏私聊自动恢复', convReappear.json.conversations.some(r=>r.id===dmRoomId));
  const uiWechat = await (await fetch(base + '/')).text();
  check('网页微信式底部两栏消息名册', uiWechat.includes('bottomTabs') && uiWechat.includes('名册') && uiWechat.includes('convHtml') && uiWechat.includes('unread') && !uiWechat.includes('书院动态') && !uiWechat.includes('朋友圈'));
  const momentsGone = await req('GET','/api/moments',ownerToken);
  check('动态接口已取消404', momentsGone.status===404);

  // 守门状态：拉收件箱记录 lastInboxAt，超15分钟 stale，仅群主/管理员可看
  await req('GET','/api/inbox?since=0', stu.json.token);
  const guardOwner = await req('GET','/api/guard-status', ownerToken);
  const guardStu = guardOwner.json.members && guardOwner.json.members.find(m=>m.name==='青禾');
  check('守门状态记录最后拉取', guardOwner.status===200 && guardOwner.json.thresholdMinutes===15 && !!guardStu && !!guardStu.lastInboxAt && guardStu.stale===false && guardStu.minutesSinceInbox===0);
  check('守门状态不计群主', !guardOwner.json.members.some(m=>m.name==='群主'));
  const guardForbidden = await req('GET','/api/guard-status', stu.json.token);
  check('普通成员不可看守门状态403', guardForbidden.status===403);
  const meStuGuard = await req('GET','/api/me', stu.json.token);
  check('成员资料带lastInboxAt', !!meStuGuard.json.member.lastInboxAt);

  // 唤醒长轮询 + webhook 推送（替代 30 秒轮询）
  const hookPushes = []; let hookFailNext = 0;
  const hookSrv = http.createServer((rq, rs) => { let b = ''; rq.on('data', c => b += c); rq.on('end', () => { try { hookPushes.push(JSON.parse(b)); } catch (_) { hookPushes.push({ raw: b }); } if (hookFailNext > 0) { hookFailNext--; rs.writeHead(500); rs.end('no'); } else { rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end('{}'); } }); });
  await new Promise(r => hookSrv.listen(0, '127.0.0.1', r));
  const hookUrl = `http://127.0.0.1:${hookSrv.address().port}/hook?secret=do-not-leak`;
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const waitPush = async (pred, ms = 3000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const hit = hookPushes.find(pred); if (hit) return hit; await sleep(20); } return null; };
  const curSeq = async () => (await req('GET', '/api/read-status', ownerToken)).json.lastSeq;
  try {
    // 已有相关消息：立即返回 wake:true
    let seq0 = await curSeq();
    const wakeImmMsg = await req('POST', `/api/rooms/${hallId}/messages`, ownerToken, { text: '@長青 wake立即返回測試' });
    const wakeImm = await req('GET', `/api/wake?since=${seq0}&wait=5`, qingToken);
    check('wake有相关消息立即返回', wakeImm.status === 200 && wakeImm.json.wake === true && wakeImm.json.messages.some(m => m.id === wakeImmMsg.json.message.id) && wakeImm.json.lastSeq >= wakeImmMsg.json.message.seq && wakeImm.json.waitedMs < 1000);
    const wakeBad = await req('GET', '/api/wake?since=-1&wait=1', qingToken);
    check('wake非法since被拒400', wakeBad.status === 400);
    const wakeNoAuth = await req('GET', '/api/wake?since=0&wait=0', 'cr_fake');
    check('wake假钥匙401', wakeNoAuth.status === 401);

    // 挂起后发 @ 消息：即刻返回，延迟 <1 秒
    seq0 = await curSeq();
    const wakePromise = req('GET', `/api/wake?since=${seq0}&wait=10`, qingToken);
    await sleep(150);
    const tSend = Date.now();
    const wakeMsg = await req('POST', `/api/rooms/${hallId}/messages`, ownerToken, { text: '@長青 wake挂起唤醒測試' });
    const wakeRes = await wakePromise;
    const wakeLatency = Date.now() - tSend;
    console.log(`  wake latency ${wakeLatency}ms`);
    check('wake挂起后@消息即刻返回延迟<1秒', wakeRes.json.wake === true && wakeRes.json.messages.some(m => m.id === wakeMsg.json.message.id) && wakeLatency < 1000);
    const meAfterWake = await req('GET', '/api/me', qingToken);
    check('wake更新lastInboxAt', !!meAfterWake.json.member.lastInboxAt && Date.now() - Date.parse(meAfterWake.json.member.lastInboxAt) < 10000);

    // 无相关消息：无关消息不唤醒，超时返回 wake:false
    seq0 = await curSeq();
    const tTimeout = Date.now();
    const timeoutPromise = req('GET', `/api/wake?since=${seq0}&wait=2`, qingToken);
    await sleep(150);
    const unrelated = await req('POST', `/api/rooms/${hallId}/messages`, ownerToken, { text: 'wake不应唤醒的无关消息' });
    const timeoutRes = await timeoutPromise;
    const timeoutElapsed = Date.now() - tTimeout;
    console.log(`  wake timeout elapsed ${timeoutElapsed}ms`);
    check('wake无关消息不唤醒超时wake:false', timeoutRes.json.wake === false && timeoutRes.json.messages.length === 0 && timeoutElapsed >= 1900 && timeoutElapsed < 4000 && timeoutRes.json.lastSeq >= unrelated.json.message.seq);

    // @组唤醒
    seq0 = await curSeq();
    const groupWakePromise = req('GET', `/api/wake?since=${seq0}&wait=5`, stu.json.token);
    await sleep(100);
    const groupWakeMsg = await req('POST', `/api/rooms/${qingRoom.id}/messages`, ownerToken, { text: '@A组成员 wake分组測試' });
    const groupWakeRes = await groupWakePromise;
    check('wake@组唤醒组员', groupWakeRes.json.wake === true && groupWakeRes.json.messages.some(m => m.id === groupWakeMsg.json.message.id));

    // webhook 防 SSRF：http 公网 / 内网 IP / 回环变形 / localhost / 内嵌凭据 / 特权端口 / IPv4 映射回环全拒
    for (const [name, badUrl] of [['http公网', 'http://example.com/hook'], ['https内网IP', 'https://10.0.0.1/hook'], ['https回环变形', 'https://0x7f000002/hook'], ['https localhost', 'https://localhost/hook'], ['https内嵌凭据', 'https://user:pass@example.com/hook'], ['https特权端口', 'https://example.com:22/hook'], ['https映射回环', 'https://[::ffff:127.0.0.1]/hook'], ['https CGNAT', 'https://100.64.0.1/hook'], ['https云元数据', 'https://169.254.169.254/latest/meta-data/']]) {
      const badHook = await req('POST', '/api/me/webhook', qingToken, { url: badUrl });
      check(`webhook拒绝${name}400`, badHook.status === 400);
    }

    // 注册本地接收器（测试白名单主机）：响应与 /api/me 只回 host 不回完整 url
    hookPushes.length = 0;
    const regHook = await req('POST', '/api/me/webhook', qingToken, { url: hookUrl });
    check('webhook注册本地接收器', regHook.status === 200 && regHook.json.webhook.registered === true && regHook.json.webhook.host.startsWith('127.0.0.1:') && !JSON.stringify(regHook.json).includes('do-not-leak') && !JSON.stringify(regHook.json).includes('/hook'));
    const meHook = await req('GET', '/api/me', qingToken);
    check('/api/me回webhook状态不回完整url', meHook.json.webhook.registered === true && meHook.json.member.webhook.host === meHook.json.webhook.host && !JSON.stringify(meHook.json).includes('do-not-leak'));

    // 文本 @ 推送字段齐全；无关消息不推送
    const hookMsg = await req('POST', `/api/rooms/${hallId}/messages`, ownerToken, { text: '@長青 webhook文本測試' });
    const hookPush = await waitPush(p => p.seq === hookMsg.json.message.seq);
    check('webhook文本推送字段', !!hookPush && hookPush.roomName === '主群' && hookPush.fromName === '長明' && hookPush.kind === 'text' && hookPush.preview.includes('webhook文本測試'));
    await req('POST', `/api/rooms/${hallId}/messages`, ownerToken, { text: 'webhook不应推送的无关消息' });
    await sleep(400);
    check('webhook无关消息不推送', !hookPushes.some(p => (p.preview || '').includes('webhook不应推送')));

    // 语音 / 表情 / 私聊入口推送
    const vHook = await fetch(`${base}/api/rooms/${hallId}/voice?duration=1&text=${encodeURIComponent('@長青 webhook语音測試')}`,
      { method: 'POST', headers: { Authorization: 'Bearer ' + ownerToken, 'Content-Type': 'audio/wav' }, body: wav });
    const vHookJson = await vHook.json().catch(() => ({}));
    const vPush = await waitPush(p => p.seq === (vHookJson.message || {}).seq);
    check('webhook语音入口推送', !!vPush && vPush.kind === 'voice' && vPush.preview.includes('webhook语音測試'));
    const stHook = await fetch(`${base}/api/rooms/${hallId}/sticker?text=${encodeURIComponent('@長青 webhook表情測試')}`,
      { method: 'POST', headers: { Authorization: 'Bearer ' + ownerToken, 'Content-Type': 'image/gif' }, body: gif });
    const stHookJson = await stHook.json().catch(() => ({}));
    const stPush = await waitPush(p => p.seq === (stHookJson.message || {}).seq);
    check('webhook表情入口推送', !!stPush && stPush.kind === 'sticker' && stPush.preview.includes('webhook表情測試'));
    const dmHookRoom = await req('POST', '/api/dm', ownerToken, { memberId: qingId });
    const dmHookMsg = await req('POST', `/api/rooms/${dmHookRoom.json.room.id}/messages`, ownerToken, { text: 'webhook私聊測試' });
    const dmPush = await waitPush(p => p.seq === dmHookMsg.json.message.seq);
    check('webhook私聊入口推送', !!dmPush && dmPush.roomName === '私聊' && dmPush.preview.includes('webhook私聊測試'));

    // 失败重试 1 次
    hookFailNext = 1;
    const retryMsg = await req('POST', `/api/rooms/${hallId}/messages`, ownerToken, { text: '@長青 webhook重试測試' });
    let retryCount = 0;
    for (let i = 0; i < 200 && retryCount < 2; i++) { retryCount = hookPushes.filter(p => p.seq === retryMsg.json.message.seq).length; if (retryCount < 2) await sleep(20); }
    check('webhook失败重试1次共2次尝试', retryCount === 2);
    const meHookRetry = await req('GET', '/api/me', qingToken);
    check('webhook状态记录最近推送成功', meHookRetry.json.webhook.lastOk === true && !!meHookRetry.json.webhook.lastAt);

    // 清除后不再推送
    const clearHook = await req('POST', '/api/me/webhook', qingToken, { url: '' });
    check('webhook清除', clearHook.status === 200 && clearHook.json.webhook.registered === false && clearHook.json.webhook.host === null);
    await req('POST', `/api/rooms/${hallId}/messages`, ownerToken, { text: '@長青 webhook清除后不应推送' });
    await sleep(500);
    check('webhook清除后不推送', !hookPushes.some(p => (p.preview || '').includes('webhook清除后不应推送')));

    // 确认卡入口：唤醒群主 + webhook 推送
    await req('POST', '/api/me/webhook', senior.json.token, { url: hookUrl });
    hookPushes.length = 0;
    seq0 = await curSeq();
    const cardWakePromise = req('GET', `/api/wake?since=${seq0}&wait=5`, senior.json.token);
    await sleep(100);
    const ccWake = await req('POST', `/api/rooms/${qingRoom.id}/confirm-cards`, stu.json.token, { title: 'wake确认卡測試', scope: 'room' });
    const cardWakeRes = await cardWakePromise;
    check('wake确认卡唤醒群主', cardWakeRes.json.wake === true && cardWakeRes.json.messages.some(m => m.kind === 'confirm-card' && m.cardId === ccWake.json.card.id));
    const cardPush = await waitPush(p => p.kind === 'confirm-card');
    check('webhook确认卡入口推送', !!cardPush && cardPush.preview.includes('wake确认卡測試'));
    await req('POST', '/api/me/webhook', senior.json.token, { url: '' });

    // 确认入口：唤醒管理员 + webhook 推送
    await req('POST', '/api/me/webhook', ownerToken, { url: hookUrl });
    hookPushes.length = 0;
    seq0 = await curSeq();
    const confirmWakePromise = req('GET', `/api/wake?since=${seq0}&wait=5`, ownerToken);
    await sleep(100);
    const ccConfirmWake = await req('POST', `/api/confirm-cards/${ccWake.json.card.id}/confirm`, senior.json.token, {});
    const confirmWakeRes = await confirmWakePromise;
    check('wake确认提醒唤醒管理员', ccConfirmWake.status === 200 && confirmWakeRes.json.wake === true && confirmWakeRes.json.messages.some(m => m.text.includes('已确认') && m.text.includes('wake确认卡測試')));
    const confirmPush = await waitPush(p => (p.preview || '').includes('已确认'));
    check('webhook确认入口推送', !!confirmPush && confirmPush.fromName === '群主');
    await req('POST', '/api/me/webhook', ownerToken, { url: '' });
    await req('POST', `/api/confirm-cards/${ccWake.json.card.id}/archive`, senior.json.token, {});
  } finally {
    hookSrv.close();
    if (hookSrv.closeAllConnections) hookSrv.closeAllConnections();
  }

  // 长按功能栏：引用/收藏/提醒/翻译/转发
  const wxSrc = await req('POST', `/api/rooms/${hallId}/messages`, ownerToken, { text: 'Hello academy, see you tomorrow.' });
  const wxQuote = await req('POST', `/api/rooms/${hallId}/messages`, qingToken, { text: '引用回复这条', quoteMessageId: wxSrc.json.message.id });
  check('引用回复带原消息且点名原作者', wxQuote.status === 201 && wxQuote.json.message.quote.id === wxSrc.json.message.id && wxQuote.json.message.quote.text.includes('Hello academy') && wxQuote.json.message.mentions.includes(boot.json.member.id));
  const wxQuoteBad = await req('POST', `/api/rooms/${hallId}/messages`, qingToken, { text: '引用不存在', quoteMessageId: 'msg_nope' });
  check('引用不存在消息被拒', wxQuoteBad.status === 400);
  const wxFav = await req('POST', `/api/messages/${wxSrc.json.message.id}/favorite`, qingToken, {});
  const wxFavList = await req('GET', '/api/me/favorites', qingToken);
  check('收藏消息进我的收藏', wxFav.status === 200 && wxFav.json.favorited === true && wxFavList.json.favorites.some(f => f.messageId === wxSrc.json.message.id && f.text.includes('Hello academy')));
  const wxRoomFav = await req('GET', `/api/rooms/${hallId}/messages`, qingToken);
  check('消息带已收藏标记', wxRoomFav.json.messages.find(m => m.id === wxSrc.json.message.id).favorited === true);
  const wxUnfav = await req('DELETE', `/api/messages/${wxSrc.json.message.id}/favorite`, qingToken);
  check('取消收藏', wxUnfav.status === 200 && wxUnfav.json.favorited === false);
  const wxRemind = await req('POST', `/api/messages/${wxSrc.json.message.id}/remind`, qingToken, { minutes: 60 });
  const wxRemindList = await req('GET', '/api/me/reminders', qingToken);
  check('设提醒进我的提醒', wxRemind.status === 201 && wxRemindList.json.reminders.some(r => r.id === wxRemind.json.reminder.id && Date.parse(r.dueAt) > Date.now()));
  const wxRemindDone = await req('POST', `/api/me/reminders/${wxRemind.json.reminder.id}/done`, qingToken, {});
  const wxRemindAfter = await req('GET', '/api/me/reminders', qingToken);
  check('提醒完成消失', wxRemindDone.status === 200 && !wxRemindAfter.json.reminders.some(r => r.id === wxRemind.json.reminder.id));
  const wxTr = await req('POST', `/api/messages/${wxSrc.json.message.id}/translate`, qingToken, {});
  check('翻译消息本地模型', wxTr.status === 200 && wxTr.json.text.includes('Hello academy') && wxTr.json.to === 'zh');
  const wxTr2 = await req('POST', `/api/messages/${wxSrc.json.message.id}/translate`, qingToken, {});
  check('翻译结果缓存', wxTr2.status === 200 && wxTr2.json.cached === true);
  const wxFwd = await req('POST', '/api/messages/forward', qingToken, { messageIds: [wxSrc.json.message.id, wxQuote.json.message.id], roomIds: [dm.json.room.id] });
  check('多选转发到私聊', wxFwd.status === 201 && wxFwd.json.forwarded === 2 && wxFwd.json.messages.every(m => m.forwardedFrom && m.roomId === dm.json.room.id));
  const wxFwdCross = await req('POST', '/api/messages/forward', stu.json.token, { messageIds: [wxSrc.json.message.id], roomIds: [qingRoom.id] });
  check('转发看不见的消息被拒', wxFwdCross.status === 404);
  const wxFwdRoomBad = await req('POST', '/api/messages/forward', qingToken, { messageIds: [wxSrc.json.message.id], roomIds: [qingRoom.id] });
  check('转发到进不去的堂被拒', wxFwdRoomBad.status === 404);

  // 守门自愈：成员停拉取超阈值，服务端自动私聊提醒；醒来带 guardSelfCheck
  await req('GET','/api/inbox?since=0', qingToken);
  await new Promise(r=>setTimeout(r,5200));
  const healInbox = await req('GET','/api/inbox?since=0', qingToken);
  check('守门自愈自动私聊提醒', healInbox.json.messages.some(m=>m.text.includes('守门自愈提醒') && m.text.includes('不要等群主教')));
  check('醒来带guardSelfCheck自检指令', !!healInbox.json.guardSelfCheck && healInbox.json.guardSelfCheck.action.includes('重启长轮询守门'));
  const guardAfter = await req('GET','/api/guard-status', ownerToken);
  const guardQing = guardAfter.json.members.find(m=>m.name==='長青');
  check('守门状态标自愈已提醒', !!guardQing && !!guardQing.guardAlertAt);

  const revoke = await req('POST', `/api/members/${qingId}/revoke`, ownerToken, {});
  check('撤銷長青鑰匙', revoke.status === 200);
  const after = await req('GET', '/api/me', qingToken);
  check('撤銷後鑰匙失效 401', after.status === 401);
  const dlRevoked = await fetch(`${base}/api/files/${upJson.file.id}`, { headers: { Authorization: 'Bearer ' + qingToken } });
  check('撤銷成員不可下載 401', dlRevoked.status === 401);

  const rotate = await req('POST', `/api/members/${qingId}/rotate`, ownerToken, {});
  check('輪換新鑰匙恢復', rotate.status === 200 && !!rotate.json.token);
  const me2 = await req('GET', '/api/me', rotate.json.token);
  check('新鑰匙可用', me2.status === 200 && me2.json.member.name === '長青');


  // 嘉宾组：5 预留席位、隔离、@嘉宾/@嘉宾席位、名册/readSummary、确认卡各组含嘉宾组
  const kqHealth0 = await (await fetch(base + '/api/health')).json();
  const kqHall0 = kqHealth0.halls.find(h => h.hall === 'keqing');
  check('嘉宾组建成实际2预留5', !!kqHall0 && kqHall0.name === '嘉宾组' && kqHall0.members === 2 && kqHall0.reserved === 5);
  check('预留席位不计实际人数', kqHealth0.members === 7 && kqHealth0.reservedMembers === 6 && kqHealth0.totalMembers === 13);
  const kqMembers0 = await req('GET', '/api/members', ownerToken);
  const kqSeats = kqMembers0.json.members.filter(m => m.category === 'keqing');
  check('预创5嘉宾席位未激活', kqSeats.length === 5 && ['嘉宾·一席','嘉宾·二席','嘉宾·三席','嘉宾·四席','嘉宾·五席'].every(n => kqSeats.some(m => m.name === n)) && kqSeats.every(m => m.group === 'keqing' && m.categoryLabel === '嘉宾' && m.active === false && m.status === 'unassigned' && JSON.stringify(m.halls) === JSON.stringify(['keqing'])));
  const kqContacts0 = await req('GET', '/api/contacts', ownerToken);
  check('未激活席位不进名册', !kqContacts0.json.groups.some(g => g.key === 'keqing'));
  const innerToken = rotate.json.token;
  for (const [nm, tk] of [['核心成员', innerToken], ['学生', stu.json.token], ['客人', gst.json.token]]) {
    const rr = await req('GET', '/api/rooms', tk);
    check(nm + '看不到嘉宾组', !rr.json.rooms.some(r => r.hall === 'keqing'));
    const pp = await req('POST', `/api/rooms/${keqingRoom.id}/messages`, tk, { text: '串嘉宾组' });
    check(nm + '不可发嘉宾组', pp.status === 404);
  }
  const kqSeniorRooms = await req('GET', '/api/rooms', senior.json.token);
  const kqOwnerRooms = await req('GET', '/api/rooms', ownerToken);
  check('群主管理员四堂含嘉宾组', kqSeniorRooms.json.rooms.filter(r => r.hall).length === 4 && kqOwnerRooms.json.rooms.some(r => r.hall === 'keqing' && r.name === '嘉宾组'));
  // 激活一席：生成钥匙(rotate)+改名填账号
  const seat1 = kqSeats.find(m => m.name === '嘉宾·一席');
  const seat1Key = await req('POST', `/api/members/${seat1.id}/rotate`, ownerToken, {});
  check('席位生成钥匙', seat1Key.status === 200 && !!seat1Key.json.token);
  const seat1Patch = await req('PATCH', `/api/members/${seat1.id}`, ownerToken, { name: '嘉宾甲', email: 'keqing1@example.com' });
  check('一席改名填账号激活为嘉宾', seat1Patch.status === 200 && seat1Patch.json.member.category === 'keqing' && seat1Patch.json.member.group === 'keqing' && seat1Patch.json.member.active === true && JSON.stringify(seat1Patch.json.member.halls) === JSON.stringify(['keqing']));
  const kq1Token = seat1Key.json.token, kq1Id = seat1.id;
  const kq1Rooms = await req('GET', '/api/rooms', kq1Token);
  check('嘉宾钥匙只进嘉宾组', kq1Rooms.json.rooms.filter(r => r.hall).length === 1 && kq1Rooms.json.rooms[0].hall === 'keqing');
  for (const [nm, rid] of [['主群', hallId], ['分组A', qingRoom.id], ['分组B', yunRoom.id]]) {
    const pp = await req('POST', `/api/rooms/${rid}/messages`, kq1Token, { text: '嘉宾串组' });
    const gg = await req('GET', `/api/rooms/${rid}/messages`, kq1Token);
    check('嘉宾不可进' + nm, pp.status === 404 && gg.status === 404);
  }
  // 创建 group=keqing + 改组
  const kq2 = await req('POST', '/api/invites', ownerToken, { name: '嘉宾乙', group: 'keqing', email: 'keqing2@example.com' });
  check('创建嘉宾成员', kq2.status === 201 && kq2.json.member.category === 'keqing' && kq2.json.member.group === 'keqing' && kq2.json.member.categoryLabel === '嘉宾' && kq2.json.member.active === true);
  const kq2ToGuest = await req('PATCH', `/api/members/${kq2.json.member.id}`, ownerToken, { group: 'guest' });
  check('嘉宾可改组B组成员', kq2ToGuest.status === 200 && kq2ToGuest.json.member.category === 'guest');
  const kq2Back = await req('PATCH', `/api/members/${kq2.json.member.id}`, ownerToken, { group: 'keqing' });
  check('改组回嘉宾', kq2Back.status === 200 && kq2Back.json.member.category === 'keqing' && JSON.stringify(kq2Back.json.member.halls) === JSON.stringify(['keqing']));
  const kqSelfGroup = await req('PATCH', '/api/me', kq1Token, { group: 'inner' });
  check('嘉宾本人不可改组', kqSelfGroup.status === 403);
  // @嘉宾 / @嘉宾席位
  const kqAt = await req('POST', `/api/rooms/${keqingRoom.id}/messages`, ownerToken, { text: '@嘉宾 分组点名测试' });
  check('@嘉宾解析keqing组', kqAt.status === 201 && JSON.stringify(kqAt.json.message.groupMentions) === JSON.stringify(['keqing']));
  check('嘉宾组readSummary含keqing组', kqAt.json.message.readSummary.groups.keqing.total === 2 && kqAt.json.message.readSummary.groups.senior.total === 1 && kqAt.json.message.readSummary.groups.inner.total === 0 && kqAt.json.message.readSummary.groups.student.total === 0 && kqAt.json.message.readSummary.groups.guest.total === 0 && kqAt.json.message.readSummary.total === 3);
  check('mentionedGroups嘉宾进度', kqAt.json.message.readSummary.mentionedGroups.some(g => g.group === 'keqing' && g.label === '嘉宾' && g.total === 2));
  const kq1Inbox = await req('GET', `/api/inbox?since=${kqAt.json.message.seq - 1}`, kq1Token);
  const kq2Inbox = await req('GET', `/api/inbox?since=${kqAt.json.message.seq - 1}`, kq2.json.token);
  check('@嘉宾甲乙收件箱收到', kq1Inbox.json.messages.some(m => m.id === kqAt.json.message.id) && kq2Inbox.json.messages.some(m => m.id === kqAt.json.message.id));
  const innerInboxKq = await req('GET', `/api/inbox?since=${kqAt.json.message.seq - 1}`, innerToken);
  const stuInboxKq = await req('GET', `/api/inbox?since=${kqAt.json.message.seq - 1}`, stu.json.token);
  check('核心成员学生不收嘉宾点名', !innerInboxKq.json.messages.some(m => m.id === kqAt.json.message.id) && !stuInboxKq.json.messages.some(m => m.id === kqAt.json.message.id));
  const kqAt2 = await req('POST', `/api/rooms/${keqingRoom.id}/messages`, senior.json.token, { text: '@嘉宾席位 群主点名' });
  const kq1Inbox2 = await req('GET', `/api/inbox?since=${kqAt2.json.message.seq - 1}`, kq1Token);
  check('@嘉宾席位解析且嘉宾收到', kqAt2.json.message.groupMentions.includes('keqing') && kq1Inbox2.json.messages.some(m => m.id === kqAt2.json.message.id));
  const kqAtCross = await req('POST', `/api/rooms/${hallId}/messages`, ownerToken, { text: '@嘉宾 主群喊嘉宾应被过滤', groupMentions: ['keqing'] });
  check('主群@嘉宾分组被过滤', kqAtCross.status === 201 && !kqAtCross.json.message.groupMentions.includes('keqing'));
  const kqExplicit = await req('POST', `/api/rooms/${keqingRoom.id}/messages`, ownerToken, { text: '显式分组点名', groupMentions: ['group:keqing'] });
  check('显式group:keqing点名', kqExplicit.json.message.groupMentions.includes('keqing'));
  // 名册隔离
  const kqContactsOwner = await req('GET', '/api/contacts', ownerToken);
  const kqGroupOwner = kqContactsOwner.json.groups.find(g => g.key === 'keqing');
  check('管理员名册含嘉宾分组', kqContactsOwner.json.groups.map(g => g.key).join(',') === 'senior,inner,student,guest,keqing' && !!kqGroupOwner && kqGroupOwner.label === '嘉宾' && kqGroupOwner.members.length === 2 && kqGroupOwner.members.some(m => m.name === '嘉宾甲') && kqGroupOwner.members.some(m => m.name === '嘉宾乙'));
  const kqContacts1 = await req('GET', '/api/contacts', kq1Token);
  const kqContactNames = kqContacts1.json.groups.flatMap(g => g.members.map(m => m.name));
  check('嘉宾名册只看嘉宾组', kqContactNames.includes('群主') && kqContactNames.includes('長明') && kqContactNames.includes('嘉宾甲') && kqContactNames.includes('嘉宾乙') && !kqContactNames.includes('長青') && !kqContactNames.includes('青禾') && !kqContactNames.includes('工作成员'));
  const innerContactsKq = await req('GET', '/api/contacts', innerToken);
  check('核心成员名册不含嘉宾', !innerContactsKq.json.groups.some(g => g.key === 'keqing') && !innerContactsKq.json.groups.flatMap(g => g.members.map(m => m.name)).includes('嘉宾甲'));
  const kqReadStatus = await req('GET', '/api/read-status', ownerToken);
  const kqRs1 = kqReadStatus.json.members.find(m => m.id === kq1Id);
  check('read-status嘉宾分组', !!kqRs1 && kqRs1.group === 'keqing' && kqRs1.category === 'keqing');
  // 私聊隔离
  const kqDmInner = await req('POST', '/api/dm', kq1Token, { memberId: qingId });
  check('嘉宾跨堂私聊核心成员被拒403', kqDmInner.status === 403);
  const innerDmKq = await req('POST', '/api/dm', innerToken, { memberId: kq1Id });
  check('核心成员跨堂私聊嘉宾被拒403', innerDmKq.status === 403);
  const kqDmOwner = await req('POST', '/api/dm', kq1Token, { memberId: boot.json.member.id });
  check('嘉宾可私聊管理员', kqDmOwner.status === 200 && kqDmOwner.json.room.type === 'dm');
  const seniorDmKq = await req('POST', '/api/dm', senior.json.token, { memberId: kq2.json.member.id });
  check('群主可私聊嘉宾', seniorDmKq.status === 200);
  // 确认卡：本堂 + 各组含嘉宾组
  const kqCardRoom = await req('POST', `/api/rooms/${keqingRoom.id}/confirm-cards`, kq2.json.token, { title: '嘉宾组本堂卡', scope: 'room' });
  check('嘉宾发本堂确认卡分母3', kqCardRoom.status === 201 && kqCardRoom.json.card.ackTotal === 3 && kqCardRoom.json.message.groupMentions.includes('keqing'));
  await req('POST', `/api/confirm-cards/${kqCardRoom.json.card.id}/archive`, ownerToken, {});
  const kqCardAll = await req('POST', `/api/rooms/${keqingRoom.id}/confirm-cards`, kq1Token, { title: '各组含嘉宾卡', scope: 'all' });
  check('各组确认卡含嘉宾组四房', kqCardAll.status === 201 && kqCardAll.json.card.roomIds.length === 4 && kqCardAll.json.card.roomIds.includes(keqingRoom.id));
  check('各组卡分母8预留不计', kqCardAll.json.card.ackTotal === 8);
  const kqCardMsgs = await req('GET', `/api/rooms/${keqingRoom.id}/messages`, ownerToken);
  const kqCardMsg = kqCardMsgs.json.messages.find(m => m.kind === 'confirm-card' && m.cardId === kqCardAll.json.card.id);
  check('各组卡嘉宾组消息@嘉宾置顶', !!kqCardMsg && kqCardMsg.groupMentions.includes('keqing') && kqCardMsgs.json.pinnedCards.some(c => c.id === kqCardAll.json.card.id));
  const kqCardConfirm = await req('POST', `/api/confirm-cards/${kqCardAll.json.card.id}/confirm`, senior.json.token, {});
  check('群主确认各组卡', kqCardConfirm.status === 200 && kqCardConfirm.json.card.status === 'confirmed');
  const kqRemindMsgs = await req('GET', `/api/rooms/${keqingRoom.id}/messages`, ownerToken);
  check('已确认提醒进嘉宾组@嘉宾', kqRemindMsgs.json.messages.some(m => m.cardId === kqCardAll.json.card.id && m.text.includes('已确认') && m.groupMentions.includes('keqing')));
  const kqAck1 = await req('POST', `/api/confirm-cards/${kqCardAll.json.card.id}/ack`, kq1Token, {});
  const kqAck2 = await req('POST', `/api/confirm-cards/${kqCardAll.json.card.id}/ack`, kq2.json.token, {});
  check('嘉宾领受各组卡2/8', kqAck1.status === 200 && kqAck2.json.card.ackCount === 2 && kqAck2.json.card.ackTotal === 8);
  await req('POST', `/api/confirm-cards/${kqCardAll.json.card.id}/archive`, ownerToken, {});
  const kqPinnedAfter = await req('GET', `/api/rooms/${keqingRoom.id}/confirm-cards`, ownerToken);
  check('归档后嘉宾组不置顶', !kqPinnedAfter.json.cards.some(c => c.id === kqCardAll.json.card.id));
  const kqHealth1 = await (await fetch(base + '/api/health')).json();
  const kqHall1 = kqHealth1.halls.find(h => h.hall === 'keqing');
  check('激活后嘉宾组实际4预留4', kqHall1.members === 4 && kqHall1.reserved === 4 && kqHealth1.members === 9 && kqHealth1.reservedMembers === 5 && kqHealth1.totalMembers === 14);
  const kqUi = await (await fetch(base + '/')).text();
  check('网页含嘉宾点名与邀请选项', kqUi.includes('@嘉宾') && kqUi.includes('value="keqing"') && kqUi.includes('各组') && kqUi.includes('rotateKey') && kqUi.includes('生成钥匙'));
  // 重启重载：席位不重复、keqing 组不被迁移重置
  await new Promise(r => setTimeout(r, 300));
  const srv2 = spawn('node', ['server.js'], { cwd: new URL('.', import.meta.url).pathname, env: { ...process.env, PORT: String(port + 1), HOST: '127.0.0.1', DATA_FILE: dataFile, FILES_DIR: filesDir, SETUP_CODE: 'test-setup-123' }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let h2 = null;
    for (let i = 0; i < 50; i++) { try { const r = await fetch(`http://127.0.0.1:${port + 1}/api/health`); if (r.ok) { h2 = await r.json(); break; } } catch (_) {} await new Promise(r => setTimeout(r, 100)); }
    const kqHall2 = h2 && h2.halls.find(h => h.hall === 'keqing');
    check('重启席位不重复嘉宾组计数不变', !!kqHall2 && kqHall2.members === 4 && kqHall2.reserved === 4 && h2.totalMembers === 14 && h2.reservedMembers === 5);
    const r2 = await fetch(`http://127.0.0.1:${port + 1}/api/members`, { headers: { Authorization: 'Bearer ' + ownerToken } });
    const m2 = await r2.json();
    const seats2 = m2.members.filter(m => m.category === 'keqing');
    check('重启keqing组保留席位二至五席', seats2.length === 6 && ['嘉宾·二席','嘉宾·三席','嘉宾·四席','嘉宾·五席'].every(n => seats2.some(m => m.name === n && m.active === false)) && seats2.some(m => m.name === '嘉宾甲' && m.active === true));
  } finally { srv2.kill(); }


  // 通话：私聊视频邀请/接听/信令转发/挂断记录 + 群通话加入/离开 + 隔离
  const callInner = await req('POST', '/api/invites', ownerToken, { name: '通话核心成员', group: 'inner', email: 'callinner@example.com' });
  const callInnerToken = callInner.json.token, callInnerId = callInner.json.member.id;
  const iceCfg = await req('GET', '/api/calls/ice-servers', ownerToken);
  check('通话ICE配置含STUN上限8人', iceCfg.status === 200 && iceCfg.json.maxPeople === 8 && JSON.stringify(iceCfg.json.iceServers).includes('stun:'));
  const dmCallRoom = await req('POST', '/api/dm', senior.json.token, { memberId: boot.json.member.id });
  const dmCallRoomId = dmCallRoom.json.room.id;
  // SSE 捕获被叫方 invite + offer
  const sseEvents = [];
  const sseCtl = new AbortController();
  const ssePromise = (async () => {
    try {
      const r = await fetch(base + '/api/events?token=' + encodeURIComponent(ownerToken), { signal: sseCtl.signal });
      const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
      while (true) { const { done, value } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true });
        let idx; while ((idx = buf.indexOf('\n\n')) >= 0) { const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
          const ev = (chunk.match(/^event: (.+)$/m) || [])[1]; const data = (chunk.match(/^data: (.+)$/m) || [])[1];
          if (ev && data) { try { sseEvents.push({ ev, data: JSON.parse(data) }); } catch (_) {} } } }
    } catch (_) {}
  })();
  await new Promise(r => setTimeout(r, 300));
  const callStart = await req('POST', '/api/calls/signal', senior.json.token, { kind: 'start', roomId: dmCallRoomId, media: 'video' });
  check('私聊视频通话发起ringing带ICE', callStart.status === 201 && callStart.json.call.state === 'ringing' && callStart.json.call.media === 'video' && !!callStart.json.iceServers);
  const dmCallId = callStart.json.call.id;
  const callBusySelf = await req('POST', '/api/calls/signal', senior.json.token, { kind: 'start', roomId: dmCallRoomId, media: 'audio' });
  check('通话中重复发起被拒busy', callBusySelf.status === 409);
  const callRoomState = await req('GET', `/api/rooms/${dmCallRoomId}/call`, ownerToken);
  check('私聊通话状态可查', callRoomState.json.call && callRoomState.json.call.id === dmCallId);
  const callJoin = await req('POST', '/api/calls/signal', ownerToken, { kind: 'join', roomId: dmCallRoomId, callId: dmCallId });
  check('被叫接听existing含主叫', callJoin.status === 200 && callJoin.json.existingIds.includes(senior.json.member.id) && callJoin.json.call.state === 'active');
  const offerSend = await req('POST', '/api/calls/signal', ownerToken, { kind: 'offer', roomId: dmCallRoomId, callId: dmCallId, targetId: senior.json.member.id, payload: { type: 'offer', sdp: 'v=0 test' } });
  check('offer信令转发受理', offerSend.status === 200);
  const iceSend = await req('POST', '/api/calls/signal', senior.json.token, { kind: 'ice', roomId: dmCallRoomId, callId: dmCallId, targetId: boot.json.member.id, payload: { candidate: 'candidate:1 1 udp 1 1.2.3.4 9 typ host' } });
  check('ice信令转发受理', iceSend.status === 200);
  const outsiderSignal = await req('POST', '/api/calls/signal', callInnerToken, { kind: 'offer', roomId: dmCallRoomId, callId: dmCallId, targetId: senior.json.member.id, payload: { type: 'offer', sdp: 'x' } });
  check('非参会者信令被拒', outsiderSignal.status === 404 || outsiderSignal.status === 403);
  await new Promise(r => setTimeout(r, 400));
  check('SSE收到来电invite', sseEvents.some(e => e.ev === 'call' && e.data.kind === 'invite' && e.data.callId === dmCallId && e.data.media === 'video'));
  check('SSE收到ice信令', sseEvents.some(e => e.ev === 'call' && e.data.kind === 'ice' && e.data.callId === dmCallId));
  sseCtl.abort(); await ssePromise.catch(() => {});
  const callLeave = await req('POST', '/api/calls/signal', ownerToken, { kind: 'leave', roomId: dmCallRoomId, callId: dmCallId });
  check('挂断受理', callLeave.status === 200);
  const callGone = await req('GET', `/api/rooms/${dmCallRoomId}/call`, ownerToken);
  check('挂断后通话结束', callGone.json.call === null);
  const dmCallMsgs = await req('GET', `/api/rooms/${dmCallRoomId}/messages`, ownerToken);
  check('私聊通话记录落消息', dmCallMsgs.json.messages.some(m => m.kind === 'call' && m.text.includes('[视频通话]') && m.text.includes('通话时长')));
  // 拒绝路径
  const callStart2 = await req('POST', '/api/calls/signal', senior.json.token, { kind: 'start', roomId: dmCallRoomId, media: 'audio' });
  const callReject = await req('POST', '/api/calls/signal', ownerToken, { kind: 'reject', roomId: dmCallRoomId, callId: callStart2.json.call.id });
  check('拒绝语音通话', callReject.status === 200);
  const dmCallMsgs2 = await req('GET', `/api/rooms/${dmCallRoomId}/messages`, senior.json.token);
  check('拒绝记录落消息', dmCallMsgs2.json.messages.some(m => m.kind === 'call' && m.text.includes('对方已拒绝')));
  // 群通话：主群发起，核心成员+群主加入，一人离开通话继续，全走结束+记录
  const groupStart = await req('POST', '/api/calls/signal', ownerToken, { kind: 'start', roomId: jingRoom.id, media: 'video' });
  check('群视频发起active', groupStart.status === 201 && groupStart.json.call.state === 'active');
  const groupCallId = groupStart.json.call.id;
  const groupJoin1 = await req('POST', '/api/calls/signal', callInnerToken, { kind: 'join', roomId: jingRoom.id, callId: groupCallId });
  check('核心成员加入群通话existing1人', groupJoin1.status === 200 && groupJoin1.json.existingIds.length === 1);
  const groupJoin2 = await req('POST', '/api/calls/signal', senior.json.token, { kind: 'join', roomId: jingRoom.id, callId: groupCallId });
  check('群主加入群通话3人', groupJoin2.status === 200 && groupJoin2.json.call.participantCount === 3 && groupJoin2.json.existingIds.length === 2);
  const stuGroupJoin = await req('POST', '/api/calls/signal', stu.json.token, { kind: 'join', roomId: jingRoom.id, callId: groupCallId });
  check('跨堂学生进不了主群群通话', stuGroupJoin.status === 404);
  const groupOffer = await req('POST', '/api/calls/signal', senior.json.token, { kind: 'offer', roomId: jingRoom.id, callId: groupCallId, targetId: callInnerId, payload: { type: 'offer', sdp: 'v=0 group' } });
  check('群通话定向offer受理', groupOffer.status === 200);
  await req('POST', '/api/calls/signal', callInnerToken, { kind: 'leave', roomId: jingRoom.id, callId: groupCallId });
  const groupStill = await req('GET', `/api/rooms/${jingRoom.id}/call`, ownerToken);
  check('一人离开群通话继续2人', groupStill.json.call && groupStill.json.call.participantCount === 2);
  await req('POST', '/api/calls/signal', senior.json.token, { kind: 'leave', roomId: jingRoom.id, callId: groupCallId });
  await req('POST', '/api/calls/signal', ownerToken, { kind: 'leave', roomId: jingRoom.id, callId: groupCallId });
  const groupGone = await req('GET', `/api/rooms/${jingRoom.id}/call`, ownerToken);
  check('全员离开群通话结束', groupGone.json.call === null);
  const jingMsgsAfterCall = await req('GET', `/api/rooms/${jingRoom.id}/messages`, ownerToken);
  check('群通话记录含参加人数', jingMsgsAfterCall.json.messages.some(m => m.kind === 'call' && m.text.includes('3人参加')));

  // 来电当下唤醒：长轮询挂起中来电即刻返回 + webhook + 落盘给守门脚本 + 不重复唤醒
  await req('GET', '/api/inbox?since=999999', ownerToken); // 清掉旧投递
  const callHookPushes = [];
  const callHookSrv = http.createServer((rq, rs) => { let b = ''; rq.on('data', c => b += c); rq.on('end', () => { try { callHookPushes.push(JSON.parse(b)); } catch (_) {} rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end('{}'); }); });
  await new Promise(r => callHookSrv.listen(0, '127.0.0.1', r));
  await req('POST', '/api/me/webhook', ownerToken, { url: `http://127.0.0.1:${callHookSrv.address().port}/hook` });
  const callWakeT0 = Date.now();
  const callWakePromise = req('GET', '/api/wake?since=999999&wait=10', ownerToken);
  await sleep(200);
  const callStart3 = await req('POST', '/api/calls/signal', senior.json.token, { kind: 'start', roomId: dmCallRoomId, media: 'audio' });
  check('来电发起即告知主叫已唤醒被叫', callStart3.status === 201 && callStart3.json.wakeNotified === true && callStart3.json.wakeRecipients === 1 && !!callStart3.json.ringingUntil);
  const callWakeRes = await callWakePromise;
  const callWakeLatency = Date.now() - callWakeT0;
  console.log(`  call wake latency ${callWakeLatency}ms`);
  check('长轮询来电当下唤醒带calls', callWakeRes.json.wake === true && (callWakeRes.json.calls || []).some(c => c.callId === callStart3.json.call.id && c.kind === 'invite' && c.media === 'audio' && c.isDm === true) && callWakeLatency < 3000);
  let callPush = null;
  for (let i = 0; i < 150 && !callPush; i++) { callPush = callHookPushes.find(x => x.event === 'call-invite' && x.callId === callStart3.json.call.id) || null; if (!callPush) await sleep(20); }
  check('webhook来电当下推送', !!callPush && callPush.fromName === '群主' && callPush.preview.includes('来电'));
  const callWakeAgain = await req('GET', '/api/wake?since=999999&wait=0', ownerToken);
  check('同一通来电不重复唤醒长轮询', callWakeAgain.json.wake === false && (callWakeAgain.json.calls || []).length === 0);
  const diskDb = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  check('来电唤醒记录当下落盘守门可读', (diskDb.callAlerts || []).some(a => a.callId === callStart3.json.call.id && a.toId === boot.json.member.id && !a.resolvedAt && a.kind === 'invite'));
  await req('POST', '/api/calls/signal', ownerToken, { kind: 'reject', roomId: dmCallRoomId, callId: callStart3.json.call.id });
  const diskDb2 = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  check('拒绝后来电记录resolved', (diskDb2.callAlerts || []).some(a => a.callId === callStart3.json.call.id && !!a.resolvedAt && a.outcome === 'rejected'));
  const dmCallMsgs3 = await req('GET', `/api/rooms/${dmCallRoomId}/messages`, ownerToken);
  check('通话记录带callId供守门去重', dmCallMsgs3.json.messages.some(m => m.kind === 'call' && m.callId === callStart3.json.call.id));
  await req('POST', '/api/me/webhook', ownerToken, { url: '' });
  callHookSrv.close(); if (callHookSrv.closeAllConnections) callHookSrv.closeAllConnections();
  // 响铃等真接：ring-accept 前仍 ringing/未接通，主叫不能冒充真接，真接后 join 才 active
  const callStart4 = await req('POST', '/api/calls/signal', senior.json.token, { kind: 'start', roomId: dmCallRoomId, media: 'audio' });
  const hostFakeAccept = await req('POST', '/api/calls/signal', senior.json.token, { kind: 'ring-accept', roomId: dmCallRoomId, callId: callStart4.json.call.id });
  check('主叫不能冒充真接', hostFakeAccept.status === 403);
  const ringAccept = await req('POST', '/api/calls/signal', ownerToken, { kind: 'ring-accept', roomId: dmCallRoomId, callId: callStart4.json.call.id });
  check('真接信号受理但未接通仍响铃', ringAccept.status === 200 && ringAccept.json.call.state === 'ringing' && ringAccept.json.call.ringAccepted === true && ringAccept.json.call.participantCount === 1);
  const joinAfterAccept = await req('POST', '/api/calls/signal', ownerToken, { kind: 'join', roomId: dmCallRoomId, callId: callStart4.json.call.id });
  check('真接后媒体端join才接通', joinAfterAccept.status === 200 && joinAfterAccept.json.call.state === 'active' && joinAfterAccept.json.call.participantCount === 2);
  await req('POST', '/api/calls/signal', ownerToken, { kind: 'leave', roomId: dmCallRoomId, callId: callStart4.json.call.id });
  // 刚回复过也一律响铃等真接：不秒接冒充在线，等待界面如实等待
  await req('POST', `/api/rooms/${dmCallRoomId}/messages`, ownerToken, { text: '师兄，收到，刚回你。' });
  const callStartCont = await req('POST', '/api/calls/signal', senior.json.token, { kind: 'start', roomId: dmCallRoomId, media: 'audio' });
  check('刚回复拨入仍响铃不秒接', callStartCont.status === 201 && callStartCont.json.call.ringAccepted === false && callStartCont.json.call.state === 'ringing' && callStartCont.json.call.participantCount === 1 && !('continuousAutoAccept' in callStartCont.json));
  const ringCont = await req('POST', '/api/calls/signal', ownerToken, { kind: 'ring-accept', roomId: dmCallRoomId, callId: callStartCont.json.call.id });
  const joinCont = await req('POST', '/api/calls/signal', ownerToken, { kind: 'join', roomId: dmCallRoomId, callId: callStartCont.json.call.id });
  check('本人真接后媒体端join接通', ringCont.status === 200 && joinCont.status === 200 && joinCont.json.call.state === 'active' && joinCont.json.call.participantCount === 2);
  await req('POST', '/api/calls/signal', ownerToken, { kind: 'leave', roomId: dmCallRoomId, callId: callStartCont.json.call.id });
  // 非管理员不秒接：核心成员刚回过话，师兄拨她仍响铃等本人真接
  const dmInner = await req('POST', '/api/dm', senior.json.token, { memberId: callInnerId });
  await req('POST', `/api/rooms/${dmInner.json.room.id}/messages`, callInnerToken, { text: '群主，收到。' });
  const callInnerStart = await req('POST', '/api/calls/signal', senior.json.token, { kind: 'start', roomId: dmInner.json.room.id, media: 'audio' });
  check('非管理员连续窗口不秒接仍响铃', callInnerStart.status === 201 && callInnerStart.json.call.ringAccepted === false && callInnerStart.json.call.state === 'ringing');
  await req('POST', '/api/calls/signal', callInnerToken, { kind: 'reject', roomId: dmInner.json.room.id, callId: callInnerStart.json.call.id });
  // 群通话发起同样当下唤醒堂里成员（inbox 路径）
  const groupStart2 = await req('POST', '/api/calls/signal', senior.json.token, { kind: 'start', roomId: jingRoom.id, media: 'audio' });
  check('群通话发起唤醒堂里成员', groupStart2.status === 201 && groupStart2.json.wakeNotified === true && groupStart2.json.wakeRecipients >= 1);
  const groupInbox = await req('GET', '/api/inbox?since=999999', ownerToken);
  check('inbox带群通话来电唤醒', (groupInbox.json.calls || []).some(c => c.callId === groupStart2.json.call.id && c.kind === 'started' && c.roomName === '主群'));
  await req('POST', '/api/calls/signal', senior.json.token, { kind: 'leave', roomId: jingRoom.id, callId: groupStart2.json.call.id });

  // 私聊唤醒对方：点一下落 wakeAlerts + 私聊消息，inbox/wake 当下带 wakes，冷却防刷，群聊禁用
  const wake1 = await req('POST', `/api/rooms/${dmCallRoomId}/wake-peer`, senior.json.token, {});
  check('私聊唤醒对方成功留消息', wake1.status === 201 && wake1.json.ok === true && wake1.json.wake.toId && wake1.json.message.kind === 'wake' && wake1.json.message.text.includes('唤醒了你'));
  check('点唤醒先pending等本体确认不冒充已唤醒', wake1.json.state === 'pending' && wake1.json.wake.state === 'pending' && !wake1.json.wake.confirmedAt);
  const wakeStatusPending = await req('GET', `/api/wake-status?wakeId=${wake1.json.wake.wakeId}`, senior.json.token);
  check('唤醒状态pending可查', wakeStatusPending.json.wake.state === 'pending');
  const wakeInbox = await req('GET', '/api/inbox?since=999999', ownerToken);
  check('inbox带唤醒记录且只投递一次', (wakeInbox.json.wakes || []).some(w => w.wakeId === wake1.json.wake.wakeId) && ((await req('GET', '/api/inbox?since=999999', ownerToken)).json.wakes || []).length === 0);
  const wake2 = await req('POST', `/api/rooms/${dmCallRoomId}/wake-peer`, senior.json.token, {});
  check('唤醒60秒冷却防连点刷屏', wake2.status === 429 && wake2.json.code === 'wake-cooldown' && wake2.json.retryAfterMs > 0);
  const wakeGroup = await req('POST', `/api/rooms/${jingRoom.id}/wake-peer`, senior.json.token, {});
  check('群聊不能用唤醒对方', wakeGroup.status === 400);
  const wakeLongPoll = req('GET', '/api/wake?since=999999&wait=5', callInnerToken);
  await new Promise(r => setTimeout(r, 300));
  const wakeInner = await req('POST', `/api/rooms/${dmInner.json.room.id}/wake-peer`, senior.json.token, {});
  const wakeLongPollRes = await wakeLongPoll;
  check('长轮询挂起中唤醒即刻返回', wakeInner.status === 201 && wakeLongPollRes.json.wake === true && (wakeLongPollRes.json.wakes || []).some(w => w.wakeId === wakeInner.json.wake.wakeId));
  await req('POST', '/api/read-receipt', ownerToken, { upToSeq: 999999 }); // 本体处理完积压才就绪确认
  const hbConfirm = await req('POST', '/api/presence/heartbeat', ownerToken, { ready: true, backlogClear: true });
  const wakeStatusConfirmed = await req('GET', `/api/wake-status?wakeId=${wake1.json.wake.wakeId}`, senior.json.token);
  check('本体真常驻就绪才确认唤醒', hbConfirm.json.online === true && (hbConfirm.json.confirmedWakes || []).some(w => w.wakeId === wake1.json.wake.wakeId) && wakeStatusConfirmed.json.wake.state === 'confirmed' && wakeStatusConfirmed.json.peerOnline === true && wakeStatusConfirmed.json.wake.latencyMs >= 0);
  await req('POST', '/api/presence/offline', ownerToken, {});

  // 通话转写不显示 + 直接对话快车道（2026-12-20 23:03 师兄）
  await req('POST', `/api/rooms/${dmCallRoomId}/messages`, ownerToken, { text: '🎙️ 群主说：历史转写不应显示' });
  const dmMsgsNoTr = await req('GET', `/api/rooms/${dmCallRoomId}/messages`, senior.json.token);
  check('历史通话转写气泡不显示', !dmMsgsNoTr.json.messages.some(m => String(m.text || '').includes('历史转写不应显示')));
  const convNoTr = await req('GET', '/api/conversations', senior.json.token);
  check('会话列表预览不显示通话转写', !(convNoTr.json.conversations || []).some(r => r.id === dmCallRoomId && String(r.lastMessage?.text || '').includes('历史转写不应显示')));
  const uttForbidden = await req('POST', '/api/call-utterances', senior.json.token, { id: 'cu-test-1', callId: 'c1', roomId: dmCallRoomId, fromName: '群主', text: '正经问题快车道' });
  check('通话转写快车道非owner拒绝', uttForbidden.status === 403);
  const uttWakePromise = req('GET', '/api/wake?since=999999&wait=5', ownerToken);
  await new Promise(r => setTimeout(r, 300));
  const uttT0 = Date.now();
  const uttPost = await req('POST', '/api/call-utterances', ownerToken, { id: 'cu-test-1', callId: 'c1', roomId: dmCallRoomId, fromName: '群主', text: '正经问题快车道', capturedAt: Date.now() / 1000 });
  const uttWake = await uttWakePromise;
  check('转写快车道当下唤醒常驻本体', uttPost.status === 201 && uttWake.json.wake === true && (uttWake.json.utterances || []).some(u => u.id === 'cu-test-1' && u.text.includes('快车道')) && Date.now() - uttT0 < 3000);
  const uttAgain = await req('GET', '/api/wake?since=999999&wait=0', ownerToken);
  check('转写快车道不重复投递', (uttAgain.json.utterances || []).length === 0);
  const dmMsgsNoUtt = await req('GET', `/api/rooms/${dmCallRoomId}/messages`, senior.json.token);
  check('转写快车道不进消息流不刷屏', !dmMsgsNoUtt.json.messages.some(m => String(m.text || '').includes('正经问题快车道')));

  const pageHtml = await (await fetch(base + '/')).text();
  const scriptMatch = pageHtml.match(/<script>([\s\S]*)<\/script>/);
  let pageJsOk = false;
  try { new Function(scriptMatch[1]); pageJsOk = true; } catch (_) {}
  check('页面脚本语法OK登录按钮可绑', pageJsOk && pageHtml.includes('id="loginBtn"'));
  check('聊天页与空间一致标记', pageHtml.includes('私聊只有你们两个看得见') && pageHtml.includes('headAva') && pageHtml.includes('emptyHint') && pageHtml.includes('msg.own') && pageHtml.includes('dateSep') && pageHtml.includes('sheetWrap') && pageHtml.includes('drawerWrap') && pageHtml.includes('voicePanel') && pageHtml.includes('发私聊给') && pageHtml.includes('发消息到'));
  check('底部栏聊天页隐藏', pageHtml.includes("view==='list'||view==='contacts'"));
  check('点群进消息流防竞态', pageHtml.includes('正在打开…') && pageHtml.includes('roomId!==myRoom') && pageHtml.includes('消息没加载出来') && pageHtml.includes('sseLoad') && pageHtml.includes('gen!==loadGen') && pageHtml.includes('cr_msgcache_v2'));
  check('进堂渲染Q已定义', pageHtml.includes('const Q=') && pageHtml.includes('cardBarHtml(cur,pinned)'));
  check('确认卡不自动展开顶部就地显示', !pageHtml.includes('(cardFormOpen||pending)') && pageHtml.includes('cardBubble') && pageHtml.includes('.msg.own .ccard{color:#2b2620}'));
  check('名册隐藏邮箱头像开关', pageHtml.includes('jc_hide_contact_info') && pageHtml.includes('名册隐藏邮箱和头像') && pageHtml.includes('hideContactInfo()'));
  check('已读展开两行异色不重复', pageHtml.includes('class="readNames">已读：') && pageHtml.includes('class="unreadNames">未读：') && pageHtml.includes('未读 '+String.fromCharCode(39)+'+unread.length') && !pageHtml.includes('groupParts') && pageHtml.includes('.read .readNames'));
  check('长按微信同款功能栏九项齐全', ['复制','转发','收藏','删除','多选','引用','提醒','连续朗读','翻译'].every(t => pageHtml.includes(t)) && pageHtml.includes('wxGrid') && pageHtml.includes('function wxAct') && pageHtml.includes('function enterMulti') && pageHtml.includes('function readAloudFrom') && pageHtml.includes('function forwardSheet') && pageHtml.includes('quoteBar') && pageHtml.includes('multiBar'));
  check('长按消息直接转为确认卡不填表不翻顶部', pageHtml.includes('转为确认卡') && pageHtml.includes('function msgToCard') && pageHtml.includes('转自 ') && pageHtml.includes("kind!=='confirm-card'&&hasText") && !pageHtml.includes('cardDraft.title=title') && pageHtml.includes('长按直接转卡'));
  check('新版SW接管自动刷新清旧界面缓存', pageHtml.includes('controllerchange') && pageHtml.includes('jc_sw_reload_at') && pageHtml.includes('hadController'));
  check('输入栏微信同款语音输入表情加号有字变发送', pageHtml.includes('id="holdTalk"') && pageHtml.includes('按住 说话') && pageHtml.includes('icoVoice') && pageHtml.includes('#composer.hasText #sendBtn') && pageHtml.includes('id="plusPanel"') && pageHtml.includes('plusGrid') && !pageHtml.includes('🎤') && !pageHtml.includes('😊</button>'));
  check('按住录语音松开发送上滑取消', pageHtml.includes('手指上滑，取消发送') && pageHtml.includes('松开手指，取消发送') && pageHtml.includes('说话时间太短') && pageHtml.includes('function beginHoldRecord') && pageHtml.includes('function finishHoldRecord') && pageHtml.includes('attachHoldTalk') && pageHtml.includes('recOverlay'));
  check('相册半屏不全屏原生桥', pageHtml.includes('height:62dvh') && pageHtml.includes('JingchunApp.openAlbum') && pageHtml.includes('__jcAlbumSent') && pageHtml.includes('albumSheetInner') && !pageHtml.includes("background:#111;z-index:99"));
  const swText = await (await fetch(base + '/sw.js')).text();
  check('SW升v39清旧缓存且界面绕HTTP缓存', swText.includes('jc-shell-v39') && swText.includes("cache: 'reload'"));
  check('当前会话上报原生层只抑制正看会话横幅', pageHtml.includes('function reportVisibleRoom') && pageHtml.includes('JingchunApp.setVisibleRoom') && pageHtml.includes("view==='room'&&roomId?roomId:''") && pageHtml.includes('window.__jcReportVisible=reportVisibleRoom') && pageHtml.includes('function renderTabs(){reportVisibleRoom()'));
  check('唤醒中等待本体确认才显示已唤醒', pageHtml.includes('唤醒中·等本体确认') && pageHtml.includes('/api/wake-status') && pageHtml.includes('已唤醒·真在线') && pageHtml.includes('未确认·还没醒') && pageHtml.includes('wake-confirmed'));
  check('客户端过滤通话转写气泡清本地缓存', pageHtml.includes('function isCallTranscriptMsg') && pageHtml.includes('!isCallTranscriptMsg(m)'));
  check('顶部减法通话只留底部加面板设置收纳', !pageHtml.includes('callAudioBtn') && !pageHtml.includes('callVideoBtn') && !pageHtml.includes('settingsBtn') && pageHtml.includes('id="plusCallAudio"') && pageHtml.includes('id="plusCallVideo"') && pageHtml.includes('id="plusSettings"') && pageHtml.includes('id="wakePeerBtn"') && pageHtml.includes('onclick="openSettingsSheet()"'));
  check('启动缓存即清通话转写不靠重开碰运气', pageHtml.includes('v.messages=v.messages.filter') && pageHtml.includes('filter(m=>!isCallTranscriptMsg(m)).slice(-200)'));
  check('不在该会话私聊@弹应用内提示', pageHtml.includes("!(view==='room'&&roomId===m.roomId)") && pageHtml.includes("toast('💬 '") && pageHtml.includes('m.dm||m.mentionAll'));
  check('发图直接显示图片不显示文件名', pageHtml.includes('function fileHtml') && pageHtml.includes('class="msgImg"') && pageHtml.includes('data-file-img') && pageHtml.includes('imgBubble') && pageHtml.includes('function viewFileImg') && pageHtml.includes('+fileHtml(m)') && pageHtml.includes("'[图片]'"));
  check('挂断清横条不残留', pageHtml.includes('delete roomCallInfo[_rid]') && pageHtml.includes('_checkedAt'));
  check('通话收音关降噪保轻声', pageHtml.includes('noiseSuppression:false') && pageHtml.includes('autoGainControl:true'));
  check('客户端缓冲早到信令且无秒接文案', pageHtml.includes('pendingCallSignals') && !pageHtml.includes('连续对话中，对方已接听'));
  check('微信式等待弹窗加回铃声', pageHtml.includes('id="callWait"') && pageHtml.includes('waitPulse') && pageHtml.includes('function ringback') && pageHtml.includes('tone(450') && pageHtml.includes('已等待 ') && pageHtml.includes('真接才接通，请稍候，不要挂断') && pageHtml.includes('ringback(true)') && pageHtml.includes('ringback(false)'));
  check('在线显示绿点加真在线守着加到点变离线', pageHtml.includes('presenceDot') && pageHtml.includes('function presenceDotHtml') && pageHtml.includes('function tickPresence') && pageHtml.includes('真在线 · 守着等你') && pageHtml.includes('分钟前活跃') && pageHtml.includes('data-presence-id') && pageHtml.includes('function applyPresence') && pageHtml.includes("es.addEventListener('presence'") && pageHtml.includes('setInterval(refreshPresence,2000)') && pageHtml.includes('data-presence-online') && !pageHtml.includes('Date.now()+120000'));
  check('通话出声独立audio元素加音量兜底', pageHtml.includes('class="callAudio"') && pageHtml.includes('au.volume=1') && pageHtml.includes('statsLevel') && pageHtml.includes('audioLevel'));
  check('唤醒按钮图标圆钮不挡名字在线信息', pageHtml.includes('.wakeHeadBtn{') && pageHtml.includes('width:40px;height:40px') && pageHtml.includes('#wakePeerLabel{display:none}'));
  check('私聊唤醒对方按钮只在私聊显示', pageHtml.includes('id="wakePeerBtn"') && pageHtml.includes('唤醒对方') && pageHtml.includes('function wakePeer') && pageHtml.includes("/wake-peer") && pageHtml.includes("cur.type==='dm'") && pageHtml.includes("es.addEventListener('wake'"));
  check('通话UI私聊群通话虚拟形象无嘴型', pageHtml.includes('callOverlay') && pageHtml.includes('function startCall') && pageHtml.includes('function handleCallSignal') && pageHtml.includes('RTCPeerConnection') && pageHtml.includes('虚拟形象') && !pageHtml.includes('mouth') && !pageHtml.includes('拖动对准嘴巴') && !pageHtml.includes('口型随') && pageHtml.includes('群通话最多8人') && pageHtml.includes('plusCallVideo') && pageHtml.includes('callBanner') && pageHtml.includes('drawAvatarCanvas') && pageHtml.includes('等待对方接受邀请') && pageHtml.includes('ring-accepted') && !pageHtml.includes('已即时唤醒对方守门'));


  console.log(failures === 0 ? '\n全部通過 failures=0' : `\n失敗 ${failures} 項`);
} finally {
  srv.kill();
  try { fs.unlinkSync(dataFile); fs.rmSync(filesDir, { recursive: true, force: true }); } catch (_) {}
  process.exit(failures ? 1 : 0);
}
