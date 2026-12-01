// Tes integrasi "tahan koneksi putus" untuk server lokal.
// Menjalankan server asli (server/index.js) + DeepSeek tiruan dalam satu proses,
// lalu menguji: streaming biasa, sambung-ulang di tengah giliran, tutup tab tidak
// menghentikan proses, jeda saat server 502/putus lalu lanjut otomatis, menyerah
// saat benar-benar mati tanpa membuang token, dan paksa hentikan.
//
// Jalankan: npm test   (atau: node tests/integration.js)
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-it-'));
const PORT = 3900 + Math.floor(Math.random() * 90);
process.env.CHAT_DATA_DIR = DATA;
process.env.PORT = String(PORT);
process.env.NO_BROWSER = '1';
process.env.CHAT_PING_MS = '80'; // ping cepat supaya tes tidak lama

const BASE = `http://127.0.0.1:${PORT}`;
let passed = 0;
let failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  \x1b[32mPASS\x1b[0m ' + name); }
  else { failed++; console.log('  \x1b[31mFAIL\x1b[0m ' + name + (extra ? '  → ' + extra : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- DeepSeek tiruan ----------
let alive = true;
const firstSeen = new Set();
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname.endsWith('/models')) {
      if (!alive) { res.writeHead(503); return res.end('{}'); }
      return res.end(JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash' }] }));
    }
    if (!alive) { res.writeHead(502, { 'Content-Type': 'text/html' }); return res.end('<html><title>x | 502: Bad gateway</title></html>'); }
    const j = JSON.parse(body || '{}');
    const user = [...j.messages].reverse().find((m) => m.role === 'user');
    const text = typeof user.content === 'string' ? user.content : (user.content[0]?.text || '');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const w = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
    const usageDone = () => {
      w({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
      w({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      res.end('data: [DONE]\n\n');
    };
    if (text.includes('#slow')) {
      w({ choices: [{ delta: { content: 'Bagian satu. ' } }] });
      setTimeout(() => { w({ choices: [{ delta: { content: 'Bagian dua. Selesai streaming lambat.' } }] }); usageDone(); }, 400);
      return;
    }
    if (text.includes('#partialdrop')) {
      const key = 'pd:' + j.messages.length;
      if (!firstSeen.has(key)) {
        firstSeen.add(key);
        w({ choices: [{ delta: { content: 'A'.repeat(220) } }] }); // >150 char lalu putus di tengah
        return setTimeout(() => { try { req.socket.destroy(); } catch {} }, 30);
      }
      w({ choices: [{ delta: { content: ' lanjutan setelah sambung.' } }] });
      return usageDone();
    }
    w({ choices: [{ delta: { content: 'Halo, ini jawaban lengkap.' } }] });
    usageDone();
  });
});

// ---------- util HTTP ----------
function jget(p) { return fetch(BASE + p).then((r) => r.json()); }
function jpost(p, b) {
  return fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) }).then((r) => r.json());
}
// Baca SSE; onEvent(ev) boleh return 'stop' untuk berhenti membaca (simulasi tutup tab).
async function readStream(p, onEvent, signal) {
  const res = await fetch(BASE + p, { signal });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const events = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
        for (const line of block.split('\n')) {
          if (!line.startsWith('data: ')) continue;
          let ev; try { ev = JSON.parse(line.slice(6)); } catch { continue; }
          events.push(ev);
          if (onEvent && onEvent(ev) === 'stop') { try { reader.cancel(); } catch {} return events; }
        }
      }
    }
  } catch { /* stream dibatalkan */ }
  return events;
}
const contentOf = (events) => events.filter((e) => e.type === 'content').map((e) => e.text).join('');
const lastSeq = (events) => events.reduce((m, e) => (typeof e.seq === 'number' ? Math.max(m, e.seq) : m), 0);

async function waitReady() {
  for (let i = 0; i < 100; i++) {
    try { await jget('/api/env'); return; } catch { await sleep(50); }
  }
  throw new Error('server tidak siap');
}

async function newChat() { return (await jpost('/api/chats')).id; }

