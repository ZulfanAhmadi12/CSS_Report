# CSS ClickHouse Report

Proyek untuk mengekstrak dan menggabungkan data survey **CSS** (Customer Satisfaction Survey) dari **pgAdmin (PostgreSQL)** dan **ClickHouse**, lalu mengekspor ke CSV untuk laporan.

Script utama saat ini adalah **`cssReport.js`** — satu perintah menghasilkan file **score**, **saran (flagged)**, dan **saran pivot** sekaligus. Script lama (`flagSaran.js`, `score.js`) tidak dipakai lagi dan tidak termasuk di repositori.

> 🚀 **Pengguna baru?** Ikuti [PANDUAN_PENGGUNA_BARU.md](PANDUAN_PENGGUNA_BARU.md) — langkah demi langkah dari `git clone` sampai mendapatkan file CSV data CSS, termasuk solusi error yang umum.

**Dokumentasi lengkap** (cara kerja, operasional multi-mesin/OS, checklist perhatian): lihat [DOKUMENTASI_cssReport.md](DOKUMENTASI_cssReport.md).

---

## Persiapan lingkungan

### 1. Clone / salin proyek

```powershell
git clone https://github.com/ZulfanAhmadi12/CSS_Report.git
cd CSS_Report
```

Repo bersifat private: akun GitHub Anda harus diundang sebagai collaborator terlebih dahulu.

### 2. Node.js dan dependensi

Pastikan **Node.js** terpasang (ES modules). Cek:

```bash
node -v
npm -v
```

Di folder proyek, instal dependensi:

```bash
npm install
```

### 3. File pendukung wajib

| File | Fungsi |
|------|--------|
| `mst_dwh_branch.txt` | Mapping kode cabang dari DWH (pipe-delimited; kolom antara lain `rgdesc`, `mainbr`, `mbdesc`) |
| `data_pegawai_<DDMMYYYY>.txt` | Snapshot pegawai bulanan untuk UKER/group/pivot. Boleh banyak file; tiap proyek memakai bulan `pelaksanaan_end` (fallback as-of jika bulan exact tidak ada). Contoh: `data_pegawai_10072026.txt` → Juli 2026. Delimiter di-sniff otomatis (`\|`, `;`, atau `,`) |

Tanpa `mst_dwh_branch.txt`, ekstraksi cabang otomatis tidak berjalan. Minimal satu `data_pegawai_<DDMMYYYY>.txt` wajib ada; tanpa itu skrip gagal di bootstrap. Tiap proyek memakai snapshot bulan `pelaksanaan_end` (as-of fallback jika bulan exact tidak tersedia).

> **File-file ini tidak ada di repositori git** (berisi data pegawai/internal, sudah di `.gitignore`). Setelah clone, minta file terbaru ke pemilik proyek / ambil dari shared drive tim, lalu taruh di root folder proyek.

### 4. Kredensial (`.env`)

Kredensial tidak lagi ditulis di `cssReport.js`, tetapi dibaca dari file `.env` di root proyek (tidak di-commit). Setelah clone:

```powershell
Copy-Item .env.example .env
```

Lalu isi `.env`:

| Variabel | Isi |
|----------|-----|
| `PG_EMAIL`, `PG_PASS` | Login pgAdmin |
| `PG_DB_USER` | User database Postgres saat membuka SQL editor |
| `CH_USER`, `CH_PASS` | Login ClickHouse UI |
| `NODE_TLS_REJECT_UNAUTHORIZED` | Biarkan `0` (sertifikat server internal tidak dikenali Node) |

Jika `.env` tidak ada atau ada variabel yang kosong, skrip berhenti dengan pesan yang menyebut variabel mana yang kurang. Butuh **Node.js 20.12+** (memakai `process.loadEnvFile`).

### 5. Koneksi / jaringan

Script membutuhkan akses ke:

- **pgAdmin API** — daftar proyek CSS (metadata, periode pelaksanaan, jumlah responden)
- **ClickHouse** — jawaban saran dan skor per `project_id`

Keduanya ada di `ams-be.skai.bri.co.id` (jaringan internal): pastikan terhubung ke jaringan kantor / VPN sebelum menjalankan skrip.

---

## Cara memperoleh data score dan saran pivot

Semua langkah di bawah memakai **`cssReport.js`**.

