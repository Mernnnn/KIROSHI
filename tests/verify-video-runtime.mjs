// KIROSHI — Phase 3 video Edge Function runtime verification.
//
// Deno is not available in CI here, so this harness imports the *real*
// supabase/functions/video-ingest/index.ts by:
//   1. rewriting the single relative `./contract.mjs` import to an absolute
//      file URL, and
//   2. replacing the trailing `Deno.serve(handleRequest)` entrypoint with a
//      harmless export,
//   3. writing the result to a temp .mjs file and importing it dynamically.
//
// The module is then exercised through its real `handleRequest` export with a
// stubbed `Deno.env` and a stubbed global `fetch` backed by an in-memory
// PostgREST + YouTube replica. There are no third-party packages.
//
// This is genuine behavioural testing: requests, status codes, DB writes,
// metadata preservation, rejected gating and a concurrent-import race are all
// driven through the real handler. The SQL RPC itself is only replicated, not
// executed; the lead runs it against a live database.
//
//   node tests/verify-video-runtime.mjs

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  validateTranscript,
} from '../supabase/functions/video-ingest/contract.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..');
const FN_PATH = join(ROOT, 'supabase', 'functions', 'video-ingest', 'index.ts');
const CONTRACT_PATH = join(ROOT, 'supabase', 'functions', 'video-ingest', 'contract.mjs');

const SUPABASE_URL = 'https://test.supabase.co';
const INGEST_KEY = 'test-ingest-key';

// ---------------------------------------------------------------------------
// Import the real Edge Function with Deno stripped.
// ---------------------------------------------------------------------------

async function importEdgeFunction() {
  const source = readFileSync(FN_PATH, 'utf8');
  const contractUrl = pathToFileURL(CONTRACT_PATH).href;
  const transformed = source
    .replace(/from '\.\/contract\.mjs'/, `from '${contractUrl}'`)
    .replace(/Deno\.serve\(handleRequest\);\s*$/, 'export const __served = true;\n');

  assert.notEqual(transformed, source, 'expected to rewrite the function source');
  assert.equal(transformed.includes('Deno.serve('), false, 'Deno.serve must be removed');
  assert.equal(transformed.includes("from './contract.mjs'"), false);

  const dir = mkdtempSync(join(tmpdir(), 'kiroshi-video-runtime-'));
  const file = join(dir, 'index.mjs');
  writeFileSync(file, transformed, 'utf8');
  return import(pathToFileURL(file).href);
}

let envVault = {};
globalThis.Deno = {
  env: {
    get(name) {
      return Object.hasOwn(envVault, name) ? envVault[name] : '';
    },
  },
};

const { handleRequest } = await importEdgeFunction();

// ---------------------------------------------------------------------------
// In-memory PostgREST + YouTube replica
// ---------------------------------------------------------------------------

const PUBLISHED_REQUIRED = (row) =>
  row.status === 'published'
    ? // 0007/0008/0012: an unreviewed candidate may carry a null level, but the
      // published CHECK still requires a reviewed 1..6 level and exactly one of:
      // a valid non-empty transcript with a source, or an empty transcript with
      // no source (subtitles unavailable).
      Number.isInteger(row.hsk_level) &&
      row.hsk_level >= 1 &&
      row.hsk_level <= 6 &&
      row.embeddable === true &&
      ((validateTranscript(row.transcript).valid &&
        typeof row.transcript_source === 'string' &&
        row.transcript_source.trim() !== '') ||
        (Array.isArray(row.transcript) &&
          row.transcript.length === 0 &&
          row.transcript_source == null)) &&
      typeof row.reviewed_by === 'string' &&
      row.reviewed_by.trim() !== '' &&
      row.reviewed_at != null
    : true;

function assertRowValid(row) {
  assert.match(row.id, /^yt_[A-Za-z0-9_-]{11}$/, 'id CHECK');
  assert.equal(row.id, 'yt_' + row.youtube_id, 'id matches youtube_id');
  assert.match(row.youtube_id, /^[A-Za-z0-9_-]{11}$/, 'youtube_id CHECK');
  assert.ok(row.title.trim() !== '' && row.title.length <= 300, 'title CHECK');
  // 0008: review/rejected rows may carry a null level; values are still 1..6.
  assert.ok(
    row.hsk_level === null ||
      (Number.isInteger(row.hsk_level) && row.hsk_level >= 1 && row.hsk_level <= 6),
    'hsk_level nullable-or-1..6',
  );
  assert.ok(['review', 'published', 'rejected'].includes(row.status), 'status CHECK');
  assert.ok(PUBLISHED_REQUIRED(row), 'videos_published_valid CHECK');
}