// ---------- skenario ----------
async function run() {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  require('../server/index.js'); // mulai server asli
  await waitReady();
  await jpost('/api/settings', {
    apiKey: 'oma_test123', baseUrl: `http://127.0.0.1:${mock.address().port}/v1`,
    model: 'deepseek-v4.1-flash', approvalMode: 'auto', toolsMode: 'chat',
    thinking: false, offlineWaitMinutes: 1,
  });

  // 1. Streaming biasa + riwayat tersimpan
  {
    const id = await newChat();
    const r = await jpost(`/api/chats/${id}/send`, { text: 'halo' });
    ok('send membalas cepat (bukan stream)', r.ok === true && r.base === 0);
    const ev = await readStream(`/api/chats/${id}/stream?from=0`, null);
    ok('stream: ada user+content+done', ev.some((e) => e.type === 'user') && ev.some((e) => e.type === 'done'));
    ok('stream: isi jawaban lengkap', contentOf(ev).includes('jawaban lengkap'));
    const chat = await jget(`/api/chats/${id}`);
    const last = chat.messages[chat.messages.length - 1];
    ok('riwayat tersimpan di disk', last.role === 'assistant' && last.content.includes('jawaban lengkap'));
    ok('token tercatat', last.usage && last.usage.total === 120);
  }

  // 2. Tutup tab di tengah → proses lanjut → sambung ulang dapat sisanya + done
  {
    const id = await newChat();
    await jpost(`/api/chats/${id}/send`, { text: 'cerita #slow' });
    // "tutup tab": berhenti membaca setelah assistant_start
    const partial = await readStream(`/api/chats/${id}/stream?from=0`, (e) => (e.type === 'assistant_start' ? 'stop' : undefined));
    const seq = lastSeq(partial);
    ok('dapat sebagian lalu berhenti (simulasi tutup tab)', partial.some((e) => e.type === 'assistant_start'));
    await sleep(120); // selagi tak ada penonton, proses tetap jalan
    const runningMid = (await jget(`/api/chats/${id}`)).running;
    const rest = await readStream(`/api/chats/${id}/stream?from=${seq}`, null);
    ok('sambung ulang menyelesaikan giliran', rest.some((e) => e.type === 'done'));
    const chat = await jget(`/api/chats/${id}`);
    const last = chat.messages[chat.messages.length - 1];
    ok('jawaban utuh walau tab sempat ditutup', last.content.includes('Bagian satu') && last.content.includes('Selesai streaming lambat'), last.content.slice(0, 40));
  }

  // 3. Dua penonton sekaligus (mis. dua tab / dua perangkat)
  {
    const id = await newChat();
    await jpost(`/api/chats/${id}/send`, { text: 'bareng #slow' });
    const [a, b] = await Promise.all([
      readStream(`/api/chats/${id}/stream?from=0`, null),
      readStream(`/api/chats/${id}/stream?from=0`, null),
    ]);
    ok('kedua penonton dapat jawaban utuh', contentOf(a).includes('Bagian dua') && contentOf(b).includes('Bagian dua'));
  }

  // 4. Server 502/internet putus → jeda (waiting) → pulih → lanjut otomatis
  {
    const id = await newChat();
    alive = false; // internet/server mati saat dikirim
    await jpost(`/api/chats/${id}/send`, { text: 'halo saat mati' });
    const evP = readStream(`/api/chats/${id}/stream?from=0`, null);
    await sleep(250);
    alive = true; // internet kembali
    const ev = await evP;
    ok('ada status menunggu koneksi', ev.some((e) => e.type === 'waiting' && e.waiting === true));
    ok('lanjut otomatis sampai selesai', ev.some((e) => e.type === 'done' && !e.aborted) && contentOf(ev).includes('jawaban lengkap'));
  }

  // 5. Jawaban terputus di tengah → tersimpan → lanjut otomatis setelah sambung
  {
    const id = await newChat();
    const ev = await readStream(await startAndStream(id, 'tulis #partialdrop'), null);
    ok('jawaban parsial + lanjutan tergabung', contentOf(ev).includes('A'.repeat(50)) && contentOf(ev).includes('lanjutan setelah sambung'));
    ok('tidak membuang: tetap selesai', ev.some((e) => e.type === 'done'));
  }

  // 6. Server benar-benar mati + tunggu 0 menit → berhenti tanpa membuang token
  {
    await jpost('/api/settings', { offlineWaitMinutes: 0 });
    const before = (await jget('/api/usage')).usage.requests;
    const id = await newChat();
    alive = false;
    await jpost(`/api/chats/${id}/send`, { text: 'halo mati total' });
    const ev = await readStream(`/api/chats/${id}/stream?from=0`, null);
    ok('berhenti dengan pesan error jelas', ev.some((e) => e.type === 'error' && /token tidak terbuang|tidak pulih/i.test(e.message)));
    const after = (await jget('/api/usage')).usage.requests;
    ok('token TIDAK bertambah saat gagal', after === before);
    alive = true;
    await jpost('/api/settings', { offlineWaitMinutes: 1 });
  }

  // 7. Paksa hentikan dari "tab lain" (panggil /stop tanpa memegang stream)
  {
    const id = await newChat();
    await jpost(`/api/chats/${id}/send`, { text: 'lama #slow' });
    await sleep(50);
    await jpost(`/api/chats/${id}/stop`, {});
    const ev = await readStream(`/api/chats/${id}/stream?from=0`, null);
    ok('giliran berhenti karena stop lintas-tab', ev.some((e) => e.type === 'done' && e.aborted === true));
  }

  // 8. /stream saat tidak ada proses → idle
  {
    const id = await newChat();
    const ev = await readStream(`/api/chats/${id}/stream?from=0`, null);
    ok('stream tanpa proses = idle', ev.length === 1 && ev[0].type === 'idle');
  }

  // 9. Host asing tetap ditolak (keamanan lama tidak rusak). fetch tak bisa menimpa Host,
  //    jadi pakai raw HTTP untuk mengirim Host palsu.
  {
    const status = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: PORT, path: '/api/settings', method: 'GET', headers: { Host: 'evil.com' } }, (r) => { r.resume(); resolve(r.statusCode); });
      req.on('error', () => resolve(0));
      req.end();
    });
    ok('host asing 403', status === 403, 'status=' + status);
  }

  console.log(`\n  ${passed} lulus, ${failed} gagal`);
  mock.close();
  process.exit(failed ? 1 : 0);
}

// helper: kirim pesan lalu kembalikan path stream (biar baris tes ringkas)
async function startAndStream(id, text) {
  await jpost(`/api/chats/${id}/send`, { text });
  return `/api/chats/${id}/stream?from=0`;
}

run().catch((e) => { console.error(e); process.exit(1); });
