// Penyusun "konteks" yang dikirim ke AI, dengan fitur HEMAT TOKEN:
// - giliran (turn) lama diringkas jadi teks pendek
// - hasil tools lama dipangkas
// - reasoning (proses berpikir) lama tidak dikirim ulang
// - hanya N gambar terbaru yang dikirim
const storage = require('./storage');

const LIMITS = {
  currentFullRounds: 2, // 2 putaran tool terakhir di giliran sekarang dikirim utuh
  currentOldTool: 1200, // hasil tool lebih lama di giliran sekarang
  previousTool: 1500, // hasil tool di giliran sebelumnya
  argString: 400, // argumen tool (mis. isi file yang ditulis) di riwayat
  oldResult: 160, // cuplikan hasil tool di giliran lama yang diringkas
};

function trimText(s, n) {
  s = String(s ?? '');
  if (s.length <= n) return s;
  const head = Math.floor(n * 0.7);
  const tail = n - head;
  return (
    s.slice(0, head) +
    `\n…[${(s.length - n).toLocaleString('id-ID')} karakter dipangkas agar hemat token; panggil tool lagi bila perlu detail]…\n` +
    s.slice(-tail)
  );
}

function trimArgs(argStr, n = LIMITS.argString) {
  if (!argStr || argStr.length <= n) return argStr;
  try {
    const obj = JSON.parse(argStr);
    const walk = (v) => {
      if (typeof v === 'string') return v.length > n ? trimText(v, n) : v;
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
      return v;
    };
    return JSON.stringify(walk(obj));
  } catch {
    return argStr;
  }
}

function shortArgs(name, argStr) {
  let a = {};
  try { a = JSON.parse(argStr || '{}'); } catch {}
  const main = a.command || a.path || a.root || a.url || a.target || a.query || a.keys || a.text || a.action || '';
  return `${name}(${String(main).replace(/\s+/g, ' ').slice(0, 120)})`;
}

// Ubah satu giliran lama (assistant + tool) menjadi teks ringkas
function collapseTurn(msgs) {
  const lines = [];
  const results = new Map(msgs.filter((m) => m.role === 'tool').map((m) => [m.tool_call_id, m]));
  for (const m of msgs) {
    if (m.role !== 'assistant') continue;
    if (m.content?.trim()) lines.push(m.content.trim());
    for (const c of m.tool_calls || []) {
      const r = results.get(c.id);
      const res = r ? String(r.content || '').replace(/\s+/g, ' ').slice(0, LIMITS.oldResult) : 'dibatalkan';
      lines.push(`• [tool] ${shortArgs(c.function.name, c.function.arguments)} → ${r?.status === 'rejected' ? 'DITOLAK pengguna' : res}`);
    }
  }
  return lines.join('\n') || '(tidak ada jawaban)';
}

// Ubah pesan user yang disimpan menjadi pesan API
function userMessage(m, allowImg) {
  const imgs = (m.images || []).filter((x) => allowImg.has(x));
  if (imgs.length) {
    const parts = [{ type: 'text', text: m.content || '(lihat gambar)' }];
    for (const img of imgs) {
      try { parts.push({ type: 'image_url', image_url: { url: storage.imageToDataUrl(img) } }); } catch {}
    }
    return { role: 'user', content: parts };
  }
  const note = m.images?.length ? '\n[gambar lama tidak dikirim ulang]' : '';
  return { role: 'user', content: (m.content || '') + note };
}

/**
 * opts: { keepImages, thinking, saver, startIndex }
 * startIndex: pesan sebelum indeks ini sudah masuk ringkasan (chat.summary)
 */
