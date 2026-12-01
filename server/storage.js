// Penyimpanan lokal: settings (API key) + riwayat chat + screenshot.
// Semua disimpan di folder data/ (sudah di .gitignore, tidak ikut ke GitHub).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.CHAT_DATA_DIR || path.join(__dirname, '..', 'data');
const CHATS_DIR = path.join(DATA_DIR, 'chats');
const SHOTS_DIR = path.join(DATA_DIR, 'shots');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

fs.mkdirSync(CHATS_DIR, { recursive: true });
fs.mkdirSync(SHOTS_DIR, { recursive: true });

const DEFAULT_SETTINGS = {
  apiKey: '',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  thinking: true,
  reasoningEffort: 'high',
  // ask  = semua aksi minta izin
  // smart = aksi baca (lihat info/file/layar) otomatis, aksi yang mengubah PC minta izin
  // auto = semua otomatis (berbahaya)
  approvalMode: 'smart',
  maxSteps: 50,
  commandTimeoutSec: 900,
  keepImages: 3,
  // Kuota token yang kamu tetapkan sendiri (0 = tanpa batas)
  tokenBudget: 0,
  stopWhenBudgetExceeded: true,
  // ---- Hemat token ----
  toolsMode: 'auto', // auto = tools PC hanya dikirim bila perlu, chat = tanpa tools, pc = selalu kirim tools
  contextSaver: true, // pangkas riwayat & hasil tools lama
  summaryThreshold: 16000, // ringkas otomatis bila riwayat lama > N token (0 = mati)
  autoRetry: 2, // coba ulang otomatis saat server/koneksi gangguan
  // Saat internet/server putus, berapa menit AI menunggu pulih (sambil jeda, tanpa token)
  // sebelum menyerah. Proses tetap hidup di server; lanjut otomatis begitu koneksi kembali.
  offlineWaitMinutes: 15,
};

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function getSettings() {
  return { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, {}) };
}

function saveSettings(patch) {
  const cur = getSettings();
  const next = { ...cur };
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (!(k in patch)) continue;
    if (k === 'apiKey') {
      // Jangan timpa key dengan versi tersamar / kosong
      if (typeof patch.apiKey === 'string' && patch.apiKey.trim() && !patch.apiKey.includes('•')) {
        next.apiKey = patch.apiKey.trim();
      }
      continue;
    }
    next[k] = patch[k];
  }
  next.maxSteps = clampInt(next.maxSteps, 1, 500, DEFAULT_SETTINGS.maxSteps);
  next.commandTimeoutSec = clampInt(next.commandTimeoutSec, 10, 7200, DEFAULT_SETTINGS.commandTimeoutSec);
  next.keepImages = clampInt(next.keepImages, 0, 20, DEFAULT_SETTINGS.keepImages);
  next.tokenBudget = clampInt(next.tokenBudget, 0, 1e13, 0);
  next.stopWhenBudgetExceeded = !!next.stopWhenBudgetExceeded;
  if (!['auto', 'chat', 'pc'].includes(next.toolsMode)) next.toolsMode = 'auto';
  next.contextSaver = !!next.contextSaver;
  next.summaryThreshold = clampInt(next.summaryThreshold, 0, 1e6, 16000);
  next.autoRetry = clampInt(next.autoRetry, 0, 5, 2);
  next.offlineWaitMinutes = clampInt(next.offlineWaitMinutes, 0, 120, 15);
  if (!['ask', 'smart', 'auto'].includes(next.approvalMode)) next.approvalMode = 'smart';
  next.thinking = !!next.thinking;
  next.baseUrl = String(next.baseUrl || DEFAULT_SETTINGS.baseUrl).trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  if (!/^https?:\/\//i.test(next.baseUrl)) next.baseUrl = 'https://' + next.baseUrl;
  writeJson(SETTINGS_FILE, next);
  return next;
}

function clampInt(v, min, max, def) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function publicSettings() {
  const s = getSettings();
  const key = s.apiKey;
  return {
    ...s,
    apiKey: key ? key.slice(0, 5) + '••••••••' + key.slice(-4) : '',
    hasApiKey: !!key,
  };
}

// ---------- Chat ----------
function newId() {
  return Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
}

function validId(id) {
  return typeof id === 'string' && /^[a-z0-9-]{5,40}$/.test(id);
}

