// UI DeepSeek Chat lokal
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const h = (tag, cls, html) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  };
  const esc = window.escapeHtml;
  const md = window.renderMarkdown;

  const els = {
    sidebar: $('#sidebar'), chatList: $('#chatList'), newChat: $('#newChatBtn'), settingsBtn: $('#settingsBtn'),
    envBadge: $('#envBadge'), menuBtn: $('#menuBtn'), title: $('#chatTitle'), modeBadge: $('#modeBadge'),
    banner: $('#banner'), messages: $('#messages'), welcome: $('#welcome'), input: $('#input'),
    send: $('#sendBtn'), stop: $('#stopBtn'), attach: $('#attachBtn'), file: $('#fileInput'),
    attachments: $('#attachments'), modal: $('#settingsModal'), lightbox: $('#lightbox'),
  };

  const state = {
    chats: [],
    chat: null, // { id, title, messages }
    running: false,
    settings: null,
    attachments: [], // dataURL
    cards: new Map(), // callId -> card api
    turn: null, // elemen giliran assistant saat ini
    seg: null, // segmen streaming saat ini
  };

  // ---------------- API ----------------
  async function api(path, opts = {}) {
    const res = await fetch(path, {
      method: opts.method || 'GET',
      headers: opts.body ? { 'Content-Type': 'application/json' } : {},
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
    return j;
  }

  // ---------------- Sidebar ----------------
  async function loadChats() {
    state.chats = await api('/api/chats');
    renderChatList();
  }

  function renderChatList() {
    els.chatList.innerHTML = '';
    if (!state.chats.length) {
      els.chatList.append(h('div', 'muted small', '&nbsp;Belum ada riwayat chat.'));
      return;
    }
    for (const c of state.chats) {
      const it = h('div', 'chat-item' + (state.chat?.id === c.id ? ' active' : ''));
      it.append(h('span', 't', esc(c.title || 'Chat')));
      const del = h('button', 'del', '🗑');
      del.title = 'Hapus chat';
      del.onclick = async (e) => {
        e.stopPropagation();
        if (!confirm('Hapus chat ini?')) return;
        await api('/api/chats/' + c.id, { method: 'DELETE' });
        if (state.chat?.id === c.id) newChat();
        loadChats();
      };
      it.append(del);
      it.onclick = () => { openChat(c.id); els.sidebar.classList.remove('open'); };
      els.chatList.append(it);
    }
  }

  function newChat() {
    if (state.running) return;
    state.chat = null;
    state.streamChatId = null;
    history.replaceState(null, '', location.pathname);
    state.cards.clear();
    els.messages.innerHTML = '';
    els.messages.append(els.welcome);
    els.welcome.classList.remove('hidden');
    els.title.textContent = 'Chat baru';
    renderChatList();
    els.input.focus();
  }

  async function openChat(id) {
    if (state.running) return alert('Tunggu AI selesai dulu, atau klik tombol stop.');
    const c = await api('/api/chats/' + id);
    state.chat = c;
    history.replaceState(null, '', '#' + id);
    els.title.textContent = c.title;
    renderAll();
    renderChatList();
    // Chat ini masih diproses di server (mis. dibuka dari perangkat/tab lain, atau tadi di-refresh):
    // sambung ke prosesnya dan tampilkan lanjutannya secara langsung.
    if (c.running) attachStream(id, { resume: true });
  }

  // ---------------- Render pesan ----------------
  function scrollBottom(force) {
    const m = els.messages;
    const near = m.scrollHeight - m.scrollTop - m.clientHeight < 160;
    if (force || near) m.scrollTop = m.scrollHeight;
  }

  function renderAll() {
    state.cards.clear();
    state.turn = null;
    els.messages.innerHTML = '';
    const msgs = state.chat?.messages || [];
    if (!msgs.length) {
      els.messages.append(els.welcome);
      els.welcome.classList.remove('hidden');
      return;
    }
    const toolResults = new Map();
    for (const m of msgs) if (m.role === 'tool') toolResults.set(m.tool_call_id, m);

    let turnMsgs = [];
    const flushTurn = () => {
      const u = sumUsage(turnMsgs);
      if (u.requests && state.turn) state.turn.append(turnFooter(u));
      turnMsgs = [];
    };
    for (const m of msgs) {
      if (m.role === 'assistant') turnMsgs.push(m);
      if (m.role === 'user') {
        flushTurn();
        addUser(m);
      } else if (m.role === 'assistant') {
        const turn = ensureTurn();
        if (m.reasoning_content) turn.append(makeThink(m.reasoning_content, false));
        if (m.content) turn.append(h('div', 'md', md(m.content)));
        for (const tc of m.tool_calls || []) {
          const card = makeToolCard(tc.id, tc.function.name, safeParse(tc.function.arguments));
          turn.append(card.el);
          const r = toolResults.get(tc.id);
          if (r) card.finish(r);
          else card.setStatus('rej', 'Dibatalkan');
        }
      }
    }
    flushTurn();
    scrollBottom(true);
  }

  function safeParse(s) {
    try { return s ? JSON.parse(s) : {}; } catch { return { _raw: s }; }
  }

  function addUser(m) {
    els.welcome.classList.add('hidden');
    state.turn = null;
    const wrap = h('div', 'msg user');
    if (m.images?.length) {
      const imgs = h('div', 'user-images');
      for (const img of m.images) {
        const im = h('img');
        im.src = img.startsWith('data:') ? img : '/api/shots/' + img;
        imgs.append(im);
      }
      wrap.append(imgs);
    }
    if (m.content) wrap.append(h('div', 'bubble-user', esc(m.content)));
    els.messages.append(wrap);
  }

  function ensureTurn() {
    if (state.turn && state.turn.isConnected && els.messages.lastElementChild === state.turn.parentElement) return state.turn;
    els.welcome.classList.add('hidden');
    const wrap = h('div', 'msg assistant');
    wrap.append(h('div', 'avatar', '🐳 <span>DeepSeek</span>'));
    const body = h('div', 'turn-body');
    wrap.append(body);
    els.messages.append(wrap);
    state.turn = body;
    return body;
  }

  function makeThink(text, open) {
    const d = h('details', 'think');
    if (open) d.open = true;
    d.innerHTML = `<summary>💭 ${open ? 'Sedang berpikir…' : 'Proses berpikir'}</summary><div class="think-body"></div>`;
    $('.think-body', d).textContent = text || '';
    return d;
  }

  // ---------------- Kartu tool ----------------
  const TOOL_META = {
    run_powershell: ['⚡', 'PowerShell', (a) => a.command],
    system_info: ['🖥️', 'Info sistem', () => ''],
    list_dir: ['📁', 'Lihat folder', (a) => a.path],
    read_file: ['📄', 'Baca file', (a) => a.path],
    search_files: ['🔍', 'Cari file', (a) => `${a.pattern} di ${a.root}`],
    write_file: ['✏️', 'Tulis file', (a) => a.path],
    edit_file: ['✏️', 'Edit file', (a) => a.path],
    delete_path: ['🗑️', 'Hapus (ke Recycle Bin)', (a) => a.path],
    download_file: ['⬇️', 'Download', (a) => a.url],
    open: ['🚀', 'Buka', (a) => a.target + (a.args ? ' ' + a.args : '')],
    screenshot: ['📸', 'Screenshot', () => 'melihat layar'],
    mouse: ['🖱️', 'Mouse', (a) => `${a.action} (${a.x ?? ''}, ${a.y ?? ''})${a.x2 != null ? ` → (${a.x2}, ${a.y2})` : ''}${a.amount ? ' ' + a.amount : ''}`],
    keyboard: ['⌨️', 'Keyboard', (a) => (a.action === 'keys' ? a.keys : `ketik: ${a.text}`)],
    wait: ['⏳', 'Tunggu', (a) => `${a.seconds} detik`],
    check_code: ['🧪', 'Cek kode', (a) => a.path],
    search_in_files: ['🔎', 'Cari isi file', (a) => `"${a.query}" di ${a.root}${a.file_pattern ? ' (' + a.file_pattern + ')' : ''}`],
    use_pc_tools: ['🔌', 'Aktifkan alat PC', (a) => a.reason || ''],
  };

  function argsDetail(name, a) {
    switch (name) {
      case 'run_powershell': return a.command;
      case 'write_file': return `${a.path}\n\n${String(a.content || '').slice(0, 4000)}${(a.content || '').length > 4000 ? '\n…' : ''}`;
      case 'edit_file': return `${a.path}\n\n--- teks lama ---\n${a.old_text}\n\n+++ teks baru +++\n${a.new_text}`;
      case 'system_info':
      case 'screenshot': return '';
      default: {
        const { reason, ...rest } = a;
        return JSON.stringify(rest, null, 2);
      }
    }
  }

  // Tampilan perubahan kode: merah = dihapus, hijau = ditambah
  function makeDiff(a) {
    const pre = h('pre', 'tool-args diff');
    const edits = Array.isArray(a.edits) && a.edits.length ? a.edits : [{ old_text: a.old_text, new_text: a.new_text, replace_all: a.replace_all }];
    let html = `<span class="diff-file">📄 ${esc(a.path || '')}</span>\n`;
    edits.forEach((e, i) => {
      if (edits.length > 1) html += `\n<span class="diff-hunk">@@ Perubahan ${i + 1}${e.replace_all ? ' (semua kemunculan)' : ''}</span>\n`;
      else if (e.replace_all) html += `<span class="diff-hunk">@@ semua kemunculan</span>\n`;
      for (const l of String(e.old_text ?? '').split('\n')) html += `<span class="del">- ${esc(l)}</span>`;
      for (const l of String(e.new_text ?? '').split('\n')) html += `<span class="add">+ ${esc(l)}</span>`;
    });
    pre.innerHTML = html;
    return pre;
  }

  function makeToolCard(id, name, args) {
    const [ic, label, sumFn] = TOOL_META[name] || ['🔧', name, () => ''];
    const el = h('div', 'tool collapsed');
    const head = h('div', 'tool-head');
    let sum = '';
    try { sum = String(sumFn(args || {}) || '').split('\n')[0]; } catch {}
    head.innerHTML = `<span class="ic">${ic}</span><span class="nm">${esc(label)}</span><span class="sum">${esc(sum)}</span><span class="status run">…</span>`;
    const body = h('div', 'tool-body');
    if (args?.reason) body.append(h('div', 'tool-reason', '💬 ' + esc(args.reason)));
    const detail = argsDetail(name, args || {});
    if (name === 'edit_file') {
      body.append(makeDiff(args || {}));
    } else if (detail) {
      const pre = h('pre', 'tool-args');
      pre.textContent = detail;
      body.append(pre);
    }
    const outLabel = h('div', 'label hidden', 'Output');
    const out = h('pre', 'tool-out hidden');
    const imgWrap = h('div', 'tool-img hidden');
    body.append(outLabel, out, imgWrap);
    el.append(head, body);
    head.onclick = () => el.classList.toggle('collapsed');
    const statusEl = $('.status', head);

    const card = {
      el,
      setStatus(cls, text) { statusEl.className = 'status ' + cls; statusEl.textContent = text; },
      expand() { el.classList.remove('collapsed'); },
      collapse() { el.classList.add('collapsed'); },
      append(chunk) {
        outLabel.classList.remove('hidden');
        out.classList.remove('hidden');
        out.textContent += chunk;
        if (out.textContent.length > 60000) out.textContent = out.textContent.slice(-50000);
        out.scrollTop = out.scrollHeight;
      },
      askApproval() {
        el.classList.add('pending');
        card.setStatus('wait', 'Menunggu izin');
        card.expand();
        if ($('.approve', body)) return;
        const box = h('div', 'approve');
        box.innerHTML = `<div class="warn-txt">⚠️ AI ingin menjalankan aksi ini di PC kamu. Izinkan?</div>`;
        const note = h('input');
        note.placeholder = 'Pesan untuk AI (opsional, mis. alasan menolak)';
        const ok = h('button', 'btn-run', '✅ Jalankan');
        const no = h('button', 'btn-reject', '❌ Tolak');
        const decide = async (approved) => {
          ok.disabled = no.disabled = true;
          try {
            await api('/api/approve', { method: 'POST', body: { chatId: state.chat.id, callId: id, approved, note: note.value } });
            box.remove();
            el.classList.remove('pending');
            card.setStatus(approved ? 'run' : 'rej', approved ? 'Menjalankan…' : 'Ditolak');
          } catch (e) {
            ok.disabled = no.disabled = false;
            alert(e.message);
          }
        };
        ok.onclick = () => decide(true);
        no.onclick = () => decide(false);
        note.onkeydown = (e) => { if (e.key === 'Enter') decide(false); };
        box.append(ok, no, note);
        body.append(box);
        ok.focus();
        scrollBottom(true);
      },
      finish(m) {
        $('.approve', body)?.remove();
        el.classList.remove('pending');
        const map = { ok: ['ok', 'Selesai'], error: ['err', 'Gagal'], rejected: ['rej', 'Ditolak'] };
        const [cls, txt] = map[m.status] || map.ok;
        card.setStatus(cls, txt);
        outLabel.classList.remove('hidden');
        out.classList.remove('hidden');
        out.textContent = m.content || '';
        out.classList.toggle('err', m.status === 'error');
        if (m.image) {
          imgWrap.classList.remove('hidden');
          imgWrap.innerHTML = '';
          const im = h('img');
          im.src = '/api/shots/' + m.image;
          im.loading = 'lazy';
          imgWrap.append(im);
        }
        if (m.status === 'error') card.expand();
      },
    };
    state.cards.set(id, card);
    return card;
  }

  // ---------------- Kirim & streaming ----------------
  function setRunning(on) {
    state.running = on;
    els.send.classList.toggle('hidden', on);
    els.stop.classList.toggle('hidden', !on);
    els.newChat.disabled = on;
    els.stop.title = on ? 'Hentikan (berlaku walau dari tab lain)' : '';
  }

  async function sendMessage(textArg) {
    const text = (textArg ?? els.input.value).trim();
    const images = state.attachments.slice();
    if ((!text && !images.length) || state.running) return;
    if (!state.settings?.hasApiKey) { openSettings(); return; }

    if (!state.chat) {
      state.chat = await api('/api/chats', { method: 'POST' });
      state.chat.messages = [];
      history.replaceState(null, '', '#' + state.chat.id);
    }
    els.input.value = '';
    autoGrow();
    state.attachments = [];
    renderAttachments();
    setRunning(true);

    const chatId = state.chat.id;
    try {
      const r = await fetch(`/api/chats/${chatId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, images }),
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        showError(j.error || 'HTTP ' + r.status);
        setRunning(false);
        return;
      }
    } catch (e) {
      showError('Tidak bisa terhubung ke server lokal: ' + e.message);
      setRunning(false);
      return;
    }
    // Proses AI jalan di server; kita cuma "menonton" lewat stream yang bisa disambung ulang.
    await attachStream(chatId, { resume: true });
  }

  // Menonton giliran yang berjalan di server. Kalau koneksi ke server lokal terputus
  // (mis. PC sempat tidur / tab di-refresh), otomatis menyambung lagi dari event terakhir,
  // tanpa kehilangan progres — persis seperti membuka ulang jendela yang sama.
  async function attachStream(chatId, { resume }) {
    state.streamChatId = chatId;
    state.streamFinished = false;
    state.lastSeq = 0;
    state.resumeArmed = !!resume;
    setRunning(true);
    let misses = 0;
    while (!state.streamFinished && state.streamChatId === chatId) {
      let res;
      try {
        res = await fetch(`/api/chats/${chatId}/stream?from=${state.lastSeq}`);
        if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
      } catch (e) {
        if (++misses > 20) { showError('Terputus dari server lokal. Pastikan jendela server masih jalan, lalu muat ulang halaman.'); break; }
        setNotice('Mencoba menyambung ke server lokal…');
        await sleep(1500);
        continue;
      }
      misses = 0;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            for (const line of block.split('\n')) {
              if (!line.startsWith('data: ')) continue;
              let ev; try { ev = JSON.parse(line.slice(6)); } catch { continue; }
              if (state.streamChatId !== chatId) continue; // pindah chat → abaikan
              if (typeof ev.seq === 'number') state.lastSeq = ev.seq;
              handleEvent(ev);
            }
          }
        }
      } catch {
        /* koneksi stream putus di tengah → sambung lagi di iterasi berikutnya */
      }
      // stream berakhir tapi giliran belum 'done' → sambung ulang dari event terakhir
      if (!state.streamFinished && state.streamChatId === chatId) { await sleep(800); }
    }
    if (state.streamChatId === chatId) {
      finishSegment();
      setRunning(false);
      state.streamChatId = null;
      loadChats();
    }
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function setNotice(text) {
    if (!state.noticeEl || !state.noticeEl.isConnected) {
      state.noticeEl = h('div', 'notice-box');
      const host = state.turn?.isConnected ? state.turn : els.messages;
      host.append(state.noticeEl);
    }
    state.noticeEl.textContent = '⏳ ' + text;
    scrollBottom();
  }

  let renderPending = false;
  function scheduleRender() {
    if (renderPending) return;
    renderPending = true;
    requestAnimationFrame(() => {
      renderPending = false;
      const s = state.seg;
      if (!s) return;
      if (s.content) {
        s.contentEl.classList.remove('hidden');
        s.contentEl.innerHTML = md(s.content);
        s.contentEl.classList.add('cursor');
      }
      if (s.reasoning) {
        s.thinkEl.classList.remove('hidden');
        const tb = $('.think-body', s.thinkEl);
        tb.textContent = s.reasoning;
        tb.scrollTop = tb.scrollHeight;
      }
      scrollBottom();
    });
  }

  function finishSegment() {
    const s = state.seg;
    if (!s) return;
    s.typing.remove();
    s.contentEl.classList.remove('cursor');
    if (s.content) s.contentEl.innerHTML = md(s.content);
    else s.contentEl.remove();
    if (s.reasoning) {
      $('summary', s.thinkEl).textContent = '💭 Proses berpikir';
      s.thinkEl.open = false;
    } else s.thinkEl.remove();
    state.seg = null;
  }

  function handleEvent(ev) {
    switch (ev.type) {
      case 'resume':
        // Attach PERTAMA ke giliran berjalan: samakan tampilan dengan titik sinkron server,
        // lalu event yang diputar ulang akan membangun kembali bagian in-flight.
        if (state.resumeArmed) {
          state.resumeArmed = false;
          if (state.chat && typeof ev.base === 'number') {
            state.chat.messages = state.chat.messages.slice(0, ev.base);
          }
          state.seg = null; state.turn = null; state.noticeEl = null; state.cards.clear();
          renderAll();
        }
        break;
      case 'idle':
        state.streamFinished = true; // tidak ada giliran berjalan
        break;
      case 'waiting':
        if (ev.waiting) setNotice('Koneksi putus — menunggu internet/server pulih (proses tetap jalan)…');
        break;
      case 'user':
        state.noticeEl = null;
        state.chat.messages.push(ev.message);
        addUser(ev.message);
        if (ev.title) { state.chat.title = ev.title; els.title.textContent = ev.title; }
        scrollBottom(true);
        break;
      case 'assistant_start': {
        const turn = ensureTurn();
        const thinkEl = makeThink('', true);
        thinkEl.classList.add('hidden');
        const contentEl = h('div', 'md hidden');
        const typing = h('div', 'typing', '<span></span><span></span><span></span>');
        turn.append(thinkEl, contentEl, typing);
        state.seg = { thinkEl, contentEl, typing, content: '', reasoning: '' };
        scrollBottom();
        break;
      }
      case 'reasoning':
        if (state.seg) { state.seg.reasoning += ev.text; state.seg.typing.remove(); scheduleRender(); }
        break;
      case 'content':
        if (state.seg) { state.seg.content += ev.text; state.seg.typing.remove(); scheduleRender(); }
        break;
      case 'assistant_end': {
        finishSegment();
        state.chat.messages.push(ev.message);
        const turn = ensureTurn();
        for (const tc of ev.message.tool_calls || []) {
          const card = makeToolCard(tc.id, tc.function.name, safeParse(tc.function.arguments));
          turn.append(card.el);
        }
        scrollBottom();
        break;
      }
      case 'tool_start': {
        const card = state.cards.get(ev.call.id);
        if (card) card.setStatus(ev.needsApproval ? 'wait' : 'run', ev.needsApproval ? 'Menunggu izin' : 'Menjalankan…');
        break;
      }
      case 'approval_needed':
        state.cards.get(ev.id)?.askApproval();
        notifyApproval();
        break;
      case 'tool_running': {
        const card = state.cards.get(ev.id);
        if (card) { card.setStatus('run', 'Menjalankan…'); }
        break;
      }
      case 'tool_output': {
        const card = state.cards.get(ev.id);
        if (card) { card.expand(); card.append(ev.chunk); }
        break;
      }
      case 'tool_end': {
        state.chat.messages.push(ev.message);
        const card = state.cards.get(ev.id);
        if (card) {
          card.finish(ev.message);
          if (ev.message.status === 'ok') card.collapse();
        }
        scrollBottom();
        break;
      }
      case 'error':
        finishSegment();
        showError(ev.message);
        break;
      case 'retry_reset':
        // buang jawaban setengah jadi sebelum dicoba ulang
        if (state.seg) {
          state.seg.thinkEl.remove(); state.seg.contentEl.remove(); state.seg.typing.remove();
          state.seg = null;
        }
        break;
      case 'notice':
        setNotice(ev.text);
        break;
      case 'usage':
        if (state.usageInfo) state.usageInfo.usage = ev.usage;
        updateUsageBadge();
        break;
      case 'done': {
        finishSegment();
        const msgs = state.chat?.messages || [];
        let k = msgs.length - 1;
        while (k >= 0 && msgs[k].role !== 'user') k--;
        const u = sumUsage(msgs.slice(k + 1));
        if (u.requests && state.turn?.isConnected) { state.turn.append(turnFooter(u)); scrollBottom(); }
      }
        state.streamFinished = true;
        if (ev.aborted) showError('⏹ Dihentikan.', true);
        loadUsage();
        break;
    }
  }

  function showError(text, soft) {
    els.welcome.classList.add('hidden');
    const box = h('div', 'error-box');
    if (soft) box.style.cssText = 'background:var(--bg2);border-color:var(--line);color:var(--muted)';
    box.textContent = text;
    els.messages.append(box);
    state.turn = null;
    scrollBottom(true);
  }

  function notifyApproval() {
    if (document.hidden) {
      document.title = '⚠️ Butuh izin · DeepSeek Chat';
      try { new Audio('data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=').play(); } catch {}
    }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) document.title = 'DeepSeek Chat · Lokal'; });

  // ---------------- Lampiran gambar ----------------
  function addFiles(files) {
    for (const f of files) {
      if (!f.type.startsWith('image/')) continue;
      if (f.size > 15 * 1024 * 1024) { alert('Gambar maks 15 MB'); continue; }
      const r = new FileReader();
      r.onload = () => { state.attachments.push(r.result); renderAttachments(); };
      r.readAsDataURL(f);
    }
  }
  function renderAttachments() {
    els.attachments.innerHTML = '';
    state.attachments.forEach((d, i) => {
      const a = h('div', 'att');
      const im = h('img'); im.src = d;
      const x = h('button', '', '✕');
      x.onclick = () => { state.attachments.splice(i, 1); renderAttachments(); };
      a.append(im, x);
      els.attachments.append(a);
    });
  }

  // ---------------- Pemakaian token ----------------
  const fmtNum = (n) => Number(n || 0).toLocaleString('id-ID');
  function fmtShort(n) {
    n = Number(n || 0);
    const f = (x) => x.toLocaleString('id-ID', { maximumFractionDigits: x < 10 ? 2 : 1 });
    if (n >= 1e9) return f(n / 1e9) + ' M';
    if (n >= 1e6) return f(n / 1e6) + ' jt';
    if (n >= 1e3) return f(n / 1e3) + ' rb';
    return String(n);
  }
  function parseBudget(str) {
    const t = String(str || '').trim().toLowerCase().replace(/\s+/g, '');
    if (!t) return 0;
    const m = /^([\d.,]+)(jt|juta|rb|ribu|k|m|miliar|b)?$/.exec(t);
    if (!m) return NaN;
    let num = m[2] ? parseFloat(m[1].replace(/\./g, '').replace(',', '.')) : parseInt(m[1].replace(/[.,]/g, ''), 10);
    const mult = { jt: 1e6, juta: 1e6, rb: 1e3, ribu: 1e3, k: 1e3, m: 1e9, miliar: 1e9, b: 1e9 }[m[2]] || 1;
    return Math.round(num * mult);
  }
  function sumUsage(msgs) {
    const t = { total: 0, prompt: 0, completion: 0, cacheHit: 0, reasoning: 0, requests: 0 };
    for (const m of msgs) {
      if (m.role !== 'assistant' || !m.usage) continue;
      for (const k of ['total', 'prompt', 'completion', 'cacheHit', 'reasoning']) t[k] += m.usage[k] || 0;
      t.requests++;
    }
    return t;
  }
  function turnFooter(u) {
    const el = h('div', 'turn-usage');
    el.textContent = `📊 ${fmtNum(u.total)} token · masuk ${fmtNum(u.prompt)}${u.cacheHit ? ` (cache ${fmtNum(u.cacheHit)})` : ''} · keluar ${fmtNum(u.completion)}${u.reasoning ? ` (berpikir ${fmtNum(u.reasoning)})` : ''}${u.requests > 1 ? ` · ${u.requests} langkah` : ''}`;
    el.title = 'Token yang dipakai untuk menjawab pesan ini (semua langkah termasuk tools).';
    return el;
  }
  function budgetState() {
    const used = state.usageInfo?.usage?.total || 0;
    const budget = state.settings?.tokenBudget || 0;
    const pct = budget ? (used / budget) * 100 : 0;
    return { used, budget, pct, left: Math.max(0, budget - used) };
  }
  function updateUsageBadge() {
    const { used, budget, pct, left } = budgetState();
    const btn = $('#usageBtn');
    btn.classList.toggle('warn', budget > 0 && pct >= 80 && pct < 100);
    btn.classList.toggle('over', budget > 0 && pct >= 100);
    $('#usageText').textContent = budget
      ? `💰 ${fmtShort(used)} / ${fmtShort(budget)} · sisa ${fmtShort(left)}`
      : `💰 ${fmtShort(used)} token terpakai`;
    $('#usageFill').style.width = (budget ? Math.min(100, pct) : 0) + '%';
    $('.usage-bar', btn).classList.toggle('hidden', !budget);
    renderBanner();
  }
  async function loadUsage() {
    try { state.usageInfo = await api('/api/usage'); updateUsageBadge(); } catch {}
  }
  async function openUsage() {
    await loadUsage();
    const u = state.usageInfo.usage;
    const { used, budget, pct, left } = budgetState();
    $('#uUsed').textContent = fmtNum(used);
    $('#uOf').textContent = budget ? `token terpakai dari ${fmtNum(budget)} (${pct.toLocaleString('id-ID', { maximumFractionDigits: 1 })}%)` : 'token terpakai (kuota belum diatur)';
    const bar = $('#uFill').parentElement;
    bar.classList.toggle('warn', pct >= 80 && pct < 100);
    bar.classList.toggle('over', pct >= 100);
    bar.classList.toggle('hidden', !budget);
    $('#uFill').style.width = Math.min(100, pct) + '%';
    $('#uLeft').textContent = budget ? (pct >= 100 ? '⛔ Kuota habis' : `Sisa ${fmtNum(left)} token`) : '';
    const today = u.days?.[state.usageInfo.today]?.total || 0;
    $('#uToday').textContent = fmtShort(today);
    $('#uChat').textContent = fmtShort(sumUsage(state.chat?.messages || []).total);
    $('#uAvg').textContent = fmtShort(u.requests ? Math.round(u.total / u.requests) : 0);
    $('#uReq').textContent = fmtNum(u.requests);
    $('#uDetail').innerHTML =
      `📥 Token masuk (pertanyaan + riwayat + hasil tools): <b>${fmtNum(u.prompt)}</b>` +
      (u.cacheHit ? ` · cache hit ${fmtNum(u.cacheHit)}` : '') +
      `<br>📤 Token keluar (jawaban AI): <b>${fmtNum(u.completion)}</b>` +
      (u.reasoning ? ` · termasuk berpikir ${fmtNum(u.reasoning)}` : '') +
      `<br>🗓️ Dihitung sejak ${new Date(u.since).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' })}`;
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(Date.now() - i * 864e5);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      days.push([d, u.days?.[key]?.total || 0]);
    }
    const max = Math.max(1, ...days.map((x) => x[1]));
    $('#uDays').innerHTML = days.map(([d, n]) =>
      `<div class="u-day"><span>${d.toLocaleDateString('id-ID', { weekday: 'short', day: 'numeric', month: 'short' })}</span><span><span class="b" style="display:block;width:${(n / max) * 100}%"></span></span><span class="n">${fmtNum(n)}</span></div>`).join('');
    $('#uBudget').value = budget ? fmtNum(budget) : '';
    $('#uStop').checked = state.settings?.stopWhenBudgetExceeded !== false;
    $('#uMsg').textContent = '';
    $('#uBalance').textContent = '';
    $('#usageModal').classList.remove('hidden');
    try {
      const b = await api('/api/balance');
      const info = (b.balance_infos || []).map((x) => `${x.total_balance} ${x.currency}`).join(', ');
      if (info) $('#uBalance').textContent = '💰 Saldo asli di akun DeepSeek: ' + info;
    } catch {}
  }
  async function saveBudget() {
    const v = parseBudget($('#uBudget').value);
    if (Number.isNaN(v)) { $('#uMsg').textContent = '❌ Format kuota tidak dikenali'; return; }
    state.settings = await api('/api/settings', { method: 'POST', body: { tokenBudget: v, stopWhenBudgetExceeded: $('#uStop').checked } });
    $('#uMsg').textContent = '✅ Tersimpan';
    updateUsageBadge();
    openUsage();
  }
  async function resetUsage() {
    if (!confirm('Reset penghitung token ke 0?\n(Misalnya setelah kamu top up / beli kuota baru.)')) return;
    await api('/api/usage/reset', { method: 'POST' });
    openUsage();
  }

  function renderBanner() {
    const s = state.settings;
    if (!s) return;
    if (!s.hasApiKey) {
      els.banner.innerHTML = '🔑 API key DeepSeek belum diisi. <button id="bannerBtn">Isi sekarang</button>';
      els.banner.classList.remove('hidden');
      $('#bannerBtn').onclick = openSettings;
      return;
    }
    const { budget, pct, left } = budgetState();
    if (budget && pct >= 80) {
      els.banner.innerHTML = pct >= 100
        ? `⛔ Kuota token habis (${fmtShort(budget)}).${s.stopWhenBudgetExceeded ? ' AI tidak akan menjawab sampai kuota ditambah atau di-reset.' : ''} <button id="bannerBtn">Atur kuota</button>`
        : `⚠️ Kuota token tinggal ${fmtShort(left)} (${(100 - pct).toLocaleString('id-ID', { maximumFractionDigits: 1 })}%). <button id="bannerBtn">Lihat detail</button>`;
      els.banner.classList.remove('hidden');
      $('#bannerBtn').onclick = openUsage;
      return;
    }
    els.banner.classList.add('hidden');
  }

  // ---------------- Pengaturan ----------------
  const TOOL_MODES = {
    auto: ['✨ Auto', 'Auto (hemat): alat PC hanya dikirim kalau pesanmu butuh akses PC. Klik untuk ganti mode.'],
    chat: ['💬 Chat', 'Chat saja: AI tidak bisa menyentuh PC, paling hemat token. Klik untuk ganti mode.'],
    pc: ['🖥️ PC', 'PC: alat PC selalu aktif (lebih boros ~3.000 token/pesan). Klik untuk ganti mode.'],
  };
  function renderToolsMode() {
    const m = state.settings?.toolsMode || 'auto';
    const b = $('#toolsModeBtn');
    b.textContent = TOOL_MODES[m][0];
    b.title = TOOL_MODES[m][1];
    b.className = 'tools-mode ' + m;
  }
  async function cycleToolsMode() {
    const order = ['auto', 'chat', 'pc'];
    const next = order[(order.indexOf(state.settings?.toolsMode || 'auto') + 1) % order.length];
    state.settings = await api('/api/settings', { method: 'POST', body: { toolsMode: next } });
    renderToolsMode();
  }

  async function loadSettings() {
    state.settings = await api('/api/settings');
    const s = state.settings;
    renderToolsMode();
    const modes = { ask: '✋ Tanya semua', smart: '🛡️ Mode pintar', auto: '⚠️ Full otomatis' };
    els.modeBadge.textContent = modes[s.approvalMode] + ' · ' + s.model;
    els.modeBadge.classList.toggle('auto', s.approvalMode === 'auto');
    updateUsageBadge();
  }

  function openSettings() {
    const s = state.settings || {};
    $('#sApiKey').value = s.apiKey || '';
    $('#sModel').value = s.model || '';
    $('#sBaseUrl').value = s.baseUrl || '';
    $('#sThinking').checked = !!s.thinking;
    $('#sEffort').value = s.reasoningEffort || 'high';
    $('#sMaxSteps').value = s.maxSteps;
    $('#sTimeout').value = s.commandTimeoutSec;
    $('#sKeepImages').value = s.keepImages;
    $('#sSaver').checked = s.contextSaver !== false;
    $('#sSummary').value = s.summaryThreshold ?? 16000;
    $('#sRetry').value = String(s.autoRetry ?? 2);
    $('#sOfflineWait').value = s.offlineWaitMinutes ?? 15;
    for (const r of document.querySelectorAll('input[name=approval]')) r.checked = r.value === s.approvalMode;
    $('#settingsMsg').textContent = '';
    els.modal.classList.remove('hidden');
    if (!s.hasApiKey) $('#sApiKey').focus();
    else loadBalance();
  }

  async function loadBalance() {
    const el = $('#balanceInfo');
    el.textContent = '';
    try {
      const b = await api('/api/balance');
      const info = (b.balance_infos || []).map((x) => `${x.total_balance} ${x.currency}`).join(', ');
      if (info) el.textContent = '💰 Saldo DeepSeek: ' + info;
    } catch {}
  }

  async function saveSettings() {
    const approval = document.querySelector('input[name=approval]:checked')?.value || 'smart';
    if (approval === 'auto' && state.settings.approvalMode !== 'auto') {
      if (!confirm('Mode FULL OTOMATIS: AI bisa menginstal, menghapus, dan mengubah apa saja di PC tanpa bertanya.\n\nYakin mau mengaktifkan?')) return;
    }
    const body = {
      apiKey: $('#sApiKey').value,
      model: $('#sModel').value.trim() || 'deepseek-flash',
      baseUrl: $('#sBaseUrl').value.trim() || 'https://api.deepseek.com',
      thinking: $('#sThinking').checked,
      reasoningEffort: $('#sEffort').value,
      approvalMode: approval,
      maxSteps: $('#sMaxSteps').value,
      commandTimeoutSec: $('#sTimeout').value,
      keepImages: $('#sKeepImages').value,
      contextSaver: $('#sSaver').checked,
      summaryThreshold: $('#sSummary').value,
      autoRetry: $('#sRetry').value,
      offlineWaitMinutes: $('#sOfflineWait').value,
    };
    try {
      state.settings = await api('/api/settings', { method: 'POST', body });
      await loadSettings();
      $('#settingsMsg').textContent = '✅ Tersimpan';
      setTimeout(() => els.modal.classList.add('hidden'), 500);
    } catch (e) {
      $('#settingsMsg').textContent = '❌ ' + e.message;
    }
  }

  async function loadModels() {
    const btn = $('#loadModelsBtn');
    btn.disabled = true;
    try {
      // simpan API key + Base URL dulu, supaya daftar model diambil dari server yang benar
      const patch = { baseUrl: $('#sBaseUrl').value.trim() || 'https://api.deepseek.com' };
      const k = $('#sApiKey').value;
      if (k && !k.includes('•')) patch.apiKey = k;
      state.settings = await api('/api/settings', { method: 'POST', body: patch });
      $('#sBaseUrl').value = state.settings.baseUrl;
      await loadSettings();
      const { models } = await api('/api/models');
      $('#modelList').innerHTML = models.map((m) => `<option value="${esc(m)}">`).join('');
      const cur = $('#sModel').value.trim();
      if (models.length && !models.includes(cur)) {
        $('#sModel').value = models[0];
        $('#settingsMsg').textContent = `Model diganti ke ${models[0]} (model "${cur}" tidak tersedia). Klik Simpan. Tersedia: ${models.join(', ')}`;
      } else {
        $('#settingsMsg').textContent = 'Model tersedia: ' + models.join(', ');
      }
      loadBalance();
    } catch (e) {
      $('#settingsMsg').textContent = '❌ ' + e.message;
    }
    btn.disabled = false;
  }

  async function loadEnv() {
    try {
      const e = await api('/api/env');
      els.envBadge.innerHTML = `👤 ${esc(e.user)} @ ${esc(e.computer)}<br>` +
        (e.isAdmin ? '<span class="admin">✔ Administrator</span>' : '<span class="noadmin">● Bukan admin</span> <span title="Jalankan start-admin.bat untuk akses penuh">ⓘ</span>');
    } catch {}
  }

  // ---------------- Event ----------------
  function autoGrow() {
    els.input.style.height = 'auto';
    els.input.style.height = Math.min(els.input.scrollHeight, 220) + 'px';
  }
  els.input.addEventListener('input', autoGrow);
  els.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage(); }
  });
  els.input.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); addFiles(files); }
  });
  els.messages.addEventListener('dragover', (e) => e.preventDefault());
  els.messages.addEventListener('drop', (e) => { e.preventDefault(); addFiles([...e.dataTransfer.files]); });
  els.send.onclick = () => sendMessage();
  els.stop.onclick = () => state.chat && api(`/api/chats/${state.chat.id}/stop`, { method: 'POST' }).catch(() => {});
  els.attach.onclick = () => els.file.click();
  els.file.onchange = () => { addFiles([...els.file.files]); els.file.value = ''; };
  els.newChat.onclick = newChat;
  els.settingsBtn.onclick = openSettings;
  els.menuBtn.onclick = () => els.sidebar.classList.toggle('open');
  $('#saveSettingsBtn').onclick = saveSettings;
  $('#usageBtn').onclick = openUsage;
  $('#toolsModeBtn').onclick = cycleToolsMode;
  $('#usageBtn2').onclick = openUsage;
  $('#uSave').onclick = saveBudget;
  $('#uReset').onclick = resetUsage;
  $('#usageModal').addEventListener('click', (e) => {
    if (e.target.id === 'usageModal' || e.target.hasAttribute('data-close')) $('#usageModal').classList.add('hidden');
  });
  $('#loadModelsBtn').onclick = loadModels;
  els.modal.addEventListener('click', (e) => {
    if (e.target === els.modal || e.target.hasAttribute('data-close')) els.modal.classList.add('hidden');
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { els.modal.classList.add('hidden'); $('#usageModal').classList.add('hidden'); els.lightbox.classList.add('hidden'); }
  });
  
  // Tombol salin kode & lightbox gambar
  document.addEventListener('click', (e) => {
    const t = e.target;
    if (t.classList.contains('copy')) {
      const code = t.parentElement.querySelector('code')?.textContent || '';
      navigator.clipboard.writeText(code).then(() => { t.textContent = 'Tersalin'; setTimeout(() => (t.textContent = 'Salin'), 1200); });
    } else if (t.tagName === 'IMG' && t.closest('.tool-img, .user-images')) {
      $('img', els.lightbox).src = t.src;
      els.lightbox.classList.remove('hidden');
    } else if (t.closest('#lightbox')) {
      els.lightbox.classList.add('hidden');
    }
  });
  // Tidak perlu memperingatkan saat menutup: proses AI jalan di server lokal dan akan
  // tetap berlanjut; buka lagi chat-nya nanti untuk melihat hasilnya.

  // ---------------- Mulai ----------------
  (async () => {
    await Promise.all([loadSettings(), loadChats(), loadEnv(), loadUsage()]);
    const hashId = location.hash.slice(1);
    if (hashId && state.chats.some((c) => c.id === hashId)) await openChat(hashId);
    els.input.focus();
  })();
})();
