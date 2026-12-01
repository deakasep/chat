// "Otak" penghubung: kirim chat ke DeepSeek, jalankan tool yang diminta, ulangi sampai selesai.
// Dilengkapi fitur HEMAT TOKEN dan pengaman saat server/koneksi gangguan.
const storage = require('./storage');
const { TOOL_DEFS, USE_PC_TOOL, executeTool, needsApproval } = require('./tools');
const { buildSystemPrompt } = require('./prompt');
const { buildApiMessages, estimateTokens, transcriptForSummary } = require('./context');

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

// ======================================================================
// Koneksi ke API
// ======================================================================

// Base URL yang ternyata tidak menerima parameter khusus DeepSeek (thinking, reasoning_effort, dll.)
const compatUrls = new Set();
const isOfficialUrl = (url) => /(^|\.)deepseek\.com$/i.test(new URL(url).hostname);
const isGatewayErr = (st) => [500, 502, 503, 504, 520, 521, 522, 523, 524].includes(st);

function stripDeepSeekExtras(body) {
  const b = { ...body };
  delete b.thinking;
  delete b.reasoning_effort;
  delete b.stream_options;
  b.messages = b.messages.map((m) => {
    if (!('reasoning_content' in m)) return m;
    const { reasoning_content, ...rest } = m;
    return rest;
  });
  return b;
}

function postChat(settings, body, signal) {
  return fetch(settings.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.apiKey },
    body: JSON.stringify(body),
    signal,
  });
}

// Cek server hidup TANPA memakai token (GET /models)
async function pingServer(settings) {
  try {
    const r = await fetch(settings.baseUrl + '/models', {
      headers: { Authorization: 'Bearer ' + settings.apiKey },
      signal: AbortSignal.timeout(8000),
    });
    await r.text().catch(() => '');
    return r.status < 500;
  } catch {
    return false;
  }
}

// Tunggu sampai server/internet pulih. Hanya ping (GET /models), TIDAK memakai token.
// Lama tunggu = offlineWaitMinutes (default 15 menit); 0 = langsung menyerah.
// Selama menunggu, giliran ini "jeda" dan proses TETAP hidup di server — begitu koneksi
// kembali, pekerjaan dilanjutkan otomatis tanpa pengguna mengetik "lanjut".
function waitMinutes(settings) {
  const m = Number(settings.offlineWaitMinutes);
  return Number.isFinite(m) ? Math.max(0, Math.min(120, m)) : 15;
}

const PING_INTERVAL_MS = Number(process.env.CHAT_PING_MS) || 5000;

async function waitForServer(settings, signal, onEvent, why) {
  const rounds = Math.round((waitMinutes(settings) * 60 * 1000) / PING_INTERVAL_MS);
  if (rounds <= 0) return false;
  const started = Date.now();
  const fmt = (s) => (s < 60 ? `${s} detik` : `${Math.floor(s / 60)} menit ${s % 60} detik`);
  onEvent({ type: 'waiting', waiting: true });
  for (let i = 0; i < rounds && !signal.aborted; i++) {
    if (await pingServer(settings)) {
      onEvent({ type: 'waiting', waiting: false });
      return true;
    }
    const elapsed = Math.round((Date.now() - started) / 1000);
    onEvent({ type: 'notice', text: `${why} Koneksi putus — menunggu internet/server pulih (tanpa memakai token)… ${fmt(elapsed)}` });
    await sleep(PING_INTERVAL_MS, signal);
  }
  onEvent({ type: 'waiting', waiting: false });
  return false;
}