function parseIn(value) {
  return [...value.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

function selectFields(row, select) {
  if (!select || select === '*') return { ...row };
  const out = {};
  for (const column of select.split(',')) {
    const name = column.trim();
    if (name in row) out[name] = row[name];
  }
  return out;
}

// Mirrors 0012: an empty transcript publishes with no source.
function sourceFor(body) {
  if (body.p_status !== 'published') return null;
  const source = body.p_transcript_source;
  return typeof source === 'string' && source.trim() !== '' ? source : null;
}

function createDb(initialRows = [], options = {}) {
  const rows = new Map(initialRows.map((row) => [row.youtube_id, { ...row }]));
  const log = { patchBodies: [], posts: [], rpcs: [], requests: [], searches: [] };
  // Simulates a concurrent write landing between discovery's SELECT and INSERT.
  const raceOnInsert = options.raceOnInsert ?? new Map();
  let lock = Promise.resolve();
  let inFlightPatches = 0;
  let maxInFlightPatches = 0;

  const withLock = (fn) => {
    const run = lock.then(fn, fn);
    lock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  async function handleRest(request) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const path = url.pathname.replace('/rest/v1/', '');
    log.requests.push(`${method} ${path}${url.search}`);

    if (path === 'rpc/import_video_review' && method === 'POST') {
      const body = JSON.parse(await request.text());
      log.rpcs.push(body);
      // Serialized exactly like the advisory lock in the SQL RPC.
      return withLock(() => {
        const existing = rows.get(body.p_youtube_id);
        const now = new Date().toISOString();

        if (existing) {
          if (existing.status === 'published') {
            return {
              outcome: 'already_published',
              created: false,
              status: 'published',
            };
          }
          if (existing.status === 'rejected' && body.p_allow_rejected !== true) {
            return {
              outcome: 'rejected_moderation',
              created: false,
              status: 'rejected',
            };
          }
          const updated = {
            ...existing,
            title: body.p_title,
            hsk_level: body.p_hsk_level,
            channel_name: body.p_channel_name,
            channel_id: body.p_channel_id,
            duration_seconds: body.p_duration_seconds,
            published_at: body.p_published_at,
            thumbnail_url: body.p_thumbnail_url,
            transcript: body.p_transcript,
            // 0012: source only pairs with a non-empty transcript.
            transcript_source: sourceFor(body),
            reviewed_by: body.p_status === 'published' ? body.p_reviewed_by : null,
            reviewed_at: body.p_status === 'published' ? body.p_reviewed_at ?? now : null,
            status: body.p_status,
            caption_available: body.p_caption_available,
            embeddable: body.p_embeddable,
            last_refreshed_at: now,
            updated_at: now,
            // discovery_query + created_at deliberately preserved.
          };
          assertRowValid(updated);
          rows.set(body.p_youtube_id, updated);
          return { outcome: body.p_status, created: false, status: body.p_status };
        }

        const created = {
          id: 'yt_' + body.p_youtube_id,
          youtube_id: body.p_youtube_id,
          title: body.p_title,
          hsk_level: body.p_hsk_level,
          channel_name: body.p_channel_name,
          channel_id: body.p_channel_id,
          duration_seconds: body.p_duration_seconds,
          published_at: body.p_published_at,
          thumbnail_url: body.p_thumbnail_url,
          transcript: body.p_transcript,
          transcript_source: sourceFor(body),
          reviewed_by: body.p_status === 'published' ? body.p_reviewed_by : null,
          reviewed_at: body.p_status === 'published' ? body.p_reviewed_at ?? now : null,
          status: body.p_status,
          caption_available: body.p_caption_available,
          embeddable: body.p_embeddable,
          discovery_query: null,
          last_refreshed_at: now,
          created_at: now,
          updated_at: now,
        };
        assertRowValid(created);
        rows.set(body.p_youtube_id, created);
        return { outcome: body.p_status, created: true, status: body.p_status };
      });
    }

    if (path === 'videos' && method === 'GET') {
      const params = url.searchParams;
      const select = params.get('select');
      let matched = [...rows.values()];
      const youtubeId = params.get('youtube_id');
      if (youtubeId?.startsWith('in.')) {
        const ids = new Set(parseIn(youtubeId));
        matched = matched.filter((row) => ids.has(row.youtube_id));
      } else if (youtubeId?.startsWith('eq.')) {
        matched = matched.filter((row) => row.youtube_id === youtubeId.slice(3));
      }
      const id = params.get('id');
      if (id?.startsWith('in.')) {
        const ids = new Set(parseIn(id));
        matched = matched.filter((row) => ids.has(row.id));
      }
      const status = params.get('status');
      if (status?.startsWith('eq.')) {
        matched = matched.filter((row) => row.status === status.slice(3));
      }
      const refreshed = params.get('last_refreshed_at');
      if (refreshed?.startsWith('lte.')) {
        const cutoff = Date.parse(refreshed.slice(4));
        matched = matched.filter((row) => Date.parse(row.last_refreshed_at) <= cutoff);
      }
      if (params.get('order') === 'last_refreshed_at.asc') {
        matched.sort((a, b) => Date.parse(a.last_refreshed_at) - Date.parse(b.last_refreshed_at));
      }
      const limit = params.get('limit');
      if (limit) matched = matched.slice(0, Number(limit));
      return matched.map((row) => selectFields(row, select));
    }

    if (path === 'videos' && method === 'PATCH') {
      const body = JSON.parse(await request.text());
      log.patchBodies.push(body);
      inFlightPatches += 1;
      maxInFlightPatches = Math.max(maxInFlightPatches, inFlightPatches);
      await new Promise((resolve) => setTimeout(resolve, 1));
      const params = url.searchParams;
      const id = params.get('id');
      let matched;
      if (id?.startsWith('in.')) {
        const ids = new Set(parseIn(id));
        matched = [...rows.values()].filter((row) => ids.has(row.id));
      } else {
        matched = [...rows.values()].filter((row) => row.id === id.slice(3));
      }
      for (const row of matched) {
        const updated = { ...row, ...body };
        assertRowValid(updated);
        rows.set(row.youtube_id, updated);
      }
      inFlightPatches -= 1;
      return [];
    }

    if (path === 'videos' && method === 'POST') {
      const body = JSON.parse(await request.text());
      const list = Array.isArray(body) ? body : [body];
      const ignoreDuplicates =
        (request.headers.get('prefer') ?? '').includes('ignore-duplicates') &&
        url.searchParams.get('on_conflict') === 'youtube_id';
      log.posts.push({ rows: list, ignoreDuplicates, onConflict: url.searchParams.get('on_conflict') });
      const written = [];
      for (const row of list) {
        // A racer won this youtube_id after our SELECT: the row already exists.
        const racer = raceOnInsert.get(row.youtube_id);
        if (racer && !rows.has(row.youtube_id)) {
          assertRowValid(racer);
          rows.set(row.youtube_id, { ...racer });
        }
        if (rows.has(row.youtube_id) && ignoreDuplicates) continue;
        assertRowValid(row);
        rows.set(row.youtube_id, { ...row });
        written.push(row);
      }
      return written;
    }

    throw new Error(`unhandled REST request: ${method} ${path}${url.search}`);
  }

  function handleYouTube(request) {
    const url = new URL(request.url);
    const endpoint = url.pathname.split('/').pop();
    if (endpoint === 'search') {
      const q = url.searchParams.get('q');
      log.searches.push({
        q,
        videoDuration: url.searchParams.get('videoDuration'),
        relevanceLanguage: url.searchParams.get('relevanceLanguage'),
      });
      const ids = youtubeSearch.get(q) ?? [];
      return { items: ids.map((id) => ({ id: { videoId: id } })) };
    }
    if (endpoint === 'videos') {
      const ids = (url.searchParams.get('id') ?? '').split(',').filter(Boolean);
      return { items: ids.map((id) => youtubeItems.get(id)).filter(Boolean) };
    }
    throw new Error(`unhandled YouTube endpoint: ${endpoint}`);
  }

  // Per-test YouTube fixture (set by installFetch).
  let youtubeSearch = new Map();
  let youtubeItems = new Map();

  function setYouTube(search, items) {
    youtubeSearch = search;
    youtubeItems = items;
  }

  return {
    rows,
    log,
    setYouTube,
    handleRest,
    handleYouTube,
    get maxInFlightPatches() {
      return maxInFlightPatches;
    },
    get youtubeItems() {
      return youtubeItems;
    },
  };
}

function installFetch(db) {
  globalThis.fetch = async (input, init = {}) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === 'www.googleapis.com') {
      return Response.json(db.handleYouTube(request));
    }
    if (url.origin === SUPABASE_URL) {
      const result = await db.handleRest(request);
      return Response.json(result);
    }
    throw new Error(`unexpected fetch: ${request.url}`);
  };
}

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------

