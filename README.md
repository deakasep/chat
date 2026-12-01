# 🖥️ Asisten PC: Chatbot DeepSeek yang Bisa Mengontrol PC

Chatbot AI yang jalan di **localhost PC kamu sendiri**. Otaknya **DeepSeek API**, tangannya **tools** yang bisa:

- ⚡ Menjalankan **PowerShell** (update aplikasi, `sfc`, `DISM`, cek jaringan, proses, service, dll.)
- 📁 Melihat, mencari, membaca, menulis, dan mengedit **file**
- 🗑️ Menghapus file ke **Recycle Bin** (masih bisa dikembalikan)
- ⬇️ Download file, 🚀 membuka aplikasi/URL
- 📸 **Melihat layar** (screenshot) serta mengontrol **🖱️ mouse dan ⌨️ keyboard** (computer use)
- 🖥️ Membuat laporan kesehatan PC

Setiap aksi yang **mengubah** PC akan muncul sebagai kartu dengan tombol **✅ Jalankan / ❌ Tolak**.

**Tanpa `npm install`.** Tidak ada library tambahan, cukup Node.js.

---

## 📦 1. Persiapan (sekali saja)

### a. Install Node.js
Download versi **LTS** di https://nodejs.org lalu install (Next terus).
Atau buka PowerShell dan ketik:
```powershell
winget install OpenJS.NodeJS.LTS
```

### b. Ambil API key DeepSeek
1. Buka https://platform.deepseek.com dan login.
2. Isi saldo di menu **Top up** (pemakaian dihitung per token, murah).
3. Buka **API Keys**, klik **Create new API key**, lalu salin key-nya (`sk-...`).

### c. Download project ini
Di halaman GitHub repo ini: klik **Code**, pilih **Download ZIP**, lalu ekstrak, misalnya ke `C:\AsistenPC`.
(Atau kalau punya Git: `git clone https://github.com/deakasep/chat.git`)

---

## ▶️ 2. Menjalankan

| File | Kapan dipakai |
|---|---|
| `start.bat` | Pemakaian biasa. Double-click. |
| `start-admin.bat` | **Akses penuh** (perlu untuk `sfc`, `DISM`, install program, service, driver). Double-click lalu klik **Yes**. |

Jendela hitam (server) akan terbuka dan browser otomatis membuka **http://localhost:3939**.
Jangan tutup jendela hitam itu selama memakai chatbot. Menutupnya berarti mematikan server.

> 💡 Bisa dibuat shortcut di Desktop: klik kanan `start-admin.bat`, pilih **Send to**, lalu **Desktop (create shortcut)**.

---

## ⚙️ 3. Isi pengaturan (pertama kali)

Klik **⚙️ Pengaturan** di kiri bawah:

1. **API Key DeepSeek**: tempel key `sk-...`.
2. **Model**: klik **Muat daftar** untuk melihat model yang tersedia, lalu pilih.
   - `deepseek-flash`: cepat, murah, bisa melihat gambar/screenshot (**disarankan**)
   - `deepseek-v4-pro`: lebih pintar untuk masalah rumit
3. **Mode berpikir**: nyalakan supaya AI lebih teliti.
4. **Mode izin aksi**:
   - ✋ **Tanya semua**: setiap aksi harus disetujui
   - 🛡️ **Pintar (disarankan)**: aksi yang cuma melihat (cek info, baca file, screenshot) jalan otomatis; aksi yang mengubah PC minta izin
   - ⚠️ **Full otomatis**: AI langsung eksekusi tanpa bertanya. Cepat tapi berisiko.
5. Klik **Simpan**.

---

## 💬 4. Cara pakai

Ketik perintah biasa dalam Bahasa Indonesia. Contoh:

- "Cek kesehatan PC-ku dan kasih laporan lengkap"
- "Update semua aplikasi"
- "PC-ku lemot, cari penyebabnya dan perbaiki"
- "Bersihkan file temp dan sampah"
- "Internet sering putus, tolong diagnosa"
- "Scan dan perbaiki file sistem Windows" *(butuh start-admin.bat)*
- "Buka Notepad lalu ketik catatan belanja"
- "Lihat layarku, ada error apa?"
- "Cari file .pdf terbesar di folder Downloads"