### Langkah 1: Atur rentang tanggal dan mode

Edit konstanta di awal `cssReport.js`:

```js
const START_DATE = '2025-01-01';   // inklusif
const END_DATE   = '2026-04-01';   // eksklusif — proyek dengan pelaksanaan_end < tanggal ini

const IS_INCREMENTAL = false;      // true = hanya baris baru (lihat bagian Incremental)
// Snapshot pegawai: data_pegawai_<DDMMYYYY>.txt di folder proyek (boleh multi-bulan)
// Prefix diatur di PEGAWAI_FILE_PREFIX (default: 'data_pegawai_')

// Kecualikan proyek dari output tertentu (field + nilai, bisa beberapa aturan)
const PROJECT_EXCLUDE_FILTERS = [
  { field: 'uka_name', values: ['ASQ'], targets: ['all'] },
  // { field: 'uka_kode', values: ['xyz'], targets: ['all'], match: 'includes' },
];

// Kecualikan proyek berdasarkan project_id (survey tidak valid / tidak benar)
const EXCLUDED_PROJECT_IDS = [
  // 'abc123-project-id',
  // 'def456-project-id',
];
```

**Filter proyek (SQL):** hanya survey CSS dengan `status_kode = '5'` (Selesai) yang `pelaksanaan_end` (setelah perpanjangan jika ada) berada dalam `[START_DATE, END_DATE)`. Proyek dengan nama mengandung `CSSUAI` diabaikan.

**Filter proyek (`PROJECT_EXCLUDE_FILTERS`):** setelah data pgAdmin diambil, proyek yang cocok di-skip dari output sesuai `targets`:

| `targets` | Efek |
|-----------|------|
| `score` | Tidak masuk `score_*.csv` / agregasi UKA |
| `saran` | Tidak ambil saran dari ClickHouse |
| `pivot` | Tidak masuk pivot (saran juga di-skip) |
| `all` | Semua output di atas |

- `field`: nama kolom dari baris pgAdmin (mis. `uka_name`, `uka_kode`, `nama_survey`)
- `values`: string atau array string yang ingin dikecualikan
- `match`: `exact` (default) atau `includes` (substring, tidak peka huruf besar/kecil)

**Kecualikan berdasarkan `project_id` (`EXCLUDED_PROJECT_IDS`):** daftar ID proyek yang ingin diabaikan sepenuhnya karena data survey tidak benar atau tidak valid. Proyek yang tercantum di sini **tidak masuk semua output** (`score`, `saran`, `pivot`) dan tidak di-query ke ClickHouse. Gunakan ID yang sama dengan kolom `project_id` di CSV output atau prefix tabel ClickHouse (mis. `abc123_score` → ID-nya `abc123`). Untuk aturan berbasis field pgAdmin (mis. `uka_name`, `nama_survey`), tetap gunakan `PROJECT_EXCLUDE_FILTERS`.

### Langkah 2: Jalankan ekstraksi

```bash
node cssReport.js
```

Proses singkatnya:

1. Login pgAdmin → query metadata proyek
2. Untuk setiap `project_id`: ambil saran dari ClickHouse (`*_source_jawaban` + `*_pertanyaan`, tipe pertanyaan saran)
3. Klasifikasi saran: **positif** / **negatif** / **saran** / **tambahan** (berdasarkan teks `uraian` pertanyaan)
4. Ambil skor jawaban per responden `a1`–`a15` dari tabel `*_jawaban` (jika ada)
5. Ambil skor dari tabel `*_score` (baris terbaru berdasarkan `createdAt`)
6. Tulis CSV dan log

Log run disimpan di `log/cssReport_<periode>.log`.

### Langkah 3: Ambil file output

Nama file mengikuti tag periode `MONTH_TAG`:

- Satu bulan: `2025-03` → `score_2025-03.csv`
- Rentang beda bulan: `2025-01_to_2026-04` → `score_2025-01_to_2026-04.csv`