function setEnv(overrides = {}) {
  envVault = {
    YOUTUBE_API_KEY: 'test-youtube-key',
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
    KIROSHI_INGEST_KEY: INGEST_KEY,
    ...overrides,
  };
}

async function call(body, { method = 'POST', authorization = `Bearer ${INGEST_KEY}`, raw = null } = {}) {
  const headers = {};
  if (authorization !== null) headers.authorization = authorization;
  headers['content-type'] = 'application/json';
  const request = new Request('https://edge.test/functions/v1/video-ingest', {
    method,
    headers,
    body: method === 'POST' ? (raw ?? JSON.stringify(body)) : undefined,
  });
  const response = await handleRequest(request);
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

function ytItem(overrides = {}) {
  return {
    id: 'dQw4w9WgXcQ',
    snippet: {
      title: '周末去杭州旅行 vlog｜西湖边的慢生活',
      channelTitle: '旅行日记',
      channelId: 'UC1234567890abcdefghij',
      publishedAt: '2026-01-02T03:04:05Z',
      thumbnails: { high: { url: 'https://i.ytimg.com/vi/x/high.jpg' } },
    },
    contentDetails: { duration: 'PT1H2M3S', caption: 'true' },
    status: { privacyStatus: 'public', embeddable: true },
    ...overrides,
  };
}

function rowFrom(overrides = {}) {
  const now = '2026-01-01T00:00:00.000Z';
  const base = {
    id: 'yt_dQw4w9WgXcQ',
    youtube_id: 'dQw4w9WgXcQ',
    title: 'Old title',
    hsk_level: 2,
    channel_name: 'Channel',
    channel_id: 'UC1234567890abcdefghij',
    duration_seconds: 120,
    published_at: '2026-01-02T03:04:05.000Z',
    thumbnail_url: 'https://i.ytimg.com/vi/x/high.jpg',
    transcript: [
      { zh: '你好', pinyin: 'nǐ hǎo', en: 'hello', start_seconds: 0, duration_seconds: 2 },
    ],
    transcript_source: 'manual-review',
    reviewed_by: 'imran',
    reviewed_at: now,
    status: 'published',
    caption_available: true,
    embeddable: true,
    discovery_query: '中文 日常 vlog',
    last_refreshed_at: now,
    created_at: now,
    updated_at: now,
  };
  return { ...base, ...overrides };
}

const goodTranscript = [
  { zh: '你好', pinyin: 'nǐ hǎo', en: 'hello', start_seconds: 0, duration_seconds: 2.4 },
  { zh: '世界', pinyin: 'shì jiè', en: 'world', start_seconds: 2.4, duration_seconds: 1.6 },
];

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`FAIL ${name}\n     ${error.message}`);
  }
}

// ---------------------------------------------------------------------------
// 1. Transport / auth / env mapping
// ---------------------------------------------------------------------------

await test('rejects non-POST methods with 400 method_not_allowed', async () => {
  setEnv();
  const db = createDb();
  installFetch(db);
  const res = await call(null, { method: 'GET' });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { ok: false, error: 'method_not_allowed' });
});

await test('rejects a missing or wrong bearer with 401', async () => {
  setEnv();
  installFetch(createDb());
  for (const authorization of [null, 'Bearer wrong', 'Basic abc', '']) {
    const res = await call({ action: 'refresh' }, { authorization });
    assert.equal(res.status, 401, String(authorization));
    assert.equal(res.body.error, 'unauthorized');
  }
});

await test('missing env maps to 500 server_misconfigured', async () => {
  for (const missing of [
    'YOUTUBE_API_KEY',
    'SUPABASE_URL',
    'SUPABASE_SERVICE_ROLE_KEY',
    'KIROSHI_INGEST_KEY',
  ]) {
    setEnv({ [missing]: '' });
    installFetch(createDb());
    const res = await call({ action: 'refresh' });
    assert.equal(res.status, 500, missing);
    assert.equal(res.body.error, 'server_misconfigured');
  }
});

