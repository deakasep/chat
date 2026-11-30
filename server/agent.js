// "Otak" penghubung: kirim chat ke DeepSeek, jalankan tool yang diminta, ulangi sampai selesai.
const storage = require('./storage');
const { TOOL_DEFS, executeTool, needsApproval } = require('./tools');
const { buildSystemPrompt } = require('./prompt');

// Ubah format chat yang disimpan menjadi format pesan API DeepSeek
function buildApiMessages(messages, { keepImages = 3, thinking = true } = {}) {
  // Hitung gambar dari belakang: hanya N gambar terbaru yang dikirim (hemat token)
  let budget = keepImages;
  const allow = new Set();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const imgs = m.role === 'user' ? m.images || [] : m.image ? [m.image] : [];
    for (const img of imgs) {
      if (budget > 0) { allow.add(img); budget--; }
    }
  }

  const toolContent = (m) => {
    let content = m.content || '';
    if (m.image && allow.has(m.image)) {
      try {
        return [
          { type: 'text', text: content },
          { type: 'image_url', image_url: { url: storage.imageToDataUrl(m.image) } },
        ];
      } catch {}
    }
    if (m.image) content += '\n[screenshot lama tidak dikirim ulang]';
    return content;
  };

  const out = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (m.role === 'user') {
      const imgs = (m.images || []).filter((x) => allow.has(x));
      if (imgs.length) {
        const parts = [{ type: 'text', text: m.content || '(lihat gambar)' }];
        for (const img of imgs) {
          try { parts.push({ type: 'image_url', image_url: { url: storage.imageToDataUrl(img) } }); } catch {}
        }
        out.push({ role: 'user', content: parts });
      } else {
        const note = m.images?.length ? '\n[gambar lama tidak dikirim ulang]' : '';
        out.push({ role: 'user', content: (m.content || '') + note });
      }
      i++;
    } else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: m.content || '' };
      if (thinking && m.reasoning_content) msg.reasoning_content = m.reasoning_content;
      if (m.tool_calls?.length) msg.tool_calls = m.tool_calls;
      out.push(msg);
      i++;
      if (m.tool_calls?.length) {
        // Kumpulkan hasil tool sesudahnya; tool_call yang belum dijawab (proses dihentikan) diberi jawaban "dibatalkan"
        const answered = new Set();
        while (i < messages.length && messages[i].role === 'tool') {
          const t = messages[i++];
          answered.add(t.tool_call_id);
          out.push({ role: 'tool', tool_call_id: t.tool_call_id, content: toolContent(t) });
        }
        for (const c of m.tool_calls) {
          if (!answered.has(c.id)) out.push({ role: 'tool', tool_call_id: c.id, content: 'Dibatalkan (proses dihentikan).' });
        }
      }
    } else {
      i++; // pesan tool yatim: lewati
    }
  }
  return out;
}

// Baca stream SSE dari DeepSeek
// Base URL yang ternyata tidak menerima parameter khusus DeepSeek (thinking, reasoning_effort, dll.)
const compatUrls = new Set();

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

async function postChat(settings, body, signal) {
  return fetch(settings.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.apiKey },
    body: JSON.stringify(body),
    signal,
  });
}

