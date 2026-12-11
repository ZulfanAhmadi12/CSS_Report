# Dokumentasi cssReport.js

Panduan teknis dan operasional untuk skrip ekstraksi laporan CSS (Customer Satisfaction Survey). Dokumen ini menjelaskan **cara kerja** skrip, **cara menjalankan** di mesin/OS berbeda, dan **hal yang perlu diperhatikan**.

Untuk ringkasan cepat setup, lihat juga [README.md](README.md). Penjelasan alur end-to-end yang lebih ringkas: [PENJELASAN_cssReport.md](PENJELASAN_cssReport.md).

> **Catatan:** File `caranya.txt` sudah usang (masih menyebut `flagSaran.js` / `score.js`). Perintah yang benar saat ini: `node cssReport.js`.

---

## 1. Ringkasan tujuan

`cssReport.js` adalah satu skrip Node.js (ES modules) yang:

1. Mengambil metadata proyek CSS dari **pgAdmin (PostgreSQL)** via API
2. Mengambil jawaban saran, skor per responden (`a1`–`a15`), dan skor agregat dari **ClickHouse**
3. Memperkaya data dengan master lokal (`mst_dwh_branch.txt`, file pegawai)
4. Menulis CSV laporan: **score**, **agregasi UKA**, **saran flagged**, **saran pivot**, dan **jawaban saran pivot**

Sumber data digabung menjadi **lima** file output (+ log) dalam satu kali menjalankan perintah.

---

## 2. Cara kerja

### 2.1 Alur keseluruhan

```mermaid
flowchart TD
  config[Edit_START_END_filters]
  local[Load_mst_branch_dan_pegawai_snapshots]
  finalCsv[Load_override_dari_star_final_csv]
  pgLogin[Login_pgAdmin_API]
  pgMeta[Query_proyek_CSS_selesai]
  pgPn[Fetch_allowlist_PN_Final_batch]
  uker[Resolve_UKER_dan_nama_group]
  ch[Loop_ClickHouse_saran_jawaban_score]
  out[Tulis_score_saran_pivot_jawaban_agg_log]

  config --> local --> finalCsv --> pgLogin --> pgMeta --> pgPn --> uker --> ch --> out
```

### 2.2 Tahap demi tahap

| Tahap | Fungsi utama | Perilaku penting |
|-------|--------------|------------------|
| Konfig | Konstanta di atas `cssReport.js` | `START_DATE` inklusif, `END_DATE` eksklusif; `IS_INCREMENTAL`; `PROJECT_EXCLUDE_FILTERS`; `EXCLUDED_PROJECT_IDS`; `PEGAWAI_FILE_PREFIX` |
| Master lokal | `loadBranchMap`, `loadAllPegawaiSnapshots` | Delimiter input di-sniff (`\|`, `;`, `,`); PN dinormalisasi; snapshot `data_pegawai_<DDMMYYYY>.txt` dipilih per proyek dari bulan `pelaksanaan_end` (as-of) |
| Override | `loadVerifiedData` | Semua file `*final*.csv` di folder kerja dipakai untuk skip incremental + override UKER |
| pgAdmin | `fetchProjectIdsFromPgAdmin` | Login CSRF; SQL CTE CSS `status_kode = '5'`; skip nama mengandung `CSSUAI`; batch Final PN (soft-limit ~900 baris); re-init SQL editor tiap ~10 query |
| UKER | `resolveProjectUker`, `resolveProjectGroup` | RAO: majority pegawai→DWH → fallback `nama_survey` → override `*final*`; non-RAO: kosongkan UKER DWH, isi `nama_group`. Pegawai map = snapshot as-of `pelaksanaan_end` |
| ClickHouse | `fetchSaranRows`, `fetchJawabanMap`, `fetchScoreRow` | Saran `tipe_pertanyaan_kode = '1'` + flag uraian; jawaban `a1`–`a15` dari `{id}_jawaban`; score baris `createdAt` terbaru |
| Pivot | blok di `run()` | Satu baris per `(project_id, pn_responden)`; consistency gate mutasi; lalu `jawaban_saran_pivot` = pivot + `a1`–`a15` |
| Output | `json2csv` `Parser()` | **Delimiter koma (`,`)** |

### 2.3 Filter proyek (pgAdmin)

SQL di skrip memilih proyek dengan syarat:

- `jenis_survey_kode = 'CSS'`
- `status_kode = '5'` (selesai)
- `pelaksanaan_end` efektif (setelah `COALESCE` dengan perpanjangan) berada di `[START_DATE, END_DATE)`