| File | Isi | Kunci baris |
|------|-----|-------------|
| **`score_<periode>.csv`** | Satu baris per proyek: metadata pgAdmin + `kode_uker_supervisi` / `nama_uker_supervisi` (RAO: majority pegawai→`mst_dwh_branch`, fallback `nama_survey`, override `*final*`) + `nama_group` (non-RAO: majority `kostl_tx`) + skor ClickHouse. UKA non-RAO (IT/Retail/WHA Audit, dll.) mengosongkan kolom UKER DWH | `project_id` |
| **`score_agg_uka_<periode>.csv`** | Rata-rata `Nilai` per `uka_name` (agregasi dari file score) | `uka_name` |
| **`flagged_saran_<periode>.csv`** | Satu baris per jawaban saran per responden, dengan kolom `flag` | `project_id` + responden + pertanyaan |
| **`saran_pivot_<periode>.csv`** | Satu baris per (`project_id`, `pn_responden`) dengan kolom `positif`, `negatif`, `saran` + data pegawai | `project_id` + `pn_responden` |
| **`jawaban_saran_pivot_<periode>.csv`** | Sama seperti `saran_pivot`, plus skor pertanyaan `a1`–`a15` dari `*_jawaban` (disisipkan setelah `bulan_selesai_pelaksanaan`, sebelum `positif`) | `project_id` + `pn_responden` |

**Delimiter:** koma (`,`) — default `json2csv`. Cocok untuk dibuka di Excel atau di-load ke Superset.

**Contoh kolom penting**

- Score: `project_id`, `nama_survey`, `uka_name`, `kode_uker_supervisi`, `nama_uker_supervisi`, `nama_group`, `pelaksanaan_end`, `jumlah_responden_sudah_mengisi`, `Nilai`, `Score`, …
- Saran pivot: `project_id`, `pn_responden`, `nama_responden`, `kode_uker_supervisi`, `nama_uker_supervisi`, `kode_uker`, `nama_uker`, `nama_group`, `nama_orgeh`, `positif`, `negatif`, `saran`, `Region Responden`, `Jabatan Responden`, …
- Jawaban saran pivot: sama seperti saran pivot, dengan `a1`…`a15` di antara `bulan_selesai_pelaksanaan` dan `positif`
- Non-RAO (`uka_name` bukan `Regional Audit Office…`): UKER DWH kosong; `nama_group` = `kostl_tx`, `nama_orgeh` = `orgeh_tx` (pivot per responden; score hanya `nama_group` majority)

Jika **tidak ada satupun baris saran** untuk periode tersebut, file `flagged_saran_*`, `saran_pivot_*`, dan `jawaban_saran_pivot_*` **tidak dibuat**; file `score_*` dan `score_agg_uka_*` tetap dibuat (satu baris per proyek dari pgAdmin).

### Contoh perintah lengkap

```bash
# Setelah mengedit START_DATE / END_DATE di cssReport.js:
node cssReport.js

# Hasil (contoh rentang Jan 2025 – Apr 2026):
#   score_2025-01_to_2026-04.csv
#   score_agg_uka_2025-01_to_2026-04.csv
#   flagged_saran_2025-01_to_2026-04.csv
#   saran_pivot_2025-01_to_2026-04.csv
#   jawaban_saran_pivot_2025-01_to_2026-04.csv
#   log/cssReport_2025-01_to_2026-04.log
```

---

## Mode incremental dan file `*final*`

```js
const IS_INCREMENTAL = true;
```

Saat `true`:

- Baris saran yang sudah ada di CSV bernama `*final*` (mis. `saran_pivot_2025-01_to_2026-03_final.csv`, `flagged_saran_*_final.csv`) **tidak diambil ulang** dari ClickHouse
- Proyek yang skornya sudah tercatat di `score_*final*.csv` tetap muncul di output score, tetapi skor dari ClickHouse bisa dilewati (hanya metadata)

**Override manual UKER supervisi:** edit `kode_uker_supervisi` / `nama_uker_supervisi` (atau alias lama `kode_cabang` / `nama_cabang`) di file score atau saran yang namanya mengandung `final`, lalu jalankan lagi — nilai manual dipakai untuk proyek yang sama.

Untuk **run penuh** (abaikan skip, ambil semua dari sumber): set `IS_INCREMENTAL = false`.

---

## Workflow bulanan (konsolidasi multi-periode)

Jika setiap bulan Anda mengekstrak periode berbeda lalu ingin satu file gabungan, gunakan **`mergeMonthly.js`** setelah `cssReport.js`.

> **Catatan:** `mergeMonthly.js` **tidak termasuk di repositori git** (skrip lama, di-`.gitignore`). Minta file-nya ke pemilik proyek jika butuh workflow ini. Untuk penggunaan biasa cukup `cssReport.js` dengan rentang `START_DATE`–`END_DATE` yang mencakup semua bulan.

