// KIROSHI — Phase 4 AI generator runtime verification.
//
// Deno is not available in CI, so this harness imports the *real*
// supabase/functions/ai-generate/index.ts by rewriting the single relative
// `./contract.mjs` import to an absolute file URL and replacing the trailing
// `Deno.serve(handleRequest)` entrypoint with a harmless export, then imports
// the temp .mjs dynamically (same technique as verify-video-runtime.mjs).
//
// The module is exercised through its real `handleRequest` export with a
// stubbed `Deno.env`, a stubbed global `fetch` backed by an in-memory
// PostgREST + auth + provider replica. No third-party packages, no network.
//
//   node tests/verify-ai-runtime.mjs

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..');
const FN_PATH = join(ROOT, 'supabase', 'functions', 'ai-generate', 'index.ts');
const CONTRACT_PATH = join(ROOT, 'supabase', 'functions', 'ai-generate', 'contract.mjs');

const SUPABASE_URL = 'https://test.supabase.co';
const VALID_JWT = 'valid-jwt';
const VALID_USER_ID = 'user-11111111-2222-3333-4444-555555555555';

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

  const dir = mkdtempSync(join(tmpdir(), 'kiroshi-ai-runtime-'));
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
// In-memory PostgREST + auth + provider replica
// ---------------------------------------------------------------------------

function createBackend() {
  const cache = new Map(); // "task|word_key|hsk" -> { content, created_by }
  const generations = []; // { id, user_key, created_at }
  let nextId = 1;
  const log = { requests: [], providerCalls: [], reserves: [], releases: [] };

  function handleReserve(body) {
    log.reserves.push(body);
    const daily = Number.isInteger(body.p_daily_cap) ? body.p_daily_cap : 30;
    const monthly = Number.isInteger(body.p_monthly_cap) ? body.p_monthly_cap : 10000;
    const user = body.p_user_key;
    if (typeof user !== 'string' || user.length < 1 || user.length > 100) {
      return [{ status: 'bad_user', reservation_id: null }];
    }
    const today = new Date().toISOString().slice(0, 10);
    const usedToday = generations.filter(
      (g) => g.user_key === user && g.created_at.slice(0, 10) === today,
    ).length;
    if (usedToday >= daily) return [{ status: 'daily_cap', reservation_id: null }];
    const month = today.slice(0, 7);
    const usedMonth = generations.filter((g) => g.created_at.slice(0, 7) === month).length;
    if (usedMonth >= monthly) return [{ status: 'monthly_cap', reservation_id: null }];
    const id = nextId;
    nextId += 1;
    generations.push({ id, user_key: user, created_at: new Date().toISOString() });
    return [{ status: 'ok', reservation_id: id }];
  }

  function handleRest(url, method, bodyText) {
    log.requests.push(`${method} ${url.pathname.replace('/rest/v1/', '')}${url.search}`);
    const path = url.pathname.replace('/rest/v1/', '');

    if (path === 'rpc/ai_reserve_generation' && method === 'POST') {
      return { status: 200, body: handleReserve(JSON.parse(bodyText)) };
    }

    if (path === 'ai_generations' && method === 'DELETE') {
      const id = Number(url.searchParams.get('id')?.replace('eq.', ''));
      log.releases.push(id);
      const index = generations.findIndex((g) => g.id === id);
      if (index !== -1) generations.splice(index, 1);
      return { status: 204, body: null };
    }

    if (path === 'ai_cache' && method === 'GET') {
      const task = url.searchParams.get('task')?.replace('eq.', '');
      const wordKey = url.searchParams.get('word_key')?.replace('eq.', '');
      const level = Number(url.searchParams.get('hsk_level')?.replace('eq.', ''));
      const key = `${task}|${wordKey}|${level}`;
      const row = cache.get(key);
      return { status: 200, body: row ? [{ content: row.content }] : [] };
    }

    if (path === 'ai_cache' && method === 'POST') {
      if (backend.failNextCachePost) {
        backend.failNextCachePost = false;
        return { status: 500, body: 'DB_WRITE_FAILED' };
      }
      const rows = JSON.parse(bodyText);
      for (const row of rows) {
        const key = `${row.task}|${row.word_key}|${row.hsk_level}`;
        // Concurrent misses retain the first validated item and timestamp.
        if (!cache.has(key)) cache.set(key, { content: row.content });
      }
      return { status: 201, body: null };
    }

    throw new Error(`unhandled REST: ${method} ${path}${url.search}`);
  }

  const backend = {
    cache,
    generations,
    log,
    handleRest,
    failNextCachePost: false,
    get providerCallCount() {
      return log.providerCalls.length;
    },
  };
  return backend;
}