Yang akan terjadi:
1. AI berpikir (klik **💭 Proses berpikir** untuk melihat isinya).
2. AI memanggil tools. Setiap aksi muncul sebagai kartu (⚡ PowerShell, 📁 Lihat folder, dst.). Klik kartunya untuk melihat perintah dan output.
3. Kalau kartu berwarna **kuning (Menunggu izin)**, baca perintahnya lalu klik:
   - **✅ Jalankan** kalau setuju
   - **❌ Tolak** kalau tidak. Bisa juga tulis alasan di kolom sebelah, misalnya "jangan hapus folder itu", dan AI akan menyesuaikan.
4. Tombol **■** (stop) menghentikan AI kapan saja, termasuk perintah yang sedang berjalan.

**Mengedit kode (Python, JS, dll.):**
- Contoh perintah: *"Di file C:\Proyek\app.py, tambahkan validasi input di fungsi login"* atau *"Perbaiki error di bot.js"*.
- AI membaca file dulu, lalu mengusulkan perubahan. Kartu izin menampilkan **diff**: 🟥 baris dihapus, 🟩 baris ditambah.
- Perubahan **baru disimpan setelah kamu klik ✅ Jalankan**. Edit file selalu minta izin di mode Tanya semua dan mode Pintar.
- Setelah edit, AI mengecek sintaks otomatis (🧪 Cek kode) untuk `.py`, `.js`, `.json`, dan `.ps1`.
- File lama selalu dicadangkan di `data/backups/`. Kalau hasilnya tidak sesuai, minta AI: *"kembalikan file app.py dari backup terakhir"*.

**💰 Pemakaian token:**
- Di kanan atas selalu terlihat jumlah token yang **terpakai / kuota · sisa**.
- Di bawah setiap jawaban ada rincian: 📊 total token, token masuk (dan cache), token keluar (dan berpikir).
- Klik badge 💰 atau menu **💰 Pemakaian token** untuk melihat detail: pemakaian hari ini, chat ini, rata-rata per pesan, grafik 7 hari, dan saldo asli DeepSeek.
- Isi **Kuota token kamu**, misalnya `100jt`. Muncul peringatan kuning saat sisa ≤ 20%, dan AI berhenti otomatis saat kuota habis (bisa dimatikan).
- Setelah top up atau mulai periode baru, klik **Reset penghitung**.
- Catatan: DeepSeek menagih dalam bentuk saldo uang. Kuota token ini batas yang kamu tentukan sendiri untuk berjaga-jaga. Token masuk dihitung ulang setiap langkah (riwayat chat ikut terkirim), jadi chat yang panjang makin boros. Mulai **Chat baru** untuk topik baru supaya lebih hemat.

**💡 Hemat token (otomatis):**
- **Tombol ✨ Auto / 💬 Chat / 🖥️ PC** di sebelah kolom ketik:
  - ✨ **Auto** (disarankan): untuk ngobrol biasa, alat PC tidak ikut dikirim (hemat ~2.500 token per pesan). Kalau pesanmu butuh PC, alatnya otomatis aktif.
  - 💬 **Chat**: AI tidak bisa menyentuh PC, paling hemat.
  - 🖥️ **PC**: alat PC selalu aktif.
- **Riwayat dipangkas**: isi file dan output perintah yang sudah lama tidak dikirim ulang utuh, hanya ringkasannya.
- **Ringkasan otomatis**: chat yang sangat panjang dirangkum sekali, jadi pesan berikutnya tetap hemat.
- **Cari isi file (🔎)**: AI mencari kata kunci di dalam file proyek dulu, lalu hanya membaca bagian yang relevan.
- **Server putus = token aman**: sebelum mengirim ulang, aplikasi mengecek server dulu (gratis, tanpa token). Jawaban yang sudah setengah masuk disimpan, tidak diulang dari awal.
- Semua bisa diatur di ⚙️ Pengaturan → 💡 Hemat token.