function chatFile(id) {
  if (!validId(id)) throw new Error('ID chat tidak valid');
  return path.join(CHATS_DIR, id + '.json');
}

function createChat() {
  const chat = {
    id: newId(),
    title: 'Chat baru',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
  };
  saveChat(chat);
  return chat;
}

function getChat(id) {
  return readJson(chatFile(id), null);
}

function saveChat(chat) {
  chat.updatedAt = Date.now();
  writeJson(chatFile(chat.id), chat);
}

function deleteChat(id) {
  const chat = getChat(id);
  if (chat) {
    for (const m of chat.messages) {
      for (const img of [...(m.images || []), ...(m.image ? [m.image] : [])]) {
        try { fs.unlinkSync(shotPath(img)); } catch {}
      }
    }
  }
  try { fs.unlinkSync(chatFile(id)); } catch {}
}

function listChats() {
  return fs
    .readdirSync(CHATS_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const c = readJson(path.join(CHATS_DIR, f), null);
      return c && { id: c.id, title: c.title, updatedAt: c.updatedAt };
    })
    .filter(Boolean)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

// ---------- Gambar ----------
function shotPath(name) {
  if (!/^[a-z0-9-]+\.(jpg|png|webp|gif)$/.test(name)) throw new Error('Nama gambar tidak valid');
  return path.join(SHOTS_DIR, name);
}

function newShotName(ext = 'jpg') {
  return newId() + '.' + ext;
}

function saveDataUrlImage(dataUrl) {
  const m = /^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/.exec(dataUrl || '');
  if (!m) throw new Error('Format gambar tidak didukung');
  const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 15 * 1024 * 1024) throw new Error('Gambar terlalu besar (maks 15 MB)');
  const name = newShotName(ext);
  fs.writeFileSync(shotPath(name), buf);
  return name;
}

function imageToDataUrl(name) {
  const p = shotPath(name);
  const ext = path.extname(name).slice(1);
  const mime = ext === 'jpg' ? 'image/jpeg' : 'image/' + ext;
  return `data:${mime};base64,` + fs.readFileSync(p).toString('base64');
}

// ---------- Pemakaian token ----------
const USAGE_FILE = path.join(DATA_DIR, 'usage.json');

function emptyUsage() {
  return { total: 0, prompt: 0, completion: 0, cacheHit: 0, reasoning: 0, requests: 0, since: Date.now(), days: {} };
}

function getUsage() {
  return { ...emptyUsage(), ...readJson(USAGE_FILE, {}) };
}

// Ubah format usage dari DeepSeek menjadi format sederhana
function normalizeUsage(u) {
  if (!u) return null;
  const prompt = u.prompt_tokens || 0;
  const completion = u.completion_tokens || 0;
  return {
    prompt,
    completion,
    total: u.total_tokens || prompt + completion,
    cacheHit: u.prompt_cache_hit_tokens || u.prompt_tokens_details?.cached_tokens || 0,
    reasoning: u.completion_tokens_details?.reasoning_tokens || 0,
  };
}

function localDay(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function addUsage(u) {
  const g = getUsage();
  const day = localDay();
  const dd = g.days[day] || { total: 0, prompt: 0, completion: 0, requests: 0 };
  for (const k of ['total', 'prompt', 'completion', 'cacheHit', 'reasoning']) g[k] += u[k] || 0;
  g.requests++;
  dd.total += u.total; dd.prompt += u.prompt; dd.completion += u.completion; dd.requests++;
  g.days[day] = dd;
  // simpan 120 hari terakhir saja
  const keys = Object.keys(g.days).sort();
  while (keys.length > 120) delete g.days[keys.shift()];
  writeJson(USAGE_FILE, g);
  return g;
}

function resetUsage() {
  const g = emptyUsage();
  writeJson(USAGE_FILE, g);
  return g;
}

module.exports = {
  getUsage,
  addUsage,
  resetUsage,
  normalizeUsage,
  localDay,
  DATA_DIR,
  SHOTS_DIR,
  getSettings,
  saveSettings,
  publicSettings,
  createChat,
  getChat,
  saveChat,
  deleteChat,
  listChats,
  shotPath,
  newShotName,
  saveDataUrlImage,
  imageToDataUrl,
  validId,
};
