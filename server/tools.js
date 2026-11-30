// Daftar "tangan" AI: semua tools yang bisa dipanggil DeepSeek, dan cara menjalankannya di PC.
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { runPowerShell, IS_WIN } = require('./powershell');
const storage = require('./storage');

const COMPUTER_PS1 = path.join(__dirname, '..', 'scripts', 'computer.ps1');
const SCREEN_MAX_W = 1366;

// Skala screenshot terakhir: koordinat dari AI (piksel gambar) -> piksel layar asli
let lastScale = 1;

const fn = (name, description, properties, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});

const TOOL_DEFS = [
  fn(
    'run_powershell',
    'Jalankan perintah/script PowerShell 5.1 di PC Windows pengguna dan dapatkan output-nya. Dipakai untuk hampir semua hal: diagnosa, update aplikasi (winget), perbaikan sistem (sfc, DISM), jaringan, proses, service, registry, dll. Perintah harus non-interaktif.',
    {
      command: { type: 'string', description: 'Script PowerShell yang akan dijalankan.' },
      reason: { type: 'string', description: 'Penjelasan singkat (Bahasa Indonesia) untuk pengguna: apa yang dilakukan perintah ini dan kenapa.' },
      timeout_sec: { type: 'integer', description: 'Batas waktu dalam detik. Pakai nilai besar (mis. 1800) untuk winget upgrade, sfc, DISM.' },
    },
    ['command', 'reason']
  ),
  fn('system_info', 'Ringkasan info PC: OS, CPU, RAM, disk, GPU, uptime, status admin, baterai, jaringan. Panggil ini dulu saat diagnosa.', {}),
  fn(
    'list_dir',
    'Lihat isi folder (nama, tipe, ukuran, tanggal ubah).',
    { path: { type: 'string', description: 'Path folder. Boleh pakai ~ atau %USERPROFILE%.' } },
    ['path']
  ),
  fn(
    'read_file',
    'Baca isi file teks (log, config, script).',
    {
      path: { type: 'string' },
      start_line: { type: 'integer', description: 'Mulai dari baris ke berapa (1 = awal). Opsional.' },
      max_lines: { type: 'integer', description: 'Jumlah baris maksimal. Default 250. Baca per bagian untuk file besar.' },
    },
    ['path']
  ),
  fn(
    'search_in_files',
    'Cari TEKS di dalam isi file (seperti fitur Search di VS Code / grep), rekursif. Hasilnya: path, nomor baris, dan cuplikan baris. Sangat hemat token: pakai ini untuk menemukan bagian kode/teks yang relevan sebelum read_file. Folder node_modules, .git, venv, __pycache__, dist, build dilewati.',
    {
      root: { type: 'string', description: 'Folder (atau satu file) tempat mencari.' },
      query: { type: 'string', description: 'Teks yang dicari (tidak peka huruf besar/kecil), atau regex jika regex=true.' },
      regex: { type: 'boolean', description: 'Anggap query sebagai regular expression.' },
      file_pattern: { type: 'string', description: 'Filter nama file, mis. *.py atau *.js. Default semua file teks.' },
      max_results: { type: 'integer', description: 'Default 40, maks 200.' },
    },
    ['root', 'query']
  ),
  fn(
    'search_files',
    'Cari file/folder berdasarkan nama (mendukung wildcard * dan ?) di dalam sebuah folder, rekursif.',
    {
      root: { type: 'string', description: 'Folder awal pencarian.' },
      pattern: { type: 'string', description: 'Pola nama, mis. *.log atau *chrome*' },
      max_results: { type: 'integer', description: 'Default 100.' },
    },
    ['root', 'pattern']
  ),
  fn(
    'write_file',
    'Buat atau timpa file teks dengan isi baru (folder dibuat otomatis).',
    {
      path: { type: 'string' },
      content: { type: 'string' },
      reason: { type: 'string', description: 'Kenapa file ini ditulis.' },
    },
    ['path', 'content', 'reason']
  ),
  fn(
    'edit_file',
    'Edit sebagian isi file teks/kode (Python, JS, dll.) dengan cari-ganti persis. Pakai "old_text"+"new_text" untuk satu perubahan, atau "edits" untuk beberapa perubahan sekaligus di file yang sama. old_text harus disalin PERSIS dari file (tanpa nomor baris dari read_file) dan harus unik, kecuali replace_all=true.',
    {
      path: { type: 'string' },
      old_text: { type: 'string', description: 'Teks lama yang diganti (persis, termasuk spasi/indentasi).' },
      new_text: { type: 'string', description: 'Teks pengganti.' },
      replace_all: { type: 'boolean', description: 'Ganti semua kemunculan old_text (default false).' },
      edits: {
        type: 'array',
        description: 'Beberapa perubahan sekaligus, dijalankan berurutan.',
        items: {
          type: 'object',
          properties: {
            old_text: { type: 'string' },
            new_text: { type: 'string' },
            replace_all: { type: 'boolean' },
          },
          required: ['old_text', 'new_text'],
        },
      },
      reason: { type: 'string' },
    },
    ['path', 'reason']
  ),
  fn(
    'check_code',
    'Cek apakah file kode valid (cek sintaks): .py (python py_compile), .js/.mjs/.cjs (node --check), .json, .ps1 (parser PowerShell). Jalankan SETELAH mengedit kode.',
    { path: { type: 'string' } },
    ['path']
  ),
  fn(
    'delete_path',
    'Hapus file atau folder dengan memindahkannya ke Recycle Bin (masih bisa dikembalikan).',
    { path: { type: 'string' }, reason: { type: 'string' } },
    ['path', 'reason']
  ),
  fn(
    'download_file',
    'Download file dari internet (http/https) ke PC.',
    {
      url: { type: 'string' },
      path: { type: 'string', description: 'Lokasi simpan, termasuk nama file.' },
      reason: { type: 'string' },
    },
    ['url', 'path', 'reason']
  ),
  fn(
    'open',
    'Buka aplikasi, file, folder, atau URL (seperti double-click / Start-Process).',
    {
      target: { type: 'string', description: 'mis. notepad, C:\\folder\\file.pdf, https://..., ms-settings:windowsupdate' },
      args: { type: 'string', description: 'Argumen tambahan (opsional).' },
    },
    ['target']
  ),
  fn(
    'screenshot',
    'Ambil screenshot layar utama untuk MELIHAT apa yang ada di layar. Koordinat untuk tool mouse memakai piksel dari gambar screenshot ini. Titik lingkaran merah = posisi kursor.',
    {}
  ),
  fn(
    'mouse',
    'Kontrol mouse. Koordinat x,y memakai piksel dari screenshot terakhir. Setelah aksi, screenshot baru otomatis dikirim.',
    {
      action: { type: 'string', enum: ['move', 'click', 'double_click', 'right_click', 'middle_click', 'scroll', 'drag'] },
      x: { type: 'integer' },
      y: { type: 'integer' },
      x2: { type: 'integer', description: 'Tujuan untuk drag.' },
      y2: { type: 'integer', description: 'Tujuan untuk drag.' },
      amount: { type: 'integer', description: 'Untuk scroll: positif = ke atas, negatif = ke bawah (satuan "klik" roda mouse).' },
    },
    ['action']
  ),
  fn(
    'keyboard',
    'Ketik teks atau tekan kombinasi tombol di jendela yang sedang aktif. Setelah aksi, screenshot baru otomatis dikirim.',
    {
      action: { type: 'string', enum: ['type', 'keys'] },
      text: { type: 'string', description: 'Untuk action=type: teks yang diketik.' },
      keys: { type: 'string', description: 'Untuk action=keys: kombinasi seperti ctrl+c, alt+f4, win+r, enter, ctrl+shift+esc' },
    },
    ['action']
  ),
  fn('wait', 'Tunggu beberapa detik (mis. menunggu aplikasi terbuka).', { seconds: { type: 'number' } }, ['seconds']),
];