function giveUpMsg(settings, status) {
  const label = waitMinutes(settings) >= 1 ? `${waitMinutes(settings)} menit` : 'batas waktu';
  const why = status ? `error ${status}` : 'koneksi terputus';
  return `Server/internet tidak pulih dalam ${label} (${why}). Giliran dihentikan supaya token tidak terbuang; hasil sejauh ini tersimpan. Ketik "lanjut" saat koneksi sudah kembali.`;
}

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function readError(res, settings, body) {
  let text = await res.text().catch(() => '');
  try { text = JSON.parse(text).error?.message || text; } catch {}
  if (/^\s*</.test(text)) {
    const t = /<title>([^<]*)<\/title>/i.exec(text);
    text = (t ? t[1].trim() : 'halaman error HTML') + ' (balasan HTML dari server, bukan dari AI)';
  }
  const host = new URL(settings.baseUrl).hostname;
  const hint =
    res.status === 401 ? ' (API key salah)' :
    res.status === 402 ? ' (saldo/kuota API habis)' :
    res.status === 404 ? ` (cek nama model "${body.model}" di Pengaturan → klik Muat daftar; atau cek Base URL, mungkin perlu /v1 di akhir)` :
    res.status === 429 ? ' (terlalu banyak request, tunggu sebentar)' :
    isGatewayErr(res.status) ? ` (server ${host} sedang gangguan. Dihentikan supaya token tidak terbuang; coba lagi nanti dengan ketik "lanjut")` : '';
  return new ApiError(`API error ${res.status}${hint}: ${String(text).slice(0, 600)}`, res.status);
}

// Kirim permintaan + tangani server yang menolak parameter DeepSeek / sedang gangguan
async function openCompletion(settings, body, signal, onEvent) {
  const official = isOfficialUrl(settings.baseUrl);
  const compat = () => compatUrls.has(settings.baseUrl);
  let res = await postChat(settings, compat() ? stripDeepSeekExtras(body) : body, signal);

  // Server pihak ketiga sering menolak parameter khusus DeepSeek → coba sekali tanpa parameter itu
  if (!official && !compat() && ([400, 422].includes(res.status) || isGatewayErr(res.status))) {
    await res.text().catch(() => '');
    if (isGatewayErr(res.status) && !(await waitForServer(settings, signal, onEvent, `Server error ${res.status}.`))) {
      throw new ApiError(giveUpMsg(settings, res.status), res.status);
    }
    onEvent({ type: 'notice', text: `Server membalas ${res.status}, mencoba lagi dalam mode kompatibel…` });
    res = await postChat(settings, stripDeepSeekExtras(body), signal);
    if (res.ok) compatUrls.add(settings.baseUrl);
  }

  // Server gangguan: TUNGGU sampai pulih (ping gratis) baru kirim ulang
  for (let attempt = 1; attempt <= settings.autoRetry && isGatewayErr(res.status) && !signal.aborted; attempt++) {
    await res.text().catch(() => '');
    const ok = await waitForServer(settings, signal, onEvent, `Server error ${res.status}.`);
    if (!ok || signal.aborted) throw new ApiError(giveUpMsg(settings, res.status), res.status);
    onEvent({ type: 'notice', text: `Server sudah merespons, kirim ulang (${attempt}/${settings.autoRetry})…` });
    res = await postChat(settings, compat() || !official ? stripDeepSeekExtras(body) : body, signal);
  }
  if (!res.ok) throw await readError(res, settings, body);
  return res;
}

// Baca stream SSE. Kalau koneksi putus di tengah jalan, error membawa jawaban parsial (e.partial).
async function streamCompletion(settings, body, signal, onEvent) {
  const res = await openCompletion(settings, body, signal, onEvent);
  const msg = { role: 'assistant', content: '', reasoning_content: '', tool_calls: [] };
  let usage = null;
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let j;
        try { j = JSON.parse(data); } catch { continue; }
        if (j.usage) usage = j.usage;
        const d = j.choices?.[0]?.delta;
        if (!d) continue;
        if (d.reasoning_content) {
          msg.reasoning_content += d.reasoning_content;
          onEvent({ type: 'reasoning', text: d.reasoning_content });
        }
        if (d.content) {
          msg.content += d.content;
          onEvent({ type: 'content', text: d.content });
        }
        if (d.tool_calls) {
          for (const tc of d.tool_calls) {
            const i = tc.index ?? msg.tool_calls.length;
            if (!msg.tool_calls[i]) msg.tool_calls[i] = { id: '', type: 'function', function: { name: '', arguments: '' } };
            const t = msg.tool_calls[i];
            if (tc.id) t.id = tc.id;
            if (tc.function?.name) t.function.name += tc.function.name;
            if (tc.function?.arguments) t.function.arguments += tc.function.arguments;
          }
        }
      }
    }
  } catch (e) {
    e.partial = msg;
    throw e;
  }
  msg.tool_calls = msg.tool_calls.filter(Boolean);
  msg.tool_calls.forEach((t, i) => { if (!t.id) t.id = 'call_' + Date.now() + '_' + i; });
  if (!msg.tool_calls.length) delete msg.tool_calls;
  if (!msg.reasoning_content) delete msg.reasoning_content;
  return { msg, usage };
}