// Baca stream SSE dari DeepSeek (atau API lain yang formatnya sama)
async function streamCompletion(settings, body, signal, onEvent) {
  const isOfficial = /(^|\.)deepseek\.com$/i.test(new URL(settings.baseUrl).hostname);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isGatewayErr = (st) => [500, 502, 503, 504, 520, 521, 522, 523, 524].includes(st);
  let res;
  if (compatUrls.has(settings.baseUrl)) {
    res = await postChat(settings, stripDeepSeekExtras(body), signal);
  } else {
    res = await postChat(settings, body, signal);
    // Server pihak ketiga sering menolak parameter khusus DeepSeek (kadang malah error 5xx):
    // coba lagi tanpa parameter itu
    if (!isOfficial && ([400, 422].includes(res.status) || isGatewayErr(res.status))) {
      await res.text().catch(() => '');
      onEvent({ type: 'notice', text: `Server membalas ${res.status}, mencoba lagi dalam mode kompatibel…` });
      const retry = await postChat(settings, stripDeepSeekExtras(body), signal);
      if (retry.ok) compatUrls.add(settings.baseUrl);
      res = retry;
    }
  }
  // Server sedang gangguan sementara: coba ulang maksimal 2x dengan jeda
  for (let attempt = 1; attempt <= 2 && isGatewayErr(res.status) && !signal.aborted; attempt++) {
    await res.text().catch(() => '');
    onEvent({ type: 'notice', text: `Server sedang bermasalah (${res.status}), coba ulang ${attempt}/2…` });
    await sleep(3000 * attempt);
    const b2 = compatUrls.has(settings.baseUrl) || !isOfficial ? stripDeepSeekExtras(body) : body;
    res = await postChat(settings, b2, signal);
  }
  if (!res.ok) {
    let text = await res.text().catch(() => '');
    try { text = JSON.parse(text).error?.message || text; } catch {}
    // Halaman error HTML (mis. Cloudflare): ambil judulnya saja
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
      isGatewayErr(res.status) ? ` (server ${host} sedang gangguan atau gagal memproses permintaan. Coba lagi beberapa menit lagi, matikan Mode berpikir, atau hubungi penyedia API)` : '';
    throw new Error(`API error ${res.status}${hint}: ${String(text).slice(0, 600)}`);
  }

  const msg = { role: 'assistant', content: '', reasoning_content: '', tool_calls: [] };
  let usage = null;
  const decoder = new TextDecoder();
  let buf = '';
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
  if (!e || e.name === 'AbortError') return false;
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

/**
 * Jalankan satu putaran agen sampai AI selesai menjawab.
 * ctx: { chat, emit(event), signal, requestApproval(callId) => Promise<{approved, note}>, env }
 */
async function runAgent(ctx) {
  const { chat, emit, signal, requestApproval, env } = ctx;
  const settings = storage.getSettings();
  if (!settings.apiKey) throw new Error('API key DeepSeek belum diisi. Buka ⚙️ Pengaturan dulu.');

  const system = { role: 'system', content: buildSystemPrompt(env) };

  for (let step = 0; step < settings.maxSteps; step++) {
    if (signal.aborted) return;
    const b = storage.getSettings();
    if (b.tokenBudget > 0 && b.stopWhenBudgetExceeded) {
      const used = storage.getUsage().total;
      if (used >= b.tokenBudget) {
        throw new Error(`💰 Kuota token habis: terpakai ${used.toLocaleString('id-ID')} dari ${b.tokenBudget.toLocaleString('id-ID')} token. Tambah kuota atau reset penghitung di menu Pemakaian token.`);
      }
    }
    const body = {
      model: settings.model,
      messages: [system, ...buildApiMessages(chat.messages, settings)],
      tools: TOOL_DEFS,
      stream: true,
      stream_options: { include_usage: true },
      thinking: { type: settings.thinking ? 'enabled' : 'disabled' },
    };
    if (settings.thinking && settings.reasoningEffort) body.reasoning_effort = settings.reasoningEffort;

    emit({ type: 'assistant_start' });
    let result;
    for (let attempt = 0; ; attempt++) {
      try {
        result = await streamCompletion(settings, body, signal, emit);
        break;
      } catch (e) {
        if (signal.aborted || !isNetworkError(e) || attempt >= 3) throw explainNetworkError(e);
        const wait = 2000 * (attempt + 1);
        emit({ type: 'retry_reset' });
        emit({ type: 'notice', text: `Koneksi ke server terputus (${netCode(e)}). Coba ulang ${attempt + 1}/3 dalam ${wait / 1000} detik…` });
        await new Promise((r) => setTimeout(r, wait));
        if (signal.aborted) return;
        emit({ type: 'assistant_start' });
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

      const cur = storage.getSettings();
      const ask = !parseError && needsApproval(name, args, cur.approvalMode);
      emit({ type: 'tool_start', call: { id: call.id, name, args }, needsApproval: ask });

      const toolMsg = { role: 'tool', tool_call_id: call.id, name, content: '', status: 'ok', ts: Date.now() };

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

module.exports = { runAgent, buildApiMessages };
