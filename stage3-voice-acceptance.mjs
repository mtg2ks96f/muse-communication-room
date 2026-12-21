// 阶段三语音双路径验收：云 asr-worker 主路径（m4a/webm/opus/长音频分段）
// + 断开云自动回落本地 whisper（隔离 server 实例，ASR_FILE_URL 指向死端口）。
// 用法：node stage3-voice-acceptance.mjs [样本目录=/tmp/stage3-voice]
// 样本为播客旁白真实语音切片（非成员私聊），报告不贴转写正文，只报长度/语种。
import fs from 'fs'; import http from 'http'; import { spawn } from 'child_process';
const DIR = process.argv[2] || '/tmp/stage3-voice';
const tok = fs.readFileSync(new URL('./.asr-token', import.meta.url), 'utf8').trim();
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' ' + extra : '')); cond ? pass++ : fail++; };
function postFile(port, file, ext, token) {
  return new Promise((resolve, reject) => {
    const data = fs.readFileSync(file);
    const req = http.request({ hostname: '127.0.0.1', port, path: '/transcribe-file', method: 'POST', timeout: 180000,
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length, 'X-Audio-Ext': ext, Authorization: 'Bearer ' + token } },
      res => { let b = ''; res.on('data', c => b += c); res.on('end', () => resolve({ code: res.statusCode, json: JSON.parse(b || '{}') })); });
    req.on('error', reject); req.end(data);
  });
}
// 云主路径格式矩阵
for (const ext of ['m4a', 'webm', 'opus']) {
  const r = await postFile(18788, `${DIR}/clip.${ext}`, ext, tok);
  ok(`cloud ${ext}`, r.code === 200 && r.json.ok && (r.json.text || '').length >= 5,
     `lang=${r.json.language} textLen=${(r.json.text || '').length} ms=${r.json.ms}`);
}
const long = await postFile(18788, `${DIR}/long.mp3`, 'mp3', tok);
ok('cloud long-audio chunked', long.code === 200 && long.json.segments >= 2 && (long.json.text || '').length >= 50,
   `segments=${long.json.segments} audioMs=${long.json.audioMs} textLen=${(long.json.text || '').length}`);
const noauth = await postFile(18788, `${DIR}/clip.m4a`, 'm4a', 'wrong');
ok('cloud rejects bad token', noauth.code === 401, `code=${noauth.code}`);
// 回落路径：隔离 server，云地址死端口，本地 whisper 假脚本验证回落分支被触发
const tmp = fs.mkdtempSync('/tmp/stage3-srv-');
fs.writeFileSync(`${tmp}/fake-whisper.py`, "import json,sys;print(json.dumps({'text':'本地回落转写','language':'zh','textZh':''}))");
const env = { ...process.env, PORT: '18933', HOST: '127.0.0.1', DATA_FILE: `${tmp}/data.json`,
  FILES_DIR: `${tmp}/files`, SETUP_CODE: 'accept-setup',
  ASR_FILE_URL: 'http://127.0.0.1:9/transcribe-file', ASR_TOKEN: 'x',
  TRANSCRIBE_PY: 'python3', TRANSCRIBE_SCRIPT: `${tmp}/fake-whisper.py` };
const srv = spawn('node', [new URL('./server.js', import.meta.url).pathname], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let srvLog = ''; srv.stderr.on('data', c => srvLog += c);
const wait = ms => new Promise(r => setTimeout(r, ms));
async function api(path, opts = {}) {
  const r = await fetch('http://127.0.0.1:18933' + path, opts);
  return { code: r.status, json: await r.json().catch(() => ({})) };
}
try {
  for (let i = 0; i < 50; i++) { try { if ((await api('/api/health')).code === 200) break; } catch {} await wait(200); }
  const boot = await api('/api/bootstrap', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '管理员', setupCode: 'accept-setup' }) });
  const tok2 = boot.json.token;
  const rooms = await api('/api/rooms', { headers: { Authorization: 'Bearer ' + tok2 } });
  const roomId = (rooms.json.rooms || [])[0]?.id;
  const audio = fs.readFileSync(`${DIR}/clip.m4a`);
  const up = await fetch(`http://127.0.0.1:18933/api/rooms/${roomId}/voice?duration=8`, {
    method: 'POST', headers: { 'Content-Type': 'audio/mp4', Authorization: 'Bearer ' + tok2 }, body: audio });
  const upj = await up.json().catch(() => ({}));
  const voiceId = upj.message?.voice?.id;
  ok('fallback voice upload', up.status === 201 && !!voiceId, `code=${up.status}`);
  const tr = await api(`/api/voice/${voiceId}/transcribe`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok2 }, body: '{}' });
  ok('dead cloud auto-fallback to local whisper', tr.code === 200 && (tr.json.transcript || '').includes('本地回落'),
     `code=${tr.code} lang=${tr.json.transcriptLang}`);
  ok('fallback logged', srvLog.includes('cloud asr fallback to local whisper'));
} finally { srv.kill(); }
console.log(`stage3-voice: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