// Provider responses are drained from a queue. Each entry is either a raw
// content string, an object (serialized), or {httpStatus, body} for errors.
function installFetch(backend, options = {}) {
  const providerQueue = options.providerQueue ? [...options.providerQueue] : [];
  const authMode = options.authMode ?? 'valid'; // valid | invalid | network_error
  let providerNetworkError = options.providerNetworkError === true;

  globalThis.fetch = async (input, init = {}) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);

    if (url.hostname === 'sub-zl.ap-sub.top') {
      backend.log.providerCalls.push({ url: request.url, body: init.body });
      if (providerNetworkError) {
        providerNetworkError = false;
        throw new Error('provider unreachable');
      }
      const next = providerQueue.shift();
      if (next == null) throw new Error('no provider response queued');
      if (next.httpStatus) {
        return new Response(next.body ?? 'UPSTREAM_LEAK', { status: next.httpStatus });
      }
      const content = typeof next === 'string' ? next : JSON.stringify(next);
      return Response.json({ choices: [{ message: { content } }] });
    }

    if (url.origin === SUPABASE_URL) {
      if (url.pathname === '/auth/v1/user') {
        backend.log.requests.push('GET /auth/v1/user');
        if (authMode === 'network_error') throw new Error('auth unreachable');
        if (authMode === 'invalid') {
          return new Response('UPSTREAM_LEAK', { status: 401 });
        }
        const token = request.headers.get('authorization')?.replace('Bearer ', '');
        if (token !== VALID_JWT) return new Response('', { status: 401 });
        return Response.json({ id: VALID_USER_ID });
      }
      const bodyText = request.method === 'POST' ? await request.text() : '';
      const result = backend.handleRest(url, request.method.toUpperCase(), bodyText);
      if (result.status === 204 || result.body === null) {
        return new Response(null, { status: result.status });
      }
      return Response.json(result.body, { status: result.status });
    }

    throw new Error(`unexpected fetch: ${request.url}`);
  };

  return { providerQueue };
}

// ---------------------------------------------------------------------------
// Fixtures + request helpers
// ---------------------------------------------------------------------------

function setEnv(overrides = {}) {
  envVault = {
    AI_PROVIDER_KEY: 'test-provider-key',
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
    SUPABASE_ANON_KEY: 'test-anon',
    ...overrides,
  };
}

const SENTENCE = {
  hanzi: '我每天吃一个苹果。', // 8 Han
  pinyin: 'wǒ měi tiān chī yí gè píng guǒ.',
  meaning: 'I eat an apple every day.',
  cloze: '我每天吃一个苹果。',
  en: 'I eat an apple every day.',
};

const INVALID_TEXT = {
  hanzi: '我每天吃apple。',
  pinyin: 'wo mei tian chi apple',
  meaning: '',
  cloze: '',
};