function buildApiMessages(messages, opts = {}) {
  // needReasoning: DeepSeek mode berpikir + tools mewajibkan reasoning_content di SEMUA pesan assistant
  const { keepImages = 3, thinking = true, saver = true, startIndex = 0, needReasoning = false, collapsePrevious = false } = opts;
  const reasoningFor = (m, zone) => {
    if (!thinking) return undefined;
    if (zone === 'current' || !saver) return m.reasoning_content || (needReasoning ? '-' : undefined);
    if (!needReasoning) return undefined; // tidak wajib: buang supaya hemat
    return m.reasoning_content ? trimText(m.reasoning_content, 200) : '-';
  };
  const msgs = messages.slice(startIndex);

  // gambar: hanya N terbaru
  let budget = keepImages;
  const allowImg = new Set();
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    const imgs = m.role === 'user' ? m.images || [] : m.image ? [m.image] : [];
    for (const img of imgs) if (budget > 0) { allowImg.add(img); budget--; }
  }

  const userIdx = msgs.map((m, i) => (m.role === 'user' ? i : -1)).filter((i) => i >= 0);
  const lastUser = userIdx.length ? userIdx[userIdx.length - 1] : 0;
  const prevUser = userIdx.length > 1 ? userIdx[userIdx.length - 2] : 0;
  const zoneOf = (i) => {
    if (i >= lastUser) return 'current';
    if (collapsePrevious) return 'old'; // mode chat/ringan: semua giliran lama cukup diringkas
    if (!saver) return 'current';
    return i >= prevUser ? 'previous' : 'old';
  };

  // putaran tool di giliran sekarang: hitung indeks assistant ber-tool_calls
  const currentRounds = [];
  for (let i = lastUser; i < msgs.length; i++) if (msgs[i].role === 'assistant' && msgs[i].tool_calls?.length) currentRounds.push(i);
  const fullFrom = currentRounds.length > LIMITS.currentFullRounds ? currentRounds[currentRounds.length - LIMITS.currentFullRounds] : -1;

  const toolContent = (t, limit) => {
    let content = limit ? trimText(t.content, limit) : t.content || '';
    if (t.image && allowImg.has(t.image)) {
      try {
        return [
          { type: 'text', text: content },
          { type: 'image_url', image_url: { url: storage.imageToDataUrl(t.image) } },
        ];
      } catch {}
    }
    if (t.image) content += '\n[screenshot lama tidak dikirim ulang]';
    return content;
  };

  const out = [];
  let i = 0;
  while (i < msgs.length) {
    const m = msgs[i];
    const zone = zoneOf(i);

    if (m.role === 'user') {
      out.push(userMessage(m, allowImg));
      i++;
      continue;
    }

    if (zone === 'old') {
      // kumpulkan seluruh sisa giliran lama, jadikan satu pesan teks
      const group = [];
      while (i < msgs.length && msgs[i].role !== 'user') group.push(msgs[i++]);
      const msg = { role: 'assistant', content: collapseTurn(group) };
      const r = needReasoning && thinking ? trimText(group.map((g) => g.reasoning_content || '').join(' ').trim(), 200) || '-' : undefined;
      if (r) msg.reasoning_content = r;
      out.push(msg);
      continue;
    }

    if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: m.content || '' };
      const r = reasoningFor(m, zone);
      if (r) msg.reasoning_content = r;
      if (m.tool_calls?.length) {
        msg.tool_calls = zone === 'previous'
          ? m.tool_calls.map((c) => ({ ...c, function: { ...c.function, arguments: trimArgs(c.function.arguments) } }))
          : m.tool_calls;
      }
      out.push(msg);
      const roundIdx = i;
      i++;
      if (m.tool_calls?.length) {
        let limit = 0;
        if (saver && zone === 'previous') limit = LIMITS.previousTool;
        else if (saver && zone === 'current' && fullFrom >= 0 && roundIdx < fullFrom) limit = LIMITS.currentOldTool;
        const answered = new Set();
        while (i < msgs.length && msgs[i].role === 'tool') {
          const t = msgs[i++];
          answered.add(t.tool_call_id);
          out.push({ role: 'tool', tool_call_id: t.tool_call_id, content: toolContent(t, limit) });
        }
        for (const c of m.tool_calls) {
          if (!answered.has(c.id)) out.push({ role: 'tool', tool_call_id: c.id, content: 'Dibatalkan (proses dihentikan).' });
        }
      }
      continue;
    }
    i++; // pesan tool yatim
  }
  return out;
}

// Perkiraan kasar jumlah token (1 token ≈ 3,5 karakter; gambar ≈ 1000 token)
function estimateTokens(apiMessages) {
  let chars = 0;
  let images = 0;
  for (const m of apiMessages) {
    if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === 'image_url') images++;
        else chars += (p.text || '').length;
      }
    } else chars += String(m.content || '').length;
    if (m.reasoning_content) chars += m.reasoning_content.length;
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  return Math.round(chars / 3.5) + images * 1000;
}

// Teks transkrip untuk diringkas
function transcriptForSummary(messages) {
  const lines = [];
  let group = [];
  const flush = () => {
    if (group.length) lines.push('AI: ' + collapseTurn(group));
    group = [];
  };
  for (const m of messages) {
    if (m.role === 'user') {
      flush();
      lines.push('Pengguna: ' + (m.content || '') + (m.images?.length ? ` [${m.images.length} gambar]` : ''));
    } else group.push(m);
  }
  flush();
  return lines.join('\n\n');
}

module.exports = { buildApiMessages, estimateTokens, transcriptForSummary, trimText };