// ---------- Aturan izin ----------
const READ_ONLY_TOOLS = new Set(['system_info', 'list_dir', 'read_file', 'search_files', 'search_in_files', 'use_pc_tools', 'screenshot', 'wait', 'check_code']);

const DANGER_RE =
  /(\b(remove|set|new|stop|start|restart|install|uninstall|update|enable|disable|clear|move|copy|rename|add|invoke|register|unregister|suspend|resume|mount|dismount|initialize|repair|reset|import|export|expand|compress|out-file|tee-object|format-volume|format-disk)-|\biex\b|\bdel\b|\berase\b|\brd\b|\brm\b|\brmdir\b|\bmkdir\b|\bmd\b|shutdown|logoff|bcdedit|diskpart|bootrec|takeown|icacls|cacls|cipher|\breg\s+(add|delete|import|load|restore|copy)|\bnet\s+(user|stop|start|localgroup|share)|\bsc(\.exe)?\s+(stop|start|delete|config|create)|\bwinget\s+(install|uninstall|upgrade\s+\S|import|source)|\bchoco\b|\bscoop\b|\bmsiexec\b|\bsfc\b|\bdism\b|\bchkdsk\s+\S|ipconfig\s+\/(release|renew)|netsh\s+\S+\s+(set|add|delete|reset)|\bpowercfg\s+\/(change|setactive|delete|h)|>|\.(stop|start|kill|delete|remove|terminate|uninstall|setvalue|setinfo|create|invoke|put|write\w*|move\w*|copy\w*|change\w*|append\w*|replace)\s*\(|::|&\s*["'$({]|`)/i;

const SAFE_FIRST = [
  /^get-/, /^test-/, /^select-/, /^measure-/, /^format-(list|table|wide|custom)\b/, /^sort-/, /^where-/, /^group-/,
  /^convertto-/, /^convertfrom-/, /^out-string\b/, /^out-null\b/, /^write-output\b/, /^write-host\b/, /^echo\b/,
  /^whoami\b/, /^hostname\b/, /^systeminfo\b/, /^ipconfig\b/, /^tasklist\b/, /^driverquery\b/, /^nslookup\b/,
  /^ping\b/, /^tracert\b/, /^pathping\b/, /^netstat\b/, /^winget\s+(list|search|show|upgrade)\b/, /^dir\b/, /^ls\b/,
  /^cat\b/, /^type\b/, /^findstr\b/, /^foreach-object\b/, /^%\s*\{/, /^\?\s*\{/, /^"/, /^'/, /^\$[\w:.\[\]]+(\s*[-+*\/%]\s*[\w.$]+)*$/,
];

function isReadOnlyCommand(cmd) {
  if (!cmd || DANGER_RE.test(cmd)) return false;
  const segments = cmd.split(/\r?\n|;|\|\||&&|\|/);
  for (let seg of segments) {
    seg = seg.trim().toLowerCase();
    if (!seg || seg.startsWith('#') || seg === '{' || seg === '}' || seg === ')') continue;
    seg = seg.replace(/^\$[\w:]+\s*=\s*/, '').replace(/^\(+/, '').trim();
    if (!seg) continue;
    if (!SAFE_FIRST.some((re) => re.test(seg))) return false;
  }
  return true;
}

function needsApproval(name, args, mode) {
  if (mode === 'auto') return false;
  if (mode === 'ask') return !['wait', 'check_code'].includes(name);
  // smart: write_file / edit_file SELALU minta izin
  if (READ_ONLY_TOOLS.has(name)) return false;
  if (name === 'run_powershell') return !isReadOnlyCommand(String(args.command || ''));
  return true;
}

// ---------- Helper ----------
function expandPath(p) {
  if (!p || typeof p !== 'string') throw new Error('Path wajib diisi');
  let s = p.trim().replace(/^["']|["']$/g, '');
  s = s.replace(/%([^%]+)%/g, (_, v) => process.env[v] ?? process.env[v.toUpperCase()] ?? `%${v}%`);
  s = s.replace(/\$env:(\w+)/gi, (_, v) => process.env[v] ?? '');
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(1));
  return path.resolve(s);
}

function fmtSize(n) {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i ? n.toFixed(1) : n) + ' ' + u[i];
}

// Cadangkan file ke data/backups/<tanggal>/ supaya folder proyek tidak penuh file .bak
async function backupFile(file) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const dir = path.join(storage.DATA_DIR, 'backups', `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
  await fsp.mkdir(dir, { recursive: true });
  const flat = file.replace(/[:\\/]+/g, '_').replace(/^_+/, '').slice(-150);
  const dest = path.join(dir, `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3, "0")}_${flat}`);
  await fsp.copyFile(file, dest);
  return dest;
}

const CODE_EXT = new Set(['.py', '.js', '.mjs', '.cjs', '.json', '.ps1']);
const codeHint = (file) => (CODE_EXT.has(path.extname(file).toLowerCase()) ? '\nSaran: jalankan check_code untuk memastikan tidak ada error sintaks.' : '');

function wildcardToRegex(p) {
  const esc = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + esc + '$', 'i');
}

async function runComputer(args, signal) {
  if (!IS_WIN) throw new Error('Kontrol layar/mouse/keyboard hanya tersedia di Windows.');
  const r = await runPowerShell(null, { file: COMPUTER_PS1, env: { AGENT_ARGS: JSON.stringify(args) }, timeoutSec: 60, signal });
  const line = r.output.trim().split(/\r?\n/).filter(Boolean).pop() || '';
  let parsed;
  try { parsed = JSON.parse(line); } catch { throw new Error('Gagal: ' + r.output.trim().slice(0, 2000)); }
  return parsed;
}

async function takeScreenshot(signal) {
  const name = storage.newShotName('jpg');
  const out = storage.shotPath(name);
  const info = await runComputer({ action: 'screenshot', out, maxWidth: SCREEN_MAX_W }, signal);
  lastScale = info.scale || 1;
  const cx = Math.round(info.cursorX * lastScale);
  const cy = Math.round(info.cursorY * lastScale);
  return {
    text: `Screenshot ${info.imgW}x${info.imgH} piksel (layar asli ${info.screenW}x${info.screenH}). Kursor di (${cx}, ${cy}). Gunakan koordinat piksel gambar ini untuk tool mouse.`,
    image: name,
  };
}

const toReal = (v) => (v == null ? v : Math.round(Number(v) / lastScale));

// ---------- Eksekusi ----------
async function executeTool(name, args, ctx) {
  const { signal, onOutput, settings } = ctx;
  switch (name) {
    case 'run_powershell': {
      const timeout = Math.min(Number(args.timeout_sec) || settings.commandTimeoutSec, 7200);
      const r = await runPowerShell(String(args.command || ''), { timeoutSec: timeout, onOutput, signal });
      let text = r.output.trim() || '(tidak ada output)';
      if (r.timedOut) text += `\n\n[Dihentikan: melewati batas waktu ${timeout} detik]`;
      if (r.aborted) text += '\n\n[Dihentikan oleh pengguna]';
      return { text: `Exit code: ${r.code}\n${text}`, isError: r.code !== 0 };
    }

    case 'system_info': {
      if (!IS_WIN) {
        return { text: JSON.stringify({ platform: process.platform, release: os.release(), cpus: os.cpus().length, totalMemGB: (os.totalmem() / 1e9).toFixed(1), freeMemGB: (os.freemem() / 1e9).toFixed(1), home: os.homedir() }, null, 2) };
      }
      const script = `
$os = Get-CimInstance Win32_OperatingSystem
$cs = Get-CimInstance Win32_ComputerSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
[ordered]@{
  OS = "$($os.Caption) $($os.Version) build $($os.BuildNumber)"
  Komputer = "$($cs.Manufacturer) $($cs.Model)"
  User = "$env:USERNAME @ $env:COMPUTERNAME"
  Admin = $isAdmin
  CPU = "$($cpu.Name) ($($cpu.NumberOfCores) core / $($cpu.NumberOfLogicalProcessors) thread), load $($cpu.LoadPercentage)%"
  RAM = "{0:N1} GB terpakai dari {1:N1} GB" -f (($os.TotalVisibleMemorySize - $os.FreePhysicalMemory)/1MB), ($os.TotalVisibleMemorySize/1MB)
  Uptime = ((Get-Date) - $os.LastBootUpTime).ToString("d' hari 'h' jam 'm' menit'")
  Disk = @(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object { "{0} {1:N1} GB kosong dari {2:N1} GB ({3})" -f $_.DeviceID, ($_.FreeSpace/1GB), ($_.Size/1GB), $_.FileSystem })
  GPU = @(Get-CimInstance Win32_VideoController | ForEach-Object { "$($_.Name) driver $($_.DriverVersion)" })
  Baterai = @(Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | ForEach-Object { "$($_.EstimatedChargeRemaining)%" })
  Jaringan = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object Status -eq 'Up' | ForEach-Object { "$($_.Name) ($($_.InterfaceDescription)) $($_.LinkSpeed)" })
  BootCamp = [bool](Get-Service -Name 'Bootcamp*','KeyAgent' -ErrorAction SilentlyContinue)
} | ConvertTo-Json -Depth 3`;
      const r = await runPowerShell(script, { timeoutSec: 60, signal });
      return { text: r.output.trim(), isError: r.code !== 0 };
    }

    case 'list_dir': {
      const dir = expandPath(args.path);
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      const rows = [];
      for (const e of entries.slice(0, 500)) {
        let st = null;
        try { st = await fsp.stat(path.join(dir, e.name)); } catch {}
        const isDir = e.isDirectory();
        rows.push(`${isDir ? '[DIR] ' : '      '}${e.name}${isDir ? '' : '  ' + fmtSize(st?.size)}${st ? '  ' + st.mtime.toISOString().slice(0, 16).replace('T', ' ') : ''}`);
      }
      const more = entries.length > 500 ? `\n... dan ${entries.length - 500} item lain` : '';
      return { text: `${dir} (${entries.length} item)\n` + rows.join('\n') + more };
    }

    case 'read_file': {
      const file = expandPath(args.path);
      const st = await fsp.stat(file);
      if (st.size > 50 * 1024 * 1024) throw new Error(`File terlalu besar (${fmtSize(st.size)}). Pakai run_powershell Get-Content -Tail.`);
      let content = await fsp.readFile(file);
      let s = content[0] === 0xff && content[1] === 0xfe ? content.toString('utf16le') : content.toString('utf8');
      const lines = s.split(/\r?\n/);
      const start = Math.max(1, Number(args.start_line) || 1);
      const max = Math.min(Number(args.max_lines) || 250, 3000);
      const slice = lines.slice(start - 1, start - 1 + max);
      const body = slice.map((l, i) => `${start + i}: ${l}`).join('\n');
      const info = `${file} — ${lines.length} baris, ${fmtSize(st.size)}. Menampilkan baris ${start}-${start + slice.length - 1}.`;
      return { text: info + '\n' + body.slice(0, 60000) };
    }

    case 'search_in_files': {
      const root = expandPath(args.root);
      const max = Math.min(Number(args.max_results) || 40, 200);
      let re;
      try {
        re = args.regex ? new RegExp(String(args.query), 'i') : new RegExp(String(args.query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      } catch (e) { throw new Error('Regex tidak valid: ' + e.message); }
      const nameRe = args.file_pattern ? wildcardToRegex(String(args.file_pattern)) : null;
      const SKIP_DIRS = new Set(['node_modules', '.git', 'venv', '.venv', 'env', '__pycache__', 'dist', 'build', '.next', '.cache', 'site-packages', '.idea', '.vscode', 'target', 'bin', 'obj']);
      const BIN_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|pdf|zip|rar|7z|gz|tar|exe|dll|so|bin|iso|mp[34]|wav|avi|mkv|mov|woff2?|ttf|otf|class|jar|pyc|db|sqlite|lock)$/i;
      const results = [];
      let filesScanned = 0;
      const scanFile = async (file) => {
        if (BIN_EXT.test(file)) return;
        if (nameRe && !nameRe.test(path.basename(file))) return;
        let st; try { st = await fsp.stat(file); } catch { return; }
        if (st.size > 2 * 1024 * 1024) return;
        let text; try { text = await fsp.readFile(file, 'utf8'); } catch { return; }
        if (text.includes('\u0000')) return; // file biner
        filesScanned++;
        const lines = text.split(/\r?\n/);
        for (let n = 0; n < lines.length && results.length < max; n++) {
          if (re.test(lines[n])) results.push(`${file}:${n + 1}: ${lines[n].trim().slice(0, 200)}`);
        }
      };
      const rootStat = await fsp.stat(root);
      if (rootStat.isFile()) await scanFile(root);
      else {
        const queue = [root];
        while (queue.length && results.length < max && filesScanned < 20000) {
          if (signal?.aborted) break;
          const dir = queue.shift();
          let entries; try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
          for (const e of entries) {
            if (results.length >= max) break;
            const full = path.join(dir, e.name);
            if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.isSymbolicLink()) queue.push(full); }
            else if (e.isFile()) await scanFile(full);
          }
        }
      }
      const head = `${results.length} hasil untuk "${args.query}" (${filesScanned} file diperiksa)${results.length >= max ? ', dibatasi ' + max : ''}:`;
      return { text: results.length ? head + '\n' + results.join('\n') : `Tidak ditemukan "${args.query}" (${filesScanned} file diperiksa).` };
    }

    case 'search_files': {
      const root = expandPath(args.root);
      const re = wildcardToRegex(String(args.pattern || '*'));
      const max = Math.min(Number(args.max_results) || 100, 1000);
      const results = [];
      const queue = [root];
      let visited = 0;
      while (queue.length && results.length < max && visited < 200000) {
        if (signal?.aborted) break;
        const dir = queue.shift();
        let entries;
        try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
          visited++;
          const full = path.join(dir, e.name);
          if (re.test(e.name)) results.push((e.isDirectory() ? '[DIR] ' : '') + full);
          if (results.length >= max) break;
          if (e.isDirectory() && !e.isSymbolicLink()) queue.push(full);
        }
      }
      return { text: results.length ? results.join('\n') : 'Tidak ditemukan.' };
    }

    case 'write_file': {
      const file = expandPath(args.path);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      let backup = '';
      let content = String(args.content ?? '');
      if (fs.existsSync(file)) {
        backup = ` (file lama dicadangkan ke ${await backupFile(file)})`;
        // pertahankan gaya akhir baris (CRLF) file lama
        const old = await fsp.readFile(file, 'utf8');
        if (old.includes('\r\n') && !content.includes('\r\n')) content = content.replace(/\n/g, '\r\n');
      }
      await fsp.writeFile(file, content, 'utf8');
      return { text: `Berhasil menulis ${file}${backup}` + codeHint(file) };
    }

    case 'edit_file': {
      const file = expandPath(args.path);
      const raw = await fsp.readFile(file, 'utf8');
      const bom = raw.startsWith('﻿') ? '﻿' : '';
      const crlf = raw.includes('\r\n');
      let s = bom ? raw.slice(1) : raw;
      if (crlf) s = s.replace(/\r\n/g, '\n');
      const edits = Array.isArray(args.edits) && args.edits.length
        ? args.edits
        : [{ old_text: args.old_text, new_text: args.new_text, replace_all: args.replace_all }];
      let changed = 0;
      edits.forEach((e, i) => {
        const tag = edits.length > 1 ? `Edit #${i + 1}: ` : '';
        const oldT = String(e.old_text ?? '').replace(/\r\n/g, '\n');
        const newT = String(e.new_text ?? '').replace(/\r\n/g, '\n');
        if (!oldT) throw new Error(tag + 'old_text kosong');
        const count = s.split(oldT).length - 1;
        if (count === 0) throw new Error(tag + 'old_text tidak ditemukan di file. Baca file dulu (read_file) dan salin teksnya persis, tanpa nomor baris.');
        if (count > 1 && !e.replace_all) throw new Error(`${tag}old_text ditemukan ${count} kali. Tambahkan teks di sekitarnya supaya unik, atau pakai replace_all.`);
        s = e.replace_all ? s.split(oldT).join(newT) : s.replace(oldT, () => newT);
        changed += e.replace_all ? count : 1;
      });
      const bak = await backupFile(file);
      if (crlf) s = s.replace(/\n/g, '\r\n');
      await fsp.writeFile(file, bom + s, 'utf8');
      return { text: `Berhasil mengedit ${file} (${changed} perubahan). Cadangan: ${bak}` + codeHint(file) };
    }

    case 'check_code': {
      const file = expandPath(args.path);
      if (!fs.existsSync(file)) throw new Error('File tidak ada: ' + file);
      const ext = path.extname(file).toLowerCase();
      if (ext === '.json') {
        try { JSON.parse((await fsp.readFile(file, 'utf8')).replace(/^﻿/, '')); return { text: '✅ JSON valid.' }; }
        catch (e) { return { text: '❌ JSON tidak valid: ' + e.message, isError: true }; }
      }
      let script;
      if (['.js', '.mjs', '.cjs'].includes(ext)) script = IS_WIN ? 'node --check $env:AGENT_FILE 2>&1' : 'node --check "$AGENT_FILE" 2>&1';
      else if (ext === '.py') script = IS_WIN
        ? '$py = if (Get-Command py -ErrorAction SilentlyContinue) { "py" } else { "python" }; & $py -m py_compile $env:AGENT_FILE 2>&1'
        : 'python3 -m py_compile "$AGENT_FILE" 2>&1';
      else if (ext === '.ps1' && IS_WIN) script = '$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($env:AGENT_FILE, [ref]$null, [ref]$e); if ($e) { $e | ForEach-Object { "Baris $($_.Extent.StartLineNumber): $($_.Message)" }; exit 1 }';
      else return { text: `Belum ada pemeriksa sintaks untuk file ${ext}. Coba jalankan program/test-nya lewat run_powershell.` };
      const r = await runPowerShell(script, { env: { AGENT_FILE: file }, timeoutSec: 120, signal });
      return r.code === 0
        ? { text: '✅ Sintaks valid: ' + file }
        : { text: '❌ Ada error:\n' + r.output.trim(), isError: true };
    }

    case 'delete_path': {
      const p = expandPath(args.path);
      if (!fs.existsSync(p)) throw new Error('Path tidak ada: ' + p);
      if (!IS_WIN) {
        await fsp.rm(p, { recursive: true, force: true });
        return { text: 'Dihapus: ' + p };
      }
      const script = `
Add-Type -AssemblyName Microsoft.VisualBasic
$p = $env:AGENT_PATH
if (Test-Path -LiteralPath $p -PathType Container) {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin')
} else {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin')
}
"OK"`;
      const r = await runPowerShell(script, { env: { AGENT_PATH: p }, timeoutSec: 600, signal });
      if (r.code !== 0) throw new Error(r.output.trim());
      return { text: `Dipindahkan ke Recycle Bin: ${p}` };
    }

    case 'download_file': {
      const url = String(args.url || '');
      if (!/^https?:\/\//i.test(url)) throw new Error('URL harus http/https');
      const file = expandPath(args.path);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      const res = await fetch(url, { signal, redirect: 'follow' });
      if (!res.ok) throw new Error(`Download gagal: HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      await fsp.writeFile(file, buf);
      return { text: `Tersimpan ${file} (${fmtSize(buf.length)})` };
    }

    case 'open': {
      if (!IS_WIN) throw new Error('open hanya untuk Windows');
      const script = `
if ($env:AGENT_ARGS2) { Start-Process -FilePath $env:AGENT_TARGET -ArgumentList $env:AGENT_ARGS2 } else { Start-Process -FilePath $env:AGENT_TARGET }
"OK"`;
      const r = await runPowerShell(script, { env: { AGENT_TARGET: String(args.target || ''), AGENT_ARGS2: String(args.args || '') }, timeoutSec: 60, signal });
      if (r.code !== 0) throw new Error(r.output.trim());
      return { text: `Dibuka: ${args.target}` };
    }

    case 'screenshot':
      return await takeScreenshot(signal);

    case 'mouse': {
      const a = { action: args.action, x: toReal(args.x), y: toReal(args.y), x2: toReal(args.x2), y2: toReal(args.y2), amount: Number(args.amount) || 0 };
      if (a.action !== 'scroll' && (a.x == null || a.y == null)) throw new Error('x dan y wajib diisi');
      if (a.action === 'drag' && (a.x2 == null || a.y2 == null)) throw new Error('x2 dan y2 wajib untuk drag');
      await runComputer(a, signal);
      await sleep(700);
      const shot = await takeScreenshot(signal);
      return { text: `Mouse ${args.action} selesai. ` + shot.text, image: shot.image };
    }

    case 'keyboard': {
      if (args.action === 'type') await runComputer({ action: 'type', text: String(args.text ?? '') }, signal);
      else if (args.action === 'keys') await runComputer({ action: 'keys', keys: String(args.keys ?? '') }, signal);
      else throw new Error('action harus type atau keys');
      await sleep(700);
      const shot = await takeScreenshot(signal);
      return { text: `Keyboard ${args.action} selesai. ` + shot.text, image: shot.image };
    }

    case 'wait': {
      const s = Math.min(Math.max(Number(args.seconds) || 1, 0.1), 120);
      await sleep(s * 1000, signal);
      return { text: `Sudah menunggu ${s} detik.` };
    }

    default:
      throw new Error('Tool tidak dikenal: ' + name);
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

// Tool mini untuk mode hemat: AI memanggil ini kalau butuh akses PC, lalu semua tools diaktifkan
const USE_PC_TOOL = fn('use_pc_tools', 'Aktifkan alat-alat PC (PowerShell, file, layar, mouse, keyboard). Panggil HANYA kalau permintaan pengguna butuh akses ke PC-nya.', {
  reason: { type: 'string', description: 'Kenapa perlu akses PC.' },
});

module.exports = { TOOL_DEFS, USE_PC_TOOL, executeTool, needsApproval, isReadOnlyCommand, expandPath };