// Five valid, distinct target-once sentences for batch tests.
const BATCH_SENTENCES = [
  { hanzi: '我每天吃一个苹果。', pinyin: 'wǒ měi tiān chī yí gè píng guǒ.', meaning: 'apple', cloze: '我每天吃一个苹果。', en: 'I eat an apple daily.' },
  { hanzi: '他今天买了一个苹果。', pinyin: 'tā jīn tiān mǎi le yí gè píng guǒ.', meaning: 'apple', cloze: '他今天买了一个苹果。', en: 'He bought an apple today.' },
  { hanzi: '我们都很喜欢吃苹果。', pinyin: 'wǒ men dōu hěn xǐ huān chī píng guǒ.', meaning: 'apple', cloze: '我们都很喜欢吃苹果。', en: 'We all like eating apples.' },
  { hanzi: '妈妈给我两个红苹果。', pinyin: 'mā ma gěi wǒ liǎng gè hóng píng guǒ.', meaning: 'apple', cloze: '妈妈给我两个红苹果。', en: 'Mom gave me two red apples.' },
  { hanzi: '这个苹果真的非常甜。', pinyin: 'zhè ge píng guǒ zhēn de fēi cháng tián.', meaning: 'apple', cloze: '这个苹果真的非常甜。', en: 'This apple is really sweet.' },
];
const batchPayload = (n) => ({ items: BATCH_SENTENCES.slice(0, n) });

function wordBody(overrides = {}) {
  return {
    task: 'sentence',
    hsk_level: 2,
    word_id: 'cedict-1',
    hanzi: '苹果',
    pinyin: 'píng guǒ',
    meaning: 'apple',
    ...overrides,
  };
}

async function call(body, { authorization = null, raw = null, method = 'POST' } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (authorization !== null) headers.authorization = authorization;
  const request = new Request('https://edge.test/functions/v1/ai-generate', {
    method,
    headers,
    body: method === 'POST' ? (raw ?? JSON.stringify(body)) : undefined,
  });
  const response = await handleRequest(request);
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
    headers: response.headers,
  };
}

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
// 1. Transport, CORS, config, body size
// ---------------------------------------------------------------------------

await test('non-POST methods are rejected; OPTIONS is a CORS preflight', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend);

  const get = await call(null, { method: 'GET' });
  assert.equal(get.status, 400);
  assert.deepEqual(get.body, { ok: false, error: 'method_not_allowed' });

  const options = await call(null, { method: 'OPTIONS' });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
  assert.match(options.headers.get('access-control-allow-headers'), /authorization/);
  assert.match(options.headers.get('access-control-allow-headers'), /content-type/);
});

await test('successful response carries CORS headers', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { providerQueue: [SENTENCE] });
  const res = await call(wordBody(), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.headers.get('access-control-allow-origin') !== null, true);
});

await test('missing env maps to 500 server_misconfigured', async () => {
  for (const missing of ['AI_PROVIDER_KEY', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) {
    setEnv({ [missing]: '' });
    installFetch(createBackend());
    const res = await call(wordBody());
    assert.equal(res.status, 500, missing);
    assert.equal(res.body.error, 'server_misconfigured');
  }
});

await test('bad JSON and oversized bodies are bounded 400s', async () => {
  setEnv();
  installFetch(createBackend());
  const badJson = await call(null, { raw: 'not json' });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.error, 'bad_json');

  const huge = await call(null, { raw: JSON.stringify({ pad: 'x'.repeat(40000) }) });
  assert.equal(huge.status, 400);
  assert.equal(huge.body.error, 'body_too_large');
});

// ---------------------------------------------------------------------------
// 2. Request validation → bounded reasons only
// ---------------------------------------------------------------------------

await test('malformed requests return 400 bad_request (bounded)', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend);
  const cases = [
    wordBody({ task: 'story' }),
    wordBody({ hsk_level: 9 }),
    wordBody({ word_id: '' }),
    wordBody({ hanzi: '' }),
    { task: 'passage', hsk_level: 1 },
  ];
  for (const body of cases) {
    const res = await call(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.deepEqual(res.body, { ok: false, error: 'bad_request' });
  }
  // No upstream or DB work happened for rejected requests.
  assert.equal(backend.providerCallCount, 0);
});

// ---------------------------------------------------------------------------
// 3. Auth: JWT verified vs anon accepted
// ---------------------------------------------------------------------------