### Ringkasan alur

| Langkah | Perintah | Hasil |
|--------|----------|--------|
| 1 | Edit `START_DATE` / `END_DATE` di `cssReport.js` | - |
| 2 | `node cssReport.js` | `score_*.csv`, `flagged_saran_*.csv`, `saran_pivot_*.csv`, `jawaban_saran_pivot_*.csv` |
| 3 | `node mergeMonthly.js score ...` | File gabungan score |
| 3 | `node mergeMonthly.js saran ...` | File gabungan saran |
| 3 | `node mergeMonthly.js pivot ...` | File gabungan pivot |

### Contoh merge (satu bulan)

```bash
node cssReport.js

node mergeMonthly.js score score_consolidated.csv score_2025-03.csv --archive archive
node mergeMonthly.js saran saran_consolidated.csv flagged_saran_2025-03.csv --archive archive
node mergeMonthly.js pivot pivot_consolidated.csv saran_pivot_2025-03.csv --archive archive
```

Aturan merge:

- **Score:** kunci = `project_id`, satu baris per proyek, **data file bulanan menang**
- **Saran / pivot:** kunci = `project_id` + `pn_responden`, **terbaru menang**
- File gabungan lama disalin ke folder `archive/` sebelum ditimpa (jika `--archive` dipakai)
- File bulanan **tidak dihapus**

**Pertama kali:** jika file gabungan belum ada, script membuatnya dari file bulanan.

**Penggunaan merge:**

```bash
node mergeMonthly.js <score|saran|pivot> <file_gabungan> <file_bulanan> [--archive <folder_archive>]
```

---

## Script tambahan (opsional)

> Skrip di tabel ini **tidak termasuk di repositori git**; hanya tersedia di mesin pemilik proyek.

| Script | Kapan dipakai |
|--------|----------------|
| `sync_uka_name_from_score_to_saran_pivot.py` | Menyamakan `uka_name` di pivot dari file score (jika perlu koreksi pasca-ekstraksi) |
| `check_uka_vs_survey_region.py` | Mengecek konsistensi region di `uka_name` vs nama survey |
| `checkDupes.js` | Pemeriksaan duplikat di CSV |
| `queryViaPgAdmin.js` | Uji query pgAdmin terpisah |

Contoh sync UKA:

```bash
python sync_uka_name_from_score_to_saran_pivot.py score_2025-01_to_2026-04.csv saran_pivot_2025-01_to_2026-04.csv
```

---

## Catatan teknis

- **TLS:** `NODE_TLS_REJECT_UNAUTHORIZED=0` di `.env` menonaktifkan verifikasi sertifikat — gunakan hanya di lingkungan internal/dev. Alternatif yang lebih aman: minta file sertifikat CA internal dan set `NODE_EXTRA_CA_CERTS=<path ke file .pem>` sebagai gantinya.
- **Tanggal di CSV:** format `YYYY/MM/DD` agar konsisten setelah diedit di Excel; untuk Superset bisa set format timestamp `%Y/%m/%d`.
- **Keamanan:** jangan commit kredensial pgAdmin/ClickHouse; rotasi password jika pernah ter-commit.

---

## Struktur folder (ringkas)

```
CSS_Report/
├── cssReport.js              # Ekstraksi utama (score + saran + pivot + jawaban)
├── PANDUAN_PENGGUNA_BARU.md  # Panduan clone → jalankan → ambil CSV
├── DOKUMENTASI_cssReport.md  # Dokumentasi cara kerja & operasional
├── mergeMonthly.js           # Gabung CSV periode (opsional, tidak di git)
├── .env.example              # Template kredensial (salin ke .env)
├── mst_dwh_branch.txt        # Master cabang (tidak di git)
├── data_pegawai_<DDMMYYYY>.txt # Snapshot pegawai bulanan (tidak di git)
├── score_*.csv               # Output score
├── saran_pivot_*.csv         # Output pivot saran
├── jawaban_saran_pivot_*.csv # Output pivot saran + skor a1–a15
├── flagged_saran_*.csv       # Output saran per baris
├── log/                      # Log ekstraksi
└── archive/                  # Backup merge & script lama
```