Setelah query:

- Nama survey mengandung **CSSUAI** diabaikan
- `PROJECT_EXCLUDE_FILTERS` bisa mengecualikan dari `score` / `saran` / `pivot` / `all`
- `EXCLUDED_PROJECT_IDS` mengecualikan proyek sepenuhnya dari semua output

**Filter aktif di skrip saat ini:**

| Aturan | Efek |
|--------|------|
| `uka_name` exact `ASQ` | Exclude semua output |
| `nama_survey` includes `Rollout` | Exclude semua output |
| `ref_template_id` exact `14` (CSS Consulting) | Exclude semua output (skema skor beda dari Assurance / template 13) |
| `EXCLUDED_PROJECT_IDS`: `CSS-aikp2-20260252` | Exclude semua output |

### 2.4 Allowlist PN Final

Saran dari ClickHouse difilter agar hanya responden dengan `status_persetujuan = 'Final'` (dari pgAdmin) yang masuk output saran/pivot/jawaban pivot. Fetch dilakukan **per batch** (dan bisa di-split/paging) agar hasil tidak terpotong oleh soft-limit baris pgAdmin (~1000). SQL editor di-reinit berkala (`PGADMIN_QUERIES_BEFORE_REINIT = 10`) agar session tidak stale.

Jika muncul warning `0 Final PN in allowlist`, skor proyek masih bisa muncul, tetapi saran/pivot untuk proyek itu akan kosong.

### 2.5 Resolusi UKER dan nama_group

**Pemilihan snapshot pegawai** (sebelum matching):

1. Bulan kunci = `YYYY-MM` dari `pelaksanaan_end` proyek
2. Pakai file `data_pegawai_<DDMMYYYY>.txt` dengan bulan yang sama jika ada
3. Jika tidak: snapshot terakhir dengan bulan ≤ kunci (as-of; jangan pakai data masa depan)
4. Jika tidak ada yang ≤: snapshot tertua + warning di log
5. Beberapa file di bulan sama: tanggal snapshot terbaru menang

**Proyek RAO** (`uka_name` diawali `Regional Audit Office`):

1. Majority `mainbr` dari matching `kostl_tx` pegawai Final → `mst_dwh_branch` (`kostl_tx` `REGIONAL OFFICE *` di-alias ke `KANWIL *` sebelum match ke `brdesc`)
2. Jika tidak jelas: fallback parsing `nama_survey` (`extractBranchData`)
3. Jika ada di `*final*.csv`: override manual menang

**Proyek non-RAO** (IT Audit, Retail Audit, WHA, dll.):

- Kolom `kode_uker_supervisi` / `nama_uker_supervisi` dikosongkan
- `nama_group` di score = majority `kostl_tx` responden Final
- Di pivot: `nama_group` / `nama_orgeh` per responden dari data pegawai

### 2.6 Klasifikasi saran (flag)

Berdasarkan teks `uraian` pertanyaan (urutan penting):

| Pola di uraian | Flag |
|----------------|------|
| mengandung `tidak anda sukai` | `negatif` |
| mengandung `anda sukai` | `positif` |
| mengandung `saran/harapan` | `saran` |
| lainnya / kosong | `tambahan` |

Di file pivot, kolom `positif` / `negatif` / `saran` diisi dari flag tersebut. Flag `tambahan` tidak mengisi ketiga kolom pivot tersebut.

### 2.7 Skor jawaban a1–a15

Untuk setiap proyek yang tidak di-exclude saran:

1. Cek apakah tabel `{project_id}_jawaban` ada di ClickHouse
2. Jika ada: `fetchJawabanMap` membaca kolom `pn_responden` + `a1`…`a15` (hanya kolom yang benar-benar ada di `DESCRIBE TABLE`)
3. Baris terbaru per PN menang (`ORDER BY updatedAt/createdAt DESC`)
4. Hasil di-left-join ke `jawaban_saran_pivot` berdasarkan PN dinormalisasi

Jika tabel tidak ada atau fetch gagal: map kosong → kolom `a1`–`a15` tetap ditulis sebagai string kosong.

### 2.8 Consistency gate (pivot)

Untuk RAO: jika `kode_uker_supervisi` hasil match PN tidak sama dengan supervisi proyek (kemungkinan mutasi), `kode_uker` / `nama_uker` baris pivot dibiarkan kosong dan dicatat di log.

