# Panduan Pengguna Baru — dari Clone sampai Data CSS

Panduan langkah demi langkah untuk menjalankan `cssReport.js` di laptop Anda sendiri dan mendapatkan file CSV data CSS (score, saran, pivot). Ikuti berurutan; setiap langkah punya cara mengecek bahwa langkah itu berhasil.

> Detail cara kerja skrip ada di [README.md](README.md) dan [DOKUMENTASI_cssReport.md](DOKUMENTASI_cssReport.md). Dokumen ini hanya fokus agar Anda bisa menjalankannya.

---

## 0. Yang perlu disiapkan sebelum mulai

| Kebutuhan | Dari mana | Keterangan |
|-----------|-----------|------------|
| Akses ke repo GitHub `CSS_Report` | Minta pemilik repo menambahkan akun GitHub Anda sebagai *collaborator* | Repo bersifat **private**; tanpa undangan, clone akan gagal |
| Login **pgAdmin** (email + password) dan **user database** | Tim/admin AMS | Diisi ke `PG_EMAIL`, `PG_PASS`, `PG_DB_USER` |
| Login **ClickHouse UI** (username + password) | Tim/admin AMS | Diisi ke `CH_USER`, `CH_PASS` |
| File `mst_dwh_branch.txt` | Pemilik proyek / shared drive tim | **Tidak ada di git** (data internal) |
| File `data_pegawai_<DDMMYYYY>.txt` (minimal 1) | Pemilik proyek / shared drive tim | **Tidak ada di git** (data pegawai) |
| Jaringan kantor atau **VPN** | — | Server ada di `ams-be.skai.bri.co.id` (internal) |

Software yang harus terpasang:

- **Git** — <https://git-scm.com/downloads>
- **Node.js versi 20.12 atau lebih baru** (disarankan versi LTS terbaru) — <https://nodejs.org>

Cek di PowerShell:

```powershell
git --version
node -v
```

`node -v` harus menampilkan `v20.12.0` atau lebih tinggi (mis. `v22.x`, `v24.x`).

---

## 1. Clone repositori

Buka PowerShell di folder tempat Anda ingin menyimpan proyek (mis. `C:\Projects`), lalu:

```powershell
git clone https://github.com/ZulfanAhmadi12/CSS_Report.git
cd CSS_Report
```

Saat pertama kali, Git akan meminta login GitHub (jendela browser) — login dengan akun yang sudah diundang.

**Cek:** folder `CSS_Report` berisi `cssReport.js`, `package.json`, `.env.example`, dan file dokumentasi.

---

## 2. Pasang dependensi

Masih di folder `CSS_Report`:

```powershell
npm install
```

**Cek:** muncul folder `node_modules` dan tidak ada pesan `ERR!` di akhir.

---

## 3. Isi kredensial di `.env`

Salin template, lalu buka untuk diedit:

```powershell
Copy-Item .env.example .env
notepad .env
```

Isi setiap baris setelah tanda `=` (tanpa tanda kutip, tanpa spasi tambahan):

```
PG_EMAIL=email.pgadmin@contoh.com
PG_PASS=password_pgadmin_anda
PG_DB_USER=user_database_anda
CH_USER=username_clickhouse
CH_PASS=password_clickhouse
NODE_TLS_REJECT_UNAUTHORIZED=0
```

Simpan dan tutup Notepad.

> ⚠️ `.env` berisi password Anda. File ini sudah di-`.gitignore` sehingga tidak akan ikut ter-commit — **jangan** mengganti namanya, menyalinnya ke chat, atau mengirimnya ke orang lain.

---

## 4. Taruh file data di folder proyek

Salin file dari shared drive ke **root** folder `CSS_Report` (sejajar dengan `cssReport.js`, bukan di subfolder):

```
CSS_Report/
├── cssReport.js
├── .env
├── mst_dwh_branch.txt            ← salin ke sini
├── data_pegawai_10072026.txt     ← salin ke sini (boleh lebih dari satu)
└── ...
```

Nama file pegawai harus persis berformat `data_pegawai_<DDMMYYYY>.txt`, contoh `data_pegawai_10072026.txt` = snapshot 10 Juli 2026. Skrip memakai snapshot yang bulannya sesuai dengan bulan selesai pelaksanaan tiap survey; jika bulan itu tidak ada, dipakai snapshot terdekat sebelumnya.

**Cek:**

```powershell
Get-ChildItem mst_dwh_branch.txt, data_pegawai_*.txt
```

---

## 5. Atur periode data yang ingin diambil

Buka `cssReport.js` dan ubah dua baris di bagian atas:

```js
const START_DATE = '2025-01-01';   // tanggal awal (ikut dihitung)
const END_DATE   = '2026-11-01';   // tanggal akhir (TIDAK ikut dihitung)
```

Survey yang diambil adalah survey CSS berstatus **Selesai** yang tanggal selesai pelaksanaannya `>= START_DATE` dan `< END_DATE`.

Contoh:

| Ingin data | `START_DATE` | `END_DATE` |
|------------|--------------|------------|
| Hanya Oktober 2026 | `'2026-10-01'` | `'2026-11-01'` |
| Januari 2025 s.d. Oktober 2026 | `'2025-01-01'` | `'2026-11-01'` |

Biarkan `IS_INCREMENTAL = false` untuk run pertama (ambil semua data dari awal).

---

## 6. Jalankan

Pastikan sudah terhubung ke **jaringan kantor / VPN**, lalu dari folder `CSS_Report`:

```powershell
node cssReport.js
```

Proses bisa memakan waktu beberapa menit (tergantung jumlah survey). Progres tampil di layar dan juga disimpan ke `log/cssReport_<periode>.log`.

---

## 7. Ambil hasilnya

File CSV muncul di folder `CSS_Report`, dengan nama mengikuti periode. Contoh untuk `START_DATE = '2025-01-01'` dan `END_DATE = '2026-11-01'`:

| File | Isi |
|------|-----|
| `score_2025-01_to_2026-11.csv` | Satu baris per survey: info survey + skor |
| `score_agg_uka_2025-01_to_2026-11.csv` | Rata-rata nilai per UKA |
| `flagged_saran_2025-01_to_2026-11.csv` | Setiap jawaban saran, dengan kategori positif/negatif/saran |
| `saran_pivot_2025-01_to_2026-11.csv` | Satu baris per responden per survey: saran + data pegawai |
| `jawaban_saran_pivot_2025-01_to_2026-11.csv` | Sama seperti `saran_pivot`, plus skor pertanyaan `a1`–`a15` |

> Nama file memakai **bulan** dari `START_DATE` dan `END_DATE` apa adanya. Karena `END_DATE` tidak ikut dihitung, file `..._to_2026-11.csv` di atas berisi data **sampai akhir Oktober 2026**.

File CSV memakai pemisah koma dan bisa langsung dibuka di Excel. Penjelasan setiap kolom: [README.md](README.md#langkah-3-ambil-file-output).

---

## Jika ada error

| Pesan di layar | Penyebab | Solusi |
|----------------|----------|--------|
| `Missing .env file` | Belum membuat `.env` | Ulangi [Langkah 3](#3-isi-kredensial-di-env) |
| `PG_PASS is not set in .env` (atau variabel lain) | Baris itu kosong di `.env` | Isi nilai setelah `=` |
| `process.loadEnvFile is not a function` | Node.js terlalu lama | Pasang Node.js 20.12+ lalu buka PowerShell baru |
| `Cannot find package 'json2csv'` / `Cannot find module` | Dependensi belum terpasang | Jalankan `npm install` di folder `CSS_Report` |
| `ENOENT ... mst_dwh_branch.txt` | File master cabang tidak ada / salah folder | Ulangi [Langkah 4](#4-taruh-file-data-di-folder-proyek) |
| `No pegawai snapshot files found` | Tidak ada `data_pegawai_<DDMMYYYY>.txt` | Ulangi Langkah 4; periksa format nama file |
| `fetch failed`, `ENOTFOUND`, `ETIMEDOUT`, `ECONNREFUSED` | Tidak terhubung ke jaringan internal | Sambungkan VPN / jaringan kantor, lalu jalankan ulang |
| Error login pgAdmin / ClickHouse (401, credentials) | Email/username/password salah | Periksa isi `.env` (huruf besar/kecil, spasi) |
| `Repository not found` saat `git clone` | Akun belum diundang ke repo private | Minta pemilik repo menambahkan Anda sebagai collaborator |

Jika masih gagal, kirim isi file `log/cssReport_<periode>.log` terbaru ke pemilik proyek (log tidak berisi password).

---

## Memperbarui ke versi terbaru

Jika pemilik repo memperbarui skrip:

```powershell
git pull
npm install
```

`git pull` tidak menyentuh `.env`, file data, maupun CSV hasil Anda.

> Jika Anda pernah mengubah `START_DATE` / `END_DATE` di `cssReport.js`, `git pull` bisa menolak dengan pesan *"Your local changes would be overwritten"*. Jalankan `git stash`, lalu `git pull`, lalu `git stash pop` untuk mengembalikan tanggal Anda.
