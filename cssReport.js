import { writeFile, readFile, readdir, mkdir } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import * as fsSync from 'node:fs';
import { format } from 'node:util';
import { Parser } from 'json2csv';
import csvParser from 'csv-parser';

// ─── CONFIGURE ───────────────────────────────────────────────────────────────

// Credentials live in .env (not committed). Copy .env.example to .env and fill it in.
try {
  process.loadEnvFile();
} catch (err) {
  if (err.code !== 'ENOENT') throw err;
  console.error('❌ Missing .env file. Copy .env.example to .env and fill in your credentials.');
  process.exit(1);
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`❌ ${name} is not set in .env (see .env.example).`);
    process.exit(1);
  }
  return value;
}

// pgAdmin credentials
const BASE_URL = 'https://ams-be.skai.bri.co.id/pgadmin';
const PG_EMAIL = requireEnv('PG_EMAIL');
const PG_PASS  = requireEnv('PG_PASS');
const SGID = 1, SID = 1, DID = 43646, DB_NAME = 'brisma_202';

// ─── DATE RANGE ──────────────────────────────────────────────────────────────
// Projects whose effective pelaksanaan_end falls within [START_DATE, END_DATE)
const START_DATE = '2025-01-01';
const END_DATE   = '2026-11-01';

// ─── PROJECT EXCLUDE FILTERS ─────────────────────────────────────────────────
// Skip projects when a pgAdmin field matches any listed value.
// targets: 'score' | 'saran' | 'pivot' | 'all'  (which outputs to apply)
// match:   'exact' (default) | 'includes' (substring, case-insensitive)
// ref_template_id: 13 = CSS Assurance (kept), 14 = CSS Consulting (excluded; different score schema)
const PROJECT_EXCLUDE_FILTERS = [
  { field: 'uka_name', values: ['ASQ'], targets: ['all'] },
  { field: 'nama_survey', values: ['Rollout'], targets: ['all'], match: 'includes' },
  { field: 'ref_template_id', values: ['14'], targets: ['all'] },
  // { field: 'uka_kode', values: ['asq1', 'asq2'], targets: ['all'], match: 'exact' },
  // { field: 'nama_survey', values: ['CSSUAI'], targets: ['saran', 'pivot'], match: 'includes' },
];

// Project IDs to omit entirely (incorrect / invalid surveys).
// Use the same ID as in output CSVs and ClickHouse table prefixes (e.g. abc123_score).
const EXCLUDED_PROJECT_IDS = [
  'CSS-aikp2-20260252',
  // 'def456-project-id',
];

// Set to true to ONLY output new rows. Set to false for a full complete run 
// that preserves manually entered branch codes from previous *final*.csv files.
const IS_INCREMENTAL = false; 

// Monthly employee snapshots: data_pegawai_<DDMMYYYY>.txt (e.g. data_pegawai_10072026.txt = 10 Jul 2026).
// Each project uses the snapshot for its pelaksanaan_end month (as-of fallback if exact month missing).
const PEGAWAI_FILE_PREFIX = 'data_pegawai_';

// ─── OUTPUT FILES ─────────────────────────────────────────────────────────────
const START_MONTH      = START_DATE.slice(0, 7);
const END_MONTH        = END_DATE.slice(0, 7);
const MONTH_TAG        = START_MONTH === END_MONTH ? START_MONTH : `${START_MONTH}_to_${END_MONTH}`;
const OUT_SCORE          = `score_${MONTH_TAG}.csv`;
const OUT_SCORE_AGG      = `score_agg_uka_${MONTH_TAG}.csv`;
const OUT_SARAN          = `flagged_saran_${MONTH_TAG}.csv`;
const OUT_PIVOT          = `saran_pivot_${MONTH_TAG}.csv`;
const OUT_JAWABAN_PIVOT  = `jawaban_saran_pivot_${MONTH_TAG}.csv`;
const JAWABAN_ANSWER_COLS = Array.from({ length: 15 }, (_, i) => `a${i + 1}`);
const LOG_DIR          = 'log';
const LOG_FILE         = `${LOG_DIR}/cssReport_${MONTH_TAG}.log`;

// ─── LOG TO FILE ──────────────────────────────────────────────────────────────
function teeToLogFile(logStream) {
  const origLog   = console.log;
  const origWarn  = console.warn;
  const origError = console.error;
  const write = (fn, ...args) => {
    const line = format(...args) + '\n';
    try { logStream.write(line); } catch (_) {}
    fn.apply(console, args);
  };
  console.log   = (...args) => write(origLog, ...args);
  console.warn  = (...args) => write(origWarn, ...args);
  console.error = (...args) => write(origError, ...args);
  return () => {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
    logStream.end();
  };
}

// ─── CLICKHOUSE CLIENT (via CH-UI) ────────────────────────────────────────────
// Since the server reinstall, /clickhouse/ serves the CH-UI web app instead of
// ClickHouse's HTTP interface, so queries go through CH-UI's JSON API.
// The object below mirrors the subset of @clickhouse/client used in this script:
//   client.query({ query, format: 'JSONEachRow' }) → { json() → row objects }
//   client.close()
// Transient network failures (proxy dropping a socket, brief VPN blips) surface as
// "fetch failed" with the real code in err.cause. All CH-UI calls here are reads,
// so they are safe to retry.
const RETRIABLE_NET_CODES = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'EAI_AGAIN']);
async function fetchWithRetry(url, opts, label, attempts = 3) {
  for (let i = 1; ; i++) {
    try {
      return await fetch(url, opts);
    } catch (err) {
      const code = err.cause?.code;
      if (i >= attempts || !RETRIABLE_NET_CODES.has(code)) throw err;
      console.warn(`⚠️  ${label}: ${code} (attempt ${i}/${attempts}), retrying in ${i * 2}s...`);
      await sleep(i * 2000);
    }
  }
}

function createChUiClient({ baseUrl, username, password, connectionName }) {
  let session = null; // { cookie, connectionId }

  async function login() {
    // Resolve the connection by name — its id is regenerated when CH-UI is reinstalled
    const listRes = await fetchWithRetry(`${baseUrl}/api/auth/connections`, {}, 'CH-UI connections');
    const { connections = [] } = await listRes.json();
    const conn = connections.find(c => c.name === connectionName)
      ?? (connections.length === 1 ? connections[0] : null);
    if (!conn) {
      throw new Error(`CH-UI connection "${connectionName}" not found (available: ${connections.map(c => c.name).join(', ') || 'none'})`);
    }
    const res = await fetchWithRetry(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionId: conn.id, username, password }),
    }, 'CH-UI login');
    if (!res.ok) throw new Error(`CH-UI login failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    const cookie = res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    session = { cookie, connectionId: conn.id };
    console.log(`✅ CH-UI logged in (connection: ${conn.name})`);
  }

  async function runQuery(sql) {
    if (!session) await login();
    const res = await fetchWithRetry(`${baseUrl}/api/query/run`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': session.cookie,
        'X-CHUI-Connection': session.connectionId,
      },
      body: JSON.stringify({ query: sql }),
    }, 'CH-UI query');
    // TODO(human): handle an expired CH-UI session (HTTP 401)
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* reported below with the raw text */ }
    if (!res.ok || !body?.success) {
      const detail = body ? JSON.stringify(body.error ?? body) : `non-JSON response (${text.length} bytes): ${text.slice(0, 300)}`;
      throw new Error(`CH-UI query failed (${res.status}): ${detail.slice(0, 500)}\n   Query: ${sql.slice(0, 300)}`);
    }
    // CH-UI serializes rows with alphabetically sorted keys; restore the SELECT
    // column order from `meta` so `...row` spreads keep the table's order in CSVs.
    const cols = (body.meta ?? []).map(m => m.name);
    if (!cols.length) return body.data;
    return body.data.map(r => Object.fromEntries(cols.map(c => [c, r[c]])));
  }

  return {
    async query({ query }) {
      const rows = await runQuery(query);
      return { json: async () => rows };
    },
    async close() {
      if (!session) return;
      await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { 'Cookie': session.cookie } }).catch(() => {});
      session = null;
    },
  };
}

const client = createChUiClient({
  baseUrl: 'https://ams-be.skai.bri.co.id/clickhouse',
  username: requireEnv('CH_USER'),
  password: requireEnv('CH_PASS'),
  connectionName: 'AMS ClickHouse DB4',
});

// Full CTE from queryViaPgAdmin.js — returns all metadata fields
// pelaksanaan_end uses COALESCE(extension, original) for accuracy
const PG_SQL = `
WITH project_survey AS (
  SELECT DISTINCT id, project_survey_id, nama_survey,
    jenis_survey_kode, jenis_survey_name, is_active,
    uka_kode, uka_name, pelaksanaan_start, pelaksanaan_end,
    status_kode, status_name, ref_template_id
  FROM survey.project_survey
),
perpanjangan_survey AS (
  SELECT DISTINCT ON (survey_id)
    id, survey_id, pelaksanaan_start_to, pelaksanaan_end_to,
    status_persetujuan, status_approver, create_by, update_by, "createdAt", "updatedAt"
  FROM survey.catatan_perpanjangan
  ORDER BY survey_id, "createdAt" DESC, id DESC
),
perubahan_responden AS (
  SELECT DISTINCT ON (survey_id) *
  FROM survey.catatan_manage_responden
  ORDER BY survey_id, "createdAt" DESC, id DESC
),
jumlah_responden_final AS (
  SELECT survey_id, COUNT(*) AS jumlah_responden
  FROM survey.responden_survey
  WHERE is_active = TRUE AND status_persetujuan = 'Final'
  GROUP BY survey_id
),
jumlah_responden_total AS (
  SELECT survey_id, COUNT(*) AS jumlah_responden
  FROM survey.responden_survey WHERE is_active = TRUE
  GROUP BY survey_id
),
cte AS (
  SELECT ps.id AS survey_id, ps.project_survey_id, ps.nama_survey,
    ps.jenis_survey_name, ps.uka_kode, ps.uka_name, ps.ref_template_id,
    COALESCE(ppj.pelaksanaan_start_to, ps.pelaksanaan_start) AS pelaksanaan_start,
    COALESCE(ppj.pelaksanaan_end_to, ps.pelaksanaan_end) AS pelaksanaan_end,
    CASE WHEN pr.id  IS NOT NULL THEN TRUE ELSE FALSE END AS perubahan_responden,
    CASE WHEN ppj.id IS NOT NULL THEN TRUE ELSE FALSE END AS perpanjangan_survey,
    ps.status_kode, ps.status_name,
    COALESCE(jr.jumlah_responden, 0)  AS jumlah_responden_sudah_mengisi,
    COALESCE(jrt.jumlah_responden, 0) AS jumlah_responden_total
  FROM project_survey ps
  LEFT JOIN perpanjangan_survey    ppj ON ps.id = ppj.survey_id
  LEFT JOIN perubahan_responden    pr  ON ps.id = pr.survey_id
  LEFT JOIN jumlah_responden_final jr  ON ps.id = jr.survey_id
  LEFT JOIN jumlah_responden_total jrt ON ps.id = jrt.survey_id
  WHERE ps.jenis_survey_kode = 'CSS' AND ps.status_kode = '5'
)
SELECT * FROM cte
WHERE pelaksanaan_end >= DATE '${START_DATE}'
  AND pelaksanaan_end <  DATE '${END_DATE}'
`;

// pgAdmin query tool typically caps result sets (~1000 rows). Batch Final PN fetches
// so the allowlist is not truncated (which would empty saran/pivot for most projects).
const PGADMIN_ROW_SOFT_LIMIT = 900;
const FINAL_PN_PROJECT_BATCH = 20;
// Re-init SQL editor before this many queries on the same transId (avoids stale Success + non-array result).
const PGADMIN_QUERIES_BEFORE_REINIT = 10;

const PN_COLUMN_CANDIDATES = [
  'pn', 'pn_responden', 'personal_number', 'pernr', 'nip', 'pn_pegawai', 'nopeg',
];

/** SQL: Final active responden for a set of project_survey_id values. */
function buildFinalRespondenSql(projectIds, { limit = null, offset = 0 } = {}) {
  const inList = projectIds
    .map(id => `'${String(id).replace(/'/g, "''")}'`)
    .join(', ');
  const limitSql = limit != null
    ? `ORDER BY s.project_survey_id, rs.id LIMIT ${Number(limit)} OFFSET ${Number(offset)}`
    : '';
  return `
SELECT s.project_survey_id, rs.*
FROM survey.responden_survey rs
JOIN survey.project_survey s ON s.id = rs.survey_id
WHERE s.project_survey_id IN (${inList})
  AND s.jenis_survey_kode = 'CSS'
  AND rs.is_active = TRUE
  AND rs.status_persetujuan = 'Final'
${limitSql}
`;
}

