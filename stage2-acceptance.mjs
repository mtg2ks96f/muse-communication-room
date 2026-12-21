// 通信室阶段二白名单矩阵验收（隔离数据，独立执行）：
// node stage2-acceptance.mjs （可选 ACCEPT2_PORT=18933）
// 覆盖私聊/群@他人/群直@/自己发/closing/guard-alert/card-notice/
// call-transcript/voice/file/sticker/群@组/mentionAll + 已投递已读分离
import { spawn} from 'child_process';
import fs from 'fs'; import os from 'os'; import path from 'path';
const port = Number(process.env.ACCEPT2_PORT || 18933);
const base = `http://127.0.0.1:${port}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-stage2-'));
const dataFile = path.join(dir, 'data.json');
let failures = 0;
const check = (n, c, e='') => { console.log((c?'PASS':'FAIL')+' '+n+(e?' '+e:'')); if(!c) failures++;};
const sleep = ms => new Promise(r=>setTimeout(r,ms));
function start(){ return spawn('node',['server.js'],{cwd:new URL('.',import.meta.url).pathname,
env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DATA_FILE:dataFile,FILES_DIR:path.join(dir,'files'),
TRACE_FILE:path.join(dir,'trace.jsonl'),SETUP_CODE:'accept2-setup',PRESENCE_UNREAD_STALE_MS:'1000'},
stdio:['ignore','pipe','pipe']});}
async function health(){ for(let i=0;i<60;i++){ try{const r=await fetch(base+'/api/health'); if(r.ok) return true;}catch(_){} await sleep(100);} return false;}
async function req(m,p,t,b){ const r=await fetch(base+p,{method:m,headers:{'Content-Type':'application/json',...(t?{Authorization:'Bearer '+t}:{})},body:b?JSON.stringify(b):undefined});
return {status:r.status,json:await r.json().catch(()=>({}))};}
let srv=start();
try{
check('隔离服务启动', await health());
const boot=await req('POST','/api/bootstrap',null,{name:'管理员',setupCode:'accept2-setup'});
const ownerTok=boot.json.token, ownerId=boot.json.member.id;
const senior=await req('POST','/api/invites',ownerTok,{name:'群主',kind:'human',email:'s@example.com'});
const a=await req('POST','/api/invites',ownerTok,{name:'长乐',email:'a@example.com'});
const b=await req('POST','/api/invites',ownerTok,{name:'长宁',email:'b@example.com'});
const seniorTok=senior.json.token, aTok=a.json.token;
const aId=a.json.member.id, bId=b.json.member.id, seniorId=senior.json.member.id;
const dm=await req('POST','/api/dm',seniorTok,{memberId:ownerId});
const dmId=dm.json.room.id;
const rooms=await req('GET','/api/rooms',ownerTok);
const hall=(rooms.json.rooms||[]).find(r=>r.hall==='jingchun');
check('主群存在',!!hall);
// API 新消息 meta: closing 自动标准化
const dmA=await req('POST','/api/dm',aTok,{memberId:ownerId});
const closingApi=await req('POST',`/api/rooms/${dmA.json.room.id}/messages`,aTok,{text:'晚安，我守着，有事叫我'});
check('新closing消息带meta.category=closing', closingApi.json.message?.meta?.system===true && closingApi.json.message?.meta?.category==='closing',
JSON.stringify(closingApi.json.message?.meta||null));
// 已投递/已读分离 + 发送不误标
const dmMsg=await req('POST',`/api/rooms/${dmId}/messages`,seniorTok,{text:'私聊真消息，待处理'});
const dmSeq=dmMsg.json.message.seq;
await req('GET',`/api/inbox?since=${dmSeq-1}`,ownerTok); // 拉取只投递
let me=await req('GET','/api/me',ownerTok);
check('拉取只记已投递不标已读', (me.json.member.lastReadSeq||0) < dmSeq, `lastReadSeq=${me.json.member.lastReadSeq} dmSeq=${dmSeq}`);
await req('POST',`/api/rooms/${dmId}/messages`,ownerTok,{text:'先回一句但未回执'});
me=await req('GET','/api/me',ownerTok);
check('发送不误标对方消息已读', (me.json.member.lastReadSeq||0) < dmSeq, `lastReadSeq=${me.json.member.lastReadSeq}`);
await req('POST','/api/read-receipt',ownerTok,{seqs:[dmSeq,closingApi.json.message.seq]});
me=await req('GET','/api/me',ownerTok);
check('read-receipt后才标已读', (me.json.member.lastReadSeq||0) >= dmSeq);
// 停服种入矩阵消息（旧标记/新meta/各kind），重启后查 blockedBy
await sleep(400); srv.kill('SIGTERM'); await sleep(500);
const db=JSON.parse(fs.readFileSync(dataFile,'utf8'));
db.seq=Math.max(db.seq||0,...db.messages.map(m=>m.seq||0));
 const old=new Date(Date.now()-10000).toISOString();
const cases=[]; // [name, expectBlocker, msgFields]
const add=(name,exp,f)=>{ const seq=++db.seq; db.messages.push({id:'msg_seed'+seq,seq,createdAt:old,mentions:[],groupMentions:[],taskId:null,...f}); cases.push([name,exp,seq]);};
add('私聊text',true,{roomId:dmId,fromId:seniorId,fromName:'群主',kind:'text',text:'私聊积压'});
add('私聊voice',true,{roomId:dmId,fromId:seniorId,fromName:'群主',kind:'voice',text:'',voice:{id:'v1',ext:'webm'}});
add('私聊file',true,{roomId:dmId,fromId:seniorId,fromName:'群主',kind:'file',text:'',file:{id:'f1',name:'x.jpg',size:1,mime:'image/jpeg'}});
add('私聊sticker',true,{roomId:dmId,fromId:seniorId,fromName:'群主',kind:'sticker',text:'',sticker:{id:'s1'}});
add('群@他人',false,{roomId:hall.id,fromId:aId,fromName:'长乐',kind:'text',text:'@长宁 看一下',mentions:[bId]});
add('群直@本人',true,{roomId:hall.id,fromId:aId,fromName:'长乐',kind:'text',text:'@管理员 看一下',mentions:[ownerId]});
add('群@组',false,{roomId:hall.id,fromId:aId,fromName:'长乐',kind:'text',text:'@核心成员 看一下',mentions:[ownerId,bId],groupMentions:['inner']});
add('mentionAll',false,{roomId:hall.id,fromId:seniorId,fromName:'群主',kind:'text',text:'@所有人 通知',mentions:[ownerId],mentionAll:true});
add('自己发私聊',false,{roomId:dmId,fromId:ownerId,fromName:'管理员',kind:'text',text:'自发不堵'});
add('closing新meta',false,{roomId:dmId,fromId:aId,fromName:'长乐',kind:'text',text:'晚安守着',meta:{system:true,category:'closing'}});
add('closing旧文本',false,{roomId:dmId,fromId:aId,fromName:'长乐',kind:'text',text:'晚安，我守着'});
add('guard-alert新meta',false,{roomId:dmId,fromId:ownerId,fromName:'管理员',kind:'text',text:'守门自愈提醒',mentions:[ownerId],meta:{system:true,category:'guard-alert'}});
add('guard-alert旧标记',false,{roomId:dmId,fromId:aId,fromName:'长乐',kind:'text',text:'守门自愈提醒',guardAlert:true});
add('card-notice新meta',false,{roomId:hall.id,fromId:aId,fromName:'长乐',kind:'text',text:'请领受',cardId:'cc_x',mentions:[ownerId],meta:{system:true,category:'card-notice'}});
add('card-notice旧标记',false,{roomId:hall.id,fromId:aId,fromName:'长乐',kind:'text',text:'请领受',cardId:'cc_y',mentions:[ownerId]});
add('call-transcript新meta',false,{roomId:dmId,fromId:seniorId,fromName:'群主',kind:'text',text:'🎙️ 群主说：你好',meta:{system:true,category:'call-transcript'}});
add('call-transcript旧文本',false,{roomId:dmId,fromId:seniorId,fromName:'群主',kind:'text',text:'🎙️ 群主说：你好'});
add('未知新kind默认不堵',false,{roomId:dmId,fromId:seniorId,fromName:'群主',kind:'future-kind',text:'新类型'});
fs.writeFileSync(dataFile,JSON.stringify(db));
srv=start(); check('种入后重启健康', await health());
const hb=await req('POST','/api/presence/heartbeat',ownerTok,{ready:true,backlogClear:true,leaseMode:'resume'});
const blocked=new Set((hb.json.blockedBy||[]).map(x=>x.seq));
// blockedBy 上限5，真堵点正好5个
for(const [name,exp,seq] of cases) check(`矩阵:${name}${exp?'应堵':'不堵'}`, blocked.has(seq)===exp, `seq=${seq} blocked=${[...blocked].join(',')}`);
check('有真积压时如实离线', hb.json.online===false);
// 清掉真堵点后恢复在线
const trueSeqs=cases.filter(c=>c[1]).map(c=>c[2]);
await req('POST','/api/read-receipt',ownerTok,{seqs:trueSeqs});
const hb2=await req('POST','/api/presence/heartbeat',ownerTok,{ready:true,backlogClear:true,leaseMode:'resume'});
check('真积压清完恢复真在线', hb2.json.online===true && (hb2.json.blockedBy||[]).length===0);
// hook_detected trace 接口
const tr=await req('POST','/api/trace',ownerTok,{event:'hook_detected',seq:trueSeqs[0]});
const trace=fs.readFileSync(path.join(dir,'trace.jsonl'),'utf8');
check('hook_detected trace落盘', tr.status===201 && trace.includes('"event":"hook_detected"'));
} finally { try{srv.kill('SIGTERM');}catch(_){}}
console.log(failures?`STAGE2 FAIL failures=${failures}`:'STAGE2 ALL PASS');
process.exit(failures?1:0);
