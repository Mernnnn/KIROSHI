// KIROSHI — Phase 3 real-browser verification (no real videos, no backend).
//
// Drives the shipped dashboard in Chromium against a locally started
// `python3 -m http.server` and a fully mocked network edge:
//   * esm.sh supabase-js import  -> a tiny client stub whose .rpc() issues a
//     real cross-origin fetch, so route mocks observe the EXACT wire contract
//     (method, headers, JSON body) the app sends.
//   * RPC endpoints              -> deterministic fixtures / failures / delays.
//   * YouTube iframe API         -> official-player stub that records host,
//     playerVars, cue/seek/play calls; never creates an iframe or network
//     video request.
//   * tailwind CDN               -> only the `.hidden` utility is needed for
//     view toggling (layout is irrelevant to behaviour).
//
// Everything below is executable: lazy RPC contract, HSK/ALL filters, watched
// persistence, authoritative empty clearing a good cache, offline cache /
// no-cache / retry, transcript CC-CEDICT hydration + deterministic save with
// no custom_ fabrication, timestamp-vs-speech, nocookie cue without autoplay,
// file:// instructions with no iframe, malformed/XSS rows, and non-video
// regressions + page errors.
//
//   node tests/verify-phase3-browser.mjs
//
// Env: CHROME_PATH, KIROSHI_HTTP_PORT (default 8000), KIROSHI_BASE_URL.

import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve, dirname } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const APP_REL = 'kiroshi_minimalist_web_dashboard.html';
const APP_FILE = resolve(ROOT, APP_REL);

const STORAGE_KEY = 'kiroshi_zh_dashboard_v2';
const TEST_USER_ID = 'user-phase3-browser';
const USER_STORAGE_KEY = STORAGE_KEY + '_u_' + TEST_USER_ID;
const CACHE_KEY = 'kiroshi_videos_cache_v1';
const SAVED_REMOTE_KEY = 'kiroshi_saved_remote_v1::' + USER_STORAGE_KEY;
const PUB_KEY = 'sb_publishable_NZV-Coy9AJEr6xBltqTdwg_zHg_n9Zd';

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser'
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!CHROME) {
  console.error('No Chrome/Chromium executable found. Set CHROME_PATH.');
  process.exit(2);
}