await test('bad JSON and unknown actions are bounded 400s', async () => {
  setEnv();
  installFetch(createDb());
  const badJson = await call(null, { raw: 'not json' });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.error, 'bad_json');

  const badAction = await call({ action: 'nope' });
  assert.equal(badAction.status, 400);
  assert.equal(badAction.body.error, 'bad_action');
});

// ---------------------------------------------------------------------------
// 2. Discovery: review-only, invalid published transitions, bounded fanout
// ---------------------------------------------------------------------------

await test('discovery inserts new items as review and never publishes', async () => {
  setEnv();
  const db = createDb();
  const id = 'NEWaaaaaaaa';
  const item = ytItem({ id });
  db.setYouTube(new Map([['华语电视剧 第1集', [id]]]), new Map([[id, item]]));
  installFetch(db);

  const res = await call({ action: 'discover', levels: [1], max: 10 });
  assert.equal(res.status, 200);
  assert.equal(res.body.inserted, 1);
  const stored = db.rows.get(id);
  assert.equal(stored.status, 'review');
  assert.equal(stored.transcript_source, null);
  assert.equal(stored.reviewed_by, null);
  assert.equal(stored.discovery_query, '华语电视剧 第1集');
  // Content-first: new candidates get NO guessed HSK level (0008). Only the
  // authorized import/review workflow assigns a final level.
  assert.equal(stored.hsk_level, null);
  // Upsert contract: on_conflict + ignore duplicates so races cannot downgrade.
  const post = db.log.posts[0];
  assert.equal(post.onConflict, 'youtube_id');
  assert.equal(post.ignoreDuplicates, true);
});

await test('discovery defaults to the 12 content queries and ignores request.levels', async () => {
  setEnv();
  const db = createDb();
  db.setYouTube(new Map(), new Map());
  installFetch(db);

  const res = await call({ action: 'discover', max: 10 });
  assert.equal(res.status, 200);
  const queries = db.log.searches.map((entry) => entry.q);
  assert.equal(queries.length, 12, 'expected 12 default content queries');
  // The content-first defaults are entertainment/content searches, never HSK
  // study queries.
  for (const query of queries) {
    assert.equal(/hsk/i.test(query), false, query);
    assert.equal(/听力练习|语法|词汇/.test(query), false, query);
  }
  for (const expected of ['华语电视剧 第1集', '中文 日常 vlog', '国产动画 第1集']) {
    assert.equal(queries.includes(expected), true, expected);
  }
  // Do not use YouTube's "medium" duration filter: it excludes full episodes.
  for (const entry of db.log.searches) {
    assert.equal(entry.videoDuration, null);
    assert.equal(entry.relevanceLanguage, 'zh');
  }

  // A different level list produces an identical query plan.
  const db6 = createDb();
  db6.setYouTube(new Map(), new Map());
  installFetch(db6);
  const res6 = await call({ action: 'discover', levels: [6], max: 10 });
  assert.equal(res6.status, 200);
  assert.deepEqual(
    db6.log.searches.map((entry) => entry.q),
    queries,
    'levels must not drive queries',
  );
});