// ---------- Error jaringan (fetch failed, koneksi putus, dll.) ----------
function netCode(e) {
  return e?.cause?.code || e?.code || e?.cause?.name || e?.name || 'error';
}
function isNetworkError(e) {
  if (!e || e.name === 'AbortError' || e instanceof ApiError) return false;
  const msg = String(e.message || '');
  return msg === 'fetch failed' || msg === 'terminated' || /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|UND_ERR|socket|network/i.test(msg + ' ' + netCode(e));
}
function explainNetworkError(e) {
  if (!isNetworkError(e)) return e;
  const code = netCode(e);
  const why = {
    ENOTFOUND: 'alamat server tidak ditemukan (cek internet / Base URL)',
    EAI_AGAIN: 'DNS gagal (cek koneksi internet)',
    ECONNREFUSED: 'server menolak koneksi',
    ECONNRESET: 'koneksi diputus oleh server/jaringan',
    ETIMEDOUT: 'server terlalu lama merespons',
    UND_ERR_SOCKET: 'koneksi diputus di tengah jalan',
    UND_ERR_HEADERS_TIMEOUT: 'server terlalu lama merespons',
    UND_ERR_BODY_TIMEOUT: 'server berhenti mengirim jawaban',
  }[code] || 'koneksi ke server terputus';
  return new Error(`Gagal terhubung ke server AI: ${why} [${code}]. Hasil sebelumnya sudah tersimpan, ketik "lanjut" untuk meneruskan.`);
}

// ======================================================================
// Hemat token: pilih mode tools
// ======================================================================
const PC_HINT = /\b(pc|komputer|laptop|windows|file|fail|folder|direktori|drive|disk|ssd|hdd|ram|cpu|gpu|memori|driver|instal|install|uninstall|update|upgrade|winget|powershell|cmd|terminal|jalankan|run|eksekusi|buka|tutup|hapus|delete|bersihkan|bersihin|temp|cache|scan|cek|periksa|diagnosa|perbaiki|benerin|lemot|lambat|hang|crash|internet|wifi|jaringan|koneksi|ping|screenshot|layar|klik|mouse|keyboard|ketik|proyek|project|repo|baca|edit|ubah|tulis|simpan|cari|download|unduh|aplikasi|program|software|proses|service|registry|startup|baterai|printer|bluetooth|usb|desktop|downloads|documents|dokumen)\b/i;
const PATH_HINT = /([a-z]:\\|~[\\/]|%\w+%|\.(py|js|ts|jsx|tsx|json|md|txt|toml|ya?ml|env|bat|ps1|html|css|log|ini|cfg|csv|xlsx?|docx?)\b)/i;

function currentTurn(messages) {
  let k = messages.length - 1;
  while (k >= 0 && messages[k].role !== 'user') k--;
  return { userIdx: k, user: messages[k], after: messages.slice(k + 1) };
}

function previousTurnUsedTools(messages, userIdx) {
  for (let i = userIdx - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return false;
    if (messages[i].role === 'tool' && messages[i].name !== 'use_pc_tools') return true;
  }
  return false;
}