const results = [];
const globalErrors = [];
const check = (name, value, detail = '') => {
  results.push(!!value);
  console.log(`${value ? 'PASS' : 'FAIL'} ${name}${detail ? ' ' + detail : ''}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Local static server
// ---------------------------------------------------------------------------

let serverProc = null;

function spawnServer(port) {
  return new Promise((resolveFn, rejectFn) => {
    const child = spawn('python3', ['-m', 'http.server', String(port)], {
      cwd: ROOT,
      stdio: 'ignore'
    });
    let settled = false;
    child.once('error', (err) => {
      if (!settled) { settled = true; rejectFn(err); }
    });
    setTimeout(() => {
      if (!settled) { settled = true; resolveFn(child); }
    }, 250);
  });
}

async function probe(base) {
  try {
    const res = await fetch(base + '/' + APP_REL);
    if (!res.ok) return false;
    const text = await res.text();
    return text.includes('KIROSHI');
  } catch (e) {
    return false;
  }
}

async function ensureBase() {
  if (process.env.KIROSHI_BASE_URL) return process.env.KIROSHI_BASE_URL.replace(/\/+$/, '');
  const start = Number(process.env.KIROSHI_HTTP_PORT || 8000);
  for (let port = start; port < start + 8; port++) {
    const base = 'http://127.0.0.1:' + port;
    if (await probe(base)) return base;
    try {
      serverProc = await spawnServer(port);
      for (let i = 0; i < 50; i++) {
        if (await probe(base)) return base;
        await wait(150);
      }
      try { serverProc.kill(); } catch (e) {}
      serverProc = null;
    } catch (e) {
      serverProc = null;
    }
  }
  throw new Error('could not start a local http.server on ' + start + '..' + (start + 7));
}

// ---------------------------------------------------------------------------
// Browser-side stubs
// ---------------------------------------------------------------------------

const SUPABASE_STUB = `
const TEST_SESSION = { access_token: 'phase3-browser-token', user: { id: '${TEST_USER_ID}', email: 'phase3@example.com' } };
export function createClient(url, key, opts) {
  async function rpc(name, params) {
    try {
      const res = await fetch(url + '/rest/v1/rpc/' + name, {
        method: 'POST',
        headers: {
          apikey: key,
          authorization: 'Bearer ' + key,
          'content-type': 'application/json'
        },
        body: JSON.stringify(params || {})
      });
      if (!res.ok) {
        return { data: null, error: { message: 'http_' + res.status, status: res.status } };
      }
      let data = null;
      try { data = await res.json(); }
      catch (e) { return { data: null, error: { message: 'bad_json', status: res.status } }; }
      return { data: data, error: null };
    } catch (e) {
      return { data: null, error: { message: String((e && e.message) || e), status: 0 } };
    }
  }
  const listeners = [];
  return {
    rpc: rpc,
    auth: {
      getSession: function () { return Promise.resolve({ data: { session: TEST_SESSION }, error: null }); },
      getUser: function () { return Promise.resolve({ data: { user: TEST_SESSION.user }, error: null }); },
      onAuthStateChange: function (cb) {
        listeners.push(cb);
        return { data: { subscription: { unsubscribe: function () {} } } };
      },
      signOut: function () { return Promise.resolve({ error: null }); },
      signUp: function () { return Promise.resolve({ data: { session: null }, error: null }); },
      signInWithPassword: function () { return Promise.resolve({ data: { session: null }, error: null }); }
    },
    from: function () {
      return {
        upsert: function () { return Promise.resolve({ data: null, error: null }); },
        select: function () {
          return { eq: function () { return Promise.resolve({ data: [], error: null }); } };
        }
      };
    }
  };
}
export default { createClient: createClient };
`;

const YT_STUB = `
(function () {
  window.__yt = { players: [], cues: [], seeks: [], plays: [], destroyed: 0, iframes: 0 };
  window.YT = {
    Player: function (mount, opts) {
      var p = {
        host: opts.host,
        videoId: opts.videoId,
        playerVars: opts.playerVars || {},
        cueVideoById: function (a) { window.__yt.cues.push(a); },
        seekTo: function (s, allow) { window.__yt.seeks.push({ seconds: s, allow: allow }); },
        playVideo: function () { window.__yt.plays.push(Date.now()); },
        getPlayerState: function () { return 0; },
        destroy: function () { window.__yt.destroyed++; }
      };
      window.__yt.players.push(p);
      if (opts.events && typeof opts.events.onReady === 'function') {
        setTimeout(function () { opts.events.onReady({ target: p }); }, 0);
      }
      return p;
    }
  };
  if (typeof window.onYouTubeIframeAPIReady === 'function') window.onYouTubeIframeAPIReady();
})();
`;

const TAILWIND_STUB = `
(function () {
  var s = document.createElement('style');
  // Only the utilities the harness relies on: view toggling plus enough
  // geometry that the absolutely-positioned player mount stays inside its own
  // shell instead of overlapping unrelated controls (real Tailwind supplies
  // these; the behaviour under test does not depend on visual styling).
  s.textContent = [
    '.hidden{display:none!important}',
    '.relative{position:relative}',
    '.absolute{position:absolute}',
    '.inset-0{inset:0}',
    '.w-full{width:100%}',
    '.h-full{height:100%}',
    '.aspect-video{aspect-ratio:16/9}',
    'button{font:inherit}'
  ].join('\\n');
  document.head.appendChild(s);
})();
`;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'POST, GET, OPTIONS',
  'access-control-expose-headers': '*'
};

// Runs before every document: speech recorder + one-shot localStorage seed.
// A reload must preserve user edits instead of reapplying the initial fixture.
function initScript(seed) {
  window.__speech = [];
  window.__seedError = null;
  try {
    Object.defineProperty(window, 'SpeechSynthesisUtterance', {
      configurable: true,
      writable: true,
      value: function (text) { this.text = text; this.lang = ''; this.rate = 1; }
    });
  } catch (e) {}
  try {
    var fake = {
      cancel: function () {},
      pause: function () {},
      resume: function () {},
      speak: function (u) {
        window.__speech.push({
          text: u && u.text,
          lang: u && u.lang,
          rate: u && u.rate
        });
      }
    };
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      get: function () { return fake; }
    });
  } catch (e) {
    try {
      window.speechSynthesis.speak = function (u) {
        window.__speech.push({ text: u && u.text, lang: u && u.lang, rate: u && u.rate });
      };
      window.speechSynthesis.cancel = function () {};
    } catch (e2) {}
  }
  try {
    if (!window.localStorage.getItem('__kiroshi_test_seed')) {
      if (seed && seed.state) {
        window.localStorage.setItem(seed.stateKey, JSON.stringify(seed.state));
      }
      if (seed && seed.cache !== undefined && seed.cache !== null) {
        window.localStorage.setItem(
          seed.cacheKey,
          typeof seed.cache === 'string' ? seed.cache : JSON.stringify(seed.cache)
        );
      }
      window.localStorage.setItem('__kiroshi_test_seed', '1');
    }
  } catch (e) {
    window.__seedError = String((e && e.message) || e);
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const line = (zh, start, dur = 1.5, pinyin = '', en = '') => ({
  zh, pinyin, en, start_seconds: start, duration_seconds: dur
});

function vrow(o) {
  const yt = o.yt;
  return {
    id: 'yt_' + yt,
    youtube_id: yt,
    title: o.title || 'Fixture lesson',
    hsk_level: o.hsk || 1,
    channel_name: o.channel || 'KIROSHI Learn',
    channel_id: o.channelId || 'UC1234567890abcdefghij',
    duration_seconds: o.duration || 120,
    published_at: o.publishedAt || iso(NOW - 86400000),
    thumbnail_url: o.thumb || ('https://i.ytimg.com/vi/' + yt + '/hqdefault.jpg'),
    transcript: o.transcript || [line('你好', 0, 2, 'nǐ hǎo', 'hello')],
    transcript_source: o.source === undefined ? 'manual-review' : o.source,
    caption_available: o.caption !== false,
    last_refreshed_at: o.refreshed || iso(NOW - 3600000)
  };
}

const ROW_A = vrow({
  yt: 'vidA0000001',
  title: 'HSK1 Morning Greetings',
  hsk: 1,
  transcript: [
    line('你好世界', 0, 2, 'nǐ hǎo shì jiè', 'hello world'),
    line('我很好', 2, 2, 'wǒ hěn hǎo', 'I am fine')
  ]
});
const ROW_B = vrow({
  yt: 'vidB0000002',
  title: 'HSK2 Market Talk',
  hsk: 2,
  transcript: [
    line('桌子很好', 0, 2, 'zhuō zi hěn hǎo', 'the table is fine'),
    line('再见', 2, 2, 'zài jiàn', 'goodbye')
  ]
});
const ROW_C = vrow({
  yt: 'vidC0000003',
  title: 'HSK3 City Walk',
  hsk: 3,
  transcript: [line('城市很大', 0, 2, 'chéng shì hěn dà', 'the city is big')]
});
const VIDEO_ROWS = [ROW_A, ROW_B, ROW_C];

const cachePayload = (rows) => ({ v: 1, savedAt: iso(NOW), rows });

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let browser = null;
let BASE = '';
const APP_URL = () => BASE + '/' + APP_REL;
const FILE_URL = pathToFileURL(APP_FILE).href;

function installRoutes(page, harness) {
  page.route(/esm\.sh/, (route) => route.fulfill({
    status: 200,
    headers: { 'content-type': 'application/javascript', 'access-control-allow-origin': '*' },
    body: SUPABASE_STUB
  }));
  page.route(/cdn\.tailwindcss\.com/, (route) => route.fulfill({
    status: 200,
    headers: { 'content-type': 'application/javascript' },
    body: TAILWIND_STUB
  }));
  page.route(/fonts\.googleapis\.com/, (route) => route.fulfill({
    status: 200,
    headers: { 'content-type': 'text/css' },
    body: ''
  }));
  page.route(/fonts\.gstatic\.com/, (route) => route.abort().catch(() => {}));
  page.route(/youtube\.com\/iframe_api/, (route) => {
    harness.ytApiHits += 1;
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/javascript' },
      body: YT_STUB
    });
  });
  page.route(/\/rest\/v1\/rpc\//, async (route) => {
    const req = route.request();
    const name = new URL(req.url()).pathname.split('/rpc/')[1];
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : {}; } catch (e) { body = null; }
    if (req.method() !== 'OPTIONS') {
      harness.log.push({ name: name, method: req.method(), body: body, headers: req.headers() });
    }
    if (req.method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: CORS, body: '' });
    }
    let decision = null;
    try { decision = await harness.handler(name, body, harness); } catch (e) {
      decision = { status: 500, body: { message: String((e && e.message) || e) } };
    }
    decision = decision || { status: 200, body: [] };
    if (decision.delayMs) await wait(decision.delayMs);
    if (decision.abort) return route.abort('failed').catch(() => {});
    return route.fulfill({
      status: decision.status || 200,
      headers: Object.assign({ 'content-type': 'application/json' }, CORS),
      body: JSON.stringify(decision.body === undefined ? [] : decision.body)
    });
  });
}

async function boot(page, url) {
  await page.goto(url || APP_URL(), { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__kiroshiSync, null, { timeout: 25000 });
  await page.evaluate(() => window.__kiroshiSync.whenReady);
  await page.waitForFunction(() => !!window.__kiroshiVideos, null, { timeout: 25000 });
}

async function makeHarness(label, opts = {}) {
  const ctx = await browser.newContext();
  const harness = {
    label,
    ctx,
    handler: opts.handler || (() => ({ status: 200, body: [] })),
    log: [],
    errors: [],
    ytApiHits: 0
  };
  await ctx.addInitScript(initScript, {
    stateKey: USER_STORAGE_KEY,
    cacheKey: CACHE_KEY,
    state: opts.state || null,
    cache: opts.cache
  });
  const page = await ctx.newPage();
  harness.page = page;
  page.on('pageerror', (e) => {
    harness.errors.push(e.message);
    globalErrors.push(`[${label}] ${e.message}`);
  });
  installRoutes(page, harness);
  await boot(page);
  return harness;
}

async function openVideos(page) {
  await page.locator('.nav-tab[data-nav-target="videos"]').click();
  await page.waitForFunction(() => {
    const el = document.getElementById('view-videos');
    return el && !el.classList.contains('hidden');
  }, null, { timeout: 10000 });
  await page.waitForFunction(() => {
    const s = window.__kiroshiVideos.getState().status;
    return s === 'ready' || s === 'empty' || s === 'offline';
  }, null, { timeout: 20000 });
  return page.evaluate(() => window.__kiroshiVideos.getState());
}

const videoState = (page) => page.evaluate(() => window.__kiroshiVideos.getState());
const videoCatalog = (page) => page.evaluate(() => window.__kiroshiVideos.catalog());
const listText = (page) => page.$$eval('#video-list > *', (els) =>
  els.map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim()));
const statusLabel = (page) => page.locator('#video-status').textContent();

async function selectVideo(page, titlePart) {
  await page.locator('#video-list button', { hasText: titlePart }).first().click();
  await page.waitForFunction((part) => {
    const t = document.getElementById('video-meta-title');
    return t && t.textContent.indexOf(part) !== -1;
  }, titlePart, { timeout: 10000 });
}

async function clickToken(page, text) {
  await page.locator('#video-transcript-lines [data-transcript-words] button', { hasText: text })
    .first().click();
}

async function drawerSaveState(page) {
  return page.evaluate(() => {
    const b = document.getElementById('drawer-save-btn');
    return { text: b ? b.textContent : null, disabled: !!(b && b.disabled) };
  });
}

async function drawerOpen(page) {
  return page.evaluate(() => !document.getElementById('word-drawer-backdrop').classList.contains('hidden'));
}

async function closeDrawer(page) {
  if (await drawerOpen(page)) await page.locator('#drawer-close-btn').click();
  await page.waitForFunction(() => document.getElementById('word-drawer-backdrop').classList.contains('hidden'));
}

const US_STATE = (page) => page.evaluate((k) => {
  try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; }
}, USER_STORAGE_KEY);

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

let exitCode = 0;
try {
  BASE = await ensureBase();
  console.log(`HTTP base: ${BASE}`);
  browser = await chromium.launch({ executablePath: CHROME, headless: true });

  // =========================================================================
  // A. Lazy RPC contract + strict valid fixture + debug surface (no secrets)
  // =========================================================================
  {
    const h = await makeHarness('A', {
      handler: (name) => {
        if (name === 'get_published_videos') return { status: 200, body: VIDEO_ROWS };
        return { status: 200, body: [] };
      }
    });
    const { page } = h;
    check('A1 boot: dashboard active, no video RPC before Videos opens',
      h.log.filter((r) => r.name === 'get_published_videos').length === 0,
      `rpc=${h.log.map((r) => r.name).join(',')}`);

    const st0 = await videoState(page);
    check('A2 debug surface: getState reports idle before view opens',
      st0.status === 'idle' && st0.count === 0, JSON.stringify(st0));

    const st = await openVideos(page);
    const calls = h.log.filter((r) => r.name === 'get_published_videos');
    check('A3 Videos view lazy-loads exactly one get_published_videos call',
      calls.length === 1, `calls=${calls.length}`);
    check('A4 RPC wire contract is exactly p_hsk:null,p_limit:100',
      !!calls[0] && JSON.stringify(calls[0].body) === JSON.stringify({ p_hsk: null, p_limit: 100 }),
      JSON.stringify(calls[0] && calls[0].body));
    check('A5 RPC is POST and authenticated with the publishable key only',
      !!calls[0] && calls[0].method === 'POST' &&
      calls[0].headers.apikey === PUB_KEY &&
      calls[0].headers.authorization === 'Bearer ' + PUB_KEY &&
      !JSON.stringify(calls[0].headers).toLowerCase().includes('service_role'),
      JSON.stringify(calls[0] && calls[0].headers));

    const cat = await videoCatalog(page);
    const filtered = await listText(page);
    check('A6 strict fixture displays unchanged (status ready, 3 clips in catalog)',
      st.status === 'ready' && st.count === 3, JSON.stringify(st));
    check('A6b default filter (state.hskLevel=1) renders only its HSK1 clip',
      filtered.length === 1 && /Morning Greetings/.test(filtered[0]), JSON.stringify(filtered));
    check('A7 catalog rows keep deterministic yt_ IDs only (no fabricated lessons)',
      cat.length === 3 &&
      cat.every((r) => r.id === 'yt_' + r.youtube_id && /^[A-Za-z0-9_-]{11}$/.test(r.youtube_id)) &&
      cat.map((r) => r.id).join(',') === VIDEO_ROWS.map((r) => r.id).join(','),
      JSON.stringify(cat.map((r) => r.id)));
    check('A8 catalog rows expose validated transcript line counts',
      cat.every((r) => Number.isInteger(r.transcript_line_count) && r.transcript_line_count > 0),
      JSON.stringify(cat.map((r) => r.transcript_line_count)));
    check('A9 summary/status label reflects published catalog',
      /PUBLISHED CATALOG \/\/ 3 CLIPS/.test(await statusLabel(page)), await statusLabel(page));

    const before = h.log.filter((r) => r.name === 'get_published_videos').length;
    const reloaded = await page.evaluate(() => window.__kiroshiVideos.reload());
    const after = h.log.filter((r) => r.name === 'get_published_videos').length;
    check('A10 whenLoaded/reload work without secrets (reload re-issues the RPC)',
      reloaded && reloaded.status === 'ready' && after === before + 1,
      `before=${before} after=${after}`);
    const debugBlob = JSON.stringify({
      state: await videoState(page),
      catalog: await videoCatalog(page)
    });
    check('A11 debug surface leaks no service-role/secret material',
      !/service_role|SUPABASE_SERVICE|sb_secret/i.test(debugBlob));

    await h.ctx.close();
  }

  // =========================================================================
  // B. HSK filters (initial state.hskLevel + ALL) and watched persistence
  // =========================================================================
  {
    const h = await makeHarness('B', {
      state: { hskLevel: 2 },
      handler: (name) => name === 'get_published_videos'
        ? { status: 200, body: VIDEO_ROWS }
        : { status: 200, body: [] }
    });
    const { page } = h;
    let st = await openVideos(page);
    check('B1 initial filter derives from persisted state.hskLevel=2',
      st.filter === '2', `filter=${st.filter}`);
    let texts = await listText(page);
    check('B2 initial HSK 2 filter shows only the HSK2 clip',
      texts.length === 1 && /Market Talk/.test(texts[0]), JSON.stringify(texts));

    await page.locator('.video-filter-btn[data-vhsk="ALL"]').click();
    await wait(100);
    texts = await listText(page);
    check('B3 ALL filter restores every level', texts.length === 3, JSON.stringify(texts));

    await page.locator('.video-filter-btn[data-vhsk="1"]').click();
    await wait(100);
    texts = await listText(page);
    check('B4 HSK 1 filter shows exactly the HSK1 clip',
      texts.length === 1 && /Morning Greetings/.test(texts[0]), JSON.stringify(texts));

    await page.locator('.video-filter-btn[data-vhsk="6"]').click();
    await wait(100);
    texts = await listText(page);
    const disabledEmpty = await page.locator('#btn-mark-watched').isDisabled();
    check('B5 empty HSK filter disables MARK WATCHED (no active selection)',
      texts.length === 1 && /NO PUBLISHED VIDEOS AT HSK 6/.test(texts[0]) && disabledEmpty,
      `${JSON.stringify(texts)} disabled=${disabledEmpty}`);

    await page.locator('.video-filter-btn[data-vhsk="1"]').click();
    await wait(100);
    await selectVideo(page, 'Morning Greetings');
    check('B6 selecting a clip enables MARK WATCHED',
      !(await page.locator('#btn-mark-watched').isDisabled()));

    await page.locator('#btn-mark-watched').click();
    await wait(100);
    let persisted = await US_STATE(page);
    check('B7 marking watched stores the stable yt_ ID in state + localStorage',
      persisted && Array.isArray(persisted.watchedVideoIds) &&
      persisted.watchedVideoIds.includes('yt_vidA0000001'),
      JSON.stringify(persisted && persisted.watchedVideoIds));
    check('B8 watched button flips to WATCHED',
      /WATCHED/.test(await page.locator('#btn-mark-watched').textContent()));

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__kiroshiSync, null, { timeout: 25000 });
    await page.evaluate(() => window.__kiroshiSync.whenReady);
    await page.waitForFunction(() => !!window.__kiroshiVideos, null, { timeout: 25000 });
    const reloadedState = await page.evaluate(() => window.__kiroshiSync.getState());
    check('B9 watched yt_ ID survives reload through existing state',
      reloadedState.watchedVideoIds.includes('yt_vidA0000001'),
      JSON.stringify(reloadedState.watchedVideoIds));

    await openVideos(page);
    await page.locator('.video-filter-btn[data-vhsk="ALL"]').click();
    await wait(100);
    texts = await listText(page);
    check('B10 watched badge persists in the catalog list after reload',
      texts.some((t) => /Morning Greetings/.test(t) && /WATCHED/.test(t)), JSON.stringify(texts));
    const dashCount = await page.evaluate(() => {
      document.querySelector('.nav-tab[data-nav-target="dashboard"]').click();
      return document.getElementById('dash-videos-watched').textContent;
    });
    check('B11 dashboard watched counter reads from the same state', dashCount === '1', String(dashCount));

    await page.locator('.nav-tab[data-nav-target="videos"]').click();
    await wait(100);
    await selectVideo(page, 'Morning Greetings');
    await page.locator('#btn-mark-watched').click();
    await wait(100);
    persisted = await US_STATE(page);
    check('B12 marking again toggles the watched ID off',
      persisted && !persisted.watchedVideoIds.includes('yt_vidA0000001'),
      JSON.stringify(persisted && persisted.watchedVideoIds));

    await h.ctx.close();
  }

  // =========================================================================
  // C. Authoritative empty overrides a preseeded valid cache
  // =========================================================================
  {
    const h = await makeHarness('C', {
      cache: cachePayload(VIDEO_ROWS),
      handler: (name) => name === 'get_published_videos'
        ? { status: 200, body: [] }
        : { status: 200, body: [] }
    });
    const { page } = h;
    const st = await openVideos(page);
    check('C1 authoritative empty response overrides cached rows (status empty)',
      st.status === 'empty' && st.count === 0 && st.source === 'network', JSON.stringify(st));
    const texts = await listText(page);
    check('C2 empty catalog displays no cached lessons',
      texts.length === 1 && /NO PUBLISHED VIDEOS IN THE CATALOG/.test(texts[0]),
      JSON.stringify(texts));
    const cached = await page.evaluate((k) => localStorage.getItem(k), CACHE_KEY);
    check('C3 authoritative empty also clears the persisted cache', cached === null, String(cached));
    const domIds = await page.$$eval('#video-list [aria-pressed]', (els) =>
      els.map((e) => e.getAttribute('aria-pressed')));
    check('C4 no stale video selection survives the empty result', domIds.length === 0,
      JSON.stringify(domIds));
    await h.ctx.close();
  }

  // =========================================================================
  // D. Network failure: honest cache state, honest no-cache state, retry
  // =========================================================================
  {
    const h = await makeHarness('D-cache', {
      cache: cachePayload(VIDEO_ROWS),
      handler: (name) => name === 'get_published_videos'
        ? { abort: true }
        : { status: 200, body: [] }
    });
    const { page } = h;
    const st = await openVideos(page);
    check('D1 network failure with cache: offline, source=cache, rows kept',
      st.status === 'offline' && st.source === 'cache' && st.count === 3, JSON.stringify(st));
    check('D2 cached state labelled LAST-KNOWN CATALOG with cache date',
      /OFFLINE \/\/ LAST-KNOWN CATALOG \/\/ CACHED \d{4}-\d{2}-\d{2}/.test(await statusLabel(page)),
      await statusLabel(page));
    const texts = await listText(page);
    check('D3 cached lessons render exactly the last-known valid rows',
      texts.length === 1 && texts.some((t) => /Morning Greetings/.test(t)),
      JSON.stringify(texts));
    await page.locator('.video-filter-btn[data-vhsk="ALL"]').click();
    await wait(100);
    const allTexts = await listText(page);
    check('D3b ALL filter exposes all three cached rows, still honest (offline)',
      allTexts.length === 3 && /Market Talk/.test(allTexts[1]) && /City Walk/.test(allTexts[2]) &&
      (await videoState(page)).source === 'cache',
      JSON.stringify(allTexts));
    await h.ctx.close();
  }
  {
    const h = await makeHarness('D-none', {
      handler: (name) => name === 'get_published_videos'
        ? { abort: true }
        : { status: 200, body: [] }
    });
    const { page } = h;
    const st = await openVideos(page);
    check('D4 network failure without cache: offline, source=none, zero rows',
      st.status === 'offline' && st.source === 'none' && st.count === 0, JSON.stringify(st));
    check('D5 no-cache offline label is honest',
      (await statusLabel(page)).includes('OFFLINE // CATALOG UNAVAILABLE'), await statusLabel(page));
    const texts = await listText(page);
    check('D6 no-cache offline shows retry guidance, never fabricated lessons',
      texts.length === 1 && /CATALOG UNAVAILABLE — RETRY WHEN ONLINE/.test(texts[0]),
      JSON.stringify(texts));

    h.handler = (name) => name === 'get_published_videos'
      ? { status: 200, body: VIDEO_ROWS }
      : { status: 200, body: [] };
    await page.locator('#video-retry-btn').click();
    await page.waitForFunction(() => window.__kiroshiVideos.getState().status === 'ready', null, { timeout: 20000 });
    const after = await videoState(page);
    check('D7 RETRY CATALOG recovers after the network returns',
      after.status === 'ready' && after.count === 3, JSON.stringify(after));
    check('D8 retry button is hidden again once ready',
      await page.locator('#video-retry-btn').evaluate((el) => el.classList.contains('hidden')));
    await h.ctx.close();
  }

  // =========================================================================
  // E. Transcript dictionary hydration, deterministic save, no custom_
  // =========================================================================
  {
    const lookup = (q) => {
      if (q === '桌') {
        return { status: 200, body: [{ id: 4242, simplified: '桌', pinyin: 'zhuō', hsk: 1, meaning: 'table' }] };
      }
      if (q === '很') return { status: 500, body: { message: 'boom' } };
      if (q === '好') return { status: 200, body: [], delayMs: 1200 };
      return { status: 200, body: [] };
    };
    const h = await makeHarness('E', {
      state: { hskLevel: 2 },
      handler: (name, body) => {
        if (name === 'get_published_videos') return { status: 200, body: [ROW_B] };
        if (name === 'search_dictionary') return lookup(body && body.q);
        return { status: 200, body: [] };
      }
    });
    const { page } = h;
    await openVideos(page);
    const words = await page.$$eval('#video-transcript-lines [data-transcript-words] button',
      (els) => els.map((e) => e.textContent));
    check('E1 transcript exposes clickable Han tokens', words.includes('桌') && words.includes('子'),
      JSON.stringify(words));
    check('E2 transcript rows are div role=button; no nested buttons',
      await page.evaluate(() => {
        const rows = [...document.querySelectorAll('#video-transcript-lines [role="button"]')];
        const nested = document.querySelectorAll(
          '#video-transcript-lines button button, #video-list button button, #yt-player-shell button button'
        ).length;
        return rows.length === 2 && rows.every((r) => r.tagName === 'DIV') && nested === 0;
      }));

    await clickToken(page, '桌');
    await page.waitForFunction(() =>
      document.getElementById('drawer-save-btn') &&
      document.getElementById('drawer-save-btn').textContent === 'SAVE TO DECK' &&
      !document.getElementById('drawer-save-btn').disabled, null, { timeout: 10000 });
    const hydrated = await page.evaluate(() => ({
      pinyin: document.getElementById('drawer-pinyin').textContent,
      meaning: document.getElementById('drawer-meaning').textContent,
      hsk: document.getElementById('drawer-hsk').textContent
    }));
    check('E3 exact remote search_dictionary hydration resolves the definition',
      hydrated.pinyin === 'zhuō' && /table/i.test(hydrated.meaning) && /HSK-01/.test(hydrated.hsk),
      JSON.stringify(hydrated));
    const searchCall = h.log.filter((r) => r.name === 'search_dictionary').pop();
    check('E4 hydration calls exact search_dictionary q=桌,p_hsk:null,p_limit:20',
      !!searchCall && searchCall.body.q === '桌' && searchCall.body.p_hsk === null &&
      searchCall.body.p_limit === 20, JSON.stringify(searchCall && searchCall.body));

    await page.locator('#drawer-save-btn').click();
    await wait(100);
    let state = await page.evaluate(() => window.__kiroshiSync.getState());
    check('E5 save uses deterministic cedict_4242 ID',
      state.savedIds.includes('cedict_4242') &&
      !state.savedIds.some((id) => id.indexOf('custom_') === 0),
      JSON.stringify(state.savedIds));
    check('E6 video save creates no custom_ word',
      state.customWords.length === 0, JSON.stringify(state.customWords));
    const savedCache = await page.evaluate((k) => {
      try { return JSON.parse(localStorage.getItem(k) || '{}'); } catch (e) { return {}; }
    }, SAVED_REMOTE_KEY);
    check('E7 deterministic definition persisted for the saved deck',
      !!savedCache['cedict_4242'] && savedCache['cedict_4242'].hanzi === '桌',
      JSON.stringify(Object.keys(savedCache)));
    await closeDrawer(page);

    await page.locator('.nav-tab[data-nav-target="saved"]').click();
    await wait(200);
    const savedDom = await page.evaluate(() => ({
      det: document.querySelectorAll('#saved-bank-grid [data-save="cedict_4242"]').length,
      custom: document.querySelectorAll('#saved-bank-grid [data-save^="custom_"]').length,
      cards: document.querySelectorAll('#saved-bank-grid article').length,
      countLabel: document.getElementById('saved-count-label').textContent,
      savedIds: window.__kiroshiSync.getState().savedIds.length
    }));
    check('E8 saved deck renders the deterministic card and no custom_ card',
      savedDom.det === 1 && savedDom.custom === 0, JSON.stringify(savedDom));

    // Back to Videos: catalog is still in memory, so no second RPC.
    await page.locator('.nav-tab[data-nav-target="videos"]').click();
    await wait(200);
    const rpcCount = h.log.filter((r) => r.name === 'get_published_videos').length;
    check('E9 returning to Videos does not refetch a settled catalog', rpcCount === 1, `calls=${rpcCount}`);

    const beforePending = await page.evaluate(() => window.__kiroshiSync.getState());

    // no-match
    await clickToken(page, '子');
    await page.waitForFunction(() =>
      document.getElementById('drawer-save-btn').textContent === 'NO DICTIONARY MATCH', null, { timeout: 10000 });
    let btn = await drawerSaveState(page);
    await page.locator('#drawer-save-btn').evaluate((el) => el.click());
    await wait(100);
    let stAfter = await page.evaluate(() => window.__kiroshiSync.getState());
    check('E10 no-match disables save and never fabricates a custom_ word',
      btn.disabled && stAfter.customWords.length === 0 &&
      stAfter.savedIds.join(',') === beforePending.savedIds.join(','),
      JSON.stringify({ btn, custom: stAfter.customWords.length }));
    await closeDrawer(page);

    // error
    await clickToken(page, '很');
    await page.waitForFunction(() =>
      document.getElementById('drawer-save-btn').textContent === 'LOOKUP FAILED', null, { timeout: 10000 });
    btn = await drawerSaveState(page);
    await page.locator('#drawer-save-btn').evaluate((el) => el.click());
    await wait(100);
    stAfter = await page.evaluate(() => window.__kiroshiSync.getState());
    check('E11 failed lookup disables save and creates no custom_ word',
      btn.disabled && stAfter.customWords.length === 0 &&
      stAfter.savedIds.join(',') === beforePending.savedIds.join(','),
      JSON.stringify({ btn, custom: stAfter.customWords.length }));
    await closeDrawer(page);

    // pending
    await clickToken(page, '好');
    const pending = await drawerSaveState(page);
    check('E12 pending lookup shows LOOKING UP… with save disabled',
      /LOOKING UP/.test(pending.text) && pending.disabled, JSON.stringify(pending));
    await page.locator('#drawer-save-btn').evaluate((el) => el.click());
    await page.waitForFunction(() =>
      document.getElementById('drawer-save-btn').textContent === 'NO DICTIONARY MATCH', null, { timeout: 10000 });
    stAfter = await page.evaluate(() => window.__kiroshiSync.getState());
    check('E13 pending → no-match never creates a custom_ word',
      stAfter.customWords.length === 0 &&
      stAfter.savedIds.join(',') === beforePending.savedIds.join(','),
      JSON.stringify({ custom: stAfter.customWords.length }));
    await closeDrawer(page);
    await h.ctx.close();
  }

  // =========================================================================
  // E2. Reader custom fallback still works
  // =========================================================================
  {
    const h = await makeHarness('E-reader');
    const { page } = h;
    await page.locator('.nav-tab[data-nav-target="reading"]').click();
    await wait(200);
    const tokenCount = await page.locator('#reader-body button').count();
    check('E14 reader renders clickable story tokens', tokenCount > 0, `tokens=${tokenCount}`);
    await page.locator('#reader-body button', { hasText: '早上' }).first().click();
    await page.waitForFunction(() => !document.getElementById('word-drawer-backdrop').classList.contains('hidden'));
    const saveState = await drawerSaveState(page);
    check('E15 reader drawer keeps the SAVE TO DECK fallback', !saveState.disabled, JSON.stringify(saveState));
    await page.locator('#drawer-save-btn').click();
    await wait(100);
    const state = await page.evaluate(() => window.__kiroshiSync.getState());
    check('E16 reader still creates its custom_ fallback word',
      state.customWords.some((w) => w.id === 'custom_早上') && state.savedIds.includes('custom_早上'),
      JSON.stringify(state.customWords.map((w) => w.id)));
    await closeDrawer(page);
    await h.ctx.close();
  }

  // =========================================================================
  // F. Official player: nocookie, cue (no autoplay), seek vs speech, link rel
  // =========================================================================
  {
    const h = await makeHarness('F', {
      handler: (name) => name === 'get_published_videos'
        ? { status: 200, body: VIDEO_ROWS }
        : { status: 200, body: [] }
    });
    const { page } = h;
    await openVideos(page);
    await page.waitForFunction(() => window.__yt && window.__yt.players.length > 0, null, { timeout: 15000 });
    await wait(150);
    const yt = await page.evaluate(() => ({
      players: window.__yt.players.map((p) => ({
        host: p.host,
        videoId: p.videoId,
        autoplay: p.playerVars.autoplay,
        origin: p.playerVars.origin,
        rel: p.playerVars.rel
      })),
      cues: window.__yt.cues,
      seeks: window.__yt.seeks,
      plays: window.__yt.plays.length,
      iframes: document.querySelectorAll('iframe').length
    }));
    check('F1 player uses the youtube-nocookie host',
      yt.players.length === 1 && yt.players[0].host === 'https://www.youtube-nocookie.com',
      JSON.stringify(yt.players));
    check('F2 selection cues the clip with autoplay disabled',
      yt.players[0].autoplay === 0 && yt.cues.length >= 1 &&
      yt.cues[0].videoId === ROW_A.youtube_id && yt.plays === 0,
      JSON.stringify({ vars: yt.players[0], cues: yt.cues, plays: yt.plays }));
    check('F3 mocked official player never injects an iframe or video network request',
      yt.iframes === 0 && h.ytApiHits === 1, `iframes=${yt.iframes} apiHits=${h.ytApiHits}`);

    const link = await page.evaluate(() => {
      const a = document.getElementById('video-external-link');
      return { href: a.getAttribute('href'), target: a.getAttribute('target'), rel: a.getAttribute('rel'), hidden: a.classList.contains('hidden') };
    });
    check('F4 external fallback link is a safe new-tab YouTube link',
      /^https:\/\/www\.youtube\.com\/watch\?v=vidA0000001/.test(link.href) &&
      link.target === '_blank' && /\bnoopener\b/.test(link.rel) && /\bnoreferrer\b/.test(link.rel) &&
      !link.hidden, JSON.stringify(link));

    await page.evaluate(() => { window.__speech.length = 0; window.__yt.seeks.length = 0; window.__yt.plays.length = 0; });
    await page.locator('#video-transcript-lines button[aria-label^="Seek to"]').first().click();
    await wait(100);
    const seekResult = await page.evaluate(() => ({
      seeks: window.__yt.seeks.slice(),
      plays: window.__yt.plays.length,
      speech: window.__speech.slice()
    }));
    check('F5 timestamp seek does NOT invoke speechSynthesis',
      seekResult.speech.length === 0, JSON.stringify(seekResult.speech));
    check('F6 timestamp seek seeks the player and may start playback',
      seekResult.seeks.length === 1 && seekResult.seeks[0].seconds === ROW_A.transcript[0].start_seconds &&
      seekResult.plays === 1, JSON.stringify(seekResult));

    await page.evaluate(() => { window.__speech.length = 0; });
    await page.locator('#video-transcript-lines button[aria-label^="Speak line"]').first().click();
    await wait(100);
    let speech = await page.evaluate(() => window.__speech.slice());
    check('F7 audio button speaks the line in zh-CN',
      speech.length === 1 && speech[0].lang === 'zh-CN' && speech[0].text === ROW_A.transcript[0].zh,
      JSON.stringify(speech));

    await page.evaluate(() => { window.__speech.length = 0; });
    await page.locator('#video-transcript-lines [role="button"] span.font-label').first().click();
    await wait(100);
    speech = await page.evaluate(() => window.__speech.slice());
    check('F8 clicking the transcript line speaks it in zh-CN',
      speech.length === 1 && speech[0].lang === 'zh-CN', JSON.stringify(speech));

    await page.evaluate(() => { window.__yt.cues.length = 0; window.__yt.plays.length = 0; });
    await page.locator('.video-filter-btn[data-vhsk="ALL"]').click();
    await wait(100);
    await selectVideo(page, 'Market Talk');
    await wait(150);
    const switched = await page.evaluate(() => ({
      cues: window.__yt.cues.slice(),
      plays: window.__yt.plays.length
    }));
    check('F9 switching clips cues the new video without autoplay',
      switched.cues.length === 1 && switched.cues[0].videoId === ROW_B.youtube_id && switched.plays === 0,
      JSON.stringify(switched));
    await h.ctx.close();
  }

  // =========================================================================
  // G. file:// — exact instructions, no iframe, no iframe API load
  // =========================================================================
  {
    const ctx = await browser.newContext();
    const h = { log: [], errors: [], ytApiHits: 0, handler: (name) => name === 'get_published_videos' ? { status: 200, body: VIDEO_ROWS } : { status: 200, body: [] } };
    await ctx.addInitScript(initScript, {
      stateKey: USER_STORAGE_KEY,
      cacheKey: CACHE_KEY,
      state: null,
      cache: cachePayload(VIDEO_ROWS)
    });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => { h.errors.push(e.message); globalErrors.push('[G] ' + e.message); });
    installRoutes(page, h);
    await boot(page, FILE_URL);
    const st = await openVideos(page);
    const info = await page.evaluate(() => ({
      iframes: document.querySelectorAll('iframe').length,
      fallback: (document.getElementById('yt-player-fallback') || {}).textContent || '',
      fallbackHidden: (document.getElementById('yt-player-fallback') || { classList: { contains: () => true } }).classList.contains('hidden'),
      count: window.__kiroshiVideos.getState().count
    }));
    check('G1 file:// never creates a YouTube iframe', info.iframes === 0, `iframes=${info.iframes}`);
    check('G2 file:// shows the exact server command and address',
      /python3 -m http\.server 8000/.test(info.fallback) &&
      /http:\/\/localhost:8000\/kiroshi_minimalist_web_dashboard\.html/.test(info.fallback) &&
      /PLAYER BLOCKED ON FILE:\/\//.test(info.fallback),
      JSON.stringify(info.fallback));
    check('G3 file:// never even loads the iframe API',
      h.ytApiHits === 0, `apiHits=${h.ytApiHits}`);
    check('G4 file:// catalog (cache or mock) cannot create a player',
      info.iframes === 0 && (st.status === 'offline' || st.status === 'ready'), JSON.stringify(st));
    await ctx.close();
  }

  // =========================================================================
  // H. Malformed remote rows, XSS-as-text, malformed cache revalidation
  // =========================================================================
  {
    const malformed = [
      ROW_A,
      { id: 'yt_short', youtube_id: 'short', title: 'bad id', hsk_level: 1 },
      // transcript: [] is now VALID (subtitles unavailable); a non-array
      // transcript is the malformation that must be dropped.
      Object.assign({}, ROW_B, { transcript: 'not-an-array' }),
      Object.assign({}, ROW_C, { hsk_level: 9 }),
      null,
      'not-a-row'
    ];
    const h = await makeHarness('H-malformed', {
      handler: (name) => name === 'get_published_videos'
        ? { status: 200, body: malformed }
        : { status: 200, body: [] }
    });
    const { page } = h;
    const st = await openVideos(page);
    const cat = await videoCatalog(page);
    // ROW_A survives; every other entry is malformed and dropped.
    check('H1 malformed remote rows are omitted, valid row survives',
      st.status === 'ready' && st.count === 1 && cat.length === 1 && cat[0].id === ROW_A.id,
      JSON.stringify(cat.map((r) => r.id)));

    const allBad = await makeHarness('H-allbad', {
      cache: cachePayload(VIDEO_ROWS),
      handler: (name) => name === 'get_published_videos'
        ? { status: 200, body: [malformed[1], malformed[2]] }
        : { status: 200, body: [] }
    });
    const stBad = await openVideos(allBad.page);
    check('H2 all-invalid non-empty response is a failure, not an empty catalog',
      stBad.status === 'offline' && stBad.source === 'cache' && stBad.count === 3,
      JSON.stringify(stBad));
    check('H3 all-invalid response never erases the validated cache',
      (await allBad.page.evaluate((k) => localStorage.getItem(k), CACHE_KEY)) !== null);
    await allBad.ctx.close();

    // The subtitles-unavailable row renders the honest hint, not lines.
    const noSubs = await makeHarness('H-nosubs', {
      handler: (name) => name === 'get_published_videos'
        ? { status: 200, body: [Object.assign({}, ROW_A, { transcript: [], transcript_source: null })] }
        : { status: 200, body: [] }
    });
    const stNoSubs = await openVideos(noSubs.page);
    check('H4 subtitles-unavailable row is accepted and rendered',
      stNoSubs.status === 'ready' && stNoSubs.count === 1, JSON.stringify(stNoSubs));
    const hint = await noSubs.page.evaluate(() =>
      (document.getElementById('video-transcript-lines') || {}).textContent || '');
    check('H5 subtitles-unavailable shows the honest hint',
      /SUBTITLES UNAVAILABLE FOR THIS VIDEO/.test(hint) && /字幕暂无/.test(hint),
      JSON.stringify(hint));
    await noSubs.ctx.close();

    // XSS strings must render as text only.
    const xssTitle = '<img src=x onerror="window.__xss=1">中文课';
    const xssRow = vrow({
      yt: 'vidX0000009',
      title: xssTitle,
      hsk: 1,
      channel: '<script>window.__xss2=1</script>',
      transcript: [line('<b>你好</b>', 0, 2, '<i>x</i>', '<svg onload="window.__xss3=1"></svg>')]
    });
    const hx = await makeHarness('H-xss', {
      handler: (name) => name === 'get_published_videos'
        ? { status: 200, body: [xssRow] }
        : { status: 200, body: [] }
    });
    const stx = await openVideos(hx.page);
    const xss = await hx.page.evaluate(() => ({
      xss: window.__xss, xss2: window.__xss2, xss3: window.__xss3,
      listImg: document.querySelectorAll('#video-list img, #video-list script').length,
      transcriptTags: document.querySelectorAll('#video-transcript-lines b, #video-transcript-lines i, #video-transcript-lines svg').length,
      listText: (document.getElementById('video-list').textContent || ''),
      transcriptText: (document.getElementById('video-transcript-lines').textContent || ''),
      titleText: (document.querySelector('#video-meta-title') || {}).textContent || ''
    }));
    check('H4 remote XSS strings render as text only (no injected elements)',
      xss.xss === undefined && xss.xss2 === undefined && xss.xss3 === undefined &&
      xss.listImg === 0 && xss.transcriptTags === 0 &&
      xss.listText.includes('<img src=x onerror="window.__xss=1">中文课') &&
      xss.titleText.includes('<img src=x onerror="window.__xss=1">中文课'),
      JSON.stringify({ xss: xss.xss, listImg: xss.listImg, tags: xss.transcriptTags }));
    check('H5 transcript XSS in pinyin/English stays inert text',
      xss.transcriptText.includes('<b>你好</b>') && xss.transcriptText.includes('<i>x</i>') &&
      xss.transcriptText.includes('<svg onload="window.__xss3=1"></svg>'),
      JSON.stringify(xss.transcriptText.slice(0, 160)));
    check('H6 XSS fixture still validates as a real published row',
      stx.status === 'ready' && stx.count === 1, JSON.stringify(stx));
    await hx.ctx.close();

    // Malformed cache payload is revalidated row-by-row.
    const badCacheRow = Object.assign({}, ROW_B, { id: 'yt_bad', youtube_id: 'bad' });
    const hc = await makeHarness('H-cache', {
      cache: cachePayload([ROW_A, badCacheRow]),
      handler: (name) => name === 'get_published_videos'
        ? { abort: true }
        : { status: 200, body: [] }
    });
    const stc = await openVideos(hc.page);
    const catc = await videoCatalog(hc.page);
    check('H7 malformed cache rows are dropped and valid cache rows survive',
      stc.status === 'offline' && stc.source === 'cache' && stc.count === 1 &&
      catc.length === 1 && catc[0].id === ROW_A.id,
      JSON.stringify({ st: stc, ids: catc.map((r) => r.id) }));
    await hc.ctx.close();

    // Corrupt JSON cache is ignored; a fresh network result wins.
    const hcorrupt = await makeHarness('H-corrupt', {
      cache: '{not valid json',
      handler: (name) => name === 'get_published_videos'
        ? { status: 200, body: [ROW_A] }
        : { status: 200, body: [] }
    });
    const stcorrupt = await openVideos(hcorrupt.page);
    check('H8 corrupt cache JSON is ignored, network result authoritative',
      stcorrupt.status === 'ready' && stcorrupt.count === 1, JSON.stringify(stcorrupt));
    await hcorrupt.ctx.close();
  }

  // =========================================================================
  // I. Non-video regressions + page errors
  // =========================================================================
  {
    const h = await makeHarness('I');
    const { page } = h;
    const dash = await page.evaluate(() => ({
      words: document.getElementById('dash-words-learned').textContent,
      hskRows: document.getElementById('dash-hsk-list').children.length,
      streak: document.getElementById('dash-streak').textContent
    }));
    check('I1 dashboard renders state-derived stats (no regression)',
      dash.words === '6' && dash.hskRows === 6, JSON.stringify(dash));

    await page.locator('.nav-tab[data-nav-target="dictionary"]').click();
    await page.locator('#dict-search').fill('学习');
    await wait(600);
    const dict = await page.evaluate(() => ({
      cards: document.querySelectorAll('#dict-grid article').length,
      text: document.getElementById('dict-grid').textContent || ''
    }));
    check('I2 dictionary view loads and finds curated 学习 without backend',
      dict.cards >= 1 && dict.text.includes('学习'), JSON.stringify({ cards: dict.cards }));

    await page.locator('.nav-tab[data-nav-target="reading"]').click();
    await wait(200);
    const reading = await page.evaluate(() => ({
      title: document.getElementById('reader-title').textContent,
      tokens: document.querySelectorAll('#reader-body button').length
    }));
    check('I3 reader view loads story + tokens',
      !!reading.title && reading.tokens > 0, JSON.stringify(reading));

    await page.locator('.nav-tab[data-nav-target="saved"]').click();
    await wait(200);
    const saved = await page.evaluate(() => document.querySelectorAll('#saved-bank-grid article').length);
    check('I4 saved deck view loads the default 6-word deck', saved === 6, `cards=${saved}`);

    check('I5 no page errors across the non-video views', h.errors.length === 0, h.errors.join(' | '));
    await h.ctx.close();
  }

  check('I6 no page errors anywhere in the suite', globalErrors.length === 0, globalErrors.join(' | '));
} catch (e) {
  check('Harness execution', false, e.message + '\n' + (e.stack || ''));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (serverProc) {
    try { serverProc.kill(); } catch (e) {}
  }
}

const passed = results.filter(Boolean).length;
const failed = results.length - passed;
console.log(`\n${passed}/${results.length} checks passed`);
if (failed > 0) {
  console.error(`${failed} check(s) failed`);
  exitCode = 1;
}
process.exit(exitCode);