await test('discovery appends an explicit custom content query', async () => {
  setEnv();
  const id = 'CUSTOMaaaaa';
  const db = createDb();
  const item = ytItem({
    id,
    snippet: {
      title: '成都街头美食探店｜本地人推荐',
      channelTitle: '吃遍成都',
      channelId: 'UC1234567890abcdefghij',
      publishedAt: '2026-01-02T03:04:05Z',
      thumbnails: { high: { url: 'https://i.ytimg.com/vi/x/high.jpg' } },
    },
  });
  db.setYouTube(new Map([['自定义 美食 探店', [id]]]), new Map([[id, item]]));
  installFetch(db);

  const res = await call({
    action: 'discover',
    levels: [3],
    max: 10,
    queries: ['自定义 美食 探店'],
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.inserted, 1);
  assert.equal(db.log.searches.some((entry) => entry.q === '自定义 美食 探店'), true);
  const stored = db.rows.get(id);
  assert.equal(stored.discovery_query, '自定义 美食 探店');
  assert.equal(stored.hsk_level, null);
  assert.equal(stored.status, 'review');
});

await test('discovery with explicit operator ids skips search and inserts them as review', async () => {
  setEnv();
  const db = createDb();
  const id = 'cHKQDMi-Cz0';
  db.setYouTube(new Map(), new Map([[id, ytItem({ id })]]));
  installFetch(db);

  const res = await call({ action: 'discover', max: 5, ids: [id] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.inserted, 1);
  // No search.list call was made at all: ids bypass discovery queries.
  assert.equal(db.log.searches.length, 0);
  const stored = db.rows.get(id);
  assert.equal(stored.status, 'review');
  assert.equal(stored.hsk_level, null);
  assert.equal(stored.discovery_query, null);
});

await test('discovery with a lesson-like operator id is still queued for review', async () => {
  setEnv();
  const db = createDb();
  const id = 'TUJw4nfN7S8';
  db.setYouTube(
    new Map(),
    new Map([
      [
        id,
        ytItem({
          id,
          snippet: {
            title: 'HSK 1 语法课程｜学习中文',
            channelTitle: '中文学习频道',
            channelId: 'UC1234567890abcdefghij',
            publishedAt: '2026-01-02T03:04:05Z',
            thumbnails: { high: { url: 'https://i.ytimg.com/vi/x/high.jpg' } },
          },
        }),
      ],
    ]),
  );
  installFetch(db);

  const res = await call({ action: 'discover', max: 5, ids: [id] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  // Operator picks waive the heuristic search gates: the operator chose this
  // video deliberately, and human review still gates publication.
  assert.equal(res.body.inserted, 1);
  const stored = db.rows.get(id);
  assert.equal(stored.status, 'review');
  assert.equal(stored.hsk_level, null);
});

await test('discovery filters HSK/lesson-like titles and sub-180s videos', async () => {
  setEnv();
  const db = createDb();
  // Every one of these must be rejected by the content-first discovery gate:
  // explicit HSK labels, English lesson wording and Chinese study/lesson terms.
  const lessonTitles = {
    'LESSONaaaaa': { title: 'HSK 3 语法课程 第1课｜学习中文', channel: '中文学习频道' },
    'LESSONbbbbb': { title: 'HSK 5 listening practice', channel: 'Mandarin Daily' },
    'LESSONccccc': { title: 'Chinese grammar lesson 7', channel: 'Learn Chinese' },
    'LESSONddddd': { title: '汉语教程 第一册', channel: '汉语课堂' },
    'LESSONeeeee': { title: '中文 听力练习 初级', channel: '学习中文' },
  };
  const items = new Map();
  const lessonIds = [];
  for (const [id, fixture] of Object.entries(lessonTitles)) {
    lessonIds.push(id);
    items.set(
      id,
      ytItem({
        id,
        snippet: {
          title: fixture.title,
          channelTitle: fixture.channel,
          channelId: 'UC1234567890abcdefghij',
          publishedAt: '2026-01-02T03:04:05Z',
          thumbnails: { high: { url: 'https://i.ytimg.com/vi/x/high.jpg' } },
        },
      }),
    );
  }
  // A natural vlog that is simply too short (< 180s) must also be rejected.
  const shortId = 'SHORTaaaaaa';
  items.set(
    shortId,
    ytItem({
      id: shortId,
      snippet: {
        title: '旅行 vlog 片段',
        channelTitle: '旅行日记',
        channelId: 'UC1234567890abcdefghij',
        publishedAt: '2026-01-02T03:04:05Z',
        thumbnails: { high: { url: 'https://i.ytimg.com/vi/x/high.jpg' } },
      },
      contentDetails: { duration: 'PT1M30S', caption: 'true' },
    }),
  );
  db.setYouTube(new Map([['中文 日常 vlog', [...lessonIds, shortId]]]), items);
  installFetch(db);

  const res = await call({ action: 'discover', levels: [2], max: 10 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.inserted, 0, 'no lesson-like or short video may be inserted');
  for (const id of [...lessonIds, shortId]) {
    assert.equal(db.rows.has(id), false, id);
  }
  assert.equal(db.log.posts.length, 0);
});

await test('discovery allows natural vlogs, dramas, cartoons and reviews', async () => {
  setEnv();
  const db = createDb();
  const fixtures = {
    VLOGaaaaaaa: {
      title: '我在台湾的一天｜台南小吃 vlog',
      channel: '生活日常',
    },
    DRAMAaaaaaa: {
      title: '华语电视剧 全集 第12集',
      channel: '追剧频道',
    },
    TOONaaaaaaa: {
      title: '国产动画 短片 合集',
      channel: '动画小站',
    },
    REVIEWaaaaa: {
      title: '中文 电影 影评｜年度最佳',
      channel: '影迷说',
    },
  };
  const items = new Map();
  const ids = [];
  for (const [id, fixture] of Object.entries(fixtures)) {
    ids.push(id);
    items.set(
      id,
      ytItem({
        id,
        snippet: {
          title: fixture.title,
          channelTitle: fixture.channel,
          channelId: 'UC1234567890abcdefghij',
          publishedAt: '2026-01-02T03:04:05Z',
          thumbnails: { high: { url: 'https://i.ytimg.com/vi/x/high.jpg' } },
        },
      }),
    );
  }
  db.setYouTube(new Map([['中文 日常 vlog', ids]]), items);
  installFetch(db);

  const res = await call({ action: 'discover', levels: [1], max: 10 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.inserted, ids.length);
  for (const id of ids) {
    const stored = db.rows.get(id);
    assert.equal(stored?.status, 'review', id);
    // Natural content is accepted with no guessed level and no provenance.
    assert.equal(stored?.hsk_level, null, id);
    assert.equal(stored?.transcript_source, null, id);
    assert.equal(stored?.reviewed_by, null, id);
  }
});

await test('discovery metadata-refreshes a public published row without touching curation', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const db = createDb([rowFrom({ transcript_source: 'kept-source', discovery_query: 'kept-query' })]);
  const item = ytItem({
    id,
    snippet: {
      title: 'Newer title',
      channelTitle: 'New channel',
      channelId: 'UC1234567890abcdefghij',
      publishedAt: '2026-01-02T03:04:05Z',
      thumbnails: { high: { url: 'https://i.ytimg.com/vi/x/high.jpg' } },
    },
  });
  db.setYouTube(new Map([['中文 日常 vlog', [id]]]), new Map([[id, item]]));
  installFetch(db);

  const res = await call({ action: 'discover', levels: [2], max: 10 });
  assert.equal(res.status, 200);
  assert.equal(res.body.refreshed, 1);
  assert.equal(res.body.rejected, 0);
  const stored = db.rows.get(id);
  assert.equal(stored.status, 'published');
  assert.equal(stored.title, 'Newer title');
  assert.equal(stored.transcript_source, 'kept-source');
  assert.equal(stored.reviewed_by, 'imran');
  assert.equal(stored.discovery_query, 'kept-query');
  for (const body of db.log.patchBodies) {
    for (const forbidden of ['status', 'transcript', 'reviewed_by', 'discovery_query', 'hsk_level']) {
      assert.equal(Object.hasOwn(body, forbidden), false, forbidden);
    }
  }
});

await test('discovery rejects an existing published row that went nonembeddable, preserving provenance', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const db = createDb([rowFrom({ transcript_source: 'kept-source', discovery_query: 'kept-query' })]);
  const item = ytItem({ id, status: { privacyStatus: 'public', embeddable: false } });
  db.setYouTube(new Map([['中文 日常 vlog', [id]]]), new Map([[id, item]]));
  installFetch(db);

  const res = await call({ action: 'discover', levels: [2], max: 10 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.rejected, 1);
  const stored = db.rows.get(id);
  assert.equal(stored.status, 'rejected');
  assert.equal(stored.transcript.length, 1);
  assert.equal(stored.transcript_source, 'kept-source');
  assert.equal(stored.reviewed_by, 'imran');
  assert.equal(stored.discovery_query, 'kept-query');
  // Only lifecycle columns were patched; no invalid published PATCH was issued.
  assert.equal(db.log.patchBodies.length, 1);
  assert.deepEqual(
    Object.keys(db.log.patchBodies[0]).sort(),
    ['last_refreshed_at', 'status', 'updated_at'],
  );
});

await test('discovery skips a nonpublished row that is missing/private', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const db = createDb([rowFrom({ status: 'review' })]);
  // YouTube returns nothing for this id, but the search still surfaced it.
  db.setYouTube(new Map([['中文 日常 vlog', [id]]]), new Map());
  installFetch(db);

  const res = await call({ action: 'discover', levels: [2], max: 10 });
  assert.equal(res.status, 200);
  assert.equal(res.body.skipped, 1);
  assert.equal(res.body.rejected, 0);
  assert.equal(db.rows.get(id).status, 'review');
  assert.equal(db.log.patchBodies.length, 0);
});

await test('discovery insert race never downgrades a published racer', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const racer = rowFrom({
    title: 'Published by a concurrent import',
    transcript_source: 'concurrent-import',
    reviewed_by: 'other',
    discovery_query: 'racer-query',
  });
  // Discovery sees no existing row (SELECT misses the racer) then inserts; the
  // ignore-duplicates upsert must leave the published racer untouched.
  const db = createDb([], { raceOnInsert: new Map([[id, racer]]) });
  db.setYouTube(new Map([['中文 日常 vlog', [id]]]), new Map([[id, ytItem({ id })]]));
  installFetch(db);

  const res = await call({ action: 'discover', levels: [2], max: 10 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.inserted, 0, 'no row was actually inserted');
  const stored = db.rows.get(id);
  assert.equal(stored.status, 'published');
  assert.equal(stored.title, 'Published by a concurrent import');
  assert.equal(stored.transcript_source, 'concurrent-import');
  assert.equal(stored.discovery_query, 'racer-query');
});

await test('discovery never revives a rejected row', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const db = createDb([rowFrom({ status: 'rejected' })]);
  db.setYouTube(new Map([['中文 日常 vlog', [id]]]), new Map([[id, ytItem({ id })]]));
  installFetch(db);

  const res = await call({ action: 'discover', levels: [2], max: 10 });
  assert.equal(res.status, 200);
  assert.equal(res.body.skipped, 1);
  assert.equal(db.rows.get(id).status, 'rejected');
  assert.equal(db.log.patchBodies.length, 0);
});

await test('discovery still reports too_short for a SEARCH-discovered id that is under 180s', async () => {
  setEnv();
  const db = createDb();
  const id = 'SHORTbbbbbb';
  db.setYouTube(
    new Map([
      ['slow chinese cooking vlog', [id]],
    ]),
    new Map([
      [id, ytItem({ id, contentDetails: { duration: 'PT2M0S', caption: 'true' } })],
    ]),
  );
  installFetch(db);

  // Search results (not operator picks) keep the heuristic gates.
  const res = await call({ action: 'discover', max: 5, queries: ['slow chinese cooking vlog'] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.inserted, 0);
  assert.equal(res.body.skipped, 1);
  assert.deepEqual(res.body.skips, [{ youtube_id: id, reason: 'too_short' }]);
  assert.equal(db.rows.has(id), false);
});

await test('discovery reports unavailable for a private operator id', async () => {
  setEnv();
  const db = createDb();
  const id = 'PRIVATEaaaa';
  db.setYouTube(
    new Map(),
    new Map([
      [
        id,
        ytItem({
          id,
          status: { privacyStatus: 'private', embeddable: true },
        }),
      ],
    ]),
  );
  installFetch(db);

  const res = await call({ action: 'discover', max: 5, ids: [id] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.inserted, 0);
  assert.equal(res.body.skipped, 1);
  assert.deepEqual(res.body.skips, [{ youtube_id: id, reason: 'unavailable' }]);
  assert.equal(db.rows.has(id), false);
});

await test('discovery reports rejected for an operator id with a rejected row', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const db = createDb([rowFrom({ status: 'rejected' })]);
  db.setYouTube(new Map(), new Map([[id, ytItem({ id })]]));
  installFetch(db);

  const res = await call({ action: 'discover', max: 5, ids: [id] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.skipped, 1);
  assert.deepEqual(res.body.skips, [{ youtube_id: id, reason: 'rejected' }]);
  assert.equal(db.rows.get(id).status, 'rejected');
});

await test('discovery bounds metadata PATCH concurrency to <= 6', async () => {
  setEnv();
  const ids = Array.from({ length: 20 }, (_, i) => `BOUND${String(i).padStart(6, '0')}`);
  const initial = ids.map((id, i) => rowFrom({ id: 'yt_' + id, youtube_id: id, status: 'review', hsk_level: 1 }));
  const db = createDb(initial);
  const items = new Map(ids.map((id) => [id, ytItem({ id })]));
  db.setYouTube(
    new Map([
      ['华语电视剧 第1集', ids.slice(0, 10)],
      ['中国电视剧 第1集', ids.slice(10)],
    ]),
    items,
  );
  installFetch(db);

  const res = await call({ action: 'discover', levels: [1], max: 10 });
  assert.equal(res.status, 200);
  assert.equal(res.body.refreshed, 20);
  assert.ok(db.maxInFlightPatches <= 6, `max in flight ${db.maxInFlightPatches}`);
  assert.ok(db.maxInFlightPatches > 1, 'expected real concurrency');
});

// ---------------------------------------------------------------------------
// 3. Import: publish / already_published / rejected gate / metadata
// ---------------------------------------------------------------------------

await test('import creates a published row through the atomic RPC', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const db = createDb();
  db.setYouTube(new Map(), new Map([[id, ytItem({ id })]]));
  installFetch(db);

  const res = await call({
    action: 'import',
    youtube_id: id,
    hsk_level: 2,
    transcript: goodTranscript,
    transcript_source: 'manual-review',
    reviewed_by: 'imran',
    reviewed: true,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.status, 'published');
  assert.equal(res.body.created, true);
  assert.equal(db.log.rpcs.length, 1);
  const row = db.rows.get(id);
  assert.equal(row.status, 'published');
  assert.equal(row.reviewed_by, 'imran');
  assert.equal(row.transcript.length, 2);
});

await test('import without review leaves the row in review', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const db = createDb();
  db.setYouTube(new Map(), new Map([[id, ytItem({ id })]]));
  installFetch(db);

  const res = await call({
    action: 'import',
    youtube_id: id,
    hsk_level: 2,
    transcript: goodTranscript,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'review');
  assert.equal(db.rows.get(id).status, 'review');
  assert.equal(db.rows.get(id).reviewed_by, null);
});

await test('import refuses to overwrite a published row (already_published)', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const db = createDb([rowFrom({ title: 'Published title' })]);
  db.setYouTube(new Map(), new Map([[id, ytItem({ id })]]));
  installFetch(db);

  const res = await call({
    action: 'import',
    youtube_id: id,
    hsk_level: 2,
    transcript: goodTranscript,
    transcript_source: 'new-source',
    reviewed_by: 'someone-else',
    reviewed: true,
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'already_published');
  const row = db.rows.get(id);
  assert.equal(row.title, 'Published title');
  assert.equal(row.transcript_source, 'manual-review');
  assert.equal(row.reviewed_by, 'imran');
});

await test('import preserves discovery_query and created_at on re-import', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const createdAt = '2025-06-01T00:00:00.000Z';
  const db = createDb([
    rowFrom({ status: 'review', discovery_query: '华语电视剧 第1集', created_at: createdAt }),
  ]);
  db.setYouTube(new Map(), new Map([[id, ytItem({ id })]]));
  installFetch(db);

  const res = await call({
    action: 'import',
    youtube_id: id,
    hsk_level: 4,
    transcript: goodTranscript,
    transcript_source: 'manual-review',
    reviewed_by: 'imran',
    reviewed: true,
  });
  assert.equal(res.status, 200);
  const row = db.rows.get(id);
  assert.equal(row.status, 'published');
  assert.equal(row.hsk_level, 4);
  assert.equal(row.discovery_query, '华语电视剧 第1集');
  assert.equal(row.created_at, createdAt);
});

await test('import of a rejected row requires allow_rejected', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const db = createDb([rowFrom({ status: 'rejected', discovery_query: 'kept-query' })]);
  db.setYouTube(new Map(), new Map([[id, ytItem({ id })]]));
  installFetch(db);

  const blocked = await call({
    action: 'import',
    youtube_id: id,
    hsk_level: 2,
    transcript: goodTranscript,
    transcript_source: 'manual-review',
    reviewed_by: 'imran',
    reviewed: true,
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error, 'rejected_moderation');
  assert.equal(db.rows.get(id).status, 'rejected');
  assert.equal(db.rows.get(id).discovery_query, 'kept-query');

  const allowed = await call({
    action: 'import',
    youtube_id: id,
    hsk_level: 2,
    transcript: goodTranscript,
    transcript_source: 'manual-review',
    reviewed_by: 'imran',
    reviewed: true,
    allow_rejected: true,
  });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  assert.equal(db.rows.get(id).status, 'published');
  assert.equal(db.rows.get(id).discovery_query, 'kept-query');
});

await test('allow_rejected must be a boolean when present', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const db = createDb();
  db.setYouTube(new Map(), new Map([[id, ytItem({ id })]]));
  installFetch(db);
  const res = await call({
    action: 'import',
    youtube_id: id,
    hsk_level: 2,
    transcript: goodTranscript,
    allow_rejected: 'yes',
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'bad_request');
  assert.equal(db.log.rpcs.length, 0);
});

await test('import rejects a private/nonembeddable video with 404', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const db = createDb();
  db.setYouTube(
    new Map(),
    new Map([[id, ytItem({ id, status: { privacyStatus: 'private', embeddable: true } })]]),
  );
  installFetch(db);
  const res = await call({
    action: 'import',
    youtube_id: id,
    hsk_level: 2,
    transcript: goodTranscript,
  });
  assert.equal(res.status, 404);
  assert.equal(res.body.error, 'video_unavailable');
  assert.equal(db.log.rpcs.length, 0);
});

await test('concurrent imports never downgrade a published row', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const db = createDb();
  db.setYouTube(new Map(), new Map([[id, ytItem({ id })]]));
  installFetch(db);

  const publish = call({
    action: 'import',
    youtube_id: id,
    hsk_level: 2,
    transcript: goodTranscript,
    transcript_source: 'manual-review',
    reviewed_by: 'imran',
    reviewed: true,
  });
  const reviewOnly = call({
    action: 'import',
    youtube_id: id,
    hsk_level: 2,
    transcript: goodTranscript,
  });
  const [a, b] = await Promise.all([publish, reviewOnly]);

  // One publish always ends in a published row; the second call either sees it
  // already_published (400) or ran first and got upgraded. No error other than
  // already_published, and never a downgrade.
  for (const res of [a, b]) {
    if (res.status !== 200) {
      assert.equal(res.status, 400);
      assert.equal(res.body.error, 'already_published');
    }
  }
  assert.ok([a, b].some((res) => res.status === 200 && res.body.status === 'published'));
  assert.equal(db.rows.get(id).status, 'published');
  assert.equal(db.rows.get(id).reviewed_by, 'imran');
});

// ---------------------------------------------------------------------------
// 4. Refresh and reject
// ---------------------------------------------------------------------------

await test('explicit refresh updates metadata only', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const db = createDb([rowFrom()]);
  db.setYouTube(new Map(), new Map([[id, ytItem({ id, snippet: {
    title: 'Refreshed title',
    channelTitle: 'Channel',
    channelId: 'UC1234567890abcdefghij',
    publishedAt: '2026-01-02T03:04:05Z',
    thumbnails: { high: { url: 'https://i.ytimg.com/vi/x/high.jpg' } },
  } })]]));
  installFetch(db);

  const res = await call({ action: 'refresh', ids: [id] });
  assert.equal(res.status, 200);
  assert.equal(res.body.refreshed, 1);
  const row = db.rows.get(id);
  assert.equal(row.title, 'Refreshed title');
  assert.equal(row.status, 'published');
  assert.equal(row.transcript.length, 1);
  assert.equal(row.transcript_source, 'manual-review');
});

await test('scheduled due-soon refresh selects published rows at 28 days, oldest first', async () => {
  setEnv();
  const dueId = 'dQw4w9WgXcQ';
  const recentId = 'oXsGIcz3LOA';
  const reviewId = 'cHKQDMi-Cz0';
  const day = 24 * 60 * 60 * 1000;
  const db = createDb([
    rowFrom({ youtube_id: dueId, id: 'yt_' + dueId, last_refreshed_at: new Date(Date.now() - 28 * day).toISOString() }),
    rowFrom({ youtube_id: recentId, id: 'yt_' + recentId, last_refreshed_at: new Date(Date.now() - 27 * day).toISOString() }),
    rowFrom({ youtube_id: reviewId, id: 'yt_' + reviewId, status: 'review', hsk_level: null, transcript: [], transcript_source: null, last_refreshed_at: new Date(Date.now() - 60 * day).toISOString() }),
  ]);
  db.setYouTube(new Map(), new Map([[dueId, ytItem({ id: dueId })]]));
  installFetch(db);
  const res = await call({ action: 'refresh', due_soon: true });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, action: 'refresh', refreshed: 1, rejected: 0 });
  const refreshQuery = db.log.requests.find((entry) => entry.includes('last_refreshed_at=lte.'));
  assert.ok(refreshQuery, 'due-soon cutoff query was made');
  const cutoff = Date.parse(decodeURIComponent(refreshQuery.split('last_refreshed_at=lte.')[1].split('&')[0]));
  assert.ok(Math.abs(cutoff - (Date.now() - 28 * day)) < 5000);
  assert.equal(db.rows.get(recentId).title, 'Old title');
  assert.equal(db.rows.get(reviewId).status, 'review');
});