// 'full' = semua tools, 'light' = hanya use_pc_tools, 'chat' = tanpa tools
function pickToolMode(chat, settings) {
  if (settings.toolsMode === 'pc') return 'full';
  if (settings.toolsMode === 'chat') return 'chat';
  const { userIdx, user, after } = currentTurn(chat.messages);
  if (after.some((m) => m.role === 'tool')) return 'full'; // giliran ini sudah memakai tools
  const text = String(user?.content || '');
  if (PC_HINT.test(text) || PATH_HINT.test(text)) return 'full';
  // pesan pendek lanjutan ("lanjut", "ok gas", "iya") setelah giliran yang memakai tools
  const FOLLOW_UP = /^\s*(lanjut\w*|terus\w*|teruskan|ok(e|ay)?|gas+|iya+|ya+|y|yes|sip|siap|boleh|coba( lagi)?|ulang\w*|jalankan|kerjakan|eksekusi|next|go|lagi|sekalian|setuju|mantap)\b/i;
  if (text.length <= 60 && FOLLOW_UP.test(text) && previousTurnUsedTools(chat.messages, userIdx)) return 'full';
  return 'light';
}

// ======================================================================
// Hemat token: ringkasan otomatis chat panjang
// ======================================================================
async function maybeSummarize(chat, settings, signal, emit) {
  if (!settings.contextSaver || !settings.summaryThreshold) return;
  const msgs = chat.messages;
  const userIdx = msgs.map((m, i) => (m.role === 'user' ? i : -1)).filter((i) => i >= 0);
  if (userIdx.length < 3) return;
  const keepFrom = userIdx[userIdx.length - 2]; // giliran sebelumnya & sekarang tetap utuh
  const start = chat.summary?.upto || 0;
  if (keepFrom <= start) return;
  const oldPart = buildApiMessages(msgs.slice(start, keepFrom), { saver: true, thinking: false, keepImages: 0 });
  if (estimateTokens(oldPart) < settings.summaryThreshold) return;

  emit({ type: 'notice', text: '📝 Merangkum percakapan lama supaya hemat token…' });
  const transcript = transcriptForSummary(msgs.slice(start, keepFrom));
  const body = {
    model: settings.model,
    stream: false,
    max_tokens: 1200,
    messages: [
      {
        role: 'system',
        content: 'Kamu peringkas percakapan. Buat ringkasan padat (maks ~350 kata, Bahasa Indonesia, poin-poin) yang menyimpan: tujuan pengguna, fakta penting tentang PC/proyeknya (path, nama file, error, temuan), keputusan & preferensi pengguna, apa yang sudah dikerjakan, dan apa yang belum selesai. Jangan menambah info baru.',
      },
      {
        role: 'user',
        content: (chat.summary?.text ? `Ringkasan sebelumnya:\n${chat.summary.text}\n\n` : '') + `Percakapan untuk diringkas:\n${transcript.slice(-60000)}`,
      },
    ],
  };
  if (isOfficialUrl(settings.baseUrl)) body.thinking = { type: 'disabled' };
  try {
    const res = await postChat(settings, body, signal);
    if (!res.ok) { await res.text().catch(() => ''); return; }
    const j = await res.json();
    const text = j.choices?.[0]?.message?.content?.trim();
    if (!text) return;
    const usage = storage.normalizeUsage(j.usage);
    if (usage) emit({ type: 'usage', usage: storage.addUsage(usage) });
    chat.summary = { text, upto: keepFrom, at: Date.now() };
    storage.saveChat(chat);
    emit({ type: 'notice', text: `📝 Percakapan lama sudah dirangkum${usage ? ` (${usage.total.toLocaleString('id-ID')} token sekali pakai)` : ''}. Pesan berikutnya jadi lebih hemat.` });
  } catch {
    // gagal meringkas tidak masalah, lanjut seperti biasa
  }
}

// ======================================================================
// Loop agen
// ======================================================================
/**
 * Jalankan satu putaran agen sampai AI selesai menjawab.
 * ctx: { chat, emit(event), signal, requestApproval(callId) => Promise<{approved, note}>, env }
 */
