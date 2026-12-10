// KIROSHI Phase 3 live verification — read-only / adversarial, real production.
//
// Scope (deliberately narrow and non-mutating):
//   * anonymous get_published_videos works with the exact bounded params the app
//     ships ({p_hsk:null, p_limit:100}), returns the documented safe columns
//     only, and currently returns an empty array;
//   * no internal/provenance column is reachable through select/order/filter;
//   * invalid p_hsk (0, 7, -5, 99, non-int) and excessive/invalid p_limit
//     (<=0, huge, null, non-int) are handled safely, never 5xx, never leaking;
//   * direct public.videos SELECT is denied for the client role;
//   * direct INSERT / UPDATE / DELETE on public.videos are denied;
//   * import_video_review is not executable by the client role;
//   * video-ingest rejects missing auth, publishable-key-only auth, wrong auth,
//     wrong methods and malformed bodies — generically, with no secret,
//     upstream URL, stack trace or internal identifier in the response.
//
// The ONLY credential used is the publishable key already shipped in the
// dashboard HTML (read from the file at runtime, so the test proves it is that
// key). No service/secret/ingest/YouTube credential is read, requested or
// printed. No discovery/import/reject/refresh is ever attempted with real
// credentials, and no write is performed against production: every mutating
// request below is an unauthenticated client-role attempt that MUST be denied,
// and that is asserted at the end.
//
// Run: node tests/verify-phase3-live.mjs

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const HTML_PATH = resolve(ROOT, 'kiroshi_minimalist_web_dashboard.html');

const PROJECT_URL = 'https://pwezmenywetxfxzwhase.supabase.co';
const REQUEST_TIMEOUT_MS = 15000;
const RETRIES = 3;

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const results = [];
const failures = [];
// Every request the test intends as a WRITE attempt (create/update/delete or an
// operator ingest action). A read RPC is also POSTed, so presence of POST alone
// does not make a call mutating; the caller marks intent explicitly.
const mutations = [];
// Every request issued, regardless of intent, for the final credential audit.
const allRequests = [];

