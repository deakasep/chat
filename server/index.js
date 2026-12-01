// Server lokal: melayani UI + API. Hanya bisa diakses dari PC ini sendiri (127.0.0.1).
const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const storage = require('./storage');
const { runAgent } = require('./agent');
const { runPowerShell, IS_WIN } = require('./powershell');
const { defaultEnv } = require('./prompt');

const PORT = parseInt(process.env.PORT, 10) || 3939;
const HOST = '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const env = defaultEnv();
const runs = new Map(); // chatId -> Run

// Satu "Run" = satu giliran AI yang berjalan di server, LEPAS dari koneksi browser.
// Event ditampung di buffer ber-nomor (seq) supaya tab yang menutup/refresh/putus
// bisa menyambung ulang lewat /stream?from=<seq> tanpa kehilangan apa pun, dan
// proses tetap jalan walau tidak ada browser yang menonton.
const RUN_GRACE_MS = 120000; // simpan run 2 menit setelah selesai, untuk reconnect telat
const EVENT_SOFT_CAP = 4000; // batasi buffer: delta kosmetik lama dibuang bila kebanyakan

class Run {
  constructor(chatId, base) {
    this.chatId = chatId;
    this.base = base; // jumlah pesan sebelum giliran ini (titik sinkron untuk reconnect)
    this.controller = new AbortController();
    this.approvals = new Map(); // callId -> resolve
    this.events = []; // [{ seq, event }]
    this.seq = 0;
    this.subscribers = new Set(); // res SSE yang sedang menonton
    this.status = 'running'; // running | awaiting | done
    this.aborted = false;
    this.startedAt = Date.now();
    this.endedAt = 0;
  }

  emit(event) {
    const item = { seq: ++this.seq, event };
    this.events.push(item);
    this._trim();
    const line = 'data: ' + JSON.stringify({ seq: item.seq, ...event }) + '\n\n';
    for (const res of this.subscribers) {
      try { if (!res.writableEnded) res.write(line); } catch {}
    }
  }

  // Buang delta kosmetik (content/reasoning/tool_output) yang lama bila buffer membengkak.
  // Event struktural (assistant_end berisi pesan utuh, tool_end, dll.) selalu dipertahankan,
  // jadi hasil reconnect tetap lengkap.
  _trim() {
    if (this.events.length <= EVENT_SOFT_CAP) return;
    const cosmetic = new Set(['content', 'reasoning', 'tool_output']);
    const target = Math.floor(EVENT_SOFT_CAP * 0.75);
    let over = this.events.length - target;
    if (over <= 0) return;
    this.events = this.events.filter((it) => {
      if (over > 0 && cosmetic.has(it.event.type)) { over--; return false; }
      return true;
    });
  }

  replay(res, from) {
    for (const it of this.events) {
      if (it.seq > from) res.write('data: ' + JSON.stringify({ seq: it.seq, ...it.event }) + '\n\n');
    }
  }
}

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-store',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

function isRunLive(id) {
  const run = runs.get(id);
  return !!run && run.status !== 'done';
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
};

function send(res, status, data, headers = {}) {
  const body = typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': typeof data === 'object' && !Buffer.isBuffer(data) ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

function readBody(req, limit = 60 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('Request terlalu besar')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const s = Buffer.concat(chunks).toString('utf8');
      if (!s) return resolve({});
      try { resolve(JSON.parse(s)); } catch { reject(new Error('JSON tidak valid')); }
    });
    req.on('error', reject);
  });
}

// Lindungi dari website lain yang mencoba mengakses server lokal ini (DNS rebinding / CSRF)
function isAllowedRequest(req) {
  const host = (req.headers.host || '').toLowerCase();
  const okHosts = [`127.0.0.1:${PORT}`, `localhost:${PORT}`];
  if (!okHosts.includes(host)) return false;
  if (req.method !== 'GET') {
    const origin = req.headers.origin;
    if (origin && !okHosts.some((h) => origin.toLowerCase() === 'http://' + h)) return false;
  }
  return true;
}

function serveStatic(req, res, urlPath) {
  let p = urlPath === '/' ? '/index.html' : urlPath;
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    send(res, 200, data, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  });
}

