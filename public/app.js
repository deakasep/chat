// UI Asisten PC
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

    for (const m of msgs) {
      if (m.role === 'user') {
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
    wrap.append(h('div', 'avatar', '🖥️ <span>Asisten PC</span>'));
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
    let res;
    try {
      res = await fetch(`/api/chats/${chatId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, images }),
      });
    } catch (e) {
      showError('Tidak bisa terhubung ke server lokal: ' + e.message);
      setRunning(false);
      return;
    }
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      showError(j.error || 'HTTP ' + res.status);
      setRunning(false);
      return;
    }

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
            if (line.startsWith('data: ')) {
              try { handleEvent(JSON.parse(line.slice(6))); } catch (e) { console.error(e); }
            }
          }
        }
      }
    } catch (e) {
      showError('Koneksi terputus: ' + e.message);
    }
    finishSegment();
    setRunning(false);
    loadChats();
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
      case 'user':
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
      case 'done':
        finishSegment();
        if (ev.aborted) showError('⏹ Dihentikan.', true);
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
      document.title = '⚠️ Butuh izin · Asisten PC';
      try { new Audio('data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=').play(); } catch {}
    }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) document.title = 'Asisten PC · DeepSeek'; });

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

  // ---------------- Pengaturan ----------------
  async function loadSettings() {
    state.settings = await api('/api/settings');
    const s = state.settings;
    const modes = { ask: '✋ Tanya semua', smart: '🛡️ Mode pintar', auto: '⚠️ Full otomatis' };
    els.modeBadge.textContent = modes[s.approvalMode] + ' · ' + s.model;
    els.modeBadge.classList.toggle('auto', s.approvalMode === 'auto');
    if (!s.hasApiKey) {
      els.banner.innerHTML = '🔑 API key DeepSeek belum diisi. <button id="bannerBtn">Isi sekarang</button>';
      els.banner.classList.remove('hidden');
      $('#bannerBtn').onclick = openSettings;
    } else els.banner.classList.add('hidden');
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
      // simpan key dulu kalau baru diketik
      const k = $('#sApiKey').value;
      if (k && !k.includes('•')) state.settings = await api('/api/settings', { method: 'POST', body: { apiKey: k } });
      const { models } = await api('/api/models');
      $('#modelList').innerHTML = models.map((m) => `<option value="${esc(m)}">`).join('');
      $('#settingsMsg').textContent = 'Model tersedia: ' + models.join(', ');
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
  $('#loadModelsBtn').onclick = loadModels;
  els.modal.addEventListener('click', (e) => {
    if (e.target === els.modal || e.target.hasAttribute('data-close')) els.modal.classList.add('hidden');
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { els.modal.classList.add('hidden'); els.lightbox.classList.add('hidden'); }
  });
  for (const b of document.querySelectorAll('.sugg')) b.onclick = () => sendMessage(b.textContent);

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
  window.addEventListener('beforeunload', (e) => { if (state.running) { e.preventDefault(); e.returnValue = ''; } });

  // ---------------- Mulai ----------------
  (async () => {
    await Promise.all([loadSettings(), loadChats(), loadEnv()]);
    const hashId = location.hash.slice(1);
    if (hashId && state.chats.some((c) => c.id === hashId)) await openChat(hashId);
    els.input.focus();
  })();
})();