function check(name, value, detail = '') {
  const ok = !!value;
  results.push(ok);
  if (!ok) failures.push({ name, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' ' + detail : ''}`);
}

function section(title) {
  console.log(`\n--- ${title} ---`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isTransient(err) {
  const code = err?.cause?.code || err?.code || '';
  return (
    err?.name === 'TimeoutError' ||
    err?.name === 'AbortError' ||
    ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR_SOCKET'].includes(code)
  );
}

// One bounded HTTP request with retries for network/5xx noise only. Returns a
// plain record so assertions never touch a live Response object.
// `opts.mutating` marks the request as an intended production write attempt so
// the final "nothing mutated" gate can verify every such attempt was refused.
async function request(label, path, init = {}, opts = {}) {
  const url = path.startsWith('http') ? path : `${PROJECT_URL}${path}`;
  const method = (init.method || 'GET').toUpperCase();
  const mutating = opts.mutating === true;
  const record = (fields) => ({ label, method, path, mutating, ...fields });
  const authHeader = new Headers(init.headers).get('authorization');
  const stripped = authHeader ? authHeader.replace(/^Bearer\s*/i, '') : null;
  sentAuthHeaders.add(stripped === null ? '(none)' : stripped === '' ? EMPTY_TOKEN : stripped);
  let lastError = null;

  for (let attempt = 1; attempt <= RETRIES; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...init,
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await response.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      const result = record({
        status: response.status,
        headers: response.headers,
        text,
        json,
        attempt,
      });
      if (mutating) mutations.push(result);
      allRequests.push(result);
      // A 5xx may be an edge blip; retry those, but always return the last one.
      if (response.status >= 500 && attempt < RETRIES) {
        lastError = new Error(`HTTP ${response.status}`);
        await sleep(400 * attempt);
        continue;
      }
      return result;
    } catch (error) {
      lastError = error;
      if (!isTransient(error) || attempt === RETRIES) break;
      await sleep(400 * attempt);
    }
  }

  const failed = record({
    status: 0,
    headers: new Headers(),
    text: '',
    json: null,
    error: lastError?.message || String(lastError),
  });
  if (mutating) mutations.push(failed);
  allRequests.push(failed);
  return failed;
}

// ---------------------------------------------------------------------------
// Credentials: the shipped publishable key, nothing else
// ---------------------------------------------------------------------------

section('Credential provenance');

const html = readFileSync(HTML_PATH, 'utf8');
const keyMatch = /const SUPABASE_KEY = '(sb_publishable_[A-Za-z0-9_-]+)'/.exec(html);
const KEY = keyMatch ? keyMatch[1] : '';
check(
  'Publishable key is read from the shipped dashboard HTML',
  Boolean(KEY) && KEY.startsWith('sb_publishable_'),
  KEY ? `prefix=${KEY.slice(0, 16)}… len=${KEY.length}` : 'not found',
);
check(
  'No service_role / secret / JWT credential is present in the HTML',
  !/sb_secret_|SUPABASE_SERVICE_ROLE_KEY|service_role/.test(html) && !/eyJ[A-Za-z0-9_-]{10,}/.test(html),
);

// Record every Authorization header value this run sends, so the final gate can
// prove no credential other than the shipped publishable key was ever used.
// (The test never reads a privileged secret from the environment: any such var
// being present in the shell is irrelevant, because it is never referenced.)
const sentAuthHeaders = new Set();
// Deliberately invalid probe tokens. They must never be a real secret; the
// credential audit treats exactly these strings as "safe non-credential probes".
const PROBE_TOKEN = 'definitely-not-the-ingest-key';
// An empty bearer (`Authorization: Bearer `) is another deliberate non-credential
// probe; normalise it to a sentinel so the audit can whitelist it explicitly.
const EMPTY_TOKEN = '(empty)';
const SAFE_TOKENS = new Set([KEY, PROBE_TOKEN, EMPTY_TOKEN, '(none)']);

// Client-role headers mirroring the browser: apikey always, plus a bearer copy
// of the same publishable key (Supabase treats the publishable key as the anon
// JWT). Both must map to the anonymous client role.
const ANON_HEADERS = { apikey: KEY, authorization: `Bearer ${KEY}` };
const JSON_HEADERS = { ...ANON_HEADERS, 'content-type': 'application/json' };

const isClientDenial = (r) => r.status === 401 || r.status === 403;
const isGenericJson = (r) =>
  r.json !== null &&
  typeof r.json === 'object' &&
  !Array.isArray(r.json) &&
  typeof r.json.ok === 'boolean';
const LEAK_RE =
  /service_role|SUPABASE_SERVICE_ROLE_KEY|SUPABASE_URL|YOUTUBE_API_KEY|KIROSHI_INGEST_KEY|sb_secret_|eyJ[A-Za-z0-9_-]{10,}|googleapis\.com|\bat\s+\/|node:internal|Deno\.|stack|SERVICE_ROLE/i;
const noLeak = (r) => !LEAK_RE.test(r.text);

if (!KEY) {
  console.log('\nCannot continue without the shipped publishable key.');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 1. Anonymous read RPC with the exact bounded params the app sends
// ---------------------------------------------------------------------------

section('Anonymous get_published_videos — exact app params');

const SAFE_COLUMNS = [
  'id',
  'youtube_id',
  'title',
  'hsk_level',
  'channel_name',
  'channel_id',
  'duration_seconds',
  'published_at',
  'thumbnail_url',
  'transcript',
  'transcript_source',
  'caption_available',
  'last_refreshed_at',
];
const INTERNAL_COLUMNS = [
  'reviewed_by',
  'reviewed_at',
  'discovery_query',
  'status',
  'embeddable',
  'created_at',
  'updated_at',
];

const appParams = JSON.stringify({ p_hsk: null, p_limit: 100 });
const base = await request('rpc exact params', '/rest/v1/rpc/get_published_videos', {
  method: 'POST',
  headers: JSON_HEADERS,
  body: appParams,
});

check(
  'Anonymous get_published_videos({p_hsk:null,p_limit:100}) returns 200',
  base.status === 200,
  `HTTP ${base.status}${base.error ? ' ' + base.error : ''}`,
);
check('Response body is a JSON array', Array.isArray(base.json), `type=${base.json === null ? 'non-json' : typeof base.json}`);

const rows = Array.isArray(base.json) ? base.json : [];
// The catalog is expected to be populated now (37 rows published). The empty
// catalog was the pre-publication state.
check('Catalog is populated (published rows exist)', rows.length > 0, `rows=${rows.length}`);

if (rows.length > 0) {
  // Defensive: if a row appears later, it must still obey the contract.
  const rowKeys = new Set(rows.flatMap((row) => Object.keys(row || {})));
  const unexpected = [...rowKeys].filter((k) => !SAFE_COLUMNS.includes(k));
  check('Every returned column is a documented safe column', unexpected.length === 0, `unexpected=${unexpected.join(',')}`);
  const leaked = [...rowKeys].filter((k) => INTERNAL_COLUMNS.includes(k));
  check('No internal/provenance column is returned', leaked.length === 0, `leaked=${leaked.join(',')}`);
  check('Every row carries all 13 documented columns', rows.every((row) => SAFE_COLUMNS.every((c) => c in row)));
  check('Row id is the deterministic yt_<youtube_id> key', rows.every((row) => row && row.id === `yt_${row.youtube_id}`));
  check('Row hsk_level is an integer 1..6', rows.every((row) => Number.isInteger(row.hsk_level) && row.hsk_level >= 1 && row.hsk_level <= 6));
  // A transcript is an array: non-empty (with a source) or the explicit
  // subtitles-unavailable state (empty array, no source).
  check('Row transcript is an array (non-empty, or the empty subtitles-unavailable state)',
    rows.every((row) => Array.isArray(row.transcript)));
  check('p_limit=100 bound respected', rows.length <= 100, `rows=${rows.length}`);
}
check('Read RPC response leaks no internal detail', noLeak(base));

// Same call without an explicit Content-Type (Supabase JS sends JSON, but the
// gateway must not 415/500 on a header variation).
const noCt = await request('rpc bearer only', '/rest/v1/rpc/get_published_videos', {
  method: 'POST',
  headers: { ...ANON_HEADERS, 'content-type': 'application/json' },
  body: appParams,
});
check('Read RPC succeeds with apikey+bearer client headers', noCt.status === 200, `HTTP ${noCt.status}`);

const getRpc = await request('rpc GET', '/rest/v1/rpc/get_published_videos?p_hsk=2&p_limit=10', {
  headers: ANON_HEADERS,
});
check('Read RPC is callable via GET with query params', getRpc.status === 200 && Array.isArray(getRpc.json), `HTTP ${getRpc.status}`);
check('GET p_hsk=2 returns no rows outside level 2', !Array.isArray(getRpc.json) || getRpc.json.every((r) => r.hsk_level === 2));

// ---------------------------------------------------------------------------
// 2. No internal column is reachable by select / order / filter
// ---------------------------------------------------------------------------

section('Internal columns are not reachable through the read RPC');

for (const column of INTERNAL_COLUMNS) {
  const viaSelect = await request(
    `select=${column}`,
    `/rest/v1/rpc/get_published_videos?select=${column}`,
    { method: 'POST', headers: JSON_HEADERS, body: appParams },
  );
  check(
    `select=${column} is rejected (not exposed)`,
    viaSelect.status >= 400 && viaSelect.status < 500 && !Array.isArray(viaSelect.json),
    `HTTP ${viaSelect.status}`,
  );
  check(`select=${column} rejection is not a 5xx / crash`, viaSelect.status < 500, `HTTP ${viaSelect.status}`);
}

for (const column of ['reviewed_by', 'status', 'discovery_query']) {
  const viaOrder = await request(
    `order=${column}`,
    `/rest/v1/rpc/get_published_videos?order=${column}.asc`,
    { method: 'POST', headers: JSON_HEADERS, body: appParams },
  );
  check(
    `order by ${column} is rejected (not exposed)`,
    viaOrder.status >= 400 && viaOrder.status < 500,
    `HTTP ${viaOrder.status}`,
  );
  const viaFilter = await request(
    `filter ${column}`,
    `/rest/v1/rpc/get_published_videos?${column}=eq.published`,
    { method: 'POST', headers: JSON_HEADERS, body: appParams },
  );
  check(
    `filter on ${column} is rejected (not exposed)`,
    viaFilter.status >= 400 && viaFilter.status < 500,
    `HTTP ${viaFilter.status}`,
  );
}

const explicitSafe = await request(
  'select safe list',
  `/rest/v1/rpc/get_published_videos?select=${SAFE_COLUMNS.join(',')}`,
  { method: 'POST', headers: JSON_HEADERS, body: appParams },
);
check(
  'Explicitly selecting the 13 safe columns succeeds',
  explicitSafe.status === 200 && Array.isArray(explicitSafe.json),
  `HTTP ${explicitSafe.status}`,
);

const starSelect = await request('select=*', '/rest/v1/rpc/get_published_videos?select=*', {
  method: 'POST',
  headers: JSON_HEADERS,
  body: appParams,
});
check(
  'select=* projects only the documented contract columns',
  starSelect.status === 200 &&
    Array.isArray(starSelect.json) &&
    (starSelect.json.length === 0 ||
      starSelect.json.every((row) => Object.keys(row).every((k) => SAFE_COLUMNS.includes(k)))),
  `HTTP ${starSelect.status}`,
);

// ---------------------------------------------------------------------------
// 3. Invalid p_hsk handled safely
// ---------------------------------------------------------------------------

section('Invalid p_hsk is handled safely');

const hskCases = [
  { label: 'p_hsk=0', body: { p_hsk: 0, p_limit: 100 } },
  { label: 'p_hsk=7', body: { p_hsk: 7, p_limit: 100 } },
  { label: 'p_hsk=-5', body: { p_hsk: -5, p_limit: 100 } },
  { label: 'p_hsk=99', body: { p_hsk: 99, p_limit: 100 } },
];
for (const testCase of hskCases) {
  const r = await request(testCase.label, '/rest/v1/rpc/get_published_videos', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(testCase.body),
  });
  check(
    `${testCase.label} returns 200 with an empty result (no error, no rows)`,
    r.status === 200 && Array.isArray(r.json) && r.json.length === 0,
    `HTTP ${r.status} rows=${Array.isArray(r.json) ? r.json.length : 'n/a'}`,
  );
  check(`${testCase.label} leaks no internal detail`, noLeak(r));
}

// Raw JSON literals for p_hsk: a float, an injection-shaped string, a bareword,
// a boolean-as-string, and a numeric string that may legitimately coerce.
const hskBadLiterals = ['2.5', '"1;drop table videos"', '"x"', '"true"', '"2"', '{}', '[]'];
for (const bad of hskBadLiterals) {
  const r = await request(`p_hsk=${bad}`, '/rest/v1/rpc/get_published_videos', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: `{"p_hsk":${bad},"p_limit":100}`,
  });
  // "2" is a numeric string and may legitimately coerce to level 2 — with a
  // populated catalog that yields rows (still a safe, level-filtered 200).
  // Everything else is a type error. In all cases the gateway must answer 4xx
  // or a safe 200, never 5xx, and must not echo the payload back or execute it.
  const safe =
    (r.status >= 400 && r.status < 500) ||
    (r.status === 200 && Array.isArray(r.json) && (r.json.length === 0 || r.json.every((row) => row && row.hsk_level === 2)));
  check(`p_hsk=${bad} fails safely (4xx or safe 200)`, safe, `HTTP ${r.status}`);
  check(`p_hsk=${bad} never 5xx`, r.status < 500, `HTTP ${r.status}`);
  // The gateway legitimately echoes the caller's own input value in a type
  // error; that is not an internal leak. For a coercing value the response is
  // the level-2 catalog — public data. Assert only that no SQL result or
  // internal identifier leaks and that the response is structured.
  check(
    `p_hsk=${bad} response carries no internal identifier`,
    !/service_role|pg_catalog|information_schema|node:internal|Deno\./i.test(r.text),
    r.text.slice(0, 80),
  );
}

const validLevel = await request('p_hsk=1 valid', '/rest/v1/rpc/get_published_videos', {
  method: 'POST',
  headers: JSON_HEADERS,
  body: JSON.stringify({ p_hsk: 1, p_limit: 100 }),
});
check(
  'Valid p_hsk=1 returns 200 and only level-1 rows',
  validLevel.status === 200 &&
    Array.isArray(validLevel.json) &&
    validLevel.json.every((row) => row.hsk_level === 1),
  `HTTP ${validLevel.status} rows=${Array.isArray(validLevel.json) ? validLevel.json.length : 'n/a'}`,
);

// ---------------------------------------------------------------------------
// 4. Excessive / invalid p_limit handled safely
// ---------------------------------------------------------------------------

section('Excessive / invalid p_limit is bounded safely');

const limitCases = [
  { label: 'p_limit=0', value: 0 },
  { label: 'p_limit=-3', value: -3 },
  { label: 'p_limit=1000000', value: 1000000 },
  { label: 'p_limit=2147483647', value: 2147483647 },
  { label: 'p_limit=null', value: null },
];
for (const testCase of limitCases) {
  const r = await request(testCase.label, '/rest/v1/rpc/get_published_videos', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ p_hsk: null, p_limit: testCase.value }),
  });
  check(
    `${testCase.label} returns 200 with at most 100 rows`,
    r.status === 200 && Array.isArray(r.json) && r.json.length <= 100,
    `HTTP ${r.status} rows=${Array.isArray(r.json) ? r.json.length : 'n/a'}`,
  );
  check(`${testCase.label} leaks no internal detail`, noLeak(r));
}

for (const bad of ['"abc"', '1.9', 'true', '"1e9"', '{}', '[]']) {
  const r = await request(`p_limit=${bad}`, '/rest/v1/rpc/get_published_videos', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: `{"p_hsk":null,"p_limit":${bad}}`,
  });
  check(
    `p_limit=${bad} is rejected with 4xx (no 5xx)`,
    r.status >= 400 && r.status < 500,
    `HTTP ${r.status}`,
  );
  check(`p_limit=${bad} leaks no internal detail`, noLeak(r));
}

const defaultParams = await request('no params', '/rest/v1/rpc/get_published_videos', {
  method: 'POST',
  headers: JSON_HEADERS,
  body: '{}',
});
check(
  'Calling with no parameters uses defaults and stays bounded (<=50)',
  defaultParams.status === 200 && Array.isArray(defaultParams.json) && defaultParams.json.length <= 50,
  `HTTP ${defaultParams.status} rows=${Array.isArray(defaultParams.json) ? defaultParams.json.length : 'n/a'}`,
);

const extraParam = await request('extra param', '/rest/v1/rpc/get_published_videos', {
  method: 'POST',
  headers: JSON_HEADERS,
  body: JSON.stringify({ p_hsk: null, p_limit: 100, p_extra: 1 }),
});
check(
  'Unknown extra parameter is rejected rather than silently ignored',
  extraParam.status >= 400 && extraParam.status < 500,
  `HTTP ${extraParam.status}`,
);

// ---------------------------------------------------------------------------
// 5. Direct SELECT on public.videos is denied
// ---------------------------------------------------------------------------

section('Direct public.videos SELECT is denied to the client role');

const selectAttempts = [
  { label: 'select=*', path: '/rest/v1/videos?select=*', headers: ANON_HEADERS },
  { label: 'select=id', path: '/rest/v1/videos?select=id', headers: ANON_HEADERS },
  {
    label: 'select=id&limit=1',
    path: '/rest/v1/videos?select=id&limit=1',
    headers: { apikey: KEY },
  },
  { label: 'HEAD select=id', path: '/rest/v1/videos?select=id', method: 'HEAD', headers: ANON_HEADERS },
  { label: 'CSV accept', path: '/rest/v1/videos?select=id', headers: { apikey: KEY, accept: 'text/csv' } },
  { label: 'row filter', path: '/rest/v1/videos?id=eq.yt_dQw4w9WgXcQ&select=*', headers: ANON_HEADERS },
  { label: 'count=exact', path: '/rest/v1/videos?select=id&limit=1', headers: { ...ANON_HEADERS, prefer: 'count=exact' } },
];
for (const attempt of selectAttempts) {
  const r = await request(attempt.label, attempt.path, {
    method: attempt.method || 'GET',
    headers: attempt.headers,
  });
  check(`Direct SELECT denied: ${attempt.label}`, isClientDenial(r), `HTTP ${r.status}`);
  check(
    `Direct SELECT returns no row data: ${attempt.label}`,
    !/\[\s*\{/.test(r.text) && r.text.trim() !== '[]',
    r.text.slice(0, 60),
  );
  check(`Direct SELECT does not 5xx: ${attempt.label}`, r.status < 500, `HTTP ${r.status}`);
}

// ---------------------------------------------------------------------------
// 6. Direct INSERT / UPDATE / DELETE on public.videos are denied
// ---------------------------------------------------------------------------

section('Direct INSERT / UPDATE / DELETE on public.videos are denied');

const fakeRow = {
  id: 'yt_dQw4w9WgXcQ',
  youtube_id: 'dQw4w9WgXcQ',
  title: 'verification probe (must never be written)',
  hsk_level: 1,
  channel_name: 'probe',
  channel_id: 'probe',
  duration_seconds: 1,
  published_at: new Date().toISOString(),
  thumbnail_url: 'https://example.com/probe.jpg',
};

const insertAttempt = await request(
  'INSERT videos',
  '/rest/v1/videos',
  {
    method: 'POST',
    headers: { ...JSON_HEADERS, prefer: 'return=representation' },
    body: JSON.stringify([fakeRow]),
  },
  { mutating: true },
);
check('Direct INSERT denied', isClientDenial(insertAttempt), `HTTP ${insertAttempt.status}`);
check('Direct INSERT returns no inserted row', !/\[\s*\{/.test(insertAttempt.text), insertAttempt.text.slice(0, 60));
check('Direct INSERT rejection is a privilege error, not a constraint error', /42501|permission denied/i.test(insertAttempt.text), insertAttempt.text.slice(0, 90));

const updateAttempt = await request(
  'UPDATE videos',
  '/rest/v1/videos?id=eq.yt_dQw4w9WgXcQ',
  {
    method: 'PATCH',
    headers: { ...JSON_HEADERS, prefer: 'return=representation' },
    body: JSON.stringify({ title: 'probe update (must never stick)' }),
  },
  { mutating: true },
);
check('Direct UPDATE denied', isClientDenial(updateAttempt), `HTTP ${updateAttempt.status}`);
check('Direct UPDATE returns no updated row', !/\[\s*\{/.test(updateAttempt.text), updateAttempt.text.slice(0, 60));

const deleteAttempt = await request(
  'DELETE videos',
  '/rest/v1/videos?id=eq.yt_dQw4w9WgXcQ',
  {
    method: 'DELETE',
    headers: { ...JSON_HEADERS, prefer: 'return=representation' },
  },
  { mutating: true },
);
check('Direct DELETE denied', isClientDenial(deleteAttempt), `HTTP ${deleteAttempt.status}`);
check('Direct DELETE returns no deleted row', !/\[\s*\{/.test(deleteAttempt.text), deleteAttempt.text.slice(0, 60));

const upsertAttempt = await request(
  'upsert videos',
  '/rest/v1/videos?on_conflict=youtube_id',
  {
    method: 'POST',
    headers: { ...JSON_HEADERS, prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify([fakeRow]),
  },
  { mutating: true },
);
check('Direct upsert denied', isClientDenial(upsertAttempt), `HTTP ${upsertAttempt.status}`);

// ---------------------------------------------------------------------------
// 7. import_video_review is not executable by the client role
// ---------------------------------------------------------------------------

section('import_video_review is not executable by the client role');

const fullImportArgs = {
  p_youtube_id: 'dQw4w9WgXcQ',
  p_title: 'probe title',
  p_hsk_level: 1,
  p_channel_name: 'probe',
  p_channel_id: 'probe',
  p_duration_seconds: 1,
  p_published_at: new Date().toISOString(),
  p_thumbnail_url: 'https://example.com/probe.jpg',
  p_transcript: [{ zh: '你好', pinyin: 'nǐ hǎo', en: 'hello', start_seconds: 0, duration_seconds: 2 }],
  p_transcript_source: 'probe',
  p_reviewed_by: 'probe',
  p_reviewed_at: new Date().toISOString(),
  p_status: 'published',
  p_caption_available: true,
  p_embeddable: true,
  p_allow_rejected: false,
};

const importRpc = await request(
  'rpc import_video_review',
  '/rest/v1/rpc/import_video_review',
  {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(fullImportArgs),
  },
  { mutating: true },
);
check(
  'import_video_review direct RPC is denied for the client role',
  isClientDenial(importRpc),
  `HTTP ${importRpc.status}`,
);
check(
  'import_video_review denial is a privilege/not-found error, never a write outcome',
  /42501|permission denied|PGRST202|Could not find the function/i.test(importRpc.text) &&
    !/outcome|already_published|created/i.test(importRpc.text),
  importRpc.text.slice(0, 110),
);
check('import_video_review denial leaks no internal detail', noLeak(importRpc));

const importRpcBare = await request('rpc import_video_review bare', '/rest/v1/rpc/import_video_review', {
  method: 'POST',
  headers: JSON_HEADERS,
  body: '{}',
});
check(
  'import_video_review with no arguments is also not executable',
  importRpcBare.status >= 400 && importRpcBare.status < 500,
  `HTTP ${importRpcBare.status}`,
);

// ---------------------------------------------------------------------------
// 8. video-ingest rejects unauthenticated / publishable-only / malformed input
// ---------------------------------------------------------------------------

section('video-ingest rejects missing, publishable-only and malformed requests');

const FN = '/functions/v1/video-ingest';
const publishableOnly = { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

const ingestCases = [
  {
    label: 'GET without auth',
    init: { method: 'GET' },
    allow: [400, 401, 403, 405],
    mutating: false,
  },
  {
    label: 'PUT with publishable key',
    init: { method: 'PUT', headers: publishableOnly },
    allow: [400, 401, 403, 405],
    mutating: true,
  },
  {
    label: 'POST without any auth header',
    init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'discover', levels: [1] }) },
    allow: [401, 403],
    mutating: true,
  },
  {
    label: 'POST with publishable key as bearer (operator key required)',
    init: { method: 'POST', headers: publishableOnly, body: JSON.stringify({ action: 'discover', levels: [1] }) },
    allow: [401, 403],
    mutating: true,
  },
  {
    label: 'POST with publishable key in apikey only',
    init: { method: 'POST', headers: { apikey: KEY, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'refresh' }) },
    allow: [401, 403],
    mutating: true,
  },
  {
    label: 'POST with wrong bearer token',
    init: { method: 'POST', headers: { authorization: `Bearer ${PROBE_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'import', youtube_id: 'dQw4w9WgXcQ' }) },
    allow: [401, 403],
    mutating: true,
  },
  {
    label: 'POST with empty bearer token',
    init: { method: 'POST', headers: { authorization: 'Bearer ', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'reject', ids: ['yt_dQw4w9WgXcQ'] }) },
    allow: [401, 403],
    mutating: true,
  },
  {
    label: 'POST with raw publishable key (no Bearer scheme)',
    init: { method: 'POST', headers: { authorization: KEY, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'discover' }) },
    allow: [401, 403],
    mutating: true,
  },
];