async function runAgent(ctx) {
  const { chat, emit, signal, requestApproval, env } = ctx;
  const settings = storage.getSettings();
  if (!settings.apiKey) throw new Error('API key belum diisi. Buka ⚙️ Pengaturan dulu.');

  await maybeSummarize(chat, settings, signal, emit);
  let noSaver = false; // dipakai kalau server menolak riwayat yang dipangkas

  let autoContinues = 0; // batasi lanjut-otomatis setelah koneksi putus (anti-loop)
  for (let step = 0; step < settings.maxSteps; step++) {
    if (signal.aborted) return;
    const b = storage.getSettings();
    if (b.tokenBudget > 0 && b.stopWhenBudgetExceeded) {
      const used = storage.getUsage().total;
      if (used >= b.tokenBudget) {
        throw new Error(`💰 Kuota token habis: terpakai ${used.toLocaleString('id-ID')} dari ${b.tokenBudget.toLocaleString('id-ID')} token. Tambah kuota atau reset penghitung di menu Pemakaian token.`);
      }
    }

    const toolMode = pickToolMode(chat, b);
    const tools = toolMode === 'full' ? TOOL_DEFS : toolMode === 'light' ? [USE_PC_TOOL] : null;
    let systemText = buildSystemPrompt(env, toolMode);
    if (chat.summary?.text && b.contextSaver) systemText += `\n\n## Ringkasan percakapan sebelumnya\n${chat.summary.text}`;
    const buildBody = (saver) => {
      const body = {
        model: b.model,
        messages: [
          { role: 'system', content: systemText },
          ...buildApiMessages(chat.messages, {
            keepImages: b.keepImages,
            thinking: b.thinking,
            saver,
            startIndex: saver && chat.summary ? chat.summary.upto : 0,
            needReasoning: !!tools,
            collapsePrevious: saver && toolMode !== 'full',
          }),
        ],
        stream: true,
        stream_options: { include_usage: true },
        thinking: { type: b.thinking ? 'enabled' : 'disabled' },
      };
      if (tools) body.tools = tools;
      if (b.thinking && b.reasoningEffort) body.reasoning_effort = b.reasoningEffort;
      return body;
    };
    let body = buildBody(b.contextSaver && !noSaver);

    emit({ type: 'assistant_start', toolMode });
    let result;
    for (let attempt = 0; ; attempt++) {
      try {
        result = await streamCompletion(b, body, signal, emit);
        break;
      } catch (e) {
        if (signal.aborted) return;
        // Server resmi menolak riwayat yang dipangkas (reasoning_content) → kirim versi utuh sekali
        if (e instanceof ApiError && e.status === 400 && /reasoning/i.test(e.message) && !noSaver) {
          noSaver = true;
          body = buildBody(false);
          emit({ type: 'notice', text: 'Server butuh riwayat lengkap, mengirim ulang tanpa pemangkasan…' });
          emit({ type: 'retry_reset' });
          emit({ type: 'assistant_start', toolMode });
          continue;
        }
        if (!isNetworkError(e)) throw e;

        // Koneksi putus di tengah jawaban. Jawaban yang sudah masuk DISIMPAN (tidak diulang
        // dari awal = hemat token). Lalu, bila masih dalam batas, tunggu koneksi dan LANJUTKAN
        // otomatis dari situ — pengguna tidak perlu mengetik "lanjut".
        const p = e.partial;
        const partialTools = (p?.tool_calls || []).filter(Boolean).length;
        if (p && !partialTools && p.content.trim().length >= 150) {
          const msg = { role: 'assistant', content: p.content, ts: Date.now() };
          if (p.reasoning_content) msg.reasoning_content = p.reasoning_content;
          chat.messages.push(msg);
          storage.saveChat(chat);
          emit({ type: 'assistant_end', message: msg });
          if (waitMinutes(b) > 0 && autoContinues < 8) {
            const ok = await waitForServer(b, signal, emit, 'Jawaban terputus.');
            if (signal.aborted) return;
            if (ok) {
              autoContinues++;
              emit({ type: 'notice', text: 'Koneksi kembali — melanjutkan otomatis.' });
              emit({ type: 'assistant_start', toolMode });
              continue;
            }
          }
          emit({ type: 'notice', text: 'Jawaban tersimpan sebagian. Ketik "lanjut" saat koneksi kembali untuk meneruskan.' });
          return;
        }
        if (attempt >= b.autoRetry) throw explainNetworkError(e);
        emit({ type: 'retry_reset' });
        const ok = await waitForServer(b, signal, emit, `Koneksi terputus (${netCode(e)}).`);
        if (signal.aborted) return;
        if (!ok) throw new Error(giveUpMsg(b, 0) + ` [${netCode(e)}]`);
        emit({ type: 'notice', text: `Server sudah merespons, kirim ulang (${attempt + 1}/${b.autoRetry})…` });
        emit({ type: 'assistant_start', toolMode });
      }
    }

    const { msg, usage: rawUsage } = result;
    msg.ts = Date.now();
    const usage = storage.normalizeUsage(rawUsage);
    let totals = null;
    if (usage) {
      msg.usage = usage;
      totals = storage.addUsage(usage);
    }
    chat.messages.push(msg);
    storage.saveChat(chat);
    emit({ type: 'assistant_end', message: msg, usage });
    if (totals) emit({ type: 'usage', usage: totals });

    if (!msg.tool_calls) return; // selesai

    for (const call of msg.tool_calls) {
      if (signal.aborted) return;
      const name = call.function.name;
      let args = {};
      let parseError = null;
      try { args = call.function.arguments ? JSON.parse(call.function.arguments) : {}; } catch (e) { parseError = e; }

      const toolMsg = { role: 'tool', tool_call_id: call.id, name, content: '', status: 'ok', ts: Date.now() };

      // Tool mini: aktifkan alat PC (tidak perlu izin, tidak menyentuh PC)
      if (name === 'use_pc_tools') {
        toolMsg.content = 'Alat-alat PC sudah aktif. Lanjutkan permintaan pengguna memakai tools yang tersedia.';
        emit({ type: 'tool_start', call: { id: call.id, name, args }, needsApproval: false });
        chat.messages.push(toolMsg);
        storage.saveChat(chat);
        emit({ type: 'tool_end', id: call.id, message: toolMsg });
        continue;
      }
      if (toolMode !== 'full') {
        toolMsg.content = `Tool ${name} belum aktif. Panggil use_pc_tools dulu.`;
        toolMsg.status = 'error';
        chat.messages.push(toolMsg);
        storage.saveChat(chat);
        emit({ type: 'tool_end', id: call.id, message: toolMsg });
        continue;
      }

      const cur = storage.getSettings();
      const ask = !parseError && needsApproval(name, args, cur.approvalMode);
      emit({ type: 'tool_start', call: { id: call.id, name, args }, needsApproval: ask });

      if (parseError) {
        toolMsg.content = 'Argumen tool bukan JSON yang valid: ' + parseError.message;
        toolMsg.status = 'error';
      } else {
        let decision = { approved: true };
        if (ask) decision = await requestApproval(call.id);
        if (signal.aborted) {
          toolMsg.content = 'Dibatalkan (proses dihentikan pengguna).';
          toolMsg.status = 'rejected';
        } else if (!decision.approved) {
          toolMsg.content = 'Pengguna MENOLAK aksi ini.' + (decision.note ? ' Pesan pengguna: ' + decision.note : '') + ' Jangan ulangi aksi yang sama.';
          toolMsg.status = 'rejected';
        } else {
          emit({ type: 'tool_running', id: call.id });
          try {
            const r = await executeTool(name, args, {
              signal,
              settings: cur,
              onOutput: (chunk) => emit({ type: 'tool_output', id: call.id, chunk }),
            });
            toolMsg.content = r.text;
            if (r.image) toolMsg.image = r.image;
            if (r.isError) toolMsg.status = 'error';
          } catch (e) {
            toolMsg.content = 'Error: ' + (e.message || String(e));
            toolMsg.status = 'error';
          }
        }
      }
      chat.messages.push(toolMsg);
      storage.saveChat(chat);
      emit({ type: 'tool_end', id: call.id, message: toolMsg });
    }
  }
  emit({ type: 'error', message: `Berhenti: sudah mencapai batas ${settings.maxSteps} langkah. Ketik "lanjut" untuk meneruskan.` });
}

module.exports = { runAgent, buildApiMessages, pickToolMode };