// ─── FLAG FUNCTION ────────────────────────────────────────────────────────────
function flagUraian(value) {
  if (!value) return 'tambahan';
  const v = value.toLowerCase();
  // We must evaluate "tidak anda sukai" BEFORE "anda sukai" 
  if (v.includes('tidak anda sukai')) return 'negatif';
  if (v.includes('anda sukai')) return 'positif';
  if (v.includes('saran/harapan')) return 'saran';
  return 'tambahan';
}

// ─── pgAdmin HELPERS ──────────────────────────────────────────────────────────
function extractCookies(res) {
  const cookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie') ?? ''];
  return cookies.map(c => c.split(';')[0].trim()).filter(Boolean).join('; ');
}
function mergeCookies(...parts) {
  const map = new Map();
  parts.join('; ').split('; ').forEach(p => {
    const [k, ...v] = p.split('=');
    if (k?.trim()) map.set(k.trim(), v.join('='));
  });
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}
function apiHeaders(cookie, csrf) {
  return {
    'Cookie': cookie,
    'X-pgA-CSRFToken': csrf,
    'Content-Type': 'application/json',
    // pgAdmin's CSRF check on HTTPS rejects requests without a referrer
    'Referer': `${BASE_URL}/browser/`,
    'Origin': new URL(BASE_URL).origin,
  };
}
async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ─── LOCAL DWH BRANCH PARSER ────────────────────────────────────────────────────
async function loadBranchMap() {
  const fileData = await readFile('mst_dwh_branch.txt', 'utf8');
  const lines = fileData.split('\n');
  const map = [];
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l) continue;
    
    // Fields: "srcsys_id"|"brunit"|"region"|"rgdesc"|"rgname"|"mainbr"|"mbdesc"|"mbname"|"subbr"|"sbdesc"|"sbname"|"branch"|"brdesc"|"brname"|"bibr"
    const p = l.split('|').map(s => s.replace(/^"|"$/g, ''));
    if (p.length >= 13) {
      map.push({
        rgdesc: p[3],   // e.g. "Padang"
        mainbr: p[5],   // supervisi code
        mbdesc: p[6],   // supervisi name e.g. "KC Ambon"
        branch: p[11],  // uker code
        brdesc: p[12],  // uker name e.g. "UNIT HALABAN PAYAKUMBUH"
      });
    }
  }
  return map;
}