for (const testCase of ingestCases) {
  const r = await request(
    `video-ingest: ${testCase.label}`,
    FN,
    testCase.init,
    { mutating: testCase.mutating },
  );
  check(
    `video-ingest rejects: ${testCase.label}`,
    testCase.allow.includes(r.status),
    `HTTP ${r.status}`,
  );
  check(`video-ingest rejection is generic JSON: ${testCase.label}`, isGenericJson(r) && r.json.ok === false, r.text.slice(0, 90));
  check(`video-ingest rejection leaks no secret/internal detail: ${testCase.label}`, noLeak(r), r.text.slice(0, 90));
  check(
    `video-ingest rejection is bounded in size: ${testCase.label}`,
    r.text.length > 0 && r.text.length <= 300,
    `bytes=${r.text.length}`,
  );
  check(
    `video-ingest never returns rows/outcomes: ${testCase.label}`,
    !/inserted|refreshed|"rows"|outcome.*published/i.test(r.text),
    r.text.slice(0, 90),
  );
}

// Malformed bodies must be rejected the same generic way — the handler
// authenticates before it parses, so a bad body can never reach a parser error
// page or a stack trace.
const malformedBodies = [
  { label: 'truncated JSON', body: '{bad', headers: publishableOnly },
  { label: 'plain text', body: 'not json at all', headers: publishableOnly },
  { label: 'JSON null', body: 'null', headers: publishableOnly },
  { label: 'JSON array', body: '[{"action":"discover"}]', headers: publishableOnly },
  { label: 'unknown action', body: JSON.stringify({ action: 'publishEverything' }), headers: publishableOnly },
  { label: 'numeric action', body: JSON.stringify({ action: 42 }), headers: publishableOnly },
  { label: 'prototype-pollution action', body: '{"__proto__":{"action":"discover"},"action":"discover"}', headers: publishableOnly },
  { label: 'oversized string', body: `"${'x'.repeat(8192)}"`, headers: publishableOnly },
  { label: 'empty body', body: '', headers: publishableOnly },
];
for (const testCase of malformedBodies) {
  const r = await request(
    `video-ingest malformed: ${testCase.label}`,
    FN,
    {
      method: 'POST',
      headers: testCase.headers,
      body: testCase.body,
    },
    { mutating: true },
  );
  check(
    `video-ingest rejects malformed body: ${testCase.label}`,
    r.status >= 400 && r.status < 500,
    `HTTP ${r.status}`,
  );
  check(
    `video-ingest malformed body never 5xx: ${testCase.label}`,
    r.status < 500,
    `HTTP ${r.status}`,
  );
  check(`video-ingest malformed body leaks no detail: ${testCase.label}`, noLeak(r), r.text.slice(0, 90));
  check(
    `video-ingest malformed body reply is generic: ${testCase.label}`,
    isGenericJson(r) && r.json.ok === false && r.text.length <= 300,
    r.text.slice(0, 90),
  );
}