// Mulai giliran baru: simpan pesan user, jalankan AI DI LATAR BELAKANG, balas cepat.
// Browser lalu membuka /stream untuk menonton. Menutup browser tidak menghentikan proses.
async function startRun(req, res, chatId) {
  const chat = storage.getChat(chatId);
  if (!chat) return send(res, 404, { error: 'Chat tidak ditemukan' });
  if (isRunLive(chatId)) return send(res, 409, { error: 'AI masih bekerja di chat ini' });
  if (runs.has(chatId)) runs.delete(chatId); // run lama yang sudah selesai (masih dalam masa simpan)

  const body = await readBody(req);
  const text = String(body.text || '').trim();
  const images = [];
  for (const d of (body.images || []).slice(0, 10)) images.push(storage.saveDataUrlImage(d));
  if (!text && !images.length) return send(res, 400, { error: 'Pesan kosong' });

  const base = chat.messages.length;
  const userMsg = { role: 'user', content: text, ts: Date.now() };
  if (images.length) userMsg.images = images;
  chat.messages.push(userMsg);
  if (chat.title === 'Chat baru') chat.title = (text || 'Gambar').replace(/\s+/g, ' ').slice(0, 48);
  storage.saveChat(chat);

  const run = new Run(chatId, base);
  runs.set(chatId, run);
  run.emit({ type: 'user', message: userMsg, title: chat.title });
  runAgentBackground(chat, run);

  return send(res, 200, { ok: true, base });
}

function runAgentBackground(chat, run) {
  const emit = (ev) => run.emit(ev);
  run.controller.signal.addEventListener('abort', () => {
    run.aborted = true;
    for (const resolve of run.approvals.values()) resolve({ approved: false, note: 'dihentikan' });
    run.approvals.clear();
  });

  runAgent({
    chat,
    env,
    emit,
    signal: run.controller.signal,
    requestApproval: (callId) =>
      new Promise((resolve) => {
        if (run.controller.signal.aborted) return resolve({ approved: false });
        run.approvals.set(callId, resolve);
        run.status = 'awaiting';
        emit({ type: 'approval_needed', id: callId });
      }),
  })
    .catch((e) => {
      if (!run.controller.signal.aborted) emit({ type: 'error', message: e.message || String(e) });
    })
    .finally(() => {
      run.status = 'done';
      run.endedAt = Date.now();
      emit({ type: 'done', aborted: run.controller.signal.aborted });
      for (const resolve of run.approvals.values()) resolve({ approved: false });
      run.approvals.clear();
      // tutup penonton yang tersisa sesaat setelah 'done' terkirim
      setTimeout(() => { for (const res of run.subscribers) { try { res.end(); } catch {} } }, 1000);
      // GC run setelah masa simpan, supaya reconnect telat masih bisa mengambil ekor
      setTimeout(() => { if (runs.get(run.chatId) === run) runs.delete(run.chatId); }, RUN_GRACE_MS);
    });
}

// Menonton giliran yang sedang berjalan. ?from=<seq> hanya mengirim event setelah seq itu,
// jadi reconnect tidak mengulang yang sudah diterima. Diakhiri saat giliran 'done'.
function handleStream(req, res, chatId, url) {
  const run = runs.get(chatId);
  res.writeHead(200, SSE_HEADERS);
  if (!run) {
    res.write('data: ' + JSON.stringify({ type: 'idle' }) + '\n\n');
    return res.end();
  }
  const from = Math.max(0, parseInt(url.searchParams.get('from'), 10) || 0);
  res.write('data: ' + JSON.stringify({ type: 'resume', base: run.base, status: run.status }) + '\n\n');
  run.replay(res, from);
  if (run.status === 'done') {
    res.write('data: ' + JSON.stringify({ type: 'done', aborted: run.aborted }) + '\n\n');
    return res.end();
  }
  run.subscribers.add(res);
  const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15000);
  const cleanup = () => { clearInterval(ping); run.subscribers.delete(res); };
  res.on('close', cleanup); // menutup tab TIDAK membatalkan run; hanya berhenti menonton
  res.on('error', cleanup);
}