await test('refresh rejects an inaccessible published row, preserving provenance', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const db = createDb([rowFrom({ discovery_query: 'kept-query' })]);
  db.setYouTube(new Map(), new Map()); // videos.list returns nothing
  installFetch(db);

  const res = await call({ action: 'refresh', ids: [id] });
  assert.equal(res.status, 200);
  assert.equal(res.body.rejected, 1);
  const row = db.rows.get(id);
  assert.equal(row.status, 'rejected');
  assert.equal(row.transcript.length, 1);
  assert.equal(row.transcript_source, 'manual-review');
  assert.equal(row.discovery_query, 'kept-query');
});

await test('explicit reject flips rows to rejected', async () => {
  setEnv();
  const id = 'dQw4w9WgXcQ';
  const db = createDb([rowFrom({ status: 'review', reviewed_by: null, reviewed_at: null })]);
  installFetch(db);

  const res = await call({ action: 'reject', ids: ['yt_' + id] });
  assert.equal(res.status, 200);
  assert.equal(res.body.rejected, 1);
  assert.equal(db.rows.get(id).status, 'rejected');
});

await test('reject of an unknown id returns 404', async () => {
  setEnv();
  const db = createDb();
  installFetch(db);
  const res = await call({ action: 'reject', ids: ['yt_dQw4w9WgXcQ'] });
  assert.equal(res.status, 404);
  assert.equal(res.body.error, 'video_not_found');
});

