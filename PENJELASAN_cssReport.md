# Penjelasan `cssReport.js`

Dokumen ini menjelaskan cara kerja skrip ekstraksi laporan CSS (Customer Satisfaction Survey) agar mudah dipahami end-to-end.

---

## Ringkasan singkat

`cssReport.js` adalah pipeline batch Node.js yang:

1. Mengambil daftar **proyek CSS selesai** dari PostgreSQL lewat **pgAdmin**
2. Mengambil **jawaban saran**, **skor a1–a15**, dan **skor agregat** dari **ClickHouse**
3. Melengkapi data dengan **master cabang DWH** + **data pegawai**
4. Menulis **5 file CSV** (+ log) untuk periode yang dikonfigurasi

Periode saat ini: `START_DATE = 2025-01-01` (inklusif) → `END_DATE = 2026-08-01` (eksklusif).  
Tag file: `2025-01_to_2026-08` (tag memakai bulan `END_DATE`, meski filter SQL hanya sampai sebelum tanggal itu).

---

## Diagram alur

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────────┐
│ mst_dwh_branch  │     │ data_pegawai_    │     │ *final*.csv (opsional)│
│ (lokal)         │     │ <DDMMYYYY>.txt   │     │ override manual      │
│                 │     │ (multi-bulan)    │     │                      │
└────────┬────────┘     └────────┬─────────┘     └──────────┬──────────┘
         │                       │                          │
         └───────────────────────┼──────────────────────────┘
                                 ▼
                    ┌────────────────────────┐
                    │ 1. Login pgAdmin       │
                    │ 2. Query proyek CSS    │
                    │ 3. Allowlist PN Final  │
                    └────────────┬───────────┘
                                 ▼
                    ┌────────────────────────┐
                    │ Resolve UKER / group   │
                    │ (majority PN → survey  │
                    │  → override final)     │
                    └────────────┬───────────┘
                                 ▼
                    ┌────────────────────────┐
                    │ Loop tiap project_id   │
                    │ → CH: saran            │
                    │ → CH: jawaban a1–a15   │
                    │ → CH: score            │
                    └────────────┬───────────┘
                                 ▼
    ┌──────────────┬──────────────┬──────────────────┬───────────┬──────────────┐
    ▼              ▼              ▼                  ▼           ▼              │
