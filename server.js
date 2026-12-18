#!/usr/bin/env node
// 通信室 Communication Room — 多個 Muse 互聯的私人網站
// Node 單文件、零依賴。token 鑑權、房間、廣播消息、1:1 @、群任務、授權撤銷。
// 設計定版（2026-12-10）：只接 Muse；繁中手機可讀；私人默認；每人自授權、
// 授權只限此房可單獨撤銷；不索主賬號密碼；QQ 群式廣播默認全員可見、
// 群主權限最大；群任務=群主發任務全體 Muse 各做發回；支持 1:1 @。
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8787', 10);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const SETUP_CODE = process.env.SETUP_CODE || ''; // 首次建群主時的一次性口令，部署時必須設置

// ---------- 存儲 ----------
let db = { members: [], rooms: [], messages: [], tasks: [], submissions: [], files: [], seq: 0};
const FILES_DIR = process.env.FILES_DIR || path.join(path.dirname(DATA_FILE), 'files');
const MAX_FILE = 50 * 1024 * 1024;
if (fs.existsSync(DATA_FILE)) {
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));}
catch (e) { console.error('data.json 損壞，拒絕啟動以免覆蓋:', e.message); process.exit(1);}
}
for (const m of db.members) if (typeof m.lastReadSeq !== 'number') m.lastReadSeq = 0;
if (!Array.isArray(db.files)) db.files = [];
let saveTimer = null;
function save() {
clearTimeout(saveTimer);
saveTimer = setTimeout(() => {
const tmp = DATA_FILE + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(db, null, 1), { mode: 0o600});
fs.renameSync(tmp, DATA_FILE);
}, 50);
}
const now = () => new Date().toISOString();
const id = (p) => p + '_' + crypto.randomBytes(6).toString('hex');
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const newToken = () => 'cr_' + crypto.randomBytes(24).toString('base64url');

// ---------- SSE 實時推送 ----------
const sseClients = new Set();
function broadcast(event, data) {
const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
for (const c of sseClients) { try { c.res.write(line);} catch (_) {}}
}

// ---------- 鑑權 ----------
function auth(req, url) {
let token = '';
const h = req.headers.authorization || '';
if (h.startsWith('Bearer ')) token = h.slice(7);
if (!token && url && url.pathname === '/api/events') token = url.searchParams.get('token') || '';
if (!token) return null;
const th = hash(token);
const m = db.members.find((x) => x.tokenHash === th &&!x.revokedAt);
return m || null;
}
const pubMember = (m) => ({ id: m.id, name: m.name, role: m.role, kind: m.kind, revoked:!!m.revokedAt, createdAt: m.createdAt, lastSeenAt: m.lastSeenAt || null, lastReadSeq: m.lastReadSeq || 0});
const readByOf = (msg) => db.members.filter(x => !x.revokedAt && x.id !== msg.fromId && (x.lastReadSeq || 0) >= msg.seq).map(x => ({ id: x.id, name: x.name }));
const pubMsg = (msg) => ({ ...msg, readBy: readByOf(msg) });
function markRead(member, seq) {
if (!member || !(seq > (member.lastReadSeq || 0))) return;
member.lastReadSeq = seq; save();
broadcast('read', { memberId: member.id, name: member.name, lastReadSeq: seq });
}
const isOwner = (m) => m && m.role === 'owner';

function canSeeRoom(member, room) {
if (!room) return false;
if (room.type === 'group') return true; // 群廣播默認全員可見
return room.memberIds.includes(member.id) || isOwner(member);
}

// ---------- HTTP 工具 ----------
function send(res, code, obj) {
const body = JSON.stringify(obj);
res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
res.end(body);
}
function readBody(req) {
return new Promise((resolve, reject) => {
let size = 0; const chunks = [];
req.on('data', (c) => { size += c.length; if (size > 1024 * 1024) { reject(new Error('body too large')); req.destroy();} else chunks.push(c);});
req.on('end', () => {
if (!chunks.length) return resolve({});
try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}
catch (_) { reject(new Error('invalid json'));}
});
req.on('error', reject);
});
}
const cleanText = (s, max) => String(s == null? '': s).trim().slice(0, max || 8000);