### 2.9 Mode incremental (`IS_INCREMENTAL`)

| Nilai | Perilaku |
|-------|----------|
| `false` | Run penuh: semua saran/score diambil ulang; override UKER dari `*final*.csv` tetap dipakai |
| `true` | Skip baris saran yang sudah ada di `*final*` (kunci `project_id` + PN); proyek yang sudah di `score_*final*` bisa hanya keluar metadata tanpa query skor ClickHouse |

File yang dibaca: **semua** CSV di folder kerja yang namanya mengandung `final` (mis. `score_..._final.csv`, `saran_pivot_..._final.csv`).

### 2.10 File output

Nama mengikuti tag periode dari `START_DATE` / `END_DATE`. Tag memakai bulan kedua tanggal (contoh: `END_DATE = 2026-08-01` → `2025-01_to_2026-08`), meski filter SQL hanya proyek dengan `pelaksanaan_end < END_DATE`.

| File | Isi | Kunci baris |
|------|-----|-------------|
| `score_<periode>.csv` | Satu baris per proyek (metadata + UKER/group + skor) | `project_id` |
| `score_agg_uka_<periode>.csv` | Rata-rata `Nilai` per `uka_name` | `uka_name` |
| `flagged_saran_<periode>.csv` | Satu baris per jawaban saran | proyek + responden + pertanyaan |
| `saran_pivot_<periode>.csv` | Satu baris per responden (kolom positif/negatif/saran) | `project_id` + `pn_responden` |
| `jawaban_saran_pivot_<periode>.csv` | Sama seperti saran pivot + `a1`…`a15` setelah `bulan_selesai_pelaksanaan` | `project_id` + `pn_responden` |
| `log/cssReport_<periode>.log` | Salinan console log run | — |

Jika tidak ada baris saran sama sekali, file saran, pivot, dan jawaban pivot **tidak dibuat**; file score dan agregasi tetap dibuat.

**Delimiter output:** koma (`,`). Format tanggal di CSV: `YYYY/MM/DD` (konsisten dengan Excel; di Superset bisa pakai `%Y/%m/%d`).

---

## 3. Cara menggunakan / operasional

### 3.1 Konfigurasi sebelum run

Edit bagian atas `cssReport.js`:

```js
const START_DATE = '2025-01-01';   // inklusif
const END_DATE   = '2026-08-01';   // eksklusif

const IS_INCREMENTAL = false;
// Snapshot pegawai: taruh data_pegawai_<DDMMYYYY>.txt di folder (bisa banyak bulan)
// const PEGAWAI_FILE_PREFIX = 'data_pegawai_';

const PROJECT_EXCLUDE_FILTERS = [
  { field: 'uka_name', values: ['ASQ'], targets: ['all'] },
  { field: 'nama_survey', values: ['Rollout'], targets: ['all'], match: 'includes' },
  { field: 'ref_template_id', values: ['14'], targets: ['all'] },
];

const EXCLUDED_PROJECT_IDS = [
  'CSS-aikp2-20260252',
];
```

### 3.2 Menjalankan

Dari **root folder proyek** (folder yang berisi `cssReport.js`):

```bash
npm install          # sekali per mesin / setelah ubah package.json
node cssReport.js
```

Pastikan terminal berada di folder proyek. Path file master bersifat relatif terhadap cwd.

### 3.3 Workflow tipikal (bulanan)

1. Update `START_DATE` / `END_DATE` dan tambahkan snapshot `data_pegawai_<DDMMYYYY>.txt` untuk bulan yang relevan
2. Pastikan `mst_dwh_branch.txt` dan file pegawai ada di folder yang sama
3. Jika butuh mempertahankan koreksi manual cabang: letakkan `*_final.csv` di folder yang sama
4. Set `IS_INCREMENTAL` sesuai kebutuhan (`false` = full refresh)
5. Jalankan `node cssReport.js`
6. Cek log di `log/` (termasuk pemakaian snapshot pegawai per bulan + fallback) dan file CSV output
7. (Opsional) Koreksi manual → simpan sebagai `*_final.csv` → jalankan ulang
8. (Opsional) Gabung periode dengan `mergeMonthly.js` — lihat README

---

## 4. Operasional di device / mesin berbeda

Skrip sama bisa dijalankan di PC kantor, laptop, atau OS lain. Yang berbeda biasanya **lingkungan**, bukan logika kode.

### 4.1 Checklist saat pindah mesin

Salin atau clone seluruh folder proyek, minimal:

| Item | Wajib? | Keterangan |
|------|--------|------------|
| `cssReport.js` | Ya | Skrip utama |
| `.env` | Ya | Kredensial; buat dari `.env.example` (tidak ada di git) |
| `package.json` (+ `package-lock.json` jika ada) | Ya | Lalu `npm install` di mesin baru |
| `mst_dwh_branch.txt` | Ya | Master cabang DWH |
| `data_pegawai_<DDMMYYYY>.txt` | Ya (minimal 1) | Snapshot pegawai bulanan; boleh banyak file |
| File `*final*.csv` | Jika dipakai | Override UKER / mode incremental |
| `node_modules/` | Tidak perlu disalin | Lebih aman install ulang di mesin tujuan |

Setelah salin:

1. Samakan konstanta (`START_DATE`, `END_DATE`, `IS_INCREMENTAL`, filter) dan salin semua snapshot pegawai yang dipakai
2. Jalankan `npm install` di mesin baru (jangan andalkan `node_modules` lintas OS)
3. Pastikan cwd = root proyek sebelum `node cssReport.js`
4. Uji akses jaringan (lihat bawah)

### 4.2 Jaringan dan VPN

Skrip memanggil host internal AMS (pgAdmin + ClickHouse) lewat HTTPS.

- Di **jaringan kantor** yang sudah punya akses: biasanya langsung jalan
- Di **luar jaringan / rumah / hotspot**: biasanya perlu **VPN** perusahaan
- Tanpa akses: login pgAdmin gagal, atau query ClickHouse error

Sebelum run panjang, pastikan browser/mesin bisa membuka endpoint AMS yang sama.

### 4.3 Windows (PowerShell / CMD / terminal VS Code)

```powershell
cd D:\Coding\CSS_clickhouse
node -v
npm install
node cssReport.js
```

Perhatian Windows:

- Jalankan dari folder proyek (bukan subfolder lain)
- Excel sering mengubah format tanggal saat “Save As CSV” — skrip sudah memakai `YYYY/MM/DD` agar konsisten; setelah edit manual, cek ulang format tanggal
- Encoding: buka/simpan CSV dengan hati-hati agar karakter Indonesia tidak rusak
- PowerShell dan CMD sama-sama mendukung `node cssReport.js`

### 4.4 macOS / Linux (bash / zsh)

```bash
cd /path/ke/CSS_clickhouse
node -v
npm install
node cssReport.js
```

Perhatian Unix:

- Pastikan file master readable (`chmod` jika perlu)
- Line ending CRLF dari Windows biasanya tetap OK untuk parser CSV skrip
- Jangan commit `node_modules`; install ulang di mesin

### 4.5 Kredensial antar mesin

Kredensial pgAdmin/ClickHouse dibaca dari file `.env` di root proyek (tidak di-commit; lihat README bagian "Kredensial"). Di mesin baru: `Copy-Item .env.example .env`, lalu isi.

- **Jangan** menyalin password ke dokumen, chat, atau commit git
- `.env`, `data_pegawai_*` dan `mst_dwh_branch.txt` tidak ikut di git — salin manual / lewat shared drive
- Rotasi password jika pernah tersebar

### 4.6 Node.js

- Butuh Node.js yang mendukung **ES modules** (`"type": "module"` di `package.json`)
- Versi LTS modern disarankan; cek dengan `node -v` dan `npm -v` di setiap mesin

---

## 5. Hal yang perlu diperhatikan

### Data & filter

- Filter periode memakai **`pelaksanaan_end` efektif** (termasuk perpanjangan), bukan tanggal run
- `END_DATE` **eksklusif** — proyek yang berakhir tepat di tanggal itu tidak masuk
- Tag nama file memakai bulan `END_DATE` (bukan “bulan terakhir yang termasuk”)
- Hanya responden **Final** yang masuk saran/pivot/jawaban pivot
- Proyek tanpa tabel ClickHouse saran: saran di-skip; baris score tetap (metadata, skor bisa kosong)
- Proyek tanpa tabel `{id}_jawaban`: file `jawaban_saran_pivot` tetap dibuat (jika ada saran), tetapi `a1`–`a15` kosong
- Template Consulting (`ref_template_id = 14`) di-exclude karena skema skor berbeda

### Mode dan file final