**🔌 Tahan koneksi putus (seperti Claude app):**
- **Proses jalan di server, bukan di browser.** Tampilan chat terhubung ke server lokal lewat localhost (tidak butuh internet). Yang butuh internet cuma server saat menelepon DeepSeek.
- **Boleh tutup/refresh tab, proses tetap jalan.** Begitu kamu buka lagi chat-nya, aplikasi **menyambung ke proses yang sedang berjalan** dan menampilkan lanjutannya langsung, lengkap dengan riwayatnya. Ini juga memperbaiki kejadian "AI masih bekerja" yang menggantung.
- **Internet putus → AI menjeda, bukan menyerah.** Saat koneksi hilang, AI menunggu sambil mengecek berkala (tanpa memakai token). Begitu internet kembali, pekerjaan **dilanjutkan otomatis**, kamu tidak perlu mengetik "lanjut". Lama tunggu diatur di Pengaturan (default 15 menit; 0 = langsung berhenti).
- **Tombol ■ (hentikan) berlaku lintas-tab**, karena yang dihentikan adalah proses di server.
- Catatan: selama internet benar-benar mati, AI memang berhenti "berpikir" sebentar (otaknya, DeepSeek, ada di internet), lalu lanjut saat koneksi kembali. Yang dijamin: tidak ada yang hilang dan tidak ada token terbuang untuk mengulang.
- Tes otomatis: `npm test`.

**Fitur lain:**
- 📎 Lampirkan gambar, paste (Ctrl+V) screenshot, atau drag & drop gambar ke chat.
- Riwayat chat tersimpan di sidebar kiri.
- Saldo DeepSeek terlihat di Pengaturan.

---

## 🛡️ 5. Keamanan (penting!)

- Server **hanya bisa diakses dari PC ini** (`127.0.0.1`). HP atau laptop lain di WiFi yang sama tidak bisa mengakses.
- Website lain juga diblokir dari mengakses server ini.
- **API key, riwayat chat, dan screenshot** disimpan di folder `data/` di PC kamu. Folder itu **tidak ikut ke GitHub** (sudah ada di `.gitignore`). **Jangan pernah meng-upload folder `data/`**, karena repo ini public.
- File yang ditulis atau diedit AI otomatis dicadangkan di folder `data/backups/<tanggal>/`.
- AI sudah diberi aturan: **tidak boleh update driver, BIOS, atau Boot Camp**, tidak boleh menyentuh partisi macOS, dan tidak boleh mematikan antivirus tanpa izin. Di Mac Boot Camp, driver harus dari Apple.
- Sebelum perubahan besar, minta AI membuat **System Restore Point**: "buat restore point dulu".
- Tetap **baca setiap perintah sebelum klik Jalankan**. AI bisa salah.

---

## 🧩 Struktur project

```
chat/
├── start.bat / start-admin.bat   → jalankan server
├── server/
│   ├── index.js       → server lokal + API
│   ├── agent.js       → loop AI: DeepSeek ↔ tools
│   ├── tools.js       → semua tools + aturan izin
│   ├── prompt.js      → instruksi & aturan untuk AI
│   ├── powershell.js  → menjalankan PowerShell
│   └── storage.js     → simpan settings & chat (folder data/)
├── scripts/computer.ps1 → screenshot, mouse, keyboard
└── public/            → tampilan web (HTML/CSS/JS)
```

---

## ❓ Masalah umum

| Masalah | Solusi |
|---|---|
| `Node.js belum terinstal` | Install Node.js LTS (langkah 1a), lalu tutup dan buka ulang `start.bat`. |
| `DeepSeek error 401` | API key salah. Cek lagi di Pengaturan. |
| `DeepSeek error 402` | Saldo DeepSeek habis. Top up di platform.deepseek.com. |
| `DeepSeek error 400` soal `reasoning_content` | Kamu mengganti mode berpikir di tengah chat. Mulai **Chat baru**. |
| Perintah gagal "Access denied" | Jalankan lewat `start-admin.bat`. |
| Klik mouse tidak berpengaruh di aplikasi tertentu | Aplikasi itu jalan sebagai admin. Jalankan Asisten PC dengan `start-admin.bat`. |
| `Port 3939 sudah dipakai` | Server sudah jalan. Langsung buka http://localhost:3939 |
| Pakai API dari penjual/pihak ketiga | Isi API key, Base URL (dari web penjual), dan nama model di Pengaturan. Parameter khusus DeepSeek otomatis dilepas kalau server itu menolak. Jangan pakai mode Full otomatis. |
| Ganti port | Jalankan di CMD: `set PORT=4000 && start.bat` |