// ---------------------------------------------------------------------------
// 5. RPC SQL contract (static; the lead executes it live)
// ---------------------------------------------------------------------------

await test('migration RPC is service-role-only, advisory-locked and status-guarded', async () => {
  const sql = readFileSync(join(ROOT, 'supabase', 'migrations', '0007_videos.sql'), 'utf8');
  const fn = sql.slice(
    sql.indexOf('create or replace function public.import_video_review'),
    sql.indexOf('comment on function public.import_video_review'),
  );
  assert.match(fn, /security invoker/);
  assert.match(fn, /pg_advisory_xact_lock\(/);
  assert.match(fn, /for update/);
  assert.match(fn, /if v_existing\.status = 'published' then/);
  assert.match(fn, /'already_published'/);
  assert.match(fn, /v_existing\.status = 'rejected' and not coalesce\(p_allow_rejected, false\)/);
  assert.match(fn, /'rejected_moderation'/);
  // Provenance + created_at are never rewritten on update.
  const updateBlock = fn
    .slice(fn.indexOf('update public.videos set'), fn.indexOf('where id = v_existing.id'))
    .replace(/--[^\n]*/g, '');
  for (const forbidden of ['discovery_query', 'created_at']) {
    assert.equal(updateBlock.includes(forbidden), false, forbidden);
  }
  assert.match(sql, /revoke execute on function public\.import_video_review\([\s\S]*?from anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.import_video_review\([\s\S]*?to service_role;/);
});

// ---------------------------------------------------------------------------

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;

console.log(`\n${passed}/${results.length} runtime assertions passed`);

if (failed > 0) {
  console.error(`${failed} assertion(s) failed`);
  process.exit(1);
}