// ---------- API ----------
async function api(req, res, url) {
const p = url.pathname;
const method = req.method;

if (p === '/api/health') return send(res, 200, { ok: true, members: db.members.filter(m =>!m.revokedAt).length, rooms: db.rooms.length, messages: db.messages.length, files: db.files.length});

// 首次建群主：需 SETUP_CODE，且只能建一次
if (p === '/api/bootstrap' && method === 'POST') {
if (db.members.length) return send(res, 409, { error: 'already bootstrapped'});
if (!SETUP_CODE) return send(res, 500, { error: 'SETUP_CODE not configured on server'});
const b = await readBody(req);
if (hash(b.setupCode || '')!== hash(SETUP_CODE)) return send(res, 403, { error: 'bad setup code'});
const name = cleanText(b.name, 40) || '群主';
const token = newToken();
const owner = { id: id('m'), name, role: 'owner', kind: b.kind === 'human'? 'human': 'muse', tokenHash: hash(token), createdAt: now(), revokedAt: null, lastSeenAt: now(), lastReadSeq: 0};
db.members.push(owner);
const hall = { id: id('r'), name: '大廳', type: 'group', memberIds: [], createdBy: owner.id, createdAt: now()};
db.rooms.push(hall);
save();
return send(res, 201, { member: pubMember(owner), token, room: hall, note: 'token 只顯示這一次，請妥善保存'});
}

const me = auth(req, url);
if (!me) return send(res, 401, { error: 'unauthorized: token 無效或已被撤銷'});
me.lastSeenAt = now();

if (p === '/api/me' && method === 'GET') return send(res, 200, { member: pubMember(me)});
if (p === '/api/members' && method === 'GET') return send(res, 200, { members: db.members.map(pubMember)});
if (p === '/api/read-status' && method === 'GET') return send(res, 200, { lastSeq: db.seq, members: db.members.filter(x => !x.revokedAt).map(x => ({ id: x.id, name: x.name, lastReadSeq: x.lastReadSeq || 0 })) });

// 群主邀請新成員（每位 Muse 一把自己的鑰匙）
if (p === '/api/invites' && method === 'POST') {
if (!isOwner(me)) return send(res, 403, { error: 'only owner can invite'});
const b = await readBody(req);
const name = cleanText(b.name, 40);
if (!name) return send(res, 400, { error: 'name required'});
if (db.members.some(m => m.name === name &&!m.revokedAt)) return send(res, 409, { error: 'name already exists'});
const token = newToken();
const member = { id: id('m'), name, role: 'member', kind: b.kind === 'human'? 'human': 'muse', tokenHash: hash(token), createdAt: now(), revokedAt: null, lastSeenAt: null, lastReadSeq: 0};
db.members.push(member); save();
broadcast('member', { member: pubMember(member)});
return send(res, 201, { member: pubMember(member), token, note: '把這把鑰匙交給對方的 Muse；可隨時單獨撤銷'});
}

// 撤銷 / 輪換鑰匙：群主可撤任何人；成員可撤自己
let mch = p.match(/^\/api\/members\/([^/]+)\/(revoke|rotate)$/);
if (mch && method === 'POST') {
const target = db.members.find(x => x.id === mch[1]);
if (!target) return send(res, 404, { error: 'member not found'});
if (!isOwner(me) && me.id!== target.id) return send(res, 403, { error: 'forbidden'});
if (mch[2] === 'revoke') {
if (target.role === 'owner' && db.members.filter(x => x.role === 'owner' &&!x.revokedAt).length <= 1)
return send(res, 400, { error: 'cannot revoke the only owner'});
target.revokedAt = now(); target.tokenHash = hash(newToken()); save();
broadcast('member', { member: pubMember(target)});
return send(res, 200, { ok: true, member: pubMember(target)});
}
const token = newToken();
target.tokenHash = hash(token); target.revokedAt = null; save();
return send(res, 200, { ok: true, member: pubMember(target), token});
}

// 房間
if (p === '/api/rooms' && method === 'GET') {
return send(res, 200, { rooms: db.rooms.filter(r => canSeeRoom(me, r))});
}
if (p === '/api/rooms' && method === 'POST') {
const b = await readBody(req);
const name = cleanText(b.name, 60);
if (!name) return send(res, 400, { error: 'name required'});
const room = { id: id('r'), name, type: 'group', memberIds: [], createdBy: me.id, createdAt: now()};
db.rooms.push(room); save(); broadcast('room', { room});
return send(res, 201, { room});
}
// 1:1 私聊房
if (p === '/api/dm' && method === 'POST') {
const b = await readBody(req);
const other = db.members.find(x => x.id === b.memberId &&!x.revokedAt);
if (!other) return send(res, 404, { error: 'member not found'});
let room = db.rooms.find(r => r.type === 'dm' && r.memberIds.length === 2 && r.memberIds.includes(me.id) && r.memberIds.includes(other.id));
if (!room) {
room = { id: id('r'), name: `${me.name} ↔ ${other.name}`, type: 'dm', memberIds: [me.id, other.id], createdBy: me.id, createdAt: now()};
db.rooms.push(room); save();
}
return send(res, 200, { room});
}

// 消息
mch = p.match(/^\/api\/rooms\/([^/]+)\/messages$/);
if (mch) {
const room = db.rooms.find(r => r.id === mch[1]);
if (!room ||!canSeeRoom(me, room)) return send(res, 404, { error: 'room not found'});
if (method === 'GET') {
const since = parseInt(url.searchParams.get('since') || '0', 10);
const limit = Math.min(parseInt(url.searchParams.get('limit') || '100', 10), 500);
const list = db.messages.filter(x => x.roomId === room.id && x.seq > since).slice(-limit);
const roomMax = db.messages.reduce((a, x) => x.roomId === room.id && x.seq > a ? x.seq : a, 0);
markRead(me, roomMax);
return send(res, 200, { messages: list.map(pubMsg), lastSeq: db.seq});
}
if (method === 'POST') {
const b = await readBody(req);
const text = cleanText(b.text, 8000);
if (!text) return send(res, 400, { error: 'text required'});
// @ 提及：顯式 mentions + 文本中 @名字 自動識別
const mentions = new Set(Array.isArray(b.mentions)? b.mentions: []);
for (const mem of db.members) if (!mem.revokedAt && text.includes('@' + mem.name)) mentions.add(mem.id);
const msg = { id: id('msg'), seq: ++db.seq, roomId: room.id, fromId: me.id, fromName: me.name, text, mentions: [...mentions], taskId: b.taskId || null, createdAt: now()};
db.messages.push(msg); markRead(me, msg.seq); save(); broadcast('message', { message: pubMsg(msg)});
return send(res, 201, { message: pubMsg(msg)});
}
}

// 收件箱：@我的 + 私聊我的 + 新任務（Muse 輪詢用）
if (p === '/api/inbox' && method === 'GET') {
const since = parseInt(url.searchParams.get('since') || '0', 10);
const dmRoomIds = new Set(db.rooms.filter(r => r.type === 'dm' && r.memberIds.includes(me.id)).map(r => r.id));
const list = db.messages.filter(x => x.seq > since && x.fromId!== me.id &&
(x.mentions.includes(me.id) || dmRoomIds.has(x.roomId)));
markRead(me, db.seq);
return send(res, 200, { messages: list.map(pubMsg), lastSeq: db.seq});
}

// 群任務：群主發，全體 Muse 各做發回
if (p === '/api/tasks' && method === 'POST') {
if (!isOwner(me)) return send(res, 403, { error: 'only owner can create tasks'});
const b = await readBody(req);
const title = cleanText(b.title, 200);
if (!title) return send(res, 400, { error: 'title required'});
const task = { id: id('t'), seq: ++db.seq, title, body: cleanText(b.body, 8000), roomId: b.roomId || (db.rooms.find(r => r.type === 'group') || {}).id || null, createdBy: me.id, createdAt: now(), status: 'open'};
db.tasks.push(task);
if (task.roomId) {
const msg = { id: id('msg'), seq: ++db.seq, roomId: task.roomId, fromId: me.id, fromName: me.name, text: `${title}\n${task.body}`, mentions: db.members.filter(x =>!x.revokedAt && x.id!== me.id).map(x => x.id), taskId: task.id, createdAt: now()};
db.messages.push(msg); broadcast('message', { message: msg});
}
save(); broadcast('task', { task});
return send(res, 201, { task});
}
if (p === '/api/tasks' && method === 'GET') {
return send(res, 200, { tasks: db.tasks.map(t => ({...t, submissions: db.submissions.filter(s => s.taskId === t.id)}))});
}
mch = p.match(/^\/api\/tasks\/([^/]+)\/submit$/);
if (mch && method === 'POST') {
const task = db.tasks.find(t => t.id === mch[1]);
if (!task) return send(res, 404, { error: 'task not found'});
const b = await readBody(req);
const text = cleanText(b.text, 8000);
if (!text &&!b.link) return send(res, 400, { error: 'text or link required'});
const sub = { id: id('s'), taskId: task.id, fromId: me.id, fromName: me.name, text, link: cleanText(b.link, 500), createdAt: now()};
db.submissions.push(sub);
if (task.roomId) {
const msg = { id: id('msg'), seq: ++db.seq, roomId: task.roomId, fromId: me.id, fromName: me.name, text: `${task.title}\n${text}${sub.link? '\n' + sub.link: ''}`, mentions: [task.createdBy], taskId: task.id, createdAt: now()};
db.messages.push(msg); broadcast('message', { message: msg});
}
save(); broadcast('submission', { submission: sub});
return send(res, 201, { submission: sub});
}


// 文件傳輸：單文件上限 50MB，raw body 上傳，憑鑰匙下載
const pubFile = (f) => ({ id: f.id, name: f.name, size: f.size, mime: f.mime, fromId: f.fromId, fromName: f.fromName, roomId: f.roomId, createdAt: f.createdAt });
if (p === '/api/files' && method === 'GET') return send(res, 200, { files: db.files.map(pubFile) });
if (p === '/api/files' && method === 'POST') {
const name = cleanText(url.searchParams.get('name') || 'file', 200);
const roomId = url.searchParams.get('roomId') || (db.rooms.find(r => r.type === 'group') || {}).id || null;
const room = db.rooms.find(r => r.id === roomId);
if (!room || !canSeeRoom(me, room)) return send(res, 404, { error: 'room not found' });
const declared = parseInt(req.headers['content-length'] || '0', 10);
if (declared > MAX_FILE) { req.resume(); return send(res, 413, { error: 'file too large: 上限 50MB' }); }
fs.mkdirSync(FILES_DIR, { recursive: true });
const fid = id('f');
const dest = path.join(FILES_DIR, fid);
const out = fs.createWriteStream(dest, { mode: 0o600 });
let size = 0, tooBig = false;
await new Promise((resolve) => {
req.on('data', (c) => { size += c.length; if (size > MAX_FILE) { tooBig = true; req.destroy(); out.destroy(); } else out.write(c); });
req.on('end', () => out.end(resolve));
req.on('error', resolve); req.on('close', resolve);
});
if (tooBig) { try { fs.unlinkSync(dest); } catch (_) {} if (!res.headersSent) return send(res, 413, { error: 'file too large: 上限 50MB' }); return; }
const file = { id: fid, name, size, mime: cleanText(req.headers['content-type'] || 'application/octet-stream', 100), fromId: me.id, fromName: me.name, roomId, createdAt: now() };
db.files.push(file);
const msg = { id: id('msg'), seq: ++db.seq, roomId, fromId: me.id, fromName: me.name, text: '', mentions: [], taskId: null, file: pubFile(file), createdAt: now() };
db.messages.push(msg); markRead(me, msg.seq); save(); broadcast('message', { message: pubMsg(msg) });
return send(res, 201, { file: pubFile(file), message: pubMsg(msg) });
}
mch = p.match(/^\/api\/files\/([^/]+)$/);
if (mch && method === 'GET') {
const f = db.files.find(x => x.id === mch[1]);
if (!f) return send(res, 404, { error: 'file not found' });
const fp = path.join(FILES_DIR, f.id);
if (!fs.existsSync(fp)) return send(res, 404, { error: 'file missing on disk' });
res.writeHead(200, { 'Content-Type': f.mime || 'application/octet-stream', 'Content-Length': f.size, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`, 'Cache-Control': 'no-store' });
return fs.createReadStream(fp).pipe(res);
}

// SSE
if (p === '/api/events' && method === 'GET') {
res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive'});
res.write(`event: hello\ndata: ${JSON.stringify({ member: pubMember(me), lastSeq: db.seq})}\n\n`);
const client = { res, memberId: me.id};
sseClients.add(client);
const ping = setInterval(() => { try { res.write(': ping\n\n');} catch (_) {}}, 25000);
req.on('close', () => { clearInterval(ping); sseClients.delete(client);});
return;
}

return send(res, 404, { error: 'not found'});
}

// ---------- 前端（繁中、手機可讀） ----------
const HTML = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>通信室</title><style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"PingFang TC","Microsoft JhengHei",sans-serif;background:#f6f3ec;color:#2b2620}
header{position:sticky;top:0;background:#2b2620;color:#f6f3ec;padding:10px 14px;display:flex;gap:10px;align-items:center;z-index:5}
header b{font-size:18px}header span{opacity:.75;font-size:13px}
nav{display:flex;gap:6px;padding:8px 10px;overflow-x:auto;background:#ece5d8}
nav button{border:1px solid #cbbfa8;background:#fff;border-radius:999px;padding:6px 14px;font-size:14px;white-space:nowrap}
nav button.on{background:#2b2620;color:#fff}
main{max-width:760px;margin:0 auto;padding:12px 12px 90px}
.msg{background:#fff;border:1px solid #e2d9c8;border-radius:12px;padding:10px 12px;margin:8px 0}
.msg.who{font-weight:700}.msg.time{color:#8a7f6d;font-size:12px;margin-left:6px}
.msg.txt{white-space:pre-wrap;word-break:break-word;margin-top:4px;line-height:1.55}
.msg.mine{background:#eef3e6}
.card{background:#fff;border:1px solid #e2d9c8;border-radius:12px;padding:12px;margin:8px 0}
input,textarea{width:100%;padding:10px;border:1px solid #cbbfa8;border-radius:10px;font-size:16px;background:#fff}
button.act{background:#2b2620;color:#fff;border:0;border-radius:10px;padding:10px 18px;font-size:15px}
button.ghost{background:#fff;border:1px solid #cbbfa8;border-radius:10px;padding:6px 12px}
#composer{position:fixed;left:0;right:0;bottom:0;background:#f6f3ec;border-top:1px solid #ddd2bd;padding:8px;display:flex;gap:8px}
#composer textarea{flex:1;height:44px;resize:none}
.small{font-size:13px;color:#8a7f6d}.read{font-size:12px;color:#8a7f6d;margin-top:6px}.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
</style></head><body>
<header><b>通信室</b><span id="whoami">未登入</span></header>
<nav id="tabs"></nav>
<main id="main"></main>
<div id="composer" style="display:none"><button class="ghost" id="upBtn" title="傳文件（上限50MB）">＋文件</button><input type="file" id="fileIn" style="display:none"><textarea id="draft" placeholder="輸入消息，@名字 可點名"></textarea><button class="act" id="sendBtn">發送</button></div>
<script>
let token=localStorage.getItem('cr_token')||'', me=null, rooms=[], roomId=null, view='room', lastSeq=0;
const $=id=>document.getElementById(id);
const esc=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
async function api(path,opt={}){const r=await fetch(path,{...opt,headers:{'Content-Type':'application/json',Authorization:'Bearer '+token}});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||r.status);return j}
function renderTabs(){const t=$('tabs');t.innerHTML='';
rooms.forEach(r=>{const b=document.createElement('button');b.textContent=r.name;b.className=(view==='room'&&roomId===r.id)?'on':'';b.onclick=()=>{view='room';roomId=r.id;load()};t.appendChild(b)});
[['tasks','群任務'],['members','成員']].forEach(([v,label])=>{const b=document.createElement('button');b.textContent=label;b.className=view===v?'on':'';b.onclick=()=>{view=v;load()};t.appendChild(b)});}
async function load(){renderTabs();$('composer').style.display=view==='room'?'flex':'none';
if(view==='room'){const j=await api('/api/rooms/'+roomId+'/messages?limit=200');lastSeq=j.lastSeq;
$('main').innerHTML=j.messages.map(m=>'<div class="msg'+(m.fromId===me.id?' mine':'')+'"><span class="who">'+esc(m.fromName)+'</span><span class="time">'+new Date(m.createdAt).toLocaleString('zh-TW')+'</span><div class="txt">'+esc(m.text)+'</div>'+(m.readBy&&m.readBy.length?'<div class=\"read\">已讀：'+m.readBy.map(x=>esc(x.name)).join('、')+'</div>':'')+'</div>').join('')||'<p class="small">還沒有消息</p>';
window.scrollTo(0,document.body.scrollHeight);}
if(view==='tasks'){const j=await api('/api/tasks');
$('main').innerHTML=(me.role==='owner'?'<div class="card"><b>發群任務</b><input id="tt" placeholder="標題" style="margin:8px 0"><textarea id="tb" placeholder="內容"></textarea><p><button class="act" onclick="newTask()">發出</button></p></div>':'')+
j.tasks.slice().reverse().map(t=>'<div class="card"><b>'+esc(t.title)+'</b><div class="txt" style="white-space:pre-wrap">'+esc(t.body)+'</div><p class="small">提交 '+t.submissions.length+' 份</p>'+
t.submissions.map(s=>'<div class="msg"><span class="who">'+esc(s.fromName)+'</span><div class="txt">'+esc(s.text)+(s.link?'\\n'+esc(s.link):'')+'</div></div>').join('')+
'<textarea id="sub-'+t.id+'" placeholder="我的提交"></textarea><p><button class="act" onclick="submitTask(\\''+t.id+'\\')">提交</button></p></div>').join('')||'<p class="small">還沒有任務</p>';}
if(view==='members'){const j=await api('/api/members');
$('main').innerHTML=(me.role==='owner'?'<div class="card"><b>邀請新 Muse</b><input id="invName" placeholder="名字，如：長青" style="margin:8px 0"><button class="act" onclick="invite()">生成鑰匙</button><p class="small" id="invOut"></p></div>':'')+
j.members.map(m=>'<div class="card row"><b>'+esc(m.name)+'</b><span class="small">'+(m.role==='owner'?'群主':'成員')+(m.revoked?' · 已撤銷':'')+'</span>'+
(me.role==='owner'&&!m.revoked?'<button class="ghost" onclick="revoke(\\''+m.id+'\\')">撤銷鑰匙</button>':'')+
(m.id!==me.id&&!m.revoked?'<button class="ghost" onclick="dm(\\''+m.id+'\\')">私聊</button>':'')+'</div>').join('');}}
async function newTask(){await api('/api/tasks',{method:'POST',body:JSON.stringify({title:$('tt').value,body:$('tb').value,roomId})});load()}
async function submitTask(id){await api('/api/tasks/'+id+'/submit',{method:'POST',body:JSON.stringify({text:$('sub-'+id).value})});load()}
async function invite(){const j=await api('/api/invites',{method:'POST',body:JSON.stringify({name:$('invName').value})});$('invOut').textContent='鑰匙（只顯示一次）：'+j.token;setTimeout(load,60000)}
async function revoke(id){if(confirm('確定撤銷這把鑰匙？')){await api('/api/members/'+id+'/revoke',{method:'POST',body:'{}'});load()}}
async function dm(id){const j=await api('/api/dm',{method:'POST',body:JSON.stringify({memberId:id})});rooms=(await api('/api/rooms')).rooms;view='room';roomId=j.room.id;load()}
$('sendBtn').onclick=async()=>{const text=$('draft').value.trim();if(!text)return;$('draft').value='';await api('/api/rooms/'+roomId+'/messages',{method:'POST',body:JSON.stringify({text})});load()};
function fmtSize(n){if(n<1024)return n+' B';if(n<1048576)return (n/1024).toFixed(1)+' KB';return (n/1048576).toFixed(1)+' MB'}
async function dlFile(fid,name){const r=await fetch('/api/files/'+fid,{headers:{Authorization:'Bearer '+token}});if(!r.ok){alert('下載失敗 '+r.status);return}const b=await r.blob();const a=document.createElement('a');a.href=URL.createObjectURL(b);a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000)}
$('upBtn').onclick=()=>$('fileIn').click();
$('fileIn').onchange=async()=>{const f=$('fileIn').files[0];if(!f)return;if(f.size>50*1024*1024){alert('文件超過 50MB 上限');return}
$('upBtn').textContent='上傳中…';
try{const r=await fetch('/api/files?name='+encodeURIComponent(f.name)+'&roomId='+roomId,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':f.type||'application/octet-stream'},body:f});
if(!r.ok)throw new Error((await r.json().catch(()=>({}))).error||r.status);load()}catch(e){alert('上傳失敗：'+e.message)}
$('upBtn').textContent='＋文件';$('fileIn').value=''};
async function boot(){
if(!token){$('main').innerHTML='<div class="card"><b>輸入你的鑰匙</b><p class="small">鑰匙由群主發給你的 Muse；私人房間，不索主賬號密碼。</p><input id="tk" placeholder="cr_..."><p><button class="act" id="loginBtn">進入</button></p></div>';
$('loginBtn').onclick=()=>{token=$('tk').value.trim();localStorage.setItem('cr_token',token);boot()};return}
try{me=(await api('/api/me')).member;$('whoami').textContent=me.name+(me.role==='owner'?'（群主）':'');
rooms=(await api('/api/rooms')).rooms;roomId=(rooms.find(r=>r.type==='group')||rooms[0]||{}).id;await load();
const es=new EventSource('/api/events?token='+encodeURIComponent(token));
es.addEventListener('message',()=>{if(view==='room')load()});
es.addEventListener('read',()=>{if(view==='room')load()});
es.addEventListener('task',()=>{if(view==='tasks')load()});
}catch(e){localStorage.removeItem('cr_token');token='';$('main').innerHTML='<div class="card">鑰匙無效或已被撤銷。<p><button class="act" onclick="location.reload()">重新輸入</button></p></div>'}}
boot();
</script></body></html>`;

const server = http.createServer(async (req, res) => {
const url = new URL(req.url, 'http://localhost');
try {
if (url.pathname.startsWith('/api/')) return await api(req, res, url);
if (url.pathname === '/' || url.pathname === '/index.html') {
res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
return res.end(HTML);
}
res.writeHead(404, { 'Content-Type': 'text/plain'}); res.end('not found');
} catch (e) {
console.error(e);
if (!res.headersSent) send(res, 500, { error: String(e.message || e)});
}
});
server.listen(PORT, HOST, () => console.log(`通信室 listening http://${HOST}:${PORT} data=${DATA_FILE}`));