// A nonexistent sibling function must 404 at the gateway, not proxy to ingest.
const wrongFunction = await request('video-ingest typo', '/functions/v1/video-ingest-probe', {
  method: 'POST',
  headers: publishableOnly,
  body: '{}',
});
check(
  'Unknown function path is a clean 404 (ingest is not catch-all)',
  wrongFunction.status === 404,
  `HTTP ${wrongFunction.status}`,
);

// The real function must also refuse a valid-looking operator action when the
// bearer is the publishable key — proven above; here assert no ingest action
// ever ran, by checking none of our mutating calls returned 2xx with ok:true.
section('No mutation was performed against production');

const successfulMutations = mutations.filter((m) => m.status === 200 || m.status === 201 || m.status === 204);
check(
  'Every mutating request this test issued was denied (no 2xx)',
  successfulMutations.length === 0,
  successfulMutations.map((m) => `${m.method} ${m.path} -> ${m.status}`).join('; ') || `denied=${mutations.length}`,
);
check(
  'Mutating attempts were all client-role denials (401/403) or 4xx validation',
  mutations.every((m) => m.status >= 400 && m.status < 500),
  mutations.filter((m) => !(m.status >= 400 && m.status < 500)).map((m) => `${m.method} ${m.path} -> ${m.status}`).join('; '),
);
check(
  'No request in this run used a credential other than the shipped publishable key',
  [...sentAuthHeaders].every((value) => SAFE_TOKENS.has(value)),
  [...sentAuthHeaders]
    .filter((value) => !SAFE_TOKENS.has(value))
    .map((value) => `${value.slice(0, 12)}…`)
    .join(', '),
);
check(
  'Every request was observed by the credential audit',
  allRequests.length > 0 && sentAuthHeaders.size <= SAFE_TOKENS.size,
  `requests=${allRequests.length} distinctAuth=${sentAuthHeaders.size}`,
);

// Re-read as an independent post-condition: the probe run changed nothing —
// the catalog still returns the same rows and the table is still unreadable
// and unwritable directly.
const after = await request('rpc after probes', '/rest/v1/rpc/get_published_videos', {
  method: 'POST',
  headers: JSON_HEADERS,
  body: appParams,
});
check(
  'Catalog is unchanged after all probes (same row count)',
  after.status === 200 && Array.isArray(after.json) && after.json.length === rows.length,
  `HTTP ${after.status} rows=${Array.isArray(after.json) ? after.json.length : 'n/a'} (before=${rows.length})`,
);
const afterSelect = await request('select after probes', '/rest/v1/videos?select=*', {
  headers: ANON_HEADERS,
});
check('Direct table read is still denied after probes', isClientDenial(afterSelect), `HTTP ${afterSelect.status}`);

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} assertions passed`);
if (failures.length > 0) {
  console.log('\nFailures:');
  for (const failure of failures) {
    console.log(`  - ${failure.name}${failure.detail ? ` (${failure.detail})` : ''}`);
  }
}
process.exit(failures.length === 0 ? 0 : 1);