await test('invalid JWT is 401; anonymous is accepted as user anon', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { authMode: 'invalid', providerQueue: [SENTENCE] });
  const bad = await call(wordBody(), { authorization: 'Bearer bad-token' });
  assert.equal(bad.status, 401);
  assert.equal(bad.body.error, 'unauthorized');

  const backend2 = createBackend();
  installFetch(backend2, { providerQueue: [SENTENCE] });
  const anon = await call(wordBody(), { authorization: null });
  assert.equal(anon.status, 200, JSON.stringify(anon.body));
  // The reservation user_key is 'anon', never the body's user_id.
  assert.equal(backend2.log.reserves[0].p_user_key, 'anon');
});

await test('a body user_id cannot impersonate another user for caps', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { providerQueue: [SENTENCE] });
  await call(wordBody({ user_id: 'someone-else' }), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(backend.log.reserves[0].p_user_key, VALID_USER_ID);
});

// ---------------------------------------------------------------------------
// 4. Cache: hit is free and makes no provider call
// ---------------------------------------------------------------------------

await test('cache hit path: second identical call makes NO provider call', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { providerQueue: [SENTENCE] });

  const first = await call(wordBody(), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(first.status, 200);
  assert.equal(first.body.cached, false);
  assert.equal(backend.providerCallCount, 1);
  assert.equal(backend.generations.length, 1);

  const second = await call(wordBody(), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(second.status, 200);
  assert.equal(second.body.cached, true);
  assert.deepEqual(second.body.item, SENTENCE);
  assert.equal(backend.providerCallCount, 1, 'cache hit must not call the provider');
  assert.equal(backend.generations.length, 1, 'cache hit must not reserve a generation');
});

await test('cache miss + success stores the validated item', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { providerQueue: [SENTENCE] });
  const res = await call(wordBody(), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.cached, false);
  assert.deepEqual(res.body.item, SENTENCE);
  assert.equal(backend.cache.size, 1);
});

await test('concurrent same-key misses retain the first persisted item', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { providerQueue: [SENTENCE, { ...SENTENCE, en: 'Concurrent replacement' }] });
  const requests = Promise.all([
    call(wordBody(), { authorization: null }),
    call(wordBody(), { authorization: null }),
  ]);
  const [first, second] = await requests;
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const stored = [...backend.cache.values()];
  assert.equal(stored.length, 1);
  assert.notEqual(stored[0].content.items[0].en, 'Concurrent replacement');
});

// ---------------------------------------------------------------------------
// 4b. Sentence batches: size, one charge, distinct cache key, back-compat
// ---------------------------------------------------------------------------

await test('batch of 3 returns items array, one quota charge, cached on repeat', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { providerQueue: [batchPayload(3)] });

  const first = await call(wordBody({ count: 3 }), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.ok, true);
  assert.equal(first.body.items.length, 3);
  assert.equal(first.body.item, undefined, 'batch response has no single item');
  assert.equal(first.body.cached, false);
  assert.equal(backend.providerCallCount, 1, 'one provider call for the batch');
  assert.equal(backend.generations.length, 1, 'exactly one reservation/charge');

  const second = await call(wordBody({ count: 3 }), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(second.body.cached, true);
  assert.equal(second.body.items.length, 3);
  assert.equal(backend.providerCallCount, 1, 'cache hit makes no provider call');
  assert.equal(backend.generations.length, 1, 'cache hit is free');
});

await test('batches of 3 and 5 use distinct cache keys and do not collide', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { providerQueue: [batchPayload(3), batchPayload(5)] });
  const three = await call(wordBody({ count: 3 }), { authorization: `Bearer ${VALID_JWT}` });
  const five = await call(wordBody({ count: 5 }), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(three.body.cached, false);
  assert.equal(five.body.cached, false);
  assert.equal(five.body.items.length, 5);
  assert.equal(backend.providerCallCount, 2);
  assert.equal(backend.cache.size, 2);
  for (const key of backend.cache.keys()) {
    assert.match(key, /^sentence\|cedict-1#[0-9a-f]{32}#n[35]\|2$/);
  }
});