- `IS_INCREMENTAL = true` hanya efektif jika `*final*.csv` ada di **cwd yang sama**
- Setelah koreksi manual `kode_uker_supervisi` / `nama_uker_supervisi` (atau alias lama `kode_cabang` / `nama_cabang`), simpan sebagai file bertuliskan `final` di nama file
- Full refresh: set `IS_INCREMENTAL = false`

### RAO vs non-RAO

- RAO mengisi kolom UKER DWH; non-RAO mengosongkannya dan mengandalkan `nama_group` (dan di pivot juga `nama_orgeh`)
- Jangan membandingkan kolom UKER non-RAO dengan RAO seolah aturan sama

### Infrastruktur & limit

- Soft-limit pgAdmin sudah diatasi dengan batch/paging + re-init SQL editor; tetap waspadai warning Final PN kosong atau kolom PN tidak dikenali
- `NODE_TLS_REJECT_UNAUTHORIZED=0` (di `.env`) menonaktifkan verifikasi sertifikat TLS — hanya untuk lingkungan internal/dev
- Run bisa memakan waktu lama jika rentang tanggal lebar (banyak proyek × query ClickHouse: saran + jawaban + score)

### Master pegawai & cabang

- Simpan snapshot bulanan sebagai `data_pegawai_<DDMMYYYY>.txt` (contoh: `data_pegawai_10072026.txt` = 10 Jul 2026 → bulan `2026-07`)
- Untuk rentang survey panjang, sediakan file per bulan yang dibutuhkan; tanpa bulan exact, skrip memakai as-of (bulan ≤ `pelaksanaan_end`)
- Satu file September **tidak** akurat untuk memetakan proyek Januari–Agustus jika ada mutasi
- Tanpa `mst_dwh_branch.txt`, matching cabang otomatis gagal
- Tanpa file pegawai sama sekali, skrip gagal di bootstrap
- Tanpa PN di snapshot yang dipilih, pivot tetap dibuat tetapi kolom organisasi responden kosong

### Output & konsumsi

- Delimiter CSV output adalah **koma**, bukan pipe
- Untuk Superset: format timestamp `%Y/%m/%d`
- Jangan mengandalkan `caranya.txt` (usang)

### Keamanan

- Jangan commit password ke repositori
- Batasi siapa yang menerima salinan folder proyek lengkap

---

## 6. Troubleshooting singkat

| Gejala | Kemungkinan penyebab | Tindakan |
|--------|----------------------|----------|
| CSRF / login gagal | VPN/jaringan, kredensial, host down | Cek akses AMS, login manual pgAdmin |
| `No projects returned` | Rentang tanggal / status survey | Perlebar `START_DATE`–`END_DATE`, pastikan ada CSS selesai |
| Saran/pivot kosong padahal ada di CH | Allowlist Final kosong / filter exclude | Cek log Final PN; cek `PROJECT_EXCLUDE_FILTERS` / `EXCLUDED_PROJECT_IDS` |
| `a1`–`a15` kosong di jawaban pivot | Tabel `_jawaban` hilang / PN tidak match | Cek log “Projects with `_jawaban`” dan “Pivot rows matched to jawaban” |
| UKER salah | Matching nama / mutasi / master usang | Koreksi di `*_final.csv`, update `mst_dwh_branch.txt` |
| Kolom pegawai kosong / UKER “aneh” di pivot | Snapshot salah bulan / PN tidak match / mutasi | Cek log pemakaian snapshot + fallback; sediakan `data_pegawai_<DDMMYYYY>.txt` untuk bulan `pelaksanaan_end`; cek normalisasi PN |
| `Cannot find module` | Dependensi belum terpasang | `npm install` di folder proyek |
| File tidak terbaca | cwd salah / file belum disalin | `cd` ke root proyek; pastikan file master ada |

---

## 7. Referensi cepat perintah

```bash
# Setup (per mesin)
npm install

# Ekstraksi (setelah edit konstanta di cssReport.js)
node cssReport.js

# Hasil contoh (START=2025-01-01, END=2026-08-01 → tag 2025-01_to_2026-08):
#   score_2025-01_to_2026-08.csv
#   score_agg_uka_2025-01_to_2026-08.csv
#   flagged_saran_2025-01_to_2026-08.csv
#   saran_pivot_2025-01_to_2026-08.csv
#   jawaban_saran_pivot_2025-01_to_2026-08.csv
#   log/cssReport_2025-01_to_2026-08.log
```

Script terkait (opsional): `mergeMonthly.js`, helper di README (`sync_uka_name_...`, `check_uka_vs_survey_region.py`, dll.).