flagged_saran  saran_pivot  jawaban_saran_pivot  score_*.csv  score_agg_uka_*.csv
```

---

## Sumber data

| Sumber | Peran |
|--------|--------|
| **pgAdmin → PostgreSQL** (`brisma_202`) | Metadata proyek (nama survey, UKA, tanggal pelaksanaan, jumlah responden, `ref_template_id`) + daftar PN responden berstatus **Final** |
| **ClickHouse** (`project_survey`) | Tabel per proyek: `{id}_source_jawaban`, `{id}_pertanyaan`, `{id}_jawaban` (skor `a1`–`a15`), `{id}_score` |
| **`mst_dwh_branch.txt`** | Master cabang DWH (kode/nama uker, supervisi, region) |
| **`data_pegawai_<DDMMYYYY>.txt`** | Snapshot pegawai bulanan (PN → kostl/btrtl/orgeh/jabatan). Dipilih per proyek dari bulan `pelaksanaan_end` |
| **CSV `*final*`** (opsional) | Override manual kode/nama uker yang sudah diverifikasi |

---

## Konfigurasi penting (bagian atas file)

| Variabel | Fungsi |
|----------|--------|
| `START_DATE` / `END_DATE` | Filter proyek: `pelaksanaan_end` masuk rentang `[START, END)` |
| `PROJECT_EXCLUDE_FILTERS` | Lewati proyek berdasarkan field (mis. UKA ASQ, nama berisi "Rollout", `ref_template_id = 14`) |
| `EXCLUDED_PROJECT_IDS` | Blacklist ID proyek spesifik |
| `IS_INCREMENTAL` | `true` = hanya baris baru; `false` = full run (default) |
| `PEGAWAI_FILE_PREFIX` | Prefix nama file snapshot pegawai (`data_pegawai_`); file: `data_pegawai_<DDMMYYYY>.txt` |

**Filter aktif saat ini:**
- `uka_name` exact `ASQ` → semua output
- `nama_survey` includes `Rollout` → semua output
- `ref_template_id` exact `14` (CSS Consulting) → semua output
- Plus skip otomatis nama survey yang mengandung `CSSUAI`
- Blacklist ID: `CSS-aikp2-20260252`

**Snapshot pegawai (multi-bulan):** taruh satu atau lebih `data_pegawai_<DDMMYYYY>.txt` di folder proyek. Tiap proyek memakai snapshot bulan `pelaksanaan_end`; jika bulan itu tidak ada → snapshot terakhir dengan bulan ≤ target (as-of); jika tidak ada yang ≤ → snapshot tertua + warning.
---

## File output

Nama file mengikuti tag bulan dari rentang tanggal:

| File | Isi |
|------|-----|
| `flagged_saran_{tag}.csv` | Satu baris per jawaban saran (tipe pertanyaan = 1), sudah di-flag |
| `saran_pivot_{tag}.csv` | Satu baris per responden: kolom `positif` / `negatif` / `saran` |
| `jawaban_saran_pivot_{tag}.csv` | Sama seperti `saran_pivot`, plus skor `a1`–`a15` (disisipkan setelah `bulan_selesai_pelaksanaan`) |
| `score_{tag}.csv` | Satu baris per proyek + metadata + skor |
| `score_agg_uka_{tag}.csv` | Agregasi `AVG(Nilai)` per `uka_name` |
| `log/cssReport_{tag}.log` | Salinan seluruh console log |

Jika tidak ada baris saran sama sekali, file saran / pivot / jawaban pivot **tidak dibuat**; file score dan agregasi tetap dibuat.

---

## Langkah kerja detail

### 0. Bootstrap

- Buat folder `log/`, tee `console.log/warn/error` ke file log
- Load master cabang → `branchMap`
- Discover + load semua `data_pegawai_<DDMMYYYY>.txt` → index per `YYYY-MM`
- Load CSV `*final*` → set saran/score yang sudah verified + map override cabang

### 1. Ambil proyek dari pgAdmin

1. Login (CSRF + cookie session)
2. Initialize SQL editor ke DB `brisma_202`
3. Jalankan CTE `PG_SQL`:
   - Survey jenis **CSS**, status kode **`5`** (selesai)
   - Tanggal efektif = `COALESCE(perpanjangan, tanggal asli)`
   - Filter `pelaksanaan_end` dalam rentang
   - Hitung responden Final vs total
4. Hasil: `pgMap` = `project_survey_id → metadata`
5. Fetch **allowlist PN Final** per proyek (batch 20 proyek, split/paging jika mendekati soft limit ~900 baris pgAdmin; SQL editor di-reinit tiap ~10 query)

### 2. Resolve UKER & nama group

Untuk setiap proyek, pilih `pegawaiMap` dari snapshot sesuai bulan `pelaksanaan_end` (lihat aturan as-of di atas), lalu:

**UKER supervisi (khusus RAO):**
1. Match setiap PN Final: `kostl_tx` pegawai → `brdesc` di DWH
2. Majority vote `mainbr` (≥50% + pemenang jelas)
3. Fallback: parse `BO_/KC_` dari `nama_survey`
4. Override: nilai dari CSV `*final*`

**Non-RAO** (IT Audit, Retail Audit, dll.):
- Kode/nama UKER DWH dikosongkan
- `nama_group` = majority `kostl_tx` dari PN Final

### 3. Loop ClickHouse per proyek

Untuk setiap `project_id`:

#### Saran
- Skip jika kena filter exclude / ID blacklist / tabel ClickHouse tidak ada
- Query join `{id}_source_jawaban` × `{id}_pertanyaan` di mana `tipe_pertanyaan_kode = '1'`
- Flag uraian pertanyaan:
  - mengandung `tidak anda sukai` → **negatif**
  - mengandung `anda sukai` → **positif**
  - mengandung `saran/harapan` → **saran**
  - selain itu → **tambahan**
- Filter hanya PN yang ada di allowlist Final
- Jika `IS_INCREMENTAL`, skip PN yang sudah di `*final* saran*`
- Merge metadata proyek (nama, UKA, tanggal, UKER, group)

#### Jawaban (a1–a15)
- Jika tabel `{id}_jawaban` ada: `fetchJawabanMap` ambil skor per PN (baris terbaru menang)
- Kolom yang tidak ada di tabel diisi string kosong
- Dipasangkan ke pivot nanti; jika tabel hilang → map kosong (kolom `a1`–`a15` tetap ada di output, nilainya kosong)

#### Score
- Selalu emit 1 baris metadata per proyek (kecuali exclude score)
- Jika tabel `{id}_score` ada: ambil skor terbaru (`MAX(createdAt)`), format 2 desimal
- Field skor: `Professional_Audit`, `Pelaksanaan_Kegiatan_Audit`, `SBP`, `Score`, `Nilai`
- `ref_template_id` dihapus dari baris output score

### 4. Tulis CSV

1. **flagged_saran** — flat list jawaban
2. **saran_pivot** — group by `project_id + pn_responden`:
   - RAO: isi `kode_uker` / `nama_uker` hanya jika match PN konsisten dengan supervisi proyek (anti-mutasi)
   - Non-RAO: `nama_group` dari kostl pegawai, `nama_orgeh` dari orgeh
   - Enrich kolom Region / Branch / Jabatan / JG-PG dari file pegawai
3. **jawaban_saran_pivot** — salinan pivot + `a1`…`a15` setelah `bulan_selesai_pelaksanaan`
4. **score** + **score_agg_uka**

---

## Logika flag saran (penting)

Urutan pengecekan **wajib**:

```
"tidak anda sukai"  → negatif   (dicek DULU)
"anda sukai"        → positif
"saran/harapan"     → saran
lainnya             → tambahan
```

Kalau `"anda sukai"` dicek lebih dulu, teks negatif ikut ter-flag positif.

---

## Mode incremental vs full

| `IS_INCREMENTAL` | Perilaku |
|------------------|----------|
| `false` (default) | Full extract; override cabang dari `*final*` tetap dipakai |
| `true` | Skip saran PN yang sudah di final saran; skip isi skor jika project sudah di final score |

---

## Cara menjalankan

```bash
node cssReport.js
```

Pastikan file lokal tersedia:
- `mst_dwh_branch.txt`
- satu atau lebih `data_pegawai_<DDMMYYYY>.txt`
- akses jaringan ke pgAdmin + ClickHouse (`ams-be.skai.bri.co.id`)

---

## Dependency utama

- `@clickhouse/client` — query ClickHouse
- `json2csv` — tulis CSV output
- `csv-parser` — baca pegawai & final CSV
- `fetch` bawaan Node — HTTP ke API pgAdmin

---

## Poin yang sering bikin bingung

1. **Tanggal filter = `pelaksanaan_end` efektif** (bisa dari perpanjangan), bukan tanggal buat survey. `END_DATE` **eksklusif**.
2. **Tag file memakai bulan `END_DATE`** — contoh `END_DATE = 2026-08-01` → tag `..._to_2026-08`, meski data hanya sampai sebelum 1 Agustus.
3. **Saran hanya responden Final** — sama aturan dengan hitungan skor responden.
4. **Score tetap keluar meski tanpa tabel ClickHouse** — baris metadata saja, skor kosong.
5. **`jawaban_saran_pivot` butuh saran dulu** — tanpa baris saran, file ini juga tidak dibuat; tanpa tabel `_jawaban`, kolom `a1`–`a15` kosong.
6. **RAO vs non-RAO** beda mapping cabang: RAO pakai DWH UKER; non-RAO pakai `nama_group`.
7. **pgAdmin ~1000 row limit** diantisipasi dengan batch + split + OFFSET paging + re-init SQL editor.
8. **Template 14 (Consulting) di-exclude** karena skema skor berbeda dari Assurance (template 13).
9. **Snapshot pegawai harus cocok bulan survey** — jangan andalkan satu file September untuk memetakan proyek Januari–Agustus; sediakan file per bulan (atau terima fallback as-of).

---

## Checklist baca cepat output

Setelah run sukses, cek log untuk:

- jumlah proyek dari pgAdmin
- sumber resolve UKER (`majority` / `nama_survey` / `final_override`)
- jumlah non-RAO + yang punya `nama_group`
- ringkasan pemakaian snapshot pegawai per `monthKey` (+ fallback as-of)
- ringkasan skip (no table, no saran, non-Final, exclude filter, exclude project_id)
- jumlah proyek dengan tabel `_jawaban` + match pivot↔jawaban
- path 5 file CSV yang ditulis (atau score-only jika saran kosong)