await test('default single response stays {item:...}; legacy bare-object rows unwrap', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { providerQueue: [SENTENCE] });
  const single = await call(wordBody(), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(single.status, 200);
  assert.equal(Array.isArray(single.body.items), false);
  assert.deepEqual(single.body.item, SENTENCE);
  // New rows persist as {items:[...]} even for a single item.
  const key = [...backend.cache.keys()][0];
  assert.deepEqual(backend.cache.get(key).content.items[0], SENTENCE);

  // A legacy row stored as a bare item object still unwraps to {item:...}.
  backend.cache.set(key, { content: { ...SENTENCE, en: 'legacy' } });
  const legacy = await call(wordBody(), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
  assert.equal(legacy.body.cached, true);
  assert.equal(legacy.body.item.en, 'legacy');
});

await test('invalid batch (bad item / duplicates / wrong size) rejects all-or-nothing', async () => {
  setEnv();
  const backend = createBackend();
  // 3 queued bad payloads: one invalid item per attempt, then bounded failure.
  installFetch(backend, {
    providerQueue: [
      { items: [BATCH_SENTENCES[0], { ...BATCH_SENTENCES[1], hanzi: '他今天买了一个香蕉。' }, BATCH_SENTENCES[2]] },
      { items: [BATCH_SENTENCES[0], BATCH_SENTENCES[0], BATCH_SENTENCES[2]] },
      batchPayload(2),
    ],
  });
  const res = await call(wordBody({ count: 3 }), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(res.status, 502);
  assert.equal(res.body.error, 'generation_failed');
  assert.equal(backend.providerCallCount, 3);
  assert.equal(backend.cache.size, 0, 'nothing persisted for a partial batch');
  assert.equal(backend.generations.length, 0, 'failed batch refunds its single charge');
});

// ---------------------------------------------------------------------------
// 5. Retry: invalid output → one retry → generation_failed, no upstream text
// ---------------------------------------------------------------------------

await test('invalid output uses at most two retries; persistent failure leaks no upstream text', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, {
    providerQueue: [
      INVALID_TEXT,
      { ...INVALID_TEXT, hanzi: 'UPSTREAM_SECRET_MARKER' },
      INVALID_TEXT,
    ],
  });
  const res = await call(wordBody(), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(res.status, 502);
  assert.deepEqual(res.body, { ok: false, error: 'generation_failed' });
  assert.equal(backend.providerCallCount, 3, 'two bounded retries');
  assert.equal(JSON.stringify(res.body).includes('UPSTREAM_SECRET_MARKER'), false);
  assert.equal(JSON.stringify(res.body).includes('apple'), false);
});

await test('invalid output then valid retry succeeds', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { providerQueue: [INVALID_TEXT, SENTENCE] });
  const res = await call(wordBody(), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(backend.providerCallCount, 2);
  assert.equal(res.body.cached, false);
});

await test('provider HTTP error never leaks upstream text', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, {
    providerQueue: [{ httpStatus: 500, body: 'UPSTREAM_SECRET_500' }],
  });
  const res = await call(wordBody(), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(res.status, 502);
  assert.deepEqual(res.body, { ok: false, error: 'generation_failed' });
  assert.equal(JSON.stringify(res.body).includes('UPSTREAM_SECRET_500'), false);
});