/** Normalize kostl_tx / branch labels for matching (UNIT 7629 LEGIAN → UNIT LEGIAN). */
function normalizeKostlLabel(value) {
  if (!value) return '';
  let s = String(value).trim().replace(/\s+/g, ' ').toUpperCase();
  s = s.replace(/\bUNIT\s+\d+\s+/g, 'UNIT ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

function extractUkaToken(uka_name) {
  return (uka_name || '').replace(/^(RAO|Regional Audit Office)\s+/i, '').toLowerCase().trim();
}

/** UKA that are not Regional Audit Office (IT Audit, Retail Audit, WHA, …). */
function isNonRaoUka(uka_name) {
  return !/^Regional\s+Audit\s+Office/i.test(String(uka_name || '').trim());
}

/** Mode of non-empty strings; require share >= 50% and a clear winner, else ''. */
function majorityString(values) {
  const votes = new Map();
  for (const raw of values || []) {
    const v = String(raw ?? '').trim();
    if (!v) continue;
    votes.set(v, (votes.get(v) || 0) + 1);
  }
  if (!votes.size) return '';
  const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const [topVal, topCount] = ranked[0];
  const secondCount = ranked[1]?.[1] ?? 0;
  const total = ranked.reduce((s, [, c]) => s + c, 0);
  if (topCount / total >= 0.5 && topCount > secondCount) return topVal;
  return '';
}

/**
 * For non-RAO projects: nama_group = majority kostl_tx among Final PNs.
 * RAO projects: nama_group stays empty (UKER DWH columns used instead).
 */
function resolveProjectGroup({ finalPns, pegawaiMap, uka_name }) {
  if (!isNonRaoUka(uka_name)) {
    return { nama_group: '', source: 'rao' };
  }
  const kostls = [];
  for (const pn of finalPns || []) {
    const peg = pegawaiMap.get(normalizePn(pn));
    if (peg?.kostl_tx) kostls.push(peg.kostl_tx);
  }
  const nama_group = majorityString(kostls);
  return { nama_group, source: nama_group ? 'majority_kostl' : 'empty' };
}

/**
 * Match pegawai kostl_tx → mst_dwh_branch.brdesc.
 * Multi-match: filter by uka→rgdesc, boost if mbdesc ≈ btrtl_tx.
 * Alias: REGIONAL OFFICE <wilayah> → KANWIL <wilayah> (DWH naming).
 */
function matchKostlToBranch(kostl_tx, btrtl_tx, uka_name, branchMap) {
  let needle = normalizeKostlLabel(kostl_tx);
  if (!needle || needle.length < 2) return null;

  // REGIONAL OFFICE JAYAPURA → KANWIL JAYAPURA
  if (needle.startsWith('REGIONAL OFFICE ')) {
    needle = 'KANWIL ' + needle.slice('REGIONAL OFFICE '.length).trim();
  }

  const ukaToken = extractUkaToken(uka_name);
  const btrtlNorm = normalizeKostlLabel(btrtl_tx || '');
  const needleCore = needle.replace(/^(UNIT|KCP|KK|KC|KANWIL|REGIONAL OFFICE)\s+/, '').trim();

  let candidates = [];
  for (const b of branchMap) {
    if (!b.brdesc) continue;
    const br = normalizeKostlLabel(b.brdesc);
    let score = 0;
    if (br === needle) score = 100;
    else if (br.startsWith(needle + ' ') || br.startsWith(needle)) score = 80;
    else if (br.includes(needle)) score = 60;
    else if (needleCore.length >= 4 && br.includes(needleCore)) score = 40;
    else continue;

    score -= Math.abs(br.length - needle.length) * 0.01;
    candidates.push({ branch: b, score });
  }
  if (!candidates.length) return null;

  if (candidates.length > 1 && ukaToken) {
    const filtered = candidates.filter(c =>
      (c.branch.rgdesc || '').toLowerCase().includes(ukaToken),
    );
    if (filtered.length) candidates = filtered;
  }

  if (btrtlNorm) {
    for (const c of candidates) {
      const mb = normalizeKostlLabel(c.branch.mbdesc || '');
      const mbCore = mb.replace(/^KC\s+/, '');
      const btrtlCore = btrtlNorm.replace(/^KC\s+/, '');
      if (mb === btrtlNorm || mb.includes(btrtlNorm) || btrtlNorm.includes(mbCore) || mbCore.includes(btrtlCore)) {
        c.score += 15;
      }
    }
  }

  candidates.sort((a, b) =>
    b.score - a.score || String(a.branch.brdesc).length - String(b.branch.brdesc).length,
  );
  const best = candidates[0].branch;
  return {
    kode_uker: best.branch,
    nama_uker: best.brdesc,
    kode_uker_supervisi: best.mainbr,
    nama_uker_supervisi: best.mbdesc,
    rgdesc: best.rgdesc,
  };
}

/**
 * Resolve project-level supervisi UKER:
 * 1) majority mainbr among Final PN pegawai matches (share >= 50%, clear winner)
 * 2) fallback extractBranchData(nama_survey)
 * 3) *final*.csv override
 * Also returns per-PN matches for consistency gate on pivot kode_uker.
 */
function resolveProjectUker({
  projectId,
  finalPns,
  pegawaiMap,
  branchMap,
  nama_survey,
  uka_name,
  verifiedOverride,
}) {
  const votes = new Map();
  const pnMatches = new Map();

  for (const pn of finalPns || []) {
    const pnKey = normalizePn(pn);
    const peg = pegawaiMap.get(pnKey);
    if (!peg) continue;
    const m = matchKostlToBranch(peg.kostl_tx, peg.btrtl_tx, uka_name, branchMap);
    if (!m) continue;
    pnMatches.set(pnKey, m);
    const key = String(m.kode_uker_supervisi ?? '');
    if (!key) continue;
    if (!votes.has(key)) {
      votes.set(key, {
        count: 0,
        kode_uker_supervisi: m.kode_uker_supervisi,
        nama_uker_supervisi: m.nama_uker_supervisi,
      });
    }
    votes.get(key).count++;
  }

  let supervisi = {
    kode_uker_supervisi: null,
    nama_uker_supervisi: null,
    source: 'none',
  };

  const ranked = [...votes.values()].sort((a, b) => b.count - a.count);
  const totalMatched = ranked.reduce((s, v) => s + v.count, 0);
  if (totalMatched > 0) {
    const top = ranked[0];
    const second = ranked[1];
    const share = top.count / totalMatched;
    const clearWinner = share >= 0.5 && (!second || top.count > second.count);
    if (clearWinner) {
      supervisi = {
        kode_uker_supervisi: top.kode_uker_supervisi,
        nama_uker_supervisi: top.nama_uker_supervisi,
        source: 'majority',
      };
    }
  }

  if (supervisi.kode_uker_supervisi == null || supervisi.kode_uker_supervisi === '') {
    const fb = extractBranchData(nama_survey, uka_name, branchMap);
    supervisi = {
      kode_uker_supervisi: fb.kode_cabang,
      nama_uker_supervisi: fb.nama_cabang,
      source: 'nama_survey',
    };
  }

  if (verifiedOverride) {
    const kode = verifiedOverride.kode_uker_supervisi || verifiedOverride.kode_cabang;
    const nama = verifiedOverride.nama_uker_supervisi || verifiedOverride.nama_cabang;
    if (kode || nama) {
      supervisi = {
        kode_uker_supervisi: kode || supervisi.kode_uker_supervisi,
        nama_uker_supervisi: nama || supervisi.nama_uker_supervisi,
        source: 'final_override',
      };
    }
  }

  return { projectId, supervisi, pnMatches, matchedCount: pnMatches.size };
}

/** Split PascalCase / spaced labels into lowercase tokens (len > 1). */
function tokenizeBranchLabel(value) {
  if (!value) return [];
  return String(value)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(t => t.length > 1);
}

/** Fallback: parse BO/KC from nama_survey + uka → mainbr/mbdesc. */
function extractBranchData(nama_survey, uka_name, branchMap) {
  // Full BO/KC token after prefix until next underscore (keeps HarapanIndah / Siliwangi)
  const cabangRawMatches = String(nama_survey || '').match(
    /(?:BO_|BO|KC_|KC|KANCA_|KANCA|Branch[\s_]?Office_?)([A-Za-z]+)(?:_|$)/i,
  );
  const cabangTokens = cabangRawMatches ? tokenizeBranchLabel(cabangRawMatches[1]) : [];
  const cabangRaw = cabangTokens.join(' ');

  // Extract region name from project name if available (e.g. AuditRegion3Padang)
  const regionRawMatches = String(nama_survey || '').match(/.*(?:Region|Kanwil|Wilayah)\s*(\d*\s*[A-Za-z]+).*/i);
  let regionFromProject = regionRawMatches ? regionRawMatches[1] : '';
  regionFromProject = regionFromProject.replace(/([a-z])([A-Z][a-z])/g, '$1 $2').toLowerCase().replace(/\d/g, '').trim();

  // Original uka extraction from uka_name
  const ukaRawStr = uka_name || '';
  const ukaRaw = ukaRawStr.replace(/^(RAO|Regional Audit Office)\s+/i, '').toLowerCase().trim();
  const ukaTokens = tokenizeBranchLabel(ukaRaw);

  let bestMatch = null;
  let highestScore = -Infinity;

  for (const branch of branchMap) {
    if (!branch.mbdesc || !cabangTokens.length) continue;

    const mbdescLower = String(branch.mbdesc).toLowerCase().replace(/^kc\s+/, '').trim();
    const mbTokens = tokenizeBranchLabel(mbdescLower);
    if (!mbTokens.length) continue;

    const exactMb = mbdescLower === cabangRaw
      || (mbTokens.length === cabangTokens.length && mbTokens.every((t, i) => t === cabangTokens[i]));
    // Multi-token survey names only: avoid "bekasi" matching "bekasi harapan indah" via includes
    const phraseInMb = cabangTokens.length >= 2 && mbdescLower.includes(cabangRaw);
    const cabangSubsetOfMb = cabangTokens.length >= 2 && cabangTokens.every(t => mbTokens.includes(t));
    // Only allow mb⊂cabang when mb has 2+ tokens — blocks "bekasi" & "liwa"⊂"siliwangi"
    const mbSubsetOfCabang = mbTokens.length >= 2 && mbTokens.every(t => cabangTokens.includes(t));

    if (!exactMb && !phraseInMb && !cabangSubsetOfMb && !mbSubsetOfCabang) continue;

    let score = 0;
    if (exactMb) score += 100;
    if (phraseInMb) score += 50;
    if (cabangSubsetOfMb) score += 40 + cabangTokens.length * 8;
    if (mbSubsetOfCabang) score += 8 + mbTokens.length * 2;
    // Prefer more specific (longer) mbdesc — fixes KC Bekasi vs KC Bekasi Harapan Indah
    score += Math.min(mbdescLower.length, 48) * 0.25;

    const rgdescLower = (branch.rgdesc || '').toLowerCase();
    if (ukaRaw && rgdescLower.includes(ukaRaw)) score += 2;
    if (ukaTokens.length && ukaTokens.some(t => rgdescLower.includes(t))) score += 2;
    if (regionFromProject && rgdescLower.includes(regionFromProject)) score += 3;
    // Soft map Jakarta ↔ DKI
    if (
      (ukaRaw.includes('jakarta') || regionFromProject.includes('jakarta')) &&
      /dki/.test(rgdescLower)
    ) {
      score += 2;
    }

    if (score > highestScore) {
      highestScore = score;
      bestMatch = branch;
    }
  }

  if (bestMatch) {
    return { kode_cabang: bestMatch.mainbr, nama_cabang: bestMatch.mbdesc, nama_rao: bestMatch.rgdesc };
  }
  return { kode_cabang: null, nama_cabang: null, nama_rao: null };
}

// ─── VERIFIED DATA EXTRACTOR ──────────────────────────────────────────────────
function normalizePn(pn) {
  if (!pn) return '';
  const s = String(pn).trim();
  if (/^\d+$/.test(s)) {
    return s.replace(/^0+/, '') || '0';
  }
  return s;
}

/** Pick PN from a responden_survey row (column name varies by schema). */
function extractPnFromRespondenRow(row) {
  if (!row || typeof row !== 'object') return '';
  for (const key of PN_COLUMN_CANDIDATES) {
    if (row[key] != null && String(row[key]).trim() !== '') {
      return normalizePn(row[key]);
    }
  }
  for (const [k, v] of Object.entries(row)) {
    if (k === 'project_survey_id' || k === 'survey_id' || k === 'id') continue;
    if (/^(pn|pernr|personal|nip)/i.test(k) && v != null && String(v).trim() !== '') {
      return normalizePn(v);
    }
  }
  return '';
}

/** Poll pgAdmin until Success; returns row objects. */
async function pollPgQuery(session, csrf, transId, label = 'query') {
  for (let i = 0; i < 60; i++) {
    await sleep(2000);
    const rawText = await (await fetch(`${BASE_URL}/sqleditor/poll/${transId}`, { headers: apiHeaders(session, csrf) })).text();
    let pd;
    try {
      pd = JSON.parse(rawText);
    } catch (_) {
      throw new Error(`pgAdmin ${label}: poll returned non-JSON: ${rawText.slice(0, 200)}`);
    }
    if (pd?.data?.status === 'Success') {
      const rawResult = pd.data.result;
      if (rawResult == null) {
        console.log(`✅ pgAdmin ${label}: 0 rows`);
        return [];
      }
      // pgAdmin returns PostgreSQL command tag (e.g. "SELECT 0") when a SELECT yields no rows
      if (typeof rawResult === 'string' && /^SELECT\s+\d+$/i.test(rawResult.trim())) {
        const n = Number(rawResult.trim().match(/^SELECT\s+(\d+)$/i)[1]);
        console.log(`✅ pgAdmin ${label}: 0 rows (command tag ${rawResult.trim()})`);
        return [];
      }
      if (!Array.isArray(rawResult)) {
        const snippet = JSON.stringify(rawResult).slice(0, 300);
        console.warn(
          `⚠️  pgAdmin ${label}: Success but result is ${typeof rawResult} (not array): ${snippet}`,
        );
        const err = new Error(`pgAdmin ${label}: unexpected result shape (${typeof rawResult})`);
        err.code = 'PGADMIN_BAD_RESULT';
        throw err;
      }
      const cols = pd.data.colinfo?.map(c => c.name) ?? [];
      const rows = rawResult.map(row => Object.fromEntries(cols.map((c, i) => [c, row[i]])));
      console.log(`✅ pgAdmin ${label}: ${rows.length} rows`);
      return rows;
    }
    if (pd?.data?.status === 'Error' || pd?.data?.status === 'Failure') {
      throw new Error(`pgAdmin ${label} failed: ${JSON.stringify(pd?.data?.result ?? pd?.data ?? pd).slice(0, 300)}`);
    }
    console.log(`  polling ${label} ${i + 1}: ${pd?.data?.status ?? 'unknown'}`);
  }
  throw new Error(`pgAdmin ${label} polling timed out`);
}

async function startPgSql(session, csrf, transId, sql) {
  const startRes = await fetch(`${BASE_URL}/sqleditor/query_tool/start/${transId}`, {
    method: 'POST', headers: apiHeaders(session, csrf), body: JSON.stringify({ sql }),
  });
  if (!startRes.ok) {
    throw new Error(`pgAdmin start failed: ${await startRes.text().then(t => t.slice(0, 200))}`);
  }
}

/** Open a fresh pgAdmin SQL editor transaction. */
async function initSqlEditor(session, csrf) {
  // Numeric transId — pgAdmin path segment expects a number-like id
  const transId = Date.now() * 1000 + Math.floor(Math.random() * 1000);
  const initRes = await fetch(`${BASE_URL}/sqleditor/initialize/sqleditor/${transId}/${SGID}/${SID}/${DID}`, {
    method: 'POST', headers: apiHeaders(session, csrf),
    body: JSON.stringify({ user: requireEnv('PG_DB_USER'), role: '', dbname: DB_NAME }),
  });
  if (!initRes.ok) {
    throw new Error(`Init failed: ${await initRes.text().then(t => t.slice(0, 1000))}`);
  }
  return transId;
}

/**
 * Fetch Final PN allowlist in batches to avoid pgAdmin ~1000-row truncation.
 * Re-inits the SQL editor periodically and retries once on bad result shape.
 * @returns {Promise<Map<string, Set<string>>>} project_id → Set(normalized PN)
 */
async function fetchFinalPnAllowlist(session, csrf, transId, pgMap) {
  const finalPnByProject = new Map();
  let finalPnTotal = 0;
  let missingPnCols = 0;
  let sampleKeysLogged = false;
  let queryCount = 0;
  const ctx = { session, csrf, transId };

  async function reinitTrans(reason) {
    console.log(`🔄 Re-initializing pgAdmin SQL editor (${reason})...`);
    ctx.transId = await initSqlEditor(ctx.session, ctx.csrf);
    queryCount = 0;
  }

  async function runQuery(sql, label) {
    if (queryCount >= PGADMIN_QUERIES_BEFORE_REINIT) {
      await reinitTrans(`after ${queryCount} queries on same transId`);
    }
    let lastErr;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await startPgSql(ctx.session, ctx.csrf, ctx.transId, sql);
        queryCount++;
        return await pollPgQuery(ctx.session, ctx.csrf, ctx.transId, label);
      } catch (err) {
        lastErr = err;
        const retriable = err?.code === 'PGADMIN_BAD_RESULT'
          || /pgAdmin start failed/i.test(err?.message || '');
        if (retriable && attempt < 2) {
          console.warn(`⚠️  ${label} failed (${err.message}) — retrying with fresh SQL editor...`);
          await reinitTrans('retry after bad result / start failure');
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  function ingestRows(rows) {
    for (const row of rows) {
      const projectId = row.project_survey_id;
      if (!projectId || !pgMap.has(projectId)) continue;
      if (!sampleKeysLogged) {
        console.log(`   Final responden columns: ${Object.keys(row).join(', ')}`);
        sampleKeysLogged = true;
      }
      const pn = extractPnFromRespondenRow(row);
      if (!pn) {
        missingPnCols++;
        continue;
      }
      if (!finalPnByProject.has(projectId)) finalPnByProject.set(projectId, new Set());
      finalPnByProject.get(projectId).add(pn);
      finalPnTotal++;
    }
  }

  async function fetchChunk(ids) {
    if (!ids.length) return;

    const sql = buildFinalRespondenSql(ids);
    const rows = await runQuery(sql, `final responden batch (${ids.length} project(s))`);

    // Near pgAdmin cap with multiple projects → split and retry
    if (rows.length >= PGADMIN_ROW_SOFT_LIMIT && ids.length > 1) {
      console.warn(
        `⚠️  Final responden batch returned ${rows.length} rows (near limit) — splitting ${ids.length} projects`,
      );
      const mid = Math.ceil(ids.length / 2);
      await fetchChunk(ids.slice(0, mid));
      await fetchChunk(ids.slice(mid));
      return;
    }

    // Single project still near limit → page with OFFSET
    if (rows.length >= PGADMIN_ROW_SOFT_LIMIT && ids.length === 1) {
      console.warn(
        `⚠️  ${ids[0]}: ${rows.length}+ Final rows — paging with OFFSET to avoid truncation`,
      );
      let offset = 0;
      const pageSize = PGADMIN_ROW_SOFT_LIMIT;
      for (;;) {
        const pageSql = buildFinalRespondenSql(ids, { limit: pageSize, offset });
        const page = await runQuery(pageSql, `final responden page ${ids[0]} offset=${offset}`);
        ingestRows(page);
        if (page.length < pageSize) break;
        offset += pageSize;
      }
      return;
    }

    ingestRows(rows);
  }

  const projectIds = [...pgMap.keys()];
  console.log(`📋 Fetching Final PN allowlist in batches of ${FINAL_PN_PROJECT_BATCH} (${projectIds.length} projects)...`);
  for (let i = 0; i < projectIds.length; i += FINAL_PN_PROJECT_BATCH) {
    await fetchChunk(projectIds.slice(i, i + FINAL_PN_PROJECT_BATCH));
  }

  console.log(`✅ Final responden allowlist: ${finalPnTotal} PN across ${finalPnByProject.size} projects`);
  if (missingPnCols > 0) {
    console.warn(`⚠️  ${missingPnCols} Final responden rows had no recognizable PN column`);
  }
  if (projectIds.length > 0 && finalPnTotal === 0) {
    throw new Error('Could not extract any PN from responden_survey for Final allowlist');
  }

  const projectsMissingAllowlist = projectIds.filter(id => !finalPnByProject.has(id));
  if (projectsMissingAllowlist.length > 0) {
    console.warn(
      `⚠️  ${projectsMissingAllowlist.length} project(s) have 0 Final PN in allowlist (score may still show Final count)`,
    );
  }

  return finalPnByProject;
}

/** @param {Record<string, unknown>} pgRow @param {'score'|'saran'|'pivot'} target */
function isProjectExcluded(pgRow, target) {
  if (!PROJECT_EXCLUDE_FILTERS?.length) return false;

  for (const rule of PROJECT_EXCLUDE_FILTERS) {
    const targets = rule.targets ?? ['score'];
    if (!targets.includes('all') && !targets.includes(target)) continue;

    const field = rule.field;
    if (!field) continue;

    const raw = pgRow[field];
    const val = (raw ?? '').toString().trim();
    const values = Array.isArray(rule.values) ? rule.values : [rule.values];
    const match = rule.match ?? 'exact';

    for (const v of values) {
      const needle = String(v ?? '').trim();
      if (!needle) continue;
      if (match === 'includes') {
        if (val.toLowerCase().includes(needle.toLowerCase())) return { rule, value: needle };
      } else if (val.toLowerCase() === needle.toLowerCase()) {
        return { rule, value: needle };
      }
    }
  }
  return null;
}

const excludedProjectIdSet = new Set(
  EXCLUDED_PROJECT_IDS.map(id => String(id).trim()).filter(Boolean),
);

function isProjectIdExcluded(projectId) {
  return excludedProjectIdSet.has(String(projectId ?? '').trim());
}

function sniffCsvDelimiter(filePath) {
  try {
    const buf = Buffer.alloc(512);
    const fd = fsSync.openSync(filePath, 'r');
    fsSync.readSync(fd, buf, 0, 512, 0);
    fsSync.closeSync(fd);
    const line = buf.toString().split('\n')[0];
    if (line.includes('|')) return '|';
    if (line.includes(';')) return ';';
  } catch (_) {}
  return ',';
}

function stripCsvQuotes(v) {
  if (v == null || v === '') return '';
  return String(v).replace(/^["']|["']$/g, '').trim();
}

/** Parse data_pegawai_<DDMMYYYY>.txt → { monthKey: 'YYYY-MM', fileDate: 'YYYY-MM-DD', path }. */
function parsePegawaiSnapshotFilename(filename) {
  const prefix = PEGAWAI_FILE_PREFIX;
  if (!filename.startsWith(prefix) || !filename.toLowerCase().endsWith('.txt')) return null;
  const stem = filename.slice(prefix.length, -4); // strip prefix + .txt
  const m = stem.match(/^(\d{2})(\d{2})(\d{4})$/);
  if (!m) return null;
  const [, dd, mm, yyyy] = m;
  const day = Number(dd), month = Number(mm), year = Number(yyyy);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return {
    path: filename,
    monthKey: `${yyyy}-${mm}`,
    fileDate: `${yyyy}-${mm}-${dd}`,
  };
}

/** Discover all data_pegawai_DDMMYYYY.txt in cwd; one entry per monthKey (latest fileDate wins). */
async function discoverPegawaiSnapshots() {
  const files = await readdir('.');
  const byMonth = new Map(); // monthKey → { monthKey, fileDate, path }
  for (const file of files) {
    const parsed = parsePegawaiSnapshotFilename(file);
    if (!parsed) continue;
    const prev = byMonth.get(parsed.monthKey);
    if (!prev || parsed.fileDate > prev.fileDate) {
      byMonth.set(parsed.monthKey, parsed);
    }
  }
  return [...byMonth.values()].sort((a, b) => a.monthKey.localeCompare(b.monthKey));
}

async function loadPegawaiMapFromFile(filePath) {
  const pegawaiMap = new Map();
  const delim = sniffCsvDelimiter(filePath);
  await new Promise((resolve, reject) => {
    createReadStream(filePath)
      .pipe(csvParser({
        separator: delim,
        mapHeaders: ({ header }) =>
          header.replace(/^\uFEFF/g, '').replace(/^["']|["']$/g, '').trim().toLowerCase(),
      }))
      .on('data', (row) => {
        const pernr = normalizePn(stripCsvQuotes(row.pernr));
        if (!pernr || pegawaiMap.has(pernr)) return;
        const btrtl = stripCsvQuotes(row.btrtl_tx);
        const kostl = stripCsvQuotes(row.kostl_tx);
        const orgeh = stripCsvQuotes(row.orgeh_tx);
        pegawaiMap.set(pernr, {
          btrtl_tx: btrtl,
          kostl_tx: kostl,
          orgeh_tx: orgeh,
          'Region Responden': stripCsvQuotes(row.werks_tx),
          'Main Branch/Office Responden': btrtl,
          'Branch/Office Responden': kostl,
          'Orgeh Responden': orgeh,
          'Jabatan Responden': stripCsvQuotes(row.stell_tx),
          'JG/PG Responden': stripCsvQuotes(row.jgpg),
        });
      })
      .on('end', resolve)
      .on('error', reject);
  });
  return pegawaiMap;
}

/**
 * Load all discovered snapshots.
 * Returns { snapshots: [{monthKey,fileDate,path,map}], byMonth: Map<monthKey, entry> }
 */
async function loadAllPegawaiSnapshots() {
  const discovered = await discoverPegawaiSnapshots();
  if (discovered.length === 0) {
    throw new Error(
      `No pegawai snapshot files found. Expected ${PEGAWAI_FILE_PREFIX}<DDMMYYYY>.txt in the project folder.`,
    );
  }
  const snapshots = [];
  for (const meta of discovered) {
    const map = await loadPegawaiMapFromFile(meta.path);
    snapshots.push({ ...meta, map });
    console.log(`   📂 ${meta.path} → ${meta.monthKey} (${map.size} employees)`);
  }
  const byMonth = new Map(snapshots.map(s => [s.monthKey, s]));
  return { snapshots, byMonth };
}

/** Normalize pelaksanaan_end (ISO / YYYY-MM-DD / YYYY/MM/DD) → 'YYYY-MM' or ''. */
function monthKeyFromPelaksanaanEnd(pelaksanaanEnd) {
  if (!pelaksanaanEnd) return '';
  const s = String(pelaksanaanEnd).trim().replace(/\//g, '-');
  const m = s.match(/^(\d{4})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}` : '';
}

/**
 * Pick pegawai map for a project's pelaksanaan_end month.
 * Exact month → else latest monthKey ≤ target (as-of) → else oldest available (with reason).
 */
function resolvePegawaiMapForPelaksanaanEnd(pelaksanaanEnd, { snapshots, byMonth }) {
  const targetMonth = monthKeyFromPelaksanaanEnd(pelaksanaanEnd);
  if (!snapshots?.length) {
    return { map: new Map(), monthKey: '', file: '', fallbackReason: 'no_snapshots' };
  }

  if (targetMonth && byMonth.has(targetMonth)) {
    const s = byMonth.get(targetMonth);
    return { map: s.map, monthKey: s.monthKey, file: s.path, fallbackReason: null };
  }

  if (targetMonth) {
    let best = null;
    for (const s of snapshots) {
      if (s.monthKey <= targetMonth) best = s;
      else break; // snapshots sorted ascending by monthKey
    }
    if (best) {
      return {
        map: best.map,
        monthKey: best.monthKey,
        file: best.path,
        fallbackReason: `as_of_le_${targetMonth}`,
      };
    }
  }

  const oldest = snapshots[0];
  return {
    map: oldest.map,
    monthKey: oldest.monthKey,
    file: oldest.path,
    fallbackReason: targetMonth ? `no_snapshot_le_${targetMonth}_use_oldest` : 'missing_pelaksanaan_end_use_oldest',
  };
}

async function loadVerifiedData() {
  const verifiedSaran = new Set();
  const verifiedScore = new Set();
  const verifiedBranches = new Map();
  
  try {
    const files = await readdir('.');
    for (const file of files) {
      if (!file.includes('final') || !file.endsWith('.csv')) continue;
      
      const isSaran = file.includes('saran') || file.includes('flagged_saran');
      const isScore = file.includes('score');

      // Sniff delimiter
      let delim = ',';
      try {
          const buf = Buffer.alloc(512);
          const fd = fsSync.openSync(file, 'r');
          fsSync.readSync(fd, buf, 0, 512, 0);
          fsSync.closeSync(fd);
          const line = buf.toString().split('\n')[0];
          if (line.includes('|')) delim = '|';
          if (line.includes(';')) delim = ';';
      } catch (e) {}

      await new Promise((resolve, reject) => {
        createReadStream(file)
          .pipe(csvParser({ 
            separator: delim, 
            mapHeaders: ({ header }) => header.replace(/^\uFEFF/g, '').replace(/^["']|["']$/g, '').trim().toLowerCase()
          }))
          .on('data', (row) => {
             const projectId = row['project_id'] || row['project_survey_id'];
             if (!projectId) return;

             const kodeSupervisi =
               row['kode_uker_supervisi'] || row['kode_cabang'] || row['kode cabang'];
             const namaSupervisi =
               row['nama_uker_supervisi'] || row['nama_cabang'] || row['nama cabang'];
             const kodeUker = row['kode_uker'] || null;
             const namaUker = row['nama_uker'] || null;
             if (kodeSupervisi || namaSupervisi || kodeUker || namaUker) {
               verifiedBranches.set(projectId, {
                 kode_uker_supervisi: kodeSupervisi || null,
                 nama_uker_supervisi: namaSupervisi || null,
                 kode_uker: kodeUker || null,
                 nama_uker: namaUker || null,
                 // aliases for older final CSVs / resolveProjectUker
                 kode_cabang: kodeSupervisi || null,
                 nama_cabang: namaSupervisi || null,
               });
             }

             if (isSaran) {
               const pnResp = row['pn_responden'] || row['pn responden'];
               if (pnResp) {
                 verifiedSaran.add(`${projectId}_${normalizePn(pnResp)}`);
               }
             } else if (isScore) {
               verifiedScore.add(projectId);
             }
          })
          .on('end', resolve)
          .on('error', reject);
      });
    }
  } catch (err) {
    console.warn(`⚠️  Could not read verified data: ${err.message}`);
  }
  
  return { verifiedSaran, verifiedScore, verifiedBranches };
}

// ─── STEP 1: Fetch project IDs + Final responden PNs from pgAdmin ─────────────
async function fetchProjectIdsFromPgAdmin(branchMap, _verifiedBranches) {
  console.log('🔐 Logging into pgAdmin ...');
  const loginPageRes = await fetch(`${BASE_URL}/login`);
  const cookie1 = extractCookies(loginPageRes);
  const csrf = (await loginPageRes.text()).match(/['"]csrfToken['"]\s*:\s*['"]([^'"]+)['"]/)?.[1] ?? '';
  if (!csrf) throw new Error('CSRF token not found');

  const loginRes = await fetch(`${BASE_URL}/authenticate/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': cookie1, 'X-pgA-CSRFToken': csrf, 'Referer': `${BASE_URL}/login` },
    body: new URLSearchParams({ email: PG_EMAIL, password: PG_PASS, csrf_token: csrf }),
    redirect: 'manual',
  });
  let session = mergeCookies(cookie1, extractCookies(loginRes));
  let redirectUrl = loginRes.headers.get('location');
  let hop = 0;
  while (redirectUrl && hop < 5) {
    if (!redirectUrl.startsWith('http')) redirectUrl = `https://ams-be.skai.bri.co.id${redirectUrl}`;
    const h = await fetch(redirectUrl, { headers: { Cookie: session }, redirect: 'manual' });
    const hc = extractCookies(h); if (hc) session = mergeCookies(session, hc);
    redirectUrl = h.headers.get('location'); hop++;
  }
  console.log('✅ pgAdmin logged in');

  const transId = await initSqlEditor(session, csrf);

  await startPgSql(session, csrf, transId, PG_SQL);
  const rows = await pollPgQuery(session, csrf, transId, 'projects');

  // Return a Map: project_survey_id → full pgAdmin row
  const pgMap = new Map();
  for (const row of rows) {
    if (row.project_survey_id) {
       // Filter out any projects with "CSSUAI" in nama_survey
       if (row.nama_survey && row.nama_survey.toLowerCase().includes('cssuai')) {
         continue;
       }
       
       if (row.uka_name) {
         row.uka_name = row.uka_name.replace(/\bRAO\b/gi, 'Regional Audit Office');
       }

       // Survey-based hint only for nama_rao; supervisi UKER resolved later via pegawai majority
       const branchHint = extractBranchData(row.nama_survey, row.uka_name, branchMap);
       row.nama_rao = branchHint.nama_rao;

       pgMap.set(row.project_survey_id, row);
    }
  }
  console.log(`✅ pgAdmin returned ${pgMap.size} projects after filtering`);

  // Allowlist: project_id → Set(normalized PN) for status_persetujuan = Final
  // Batched to avoid pgAdmin ~1000-row truncation on a single dump query.
  const finalPnByProject = await fetchFinalPnAllowlist(session, csrf, transId, pgMap);

  return { pgMap, finalPnByProject };
}

// ─── STEP 2: For a project, fetch saran rows from ClickHouse ─────────────────
async function fetchSaranRows(projectId) {
  const source     = `${projectId}_source_jawaban`;
  const pertanyaan = `${projectId}_pertanyaan`;

  const q = `
    SELECT
      '${source}'  AS table_source,
      '${projectId}' AS project_id,
      source.id,
      source.pn_responden,
      source.nama_responden,
      source.pertanyaan_id,
      replace(replace(source.text, '\\n', ''), '\\r', '') AS saran,
      pertanyaan.id AS id_pertanyaan,
      pertanyaan.tipe_pertanyaan_kode,
      pertanyaan.uraian
    FROM project_survey.\`${source}\` AS source
    LEFT JOIN project_survey.\`${pertanyaan}\` AS pertanyaan
      ON pertanyaan.id = source.pertanyaan_id
    WHERE pertanyaan.tipe_pertanyaan_kode = '1'
    ORDER BY source.nama_responden
  `;
  const res  = await client.query({ query: q, format: 'JSONEachRow' });
  const rows = await res.json();
  return rows.map(r => ({ ...r, flag: flagUraian(r.uraian) }));
}

// ─── STEP 2b: Fetch skor jawaban a1–a15 per responden from {projectId}_jawaban ─
// Returns Map<normalizedPn, { a1..a15 }>. Missing answer columns are filled with ''.
// Caller should skip when the table is absent from SHOW TABLES.
async function fetchJawabanMap(projectId) {
  const table = `${projectId}_jawaban`;

  const descRes = await client.query({
    query: `DESCRIBE TABLE project_survey.\`${table}\``,
    format: 'JSONEachRow',
  });
  const availableCols = new Set((await descRes.json()).map(c => c.name));
  const answerCols = JAWABAN_ANSWER_COLS.filter(c => availableCols.has(c));

  const orderParts = [];
  if (availableCols.has('updatedAt')) orderParts.push('updatedAt DESC');
  if (availableCols.has('createdAt')) orderParts.push('createdAt DESC');
  const orderBy = orderParts.length > 0 ? `ORDER BY ${orderParts.join(', ')}` : '';

  const selectCols = ['pn_responden', ...answerCols];
  const q = `
    SELECT ${selectCols.join(', ')}
    FROM project_survey.\`${table}\`
    ${orderBy}
  `;
  const res  = await client.query({ query: q, format: 'JSONEachRow' });
  const rows = await res.json();

  const map = new Map();
  for (const r of rows) {
    const pn = normalizePn(r.pn_responden);
    if (!pn || map.has(pn)) continue; // first row wins (latest, due to ORDER BY)
    const answers = {};
    for (const col of JAWABAN_ANSWER_COLS) {
      answers[col] = r[col] != null && r[col] !== '' ? r[col] : '';
    }
    map.set(pn, answers);
  }
  return map;
}

// ─── DATE FORMATTER ───────────────────────────────────────────────────────────
// Outputs YYYY/MM/DD — matches what Excel produces when it saves CSV,
// so the format stays consistent after editing. Tell Superset timestamp format = %Y/%m/%d
function formatDate(val) {
  if (!val) return val;
  return String(val).slice(0, 10).replace(/-/g, '/');
}
// Returns { tahun, bulan } extracted from a YYYY/MM/DD string (or null-safe)
function dateParts(dateStr) {
  if (!dateStr) return { tahun: '', bulan: '' };
  const parts = String(dateStr).split('/');
  return { tahun: parts[0] ?? '', bulan: parts[1] ?? '' };
}

// ─── STEP 3: For a project, fetch score fields from ClickHouse only ──────────
// pgAdmin fields (pelaksanaan_end, nama_survey, uka_name, etc.) are merged in main loop
async function fetchScoreRow(projectId) {
  const scoreTable = `${projectId}_score`;
  const q = `
    SELECT
      '${projectId}' AS project_id,
      any(s.id)                         AS score_id,
      any(s.createdAt)                  AS score_createdAt,
      any(s.Professional_Audit)         AS Professional_Audit,
      any(s.Pelaksanaan_Kegiatan_Audit) AS Pelaksanaan_Kegiatan_Audit,
      any(s.SBP)                        AS SBP,
      any(s.Score)                      AS Score,
      any(s.Nilai)                      AS Nilai
    FROM project_survey.\`${scoreTable}\` AS s
    WHERE s.createdAt = (SELECT MAX(createdAt) FROM project_survey.\`${scoreTable}\`)
    GROUP BY s.Score, s.Nilai, s.Professional_Audit, s.Pelaksanaan_Kegiatan_Audit, s.SBP
    LIMIT 1
  `;
  const res  = await client.query({ query: q, format: 'JSONEachRow' });
  const rows = await res.json();
  return rows[0] ?? null;
}

// ─── MAIN ────────────────────────────────────────────────────────────────────
async function run() {
  let restoreConsole = () => {};
  try {
    await mkdir(LOG_DIR, { recursive: true });
    const logStream = createWriteStream(LOG_FILE, { flags: 'w' });
    logStream.write(`=== cssReport.js ${new Date().toISOString()} | periode: ${MONTH_TAG} ===\n\n`);
    restoreConsole = teeToLogFile(logStream);
    console.log(`📁 Log file: ${LOG_FILE}\n`);

    const branchMap = await loadBranchMap();
    console.log(`✅ Loaded ${branchMap.length} branch entries locally`);
    console.log(`📂 Loading pegawai snapshots (${PEGAWAI_FILE_PREFIX}<DDMMYYYY>.txt) ...`);
    const pegawaiSnapshots = await loadAllPegawaiSnapshots();
    console.log(`✅ Loaded ${pegawaiSnapshots.snapshots.length} pegawai snapshot(s)`);

    const { verifiedSaran, verifiedScore, verifiedBranches } = await loadVerifiedData();
    console.log(`✅ Loaded verified records: ${verifiedSaran.size} saran, ${verifiedScore.size} scores`);
    console.log(`✅ Loaded ${verifiedBranches.size} manual branch overrides from final CSVs`);
    if (!IS_INCREMENTAL) {
      console.log(`🔄 INCREMENTAL_MODE is false: Running a full extraction, ignoring skipping of verified projects...`);
    }

    // ── 1. Get project metadata + Final responden allowlist from pgAdmin ──
    const { pgMap, finalPnByProject } = await fetchProjectIdsFromPgAdmin(branchMap, verifiedBranches);
    if (pgMap.size === 0) {
      console.log('⚠️  No projects returned from pgAdmin for this date range.');
      return;
    }
    
    
    // Filter out projects with 'CSSUAI' in the name (handled during mapping now)

    console.log(`\n📋 ${pgMap.size} projects from pgAdmin (${START_DATE} → ${END_DATE})`);
    if (PROJECT_EXCLUDE_FILTERS.length > 0) {
      console.log(`   Active exclude filters  : ${PROJECT_EXCLUDE_FILTERS.length} rule(s)`);
      for (const r of PROJECT_EXCLUDE_FILTERS) {
        const vals = Array.isArray(r.values) ? r.values.join(', ') : r.values;
        console.log(`     - ${r.field} ${r.match ?? 'exact'} [${vals}] → ${(r.targets ?? ['score']).join(', ')}`);
      }
    }
    if (excludedProjectIdSet.size > 0) {
      console.log(`   Excluded project IDs    : ${excludedProjectIdSet.size} id(s)`);
    }
    console.log('');

    const pgProjectIds = [...pgMap.keys()];

    // ── 1b. Resolve project UKER (majority pegawai → nama_survey → final override) ──
    // Pegawai map is chosen per project from pelaksanaan_end month (as-of snapshots).
    const projectUkerById = new Map();
    const projectGroupById = new Map();
    const pegawaiMapByProjectId = new Map(); // projectId → pegawaiMap used for UKER/group/pivot
    const pegawaiSnapUsage = new Map(); // monthKey → count
    let pegawaiFallbackCount = 0;
    let ukerSrcMajority = 0;
    let ukerSrcSurvey = 0;
    let ukerSrcOverride = 0;
    let nonRaoCleared = 0;
    let nonRaoWithGroup = 0;
    for (const projectId of pgProjectIds) {
      const pgRow = pgMap.get(projectId) ?? {};
      const finalPns = finalPnByProject.get(projectId) ?? new Set();
      const pegPick = resolvePegawaiMapForPelaksanaanEnd(pgRow.pelaksanaan_end, pegawaiSnapshots);
      pegawaiMapByProjectId.set(projectId, pegPick.map);
      pegawaiSnapUsage.set(pegPick.monthKey, (pegawaiSnapUsage.get(pegPick.monthKey) || 0) + 1);
      if (pegPick.fallbackReason) {
        pegawaiFallbackCount++;
        console.log(
          `ℹ️  ${projectId}: pegawai snapshot ${pegPick.monthKey} (${pegPick.file})` +
          ` for pelaksanaan_end=${pgRow.pelaksanaan_end} [${pegPick.fallbackReason}]`,
        );
      }
      const pegawaiMap = pegPick.map;

      const resolved = resolveProjectUker({
        projectId,
        finalPns,
        pegawaiMap,
        branchMap,
        nama_survey: pgRow.nama_survey,
        uka_name: pgRow.uka_name,
        verifiedOverride: verifiedBranches.get(projectId),
      });
      projectUkerById.set(projectId, resolved);

      const groupResolved = resolveProjectGroup({
        finalPns,
        pegawaiMap,
        uka_name: pgRow.uka_name,
      });
      projectGroupById.set(projectId, groupResolved);
      pgRow.nama_group = groupResolved.nama_group || '';

      if (isNonRaoUka(pgRow.uka_name)) {
        // Non-RAO: no DWH UKER codes/names — use nama_group instead
        pgRow.kode_uker_supervisi = null;
        pgRow.nama_uker_supervisi = null;
        resolved.supervisi.kode_uker_supervisi = null;
        resolved.supervisi.nama_uker_supervisi = null;
        resolved.supervisi.source = 'non_rao';
        nonRaoCleared++;
        if (groupResolved.nama_group) nonRaoWithGroup++;
      } else {
        pgRow.kode_uker_supervisi = resolved.supervisi.kode_uker_supervisi;
        pgRow.nama_uker_supervisi = resolved.supervisi.nama_uker_supervisi;
        if (resolved.supervisi.source === 'majority') ukerSrcMajority++;
        else if (resolved.supervisi.source === 'nama_survey') ukerSrcSurvey++;
        else if (resolved.supervisi.source === 'final_override') ukerSrcOverride++;
      }
      delete pgRow.kode_cabang;
      delete pgRow.nama_cabang;
    }
    console.log(`✅ Project UKER resolved: majority=${ukerSrcMajority}, nama_survey=${ukerSrcSurvey}, final_override=${ukerSrcOverride}`);
    console.log(`✅ Non-RAO projects: ${nonRaoCleared} (nama_group filled: ${nonRaoWithGroup})`);
    console.log(`✅ Pegawai snapshot usage (by monthKey):`);
    for (const [mk, n] of [...pegawaiSnapUsage.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      console.log(`     - ${mk || '(none)'}: ${n} project(s)`);
    }
    if (pegawaiFallbackCount > 0) {
      console.log(`⚠️  Pegawai as-of/oldest fallback used for ${pegawaiFallbackCount} project(s)`);
    }

    // ── 2. Get all ClickHouse CSS tables ──
    const showRes = await client.query({ query: 'SHOW TABLES FROM project_survey', format: 'JSONEachRow' });
    const allTables = (await showRes.json()).map(t => t.name);

    // ── 3. Loop each project: fetch saran, skip if none ──
    const allSaranRows  = [];
    const allScoreRows  = [];
    const jawabanByProject = new Map(); // projectId → Map<normalizedPn, {a1..a15}>
    let skippedNoSaran  = 0;
    let skippedNoTable  = 0;
    let skippedExcludeScore = 0;
    let skippedExcludeSaran = 0;
    let skippedExcludedById = 0;
    let totalSkippedSaranCount = 0;
    let totalSkippedNonFinal = 0;
    let projectsWithJawabanTable = 0;

    for (const projectId of pgProjectIds) {
      if (isProjectIdExcluded(projectId)) {
        skippedExcludedById++;
        console.log(`🚫  ${projectId}: excluded by EXCLUDED_PROJECT_IDS`);
        continue;
      }

      const pgRow = pgMap.get(projectId) ?? {};
      const excludeScore = isProjectExcluded(pgRow, 'score');
      const excludeSaranHit = isProjectExcluded(pgRow, 'saran');
      const excludePivotHit = isProjectExcluded(pgRow, 'pivot');
      const excludeSaran = excludeSaranHit || excludePivotHit;

      if (excludeSaran) {
        skippedExcludeSaran++;
        const ex = excludeSaranHit || excludePivotHit;
        console.log(
          `🚫  ${projectId}: excluded from saran/pivot (${ex.rule.field}=${ex.value})`,
        );
      }
      if (excludeScore) {
        skippedExcludeScore++;
        console.log(
          `🚫  ${projectId}: excluded from score (${excludeScore.rule.field}=${excludeScore.value})`,
        );
      }

      const sourceTable     = `${projectId}_source_jawaban`;
      const pertanyaanTable = `${projectId}_pertanyaan`;
      const jawabanTable    = `${projectId}_jawaban`;
      const scoreTable      = `${projectId}_score`;

      // Check tables exist (only for saran; score row is always emitted for every project)
      if (!excludeSaran && (!allTables.includes(sourceTable) || !allTables.includes(pertanyaanTable))) {
        console.warn(`⚠️  ${projectId}: source/pertanyaan table missing in ClickHouse — skipping saran only`);
        skippedNoTable++;
      } else if (!excludeSaran) {
      // Fetch skor jawaban a1–a15 (left-joined onto pivot later; missing table → empty map)
      if (allTables.includes(jawabanTable)) {
        try {
          const jawabanMap = await fetchJawabanMap(projectId);
          jawabanByProject.set(projectId, jawabanMap);
          projectsWithJawabanTable++;
        } catch (err) {
          console.warn(`⚠️  ${projectId}: failed to fetch _jawaban — ${err.message || err}`);
          jawabanByProject.set(projectId, new Map());
        }
      } else {
        jawabanByProject.set(projectId, new Map());
      }

      // Fetch saran
      let saranRows = await fetchSaranRows(projectId);

      // Keep only respondents with status_persetujuan = Final (same rule as score count)
      const finalPns = finalPnByProject.get(projectId) ?? new Set();
      const beforeFinalFilter = saranRows.length;
      saranRows = saranRows.filter(r => finalPns.has(normalizePn(r.pn_responden)));
      const skippedNonFinal = beforeFinalFilter - saranRows.length;
      totalSkippedNonFinal += skippedNonFinal;
      
      // Filter out previously verified saran rows
      const originalCount = saranRows.length;
      if (IS_INCREMENTAL) {
        saranRows = saranRows.filter(r => !verifiedSaran.has(`${projectId}_${normalizePn(r.pn_responden)}`));
      }
      const skippedSaran = originalCount - saranRows.length;
      totalSkippedSaranCount += skippedSaran;

      if (saranRows.length === 0) {
        console.log(`\u23ED\uFE0F   ${projectId}: no new saran (tipe=1) \u2014 saran excluded. (Skipped ${skippedNonFinal} non-Final, ${skippedSaran} verified)`);
        skippedNoSaran++;
      } else {
        console.log(`\u2705  ${projectId}: ${saranRows.length} new saran rows (Skipped ${skippedNonFinal} non-Final, ${skippedSaran} verified)`);
        // Attach pgAdmin fields to each saran row
        const {
          nama_survey, uka_name, pelaksanaan_start, pelaksanaan_end,
          kode_uker_supervisi, nama_uker_supervisi, nama_group,
        } = pgMap.get(projectId) ?? {};
        const fStart = formatDate(pelaksanaan_start);
        const fEnd   = formatDate(pelaksanaan_end);
        const psYear = dateParts(fStart), peYear = dateParts(fEnd);
        allSaranRows.push(...saranRows.map(r => ({
          ...r,
          project_name                : nama_survey,
          kode_uker_supervisi,
          nama_uker_supervisi,
          nama_group                  : nama_group || '',
          uka_name,
          pelaksanaan_start           : fStart,
          pelaksanaan_end             : fEnd,
          tahun_mulai_pelaksanaan     : psYear.tahun,
          bulan_mulai_pelaksanaan     : psYear.bulan,
          tahun_selesai_pelaksanaan   : peYear.tahun,
          bulan_selesai_pelaksanaan   : peYear.bulan,
        })));
      }
      }

      if (excludeScore) continue;

      // Score: one row per project from pgAdmin (with or without ClickHouse data)
      const fStart = formatDate(pgRow.pelaksanaan_start);
      const fEnd   = formatDate(pgRow.pelaksanaan_end);
      const psYear = dateParts(fStart), peYear = dateParts(fEnd);
      const ukerResolved = projectUkerById.get(projectId);
      const groupResolved = projectGroupById.get(projectId);
      const nonRao = isNonRaoUka(pgRow.uka_name);
      const baseScoreRow = {
        ...pgRow,
        project_id                  : pgRow.project_survey_id ?? projectId,
        kode_uker_supervisi         : nonRao ? null : (ukerResolved?.supervisi?.kode_uker_supervisi ?? pgRow.kode_uker_supervisi ?? null),
        nama_uker_supervisi         : nonRao ? null : (ukerResolved?.supervisi?.nama_uker_supervisi ?? pgRow.nama_uker_supervisi ?? null),
        nama_group                  : groupResolved?.nama_group || pgRow.nama_group || '',
        pelaksanaan_start           : fStart,
        pelaksanaan_end             : fEnd,
        tahun_mulai_pelaksanaan     : psYear.tahun,
        bulan_mulai_pelaksanaan     : psYear.bulan,
        tahun_selesai_pelaksanaan   : peYear.tahun,
        bulan_selesai_pelaksanaan   : peYear.bulan,
        score_id                    : null,
        score_createdAt             : null,
        Professional_Audit          : null,
        Pelaksanaan_Kegiatan_Audit  : null,
        SBP                         : null,
        Score                       : null,
        Nilai                       : null,
      };
      delete baseScoreRow.kode_cabang;
      delete baseScoreRow.nama_cabang;
      delete baseScoreRow.ref_template_id;
      if (allTables.includes(scoreTable) && !(IS_INCREMENTAL && verifiedScore.has(projectId))) {
        try {
          const scoreRow = await fetchScoreRow(projectId);
          if (scoreRow) {
            const formatScore = v => (!isNaN(Number(v)) && v !== null && v !== '') ? Number(v).toFixed(2) : v;
            if (scoreRow.Score !== undefined) baseScoreRow.Score = formatScore(scoreRow.Score);
            if (scoreRow.Nilai !== undefined) baseScoreRow.Nilai = formatScore(scoreRow.Nilai);
            if (scoreRow.Professional_Audit !== undefined) baseScoreRow.Professional_Audit = formatScore(scoreRow.Professional_Audit);
            if (scoreRow.Pelaksanaan_Kegiatan_Audit !== undefined) baseScoreRow.Pelaksanaan_Kegiatan_Audit = formatScore(scoreRow.Pelaksanaan_Kegiatan_Audit);
            if (scoreRow.SBP !== undefined) baseScoreRow.SBP = formatScore(scoreRow.SBP);
            if (scoreRow.score_id !== undefined) baseScoreRow.score_id = scoreRow.score_id;
            if (scoreRow.score_createdAt !== undefined) baseScoreRow.score_createdAt = scoreRow.score_createdAt;
          }
        } catch (err) {
          console.warn(`⚠️  ${projectId}: score query failed — ${err.message}`);
        }
      } else if (allTables.includes(scoreTable) && IS_INCREMENTAL && verifiedScore.has(projectId)) {
        console.log(`⏭️   ${projectId}: score already verified — output with metadata only`);
      } else if (!allTables.includes(scoreTable)) {
        console.log(`📋  ${projectId}: no score table in ClickHouse — output with metadata only (no respondents)`);
      }
      allScoreRows.push(baseScoreRow);
    }

    // ── 4. Write outputs ──
    console.log(`\n📊 Summary:`);
    console.log(`   Projects in score output : ${allScoreRows.length}`);
    console.log(`   Skipped (no saran table) : ${skippedNoTable}`);
    console.log(`   Skipped (no saran rows)  : ${skippedNoSaran}`);
    console.log(`   Skipped (non-Final PN)   : ${totalSkippedNonFinal}`);
    console.log(`   Excluded (filter score)  : ${skippedExcludeScore}`);
    console.log(`   Excluded (filter saran)  : ${skippedExcludeSaran}`);
    console.log(`   Excluded (project_id)    : ${skippedExcludedById}`);
    console.log(`   Total saran rows         : ${allSaranRows.length}`);

    const parser = new Parser();

    if (allSaranRows.length > 0) {
      await writeFile(OUT_SARAN, parser.parse(allSaranRows), 'utf8');
      console.log(`\n💾 Saran  → ${OUT_SARAN} (${allSaranRows.length} rows)`);

      // ── 5. Pivot: one row per respondent with positif/negatif/saran columns ──
      const pivotMap = new Map();
      let pivotMutasiOutliers = 0;
      for (const r of allSaranRows) {
        const key = `${r.project_id}|||${r.pn_responden}`;
        if (!pivotMap.has(key)) {
          const pnKey = normalizePn(r.pn_responden);
          const pegawai = (pegawaiMapByProjectId.get(r.project_id) || new Map()).get(pnKey) || {};
          const resolved = projectUkerById.get(r.project_id);
          const nonRao = isNonRaoUka(r.uka_name);
          let projectKode = resolved?.supervisi?.kode_uker_supervisi ?? r.kode_uker_supervisi ?? '';
          let projectNama = resolved?.supervisi?.nama_uker_supervisi ?? r.nama_uker_supervisi ?? '';
          let kodeUker = '';
          let namaUker = '';
          let namaGroup = '';
          let namaOrgeh = '';

          if (nonRao) {
            projectKode = '';
            projectNama = '';
            namaGroup = pegawai.kostl_tx || '';
            namaOrgeh = pegawai.orgeh_tx || pegawai['Orgeh Responden'] || '';
          } else {
            const pnMatch = resolved?.pnMatches?.get(pnKey);
            const consistent = !!(
              pnMatch &&
              projectKode !== '' &&
              projectKode != null &&
              String(pnMatch.kode_uker_supervisi) === String(projectKode)
            );
            if (pnMatch && !consistent) {
              pivotMutasiOutliers++;
              console.log(
                `⚠️  ${r.project_id} PN ${r.pn_responden}: responden mainbr ${pnMatch.kode_uker_supervisi} != project mainbr ${projectKode} (likely mutasi)`,
              );
            }
            const manual = verifiedBranches.get(r.project_id);
            kodeUker = consistent ? (pnMatch.kode_uker ?? '') : '';
            namaUker = consistent ? (pnMatch.nama_uker ?? '') : '';
            if (manual?.kode_uker || manual?.nama_uker) {
              if (consistent) {
                if (manual.kode_uker) kodeUker = manual.kode_uker;
                if (manual.nama_uker) namaUker = manual.nama_uker;
              }
            }
          }

          pivotMap.set(key, {
            project_id                  : r.project_id,
            project_name                : r.project_name,
            pn_responden                : r.pn_responden,
            nama_responden              : r.nama_responden,
            kode_uker_supervisi         : projectKode,
            nama_uker_supervisi         : projectNama,
            kode_uker                   : kodeUker,
            nama_uker                   : namaUker,
            nama_group                  : namaGroup,
            nama_orgeh                  : namaOrgeh,
            uka_name                    : r.uka_name,
            pelaksanaan_start           : r.pelaksanaan_start,
            pelaksanaan_end             : r.pelaksanaan_end,
            tahun_mulai_pelaksanaan     : r.tahun_mulai_pelaksanaan,
            bulan_mulai_pelaksanaan     : r.bulan_mulai_pelaksanaan,
            tahun_selesai_pelaksanaan   : r.tahun_selesai_pelaksanaan,
            bulan_selesai_pelaksanaan   : r.bulan_selesai_pelaksanaan,
            positif                     : '',
            negatif                     : '',
            saran                       : '',
            'Region Responden'          : pegawai['Region Responden'] || '',
            'Main Branch/Office Responden': pegawai['Main Branch/Office Responden'] || '',
            'Branch/Office Responden'   : pegawai['Branch/Office Responden'] || '',
            'Orgeh Responden'           : pegawai['Orgeh Responden'] || '',
            'Jabatan Responden'         : pegawai['Jabatan Responden'] || '',
            'JG/PG Responden'           : pegawai['JG/PG Responden'] || '',
          });
        }
        const pivot = pivotMap.get(key);
        const flagSafe = (r.flag || '').toString().trim().toLowerCase();
        if      (flagSafe === 'positif') pivot.positif = r.saran;
        else if (flagSafe === 'negatif') pivot.negatif = r.saran;
        else if (flagSafe === 'saran')   pivot.saran   = r.saran;
      }
      if (pivotMutasiOutliers > 0) {
        console.log(`⚠️  Pivot consistency gate: ${pivotMutasiOutliers} PN outlier(s) (likely mutasi) — kode_uker left empty`);
      }
      const pivotRows = [...pivotMap.values()];
      await writeFile(OUT_PIVOT, parser.parse(pivotRows), 'utf8');
      console.log(`💾 Pivot  → ${OUT_PIVOT} (${pivotRows.length} rows)`);

      // ── 5b. jawaban_saran_pivot: saran_pivot + a1–a15 after bulan_selesai_pelaksanaan ──
      const jawabanPivotRows = pivotRows.map(row => {
        const answers = jawabanByProject.get(row.project_id)?.get(normalizePn(row.pn_responden)) || {};
        const answerFields = {};
        for (const col of JAWABAN_ANSWER_COLS) {
          answerFields[col] = answers[col] ?? '';
        }

        return {
          project_id                  : row.project_id,
          project_name                : row.project_name,
          pn_responden                : row.pn_responden,
          nama_responden              : row.nama_responden,
          kode_uker_supervisi         : row.kode_uker_supervisi,
          nama_uker_supervisi         : row.nama_uker_supervisi,
          kode_uker                   : row.kode_uker,
          nama_uker                   : row.nama_uker,
          nama_group                  : row.nama_group,
          nama_orgeh                  : row.nama_orgeh,
          uka_name                    : row.uka_name,
          pelaksanaan_start           : row.pelaksanaan_start,
          pelaksanaan_end             : row.pelaksanaan_end,
          tahun_mulai_pelaksanaan     : row.tahun_mulai_pelaksanaan,
          bulan_mulai_pelaksanaan     : row.bulan_mulai_pelaksanaan,
          tahun_selesai_pelaksanaan   : row.tahun_selesai_pelaksanaan,
          bulan_selesai_pelaksanaan   : row.bulan_selesai_pelaksanaan,
          ...answerFields,
          positif                     : row.positif,
          negatif                     : row.negatif,
          saran                       : row.saran,
          'Region Responden'          : row['Region Responden'],
          'Main Branch/Office Responden': row['Main Branch/Office Responden'],
          'Branch/Office Responden'   : row['Branch/Office Responden'],
          'Orgeh Responden'           : row['Orgeh Responden'],
          'Jabatan Responden'         : row['Jabatan Responden'],
          'JG/PG Responden'           : row['JG/PG Responden'],
        };
      });
      const jawabanMatched = pivotRows.filter(row =>
        jawabanByProject.get(row.project_id)?.has(normalizePn(row.pn_responden))
      ).length;
      await writeFile(OUT_JAWABAN_PIVOT, parser.parse(jawabanPivotRows), 'utf8');
      console.log(`💾 Jawaban Pivot → ${OUT_JAWABAN_PIVOT} (${jawabanPivotRows.length} rows)`);
      console.log(`   Projects with _jawaban table: ${projectsWithJawabanTable}`);
      console.log(`   Pivot rows matched to jawaban: ${jawabanMatched}/${pivotRows.length}`);
    } else {
      console.log('\n⚠️  No saran data — skipping Saran, Pivot, and Jawaban Pivot files.');
    }

    // Score aggregation: AVG(Nilai) grouped by uka_name
    const ukaAggMap = new Map();
    for (const row of allScoreRows) {
      const uka = (row.uka_name || '').toString().trim() || '(unknown)';
      if (!ukaAggMap.has(uka)) ukaAggMap.set(uka, { sum_nilai: 0, jumlah_project: 0 });

      const nilaiNum = Number(row.Nilai);
      if (!isNaN(nilaiNum) && row.Nilai !== null && row.Nilai !== '') {
        const agg = ukaAggMap.get(uka);
        agg.sum_nilai += nilaiNum;
        agg.jumlah_project += 1;
      }
    }
    const aggScoreRows = [...ukaAggMap.entries()]
      .map(([uka_name, agg]) => ({
        uka_name,
        avg_nilai: agg.jumlah_project > 0 ? Number((agg.sum_nilai / agg.jumlah_project).toFixed(2)) : null,
        jumlah_project: agg.jumlah_project,
      }))
      .sort((a, b) => a.uka_name.localeCompare(b.uka_name));

    // Score: always one row per pgAdmin project (with or without ClickHouse data)
    await writeFile(OUT_SCORE, parser.parse(allScoreRows), 'utf8');
    console.log(`💾 Score  → ${OUT_SCORE} (${allScoreRows.length} rows)`);
    await writeFile(OUT_SCORE_AGG, parser.parse(aggScoreRows), 'utf8');
    console.log(`💾 Score Agg (UKA) → ${OUT_SCORE_AGG} (${aggScoreRows.length} rows)`);

  } catch (err) {
    console.error('❌ Error:', err.message || err);
    // fetch() hides network failures (DNS, refused, TLS) behind "fetch failed"; the real reason is in err.cause
    if (err.cause) console.error('   Cause:', err.cause.code ?? '', err.cause.message ?? err.cause);
    process.exitCode = 1; // so a failed run is distinguishable from a successful one
  } finally {
    restoreConsole();
    await client.close();
  }
}

run().catch(console.error);