async function route(req, res) {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = url.pathname;
  const m = req.method;

  if (!p.startsWith('/api/')) return serveStatic(req, res, p);

  if (p === '/api/settings' && m === 'GET') return send(res, 200, storage.publicSettings());
  if (p === '/api/settings' && m === 'POST') {
    storage.saveSettings(await readBody(req));
    return send(res, 200, storage.publicSettings());
  }
  if (p === '/api/env' && m === 'GET') return send(res, 200, { ...env, platform: process.platform, port: PORT });

  if (p === '/api/models' && m === 'GET') {
    const s = storage.getSettings();
    if (!s.apiKey) return send(res, 400, { error: 'API key belum diisi' });
    try {
      const r = await fetch(s.baseUrl + '/models', { headers: { Authorization: 'Bearer ' + s.apiKey } });
      const j = await r.json();
      if (!r.ok) return send(res, r.status, { error: j.error?.message || 'Gagal memuat model' });
      return send(res, 200, { models: (j.data || []).map((x) => x.id) });
    } catch (e) {
      return send(res, 500, { error: e.message });
    }
  }
  if (p === '/api/balance' && m === 'GET') {
    const s = storage.getSettings();
    if (!s.apiKey) return send(res, 400, { error: 'API key belum diisi' });
    try {
      const r = await fetch(s.baseUrl + '/user/balance', { headers: { Authorization: 'Bearer ' + s.apiKey } });
      const j = await r.json();
      return send(res, r.ok ? 200 : r.status, j);
    } catch (e) {
      return send(res, 500, { error: e.message });
    }
  }

  if (p === '/api/usage' && m === 'GET') {
    const s = storage.getSettings();
    return send(res, 200, { usage: storage.getUsage(), budget: s.tokenBudget, stopWhenBudgetExceeded: s.stopWhenBudgetExceeded, today: storage.localDay() });
  }
  if (p === '/api/usage/reset' && m === 'POST') return send(res, 200, { usage: storage.resetUsage() });

  if (p === '/api/chats' && m === 'GET') return send(res, 200, storage.listChats());
  if (p === '/api/chats' && m === 'POST') return send(res, 200, storage.createChat());

  let mm;
  if ((mm = /^\/api\/chats\/([a-z0-9-]+)$/.exec(p))) {
    const id = mm[1];
    if (!storage.validId(id)) return send(res, 400, { error: 'ID tidak valid' });
    if (m === 'GET') {
      const c = storage.getChat(id);
      if (!c) return send(res, 404, { error: 'Tidak ditemukan' });
      const run = runs.get(id);
      return send(res, 200, { ...c, running: isRunLive(id), runBase: run && run.status !== 'done' ? run.base : undefined });
    }
    if (m === 'DELETE') {
      runs.get(id)?.controller.abort();
      runs.delete(id);
      storage.deleteChat(id);
      return send(res, 200, { ok: true });
    }
    if (m === 'PATCH') {
      const c = storage.getChat(id);
      if (!c) return send(res, 404, { error: 'Tidak ditemukan' });
      const b = await readBody(req);
      if (b.title) c.title = String(b.title).slice(0, 80);
      storage.saveChat(c);
      return send(res, 200, { ok: true });
    }
  }
  if ((mm = /^\/api\/chats\/([a-z0-9-]+)\/send$/.exec(p)) && m === 'POST') return startRun(req, res, mm[1]);
  if ((mm = /^\/api\/chats\/([a-z0-9-]+)\/stream$/.exec(p)) && m === 'GET') {
    if (!storage.validId(mm[1])) return send(res, 400, { error: 'ID tidak valid' });
    return handleStream(req, res, mm[1], url);
  }
  if ((mm = /^\/api\/chats\/([a-z0-9-]+)\/stop$/.exec(p)) && m === 'POST') {
    runs.get(mm[1])?.controller.abort();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/approve' && m === 'POST') {
    const b = await readBody(req);
    const run = runs.get(b.chatId);
    const resolve = run?.approvals.get(b.callId);
    if (!resolve) return send(res, 404, { error: 'Tidak ada permintaan izin yang menunggu' });
    run.approvals.delete(b.callId);
    run.status = 'running';
    resolve({ approved: !!b.approved, note: String(b.note || '').slice(0, 1000) });
    return send(res, 200, { ok: true });
  }
  if ((mm = /^\/api\/shots\/([a-z0-9-]+\.(jpg|png|webp|gif))$/.exec(p)) && m === 'GET') {
    return fs.readFile(storage.shotPath(mm[1]), (err, data) =>
      err ? send(res, 404, 'Not found') : send(res, 200, data, { 'Content-Type': MIME['.' + mm[2]], 'Cache-Control': 'max-age=86400' })
    );
  }

  send(res, 404, { error: 'Endpoint tidak ada' });
}

const server = http.createServer(async (req, res) => {
  if (!isAllowedRequest(req)) return send(res, 403, 'Forbidden');
  try {
    await route(req, res);
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: e.message || String(e) });
    else res.end();
  }
});

async function detectEnv() {
  if (!IS_WIN) return;
  const r = await runPowerShell(
    "$a = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); $o = (Get-CimInstance Win32_OperatingSystem).Caption; \"$a|$o\"",
    { timeoutSec: 30 }
  );
  const [admin, osName] = r.output.trim().split('|');
  env.isAdmin = admin === 'True';
  if (osName) env.os = osName.trim();
}

server.listen(PORT, HOST, async () => {
  await detectEnv().catch(() => {});
  const url = `http://localhost:${PORT}`;
  console.log('');
  console.log('  ==============================================');
  console.log('   DeepSeek Chat lokal sudah jalan!');
  console.log('   Buka di browser: ' + url);
  console.log('   Mode Administrator: ' + (env.isAdmin ? 'YA' : 'TIDAK'));
  console.log('   Tutup jendela ini untuk mematikan server.');
  console.log('  ==============================================');
  console.log('');
  if (IS_WIN && process.env.NO_BROWSER !== '1') exec(`start "" "${url}"`);
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} sudah dipakai. Mungkin server sudah jalan? Buka http://localhost:${PORT}`);
  } else {
    console.error(e);
  }
  process.exit(1);
});