await test('failed generation releases its reservation (not billed)', async () => {
  setEnv({ AI_MONTHLY_CAP: '1' });
  const backend = createBackend();
  // First request: three invalid outputs → failure, reservation released.
  installFetch(backend, { providerQueue: [INVALID_TEXT, INVALID_TEXT, INVALID_TEXT] });
  const failed = await call(wordBody({ word_id: 'w-fail' }), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(failed.status, 502);
  assert.equal(backend.generations.length, 0, 'reservation released');
  assert.equal(backend.log.releases.length, 1);

  // The single monthly slot is still available for a real generation.
  installFetch(backend, { providerQueue: [SENTENCE] });
  const ok = await call(wordBody({ word_id: 'w-ok' }), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

// ---------------------------------------------------------------------------
// 6. Caps: daily 30, global monthly, both atomic and cache-hit-free
// ---------------------------------------------------------------------------

await test('31st billable generation today → 429 cap_reached', async () => {
  setEnv();
  const backend = createBackend();
  // 30 distinct word_ids → 30 cache misses, each needing a valid response.
  const queue = Array.from({ length: 30 }, () => SENTENCE);
  installFetch(backend, { providerQueue: queue });

  for (let i = 0; i < 30; i += 1) {
    const res = await call(wordBody({ word_id: `w-${i}` }), {
      authorization: `Bearer ${VALID_JWT}`,
    });
    assert.equal(res.status, 200, `generation ${i}: ${JSON.stringify(res.body)}`);
  }
  assert.equal(backend.providerCallCount, 30);

  const over = await call(wordBody({ word_id: 'w-30' }), {
    authorization: `Bearer ${VALID_JWT}`,
  });
  assert.equal(over.status, 429);
  assert.deepEqual(over.body, { ok: false, error: 'cap_reached' });
  assert.equal(backend.providerCallCount, 30, 'cap must block before the provider');
});

await test('cache hits do not consume the daily cap', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { providerQueue: [SENTENCE] });
  for (let i = 0; i < 40; i += 1) {
    const res = await call(wordBody(), { authorization: `Bearer ${VALID_JWT}` });
    assert.equal(res.status, 200, `hit ${i}`);
  }
  assert.equal(backend.providerCallCount, 1);
  assert.equal(backend.generations.length, 1);
});

await test('global monthly cap is enforced', async () => {
  setEnv({ AI_MONTHLY_CAP: '2' });
  const backend = createBackend();
  installFetch(backend, { providerQueue: Array.from({ length: 2 }, () => SENTENCE) });
  for (let i = 0; i < 2; i += 1) {
    const res = await call(wordBody({ word_id: `m-${i}` }), {
      authorization: `Bearer ${VALID_JWT}`,
    });
    assert.equal(res.status, 200, `month ${i}`);
  }
  const over = await call(wordBody({ word_id: 'm-2' }), {
    authorization: `Bearer ${VALID_JWT}`,
  });
  assert.equal(over.status, 429);
  assert.equal(over.body.error, 'cap_reached');
});

// ---------------------------------------------------------------------------
// 7. Passage path (topic key, pinyin_lines, no target anchoring)
// ---------------------------------------------------------------------------

const PASSAGE_HANZI =
  '今天天气非常好，我和朋友一起去了城市里最大的公园。' +
  '我们在公园里看到很多漂亮的花，也听到很多小鸟在树上唱歌。' +
  '中午的时候，我们坐在大树下面吃午饭，还喝了一点儿茶。' +
  '下午我们慢慢走回家，路上买了一些水果和面包。' +
  '这一天我们玩得非常开心，希望下个周末还可以再来这里。';

const PASSAGE = {
  title: '去公园玩',
  hanzi: PASSAGE_HANZI,
  pinyin_lines: [
    'jīn tiān tiān qì fēi cháng hǎo, wǒ hé péng you yì qǐ qù le chéng shì lǐ zuì dà de gōng yuán.',
    'wǒ men zài gōng yuán lǐ kàn dào hěn duō piào liang de huā, yě tīng dào hěn duō xiǎo niǎo zài shù shàng chàng gē.',
    'zhōng wǔ de shí hou, wǒ men zuò zài dà shù xià miàn chī wǔ fàn, hái hē le yì diǎnr chá.',
    'xià wǔ wǒ men màn man zǒu huí jiā, lù shàng mǎi le yì xiē shuǐ guǒ hé miàn bāo.',
    'zhè yì tiān wǒ men wán de fēi cháng kāi xīn, xī wàng xià gè zhōu mò hái kě yǐ zài lái zhè lǐ.',
  ],
  en: 'The weather was great and I went to the biggest park in the city with a friend.',
};

await test('passage request generates and caches under a topic: key', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { providerQueue: [PASSAGE] });
  const body = { task: 'passage', hsk_level: 3, topic: '公园' };
  const res = await call(body, { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.item.pinyin_lines.length, 5);
  assert.deepEqual(res.body.item.used_word_ids, []);
  assert.equal([...backend.cache.keys()][0], 'passage|topic:公园|3');

  const again = await call(body, { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(again.body.cached, true);
  assert.equal(backend.providerCallCount, 1);
});

// Average-sized passage: 8 sentences, 130 Han.
const PASSAGE_AVERAGE = {
  title: '去公园散步',
  hanzi: [
    '今天天气非常好，我们一起去公园里玩。',
    '公园里有很多漂亮的花和绿色的大树。',
    '我们先坐在大树下面吃了一点儿水果。',
    '然后我们在公园的湖边慢慢散步聊天。',
    '中午我们买了一些面包和苹果当午饭。',
    '下午我们听到小鸟在树上开心地唱歌。',
    '我们还看到很多小朋友在草地上玩游戏。',
    '这一天我们玩得非常开心希望下次再来。',
  ].join(''),
  pinyin_lines: [
    'jīn tiān tiān qì fēi cháng hǎo.',
    'gōng yuán lǐ yǒu hěn duō huā.',
    'wǒ men zuò zài dà shù xià miàn.',
    'wǒ men zài hú biān sàn bù.',
    'zhōng wǔ wǒ men mǎi le miàn bāo.',
    'xià wǔ xiǎo niǎo zài shù shàng chàng gē.',
    'wǒ men kàn dào xiǎo péng you wán yóu xì.',
    'zhè yì tiān wǒ men wán de kāi xīn.',
  ],
  en: 'A happy day walking and playing in the park.',
};

await test('average passage uses a larger band and derives used_word_ids from text', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { providerQueue: [PASSAGE_AVERAGE] });
  const words = [
    { word_id: 'w-apple', hanzi: '苹果', pinyin: 'píng guǒ', meaning: 'apple' },
    { word_id: 'w-rain', hanzi: '下雨', pinyin: 'xià yǔ', meaning: 'to rain' },
    { word_id: 'w-park', hanzi: '公园', pinyin: 'gōng yuán', meaning: 'park' },
  ];
  const body = { task: 'passage', hsk_level: 3, topic: '公园', size: 'average', words };
  const res = await call(body, { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  // '苹果' and '公园' occur in the text; '下雨' does not. Server-derived only.
  assert.deepEqual(res.body.item.used_word_ids, ['w-apple', 'w-park']);
  // Non-default passage key is a fixed-length 'p:<32hex>' hash.
  const key = [...backend.cache.keys()][0];
  assert.match(key, /^passage\|p:[0-9a-f]{32}\|3$/);
  assert.equal(backend.generations.length, 1, 'one charge for an average passage');
});

await test('passage size and saved words change the cache key; defaults stay stable', async () => {
  setEnv();
  const backend = createBackend();
  // small (default) and average must not collide.
  installFetch(backend, { providerQueue: [PASSAGE, PASSAGE_AVERAGE] });
  const small = await call(
    { task: 'passage', hsk_level: 3, topic: '公园' },
    { authorization: `Bearer ${VALID_JWT}` },
  );
  const average = await call(
    { task: 'passage', hsk_level: 3, topic: '公园', size: 'average' },
    { authorization: `Bearer ${VALID_JWT}` },
  );
  assert.equal(small.body.cached, false);
  assert.equal(average.body.cached, false);
  assert.equal(backend.cache.size, 2);
  assert.ok([...backend.cache.keys()].includes('passage|topic:公园|3'));
});

await test('invalid average passage (wrong pinyin count) fails after bounded retries', async () => {
  setEnv();
  const backend = createBackend();
  const bad = { ...PASSAGE_AVERAGE, pinyin_lines: PASSAGE_AVERAGE.pinyin_lines.slice(0, 7) };
  installFetch(backend, { providerQueue: [bad, bad, bad] });
  const res = await call(
    { task: 'passage', hsk_level: 3, topic: '公园', size: 'average' },
    { authorization: `Bearer ${VALID_JWT}` },
  );
  assert.equal(res.status, 502);
  assert.equal(res.body.error, 'generation_failed');
  assert.equal(backend.providerCallCount, 3);
  assert.equal(backend.generations.length, 0, 'failed passage refunds its charge');
});

await test('passage with the wrong sentence count for its size is rejected', async () => {
  setEnv();
  const backend = createBackend();
  // PASSAGE_AVERAGE has 8 sentences but is requested as small (needs 5).
  installFetch(backend, { providerQueue: [PASSAGE_AVERAGE, PASSAGE_AVERAGE, PASSAGE_AVERAGE] });
  const res = await call(
    { task: 'passage', hsk_level: 3, topic: '公园', size: 'small' },
    { authorization: `Bearer ${VALID_JWT}` },
  );
  assert.equal(res.status, 502);
  assert.equal(res.body.error, 'generation_failed');
  assert.equal(backend.cache.size, 0);
});

await test('max-length passage inputs still key within the 240-char DB bound', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { providerQueue: [PASSAGE_AVERAGE] });
  const words = Array.from({ length: 20 }, (_, i) => ({
    word_id: 'w'.repeat(200),
    hanzi: '汉'.repeat(100),
    pinyin: 'p'.repeat(100),
    meaning: 'm'.repeat(100),
  }));
  const body = { task: 'passage', hsk_level: 3, topic: '公'.repeat(60), size: 'average', words };
  const res = await call(body, { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const key = [...backend.cache.keys()][0];
  assert.ok(key.length <= 240, `${key.length} > 240`);
  assert.match(key, /^passage\|p:[0-9a-f]{32}\|3$/);
});

// ---------------------------------------------------------------------------
// 8. Context-aware cache key (digest) + refund on cache-write failure
// ---------------------------------------------------------------------------

await test('same word_id but changed hanzi context produces distinct cache entries', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { providerQueue: [SENTENCE, SENTENCE] });
  const first = await call(wordBody({ hanzi: '苹果', meaning: 'apple' }), {
    authorization: `Bearer ${VALID_JWT}`,
  });
  assert.equal(first.body.cached, false);

  // Same word_id, corrected meaning → different key → fresh generation.
  const corrected = await call(
    wordBody({ hanzi: '苹果', meaning: 'a pome fruit' }),
    { authorization: `Bearer ${VALID_JWT}` },
  );
  assert.equal(corrected.status, 200);
  assert.equal(corrected.body.cached, false, 'changed context must not reuse cache');
  assert.equal(backend.providerCallCount, 2);
  const keys = [...backend.cache.keys()];
  assert.equal(keys.length, 2);
  // The key carries a bounded '#'-digest suffix, not the raw word_id alone.
  for (const key of keys) {
    assert.match(key, /^sentence\|cedict-1#[0-9a-f]{32}\|2$/);
  }
});

await test('identical context is stable across calls (cache hit, no re-bill)', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { providerQueue: [SENTENCE] });
  await call(wordBody(), { authorization: `Bearer ${VALID_JWT}` });
  await call(wordBody(), { authorization: `Bearer ${VALID_JWT}` });
  assert.equal(backend.providerCallCount, 1);
  assert.equal(backend.cache.size, 1);
});

await test('a failed cache write refunds the reservation (only persisted items count)', async () => {
  setEnv();
  const backend = createBackend();
  installFetch(backend, { providerQueue: [SENTENCE] });
  backend.failNextCachePost = true;

  const res = await call(wordBody(), { authorization: `Bearer ${VALID_JWT}` });
  // Generation succeeded but persistence failed → bounded DB error, not a quota charge.
  assert.equal(res.status, 502);
  assert.equal(res.body.error, 'database_error');
  assert.equal(backend.providerCallCount, 1);
  assert.equal(backend.cache.size, 0, 'nothing persisted');
  assert.equal(backend.generations.length, 0, 'reservation refunded');
  assert.equal(backend.log.releases.length, 1);
});

// ---------------------------------------------------------------------------

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;

console.log(`\n${passed}/${results.length} runtime assertions passed`);

if (failed > 0) {
  console.error(`${failed} assertion(s) failed`);
  process.exit(1);
}