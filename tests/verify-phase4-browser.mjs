// KIROSHI — Phase 4 end-user AI wiring verification (no real backend).
//
// Drives the shipped dashboard in Chromium against a locally started
// `python3 -m http.server`, with a fully mocked network edge:
//   * esm.sh supabase-js import -> a tiny client stub whose auth.getSession()
//     returns a configurable session (anonymous or signed-in) and whose RPCs
//     are ordinary cross-origin fetches the route mocks observe.
//   * /functions/v1/ai-generate -> deterministic fixtures, malformed items,
//     cap/failure envelopes and a delayed response for the stale-guard test.
//   * tailwind CDN              -> only the `.hidden` utility is needed.
//
// Everything below is executable: no generation on load, the exact request
// bodies for sentence/cloze/passage, client-side rejection of unsafe items,
// exactly-once cloze masking with answer checking against the SAVED word,
// cap/failure static fallback, anon vs signed-in Authorization, session-only
// generated stories (no persistence) and stale-response protection.
//
//   node tests/verify-phase4-browser.mjs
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

// The session is injected per harness; null means anonymous.
function supabaseStub(session) {
  const sessionJson = JSON.stringify(session || null);
  return `
const TEST_SESSION = ${sessionJson};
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
      getUser: function () {
        return Promise.resolve({ data: { user: TEST_SESSION ? TEST_SESSION.user : null }, error: null });
      },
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
}

const TAILWIND_STUB = `
(function () {
  var s = document.createElement('style');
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
        window.__speech.push({ text: u && u.text, lang: u && u.lang, rate: u && u.rate });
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
      window.localStorage.setItem('__kiroshi_test_seed', '1');
    }
  } catch (e) {
    window.__seedError = String((e && e.message) || e);
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// w1 学习, HSK 1. Eight Han characters -> inside the 8-15 band.
const SENTENCE_ITEM = {
  hanzi: '我每天都学习中文。',
  pinyin: 'wǒ měi tiān dōu xué xí zhōng wén.',
  meaning: 'I study Chinese every day.',
  cloze: '我每天都学习中文。',
  en: 'I study Chinese every day.'
};

// w1 学习, nine Han characters, target appears exactly once.
const CLOZE_ITEM = {
  hanzi: '我每天早上学习中文。',
  pinyin: 'wǒ měi tiān zǎo shang xué xí zhōng wén.',
  meaning: 'I study Chinese every morning.',
  cloze: '我每天早上学习中文。'
};

// w2 朋友, target appears twice -> the client must reject it.
const CLOZE_TWICE_ITEM = {
  hanzi: '他是我的好朋友我也是他的好朋友。',
  pinyin: 'tā shì wǒ de hǎo péng you wǒ yě shì tā de hǎo péng you.',
  meaning: 'He is my good friend and I am his good friend too.',
  cloze: '他是我的好朋友我也是他的好朋友。'
};

// Both word tasks require exactly one target occurrence in each sentence field.
const REPEATED_TARGET_ITEM = {
  hanzi: '学习中文我每天学习。',
  pinyin: 'xué xí zhōng wén wǒ měi tiān xué xí.',
  meaning: 'to study',
  cloze: '学习中文我每天学习。',
  en: 'I study Chinese every day.'
};

// Five sentences, 80-200 Han, one aligned pinyin line per sentence.
const PASSAGE_ITEM = {
  title: '去公园玩',
  hanzi: '今天天气非常好，我和朋友一起去了城市里最大的公园。' +
    '我们在公园里看到很多漂亮的花，也听到很多小鸟在树上唱歌。' +
    '中午的时候，我们坐在大树下面吃午饭，还喝了一点儿茶。' +
    '下午我们慢慢走回家，路上买了一些水果和面包。' +
    '这一天我们玩得非常开心，希望下个周末还可以再来这里。',
  pinyin_lines: [
    'jīn tiān tiān qì fēi cháng hǎo, wǒ hé péng you yì qǐ qù le chéng shì lǐ zuì dà de gōng yuán.',
    'wǒ men zài gōng yuán lǐ kàn dào hěn duō piào liang de huā, yě tīng dào hěn duō xiǎo niǎo zài shù shàng chàng gē.',
    'zhōng wǔ de shí hou, wǒ men zuò zài dà shù xià miàn chī wǔ fàn, hái hē le yì diǎnr chá.',
    'xià wǔ wǒ men màn man zǒu huí jiā, lù shàng mǎi le yì xiē shuǐ guǒ hé miàn bāo.',
    'zhè yì tiān wǒ men wán de fēi cháng kāi xīn, xī wàng xià gè zhōu mò hái kě yǐ zài lái zhè lǐ.'
  ],
  en: 'The weather was great and I went to the biggest park in the city with a friend.'
};

const SIGNED_IN_SESSION = {
  access_token: 'eyJhbGciOiJIUzI1NiJ9.phase4.test-signature',
  user: { id: 'user-phase4', email: 'phase4@example.com' }
};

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
    body: supabaseStub(harness.session)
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

  // AI generator edge function (exact wire contract observed).
  page.route(/\/functions\/v1\/ai-generate/, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: CORS, body: '' });
    }
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch (e) { body = null; }
    harness.aiLog.push({ method: req.method(), body: body, headers: req.headers() });
    let decision = null;
    try { decision = harness.aiHandler(body, harness); } catch (e) {
      decision = { status: 500, body: { ok: false, error: 'harness_error' } };
    }
    decision = decision || { status: 200, body: { ok: false, error: 'generation_failed' } };
    if (decision.delayMs) await wait(decision.delayMs);
    return route.fulfill({
      status: decision.status || 200,
      headers: Object.assign({ 'content-type': 'application/json' }, CORS),
      body: JSON.stringify(decision.body === undefined ? {} : decision.body)
    });
  });

  page.route(/\/rest\/v1\/rpc\//, async (route) => {
    const req = route.request();
    const name = new URL(req.url()).pathname.split('/rpc/')[1];
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : {}; } catch (e) { body = null; }
    if (req.method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: CORS, body: '' });
    }
    let decision = null;
    try { decision = harness.handler(name, body, harness); } catch (e) {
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
  await page.waitForFunction(() => !!window.__kiroshiAI, null, { timeout: 25000 });
}

async function reboot(page) {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__kiroshiSync, null, { timeout: 25000 });
  await page.evaluate(() => window.__kiroshiSync.whenReady);
  await page.waitForFunction(() => !!window.__kiroshiAI, null, { timeout: 25000 });
}

async function makeHarness(label, opts = {}) {
  const ctx = await browser.newContext(opts.viewport ? { viewport: opts.viewport } : {});
  const harness = {
    label,
    ctx,
    session: opts.session || null,
    handler: opts.handler || (() => ({ status: 200, body: [] })),
    aiHandler: opts.aiHandler || (() => ({ status: 200, body: { ok: false, error: 'generation_failed' } })),
    aiLog: [],
    log: [],
    errors: []
  };
  await ctx.addInitScript(initScript, {
    stateKey: STORAGE_KEY,
    state: opts.state || null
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

const aiState = (page) => page.evaluate(() => window.__kiroshiAI.getState());
const US_STATE = (page) => page.evaluate((k) => {
  try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; }
}, STORAGE_KEY);

async function openSavedTab(page, mode) {
  await page.locator('.nav-tab[data-nav-target="saved"]').click();
  await page.waitForFunction(() => {
    const el = document.getElementById('view-saved');
    return el && !el.classList.contains('hidden');
  }, null, { timeout: 10000 });
  await page.locator('.study-tab[data-study-mode="' + mode + '"]').click();
  await page.waitForFunction((m) => {
    const el = document.getElementById('study-panel-' + m);
    return el && !el.classList.contains('hidden');
  }, mode, { timeout: 10000 });
}

async function openReading(page) {
  await page.locator('.nav-tab[data-nav-target="reading"]').click();
  await page.waitForFunction(() => {
    const el = document.getElementById('view-reading');
    return el && !el.classList.contains('hidden');
  }, null, { timeout: 10000 });
}

// Await one specific applied response. `settled` is a monotonic counter in the
// app, so waiting for it to advance proves THIS click was answered — a status
// string alone can already match from a previous attempt, and the counter must
// be sampled BEFORE the click so a fast reply cannot slip past the wait.
async function waitAiSettled(page, task, status, before) {
  await page.waitForFunction(({ task: t, status: s, before: b }) => {
    const st = window.__kiroshiAI.getState()[t];
    return st.settled > b && st.status === s;
  }, { task, status, before }, { timeout: 15000 });
}

const aiSettledCount = (page, task) =>
  page.evaluate((t) => window.__kiroshiAI.getState()[t].settled, task);

// Click a generate control and wait for the reply it causes. No force, no
// dispatchEvent: this is the same interaction a user performs.
async function clickGenerate(page, selector, task, status) {
  const before = await aiSettledCount(page, task);
  await page.locator(selector).click({ timeout: 10000 });
  await waitAiSettled(page, task, status, before);
}

const panelText = (page, id) => page.evaluate((i) => {
  const el = document.getElementById(i);
  return el ? el.textContent : null;
}, id);

// Real-click safety: scroll the control into view, then assert that the element
// is actually the topmost hit target at its own centre. This is what a plain
// Playwright click needs; a transparent/overflowing sibling (e.g. a flip-card
// face) that covers the control makes this fail instead of timing out later.
async function clickTargetReport(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return { ok: false, why: 'missing' };
    // Centre the control in both axes before hit-testing, so a pre-existing
    // horizontal overflow (e.g. a wide tab strip at 390px) cannot be mistaken
    // for an obstruction.
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return { ok: false, why: 'zero-size' };
    const cx = Math.round(r.left + r.width / 2);
    const cy = Math.round(r.top + r.height / 2);
    if (cx < 0 || cy < 0 || cx >= window.innerWidth || cy >= window.innerHeight) {
      return { ok: false, why: 'offscreen', viewport: [window.innerWidth, window.innerHeight], at: [cx, cy] };
    }
    const hit = document.elementFromPoint(cx, cy);
    const ok = !!hit && (hit === el || el.contains(hit));
    return {
      ok: ok,
      why: ok ? 'ok' : 'obstructed',
      hit: hit ? (hit.id ? '#' + hit.id : hit.className || hit.tagName) : null,
      viewport: [window.innerWidth, window.innerHeight]
    };
  }, selector);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

let exitCode = 0;
try {
  BASE = await ensureBase();
  console.log(`HTTP base: ${BASE}`);
  browser = await chromium.launch({ executablePath: CHROME, headless: true });

  // =========================================================================
  // A. Anonymous core: no generation on load, sentence + cloze paths,
  //    unsafe-item rejection, exactly-once masking, cap/failure fallback.
  // =========================================================================
  {
    const mode = { sentence: 'valid', cloze: 'valid' };
    const h = await makeHarness('A', {
      aiHandler: (body) => {
        if (!body) return { status: 400, body: { ok: false, error: 'bad_request' } };
        if (body.task === 'sentence') {
          if (mode.sentence === 'cap') return { status: 429, body: { ok: false, error: 'cap_reached' } };
          if (mode.sentence === 'fail') return { status: 502, body: { ok: false, error: 'generation_failed' } };
          if (mode.sentence === 'unsafe') {
            return { status: 200, body: { ok: true, cached: false, item: {
              hanzi: '我每天study中文。',
              pinyin: 'wǒ měi tiān xué xí zhōng wén.',
              meaning: 'I study Chinese every day.',
              cloze: '我每天学习中文。'
            } } };
          }
          if (mode.sentence === 'repeated') {
            return { status: 200, body: { ok: true, cached: false, item: REPEATED_TARGET_ITEM } };
          }
          return { status: 200, body: { ok: true, cached: false, item: SENTENCE_ITEM } };
        }
        if (body.task === 'cloze') {
          if (mode.cloze === 'twice') {
            return { status: 200, body: { ok: true, cached: false, item: CLOZE_TWICE_ITEM } };
          }
          return { status: 200, body: { ok: true, cached: false, item: CLOZE_ITEM } };
        }
        return { status: 200, body: { ok: false, error: 'generation_failed' } };
      }
    });
    const { page } = h;

    // A1/A2: no automatic generation on boot or on view entry.
    check('A1 no AI request is made during boot', h.aiLog.length === 0,
      `requests=${h.aiLog.length}`);
    const st0 = await aiState(page);
    check('A2 debug handle reports idle sentence/cloze/passage before any click',
      st0.sentence.status === 'idle' && st0.cloze.status === 'idle' &&
      st0.passage.status === 'idle' && st0.passage.generatedCount === 0,
      JSON.stringify(st0));

    // A3: no provider secret ever ships in the HTML. The `sk-` pattern is
    // credential-specific (20+ chars) and word-anchored so an ordinary docs
    // URL such as `.../hsk-vocabulary` cannot match across its hyphen; the
    // named provider host/env/service-role checks stay exact.
    const html = await (await fetch(APP_URL())).text();
    check('A3 shipped HTML contains no provider key/model host or AI_PROVIDER_KEY',
      !/AI_PROVIDER_KEY/.test(html) &&
      !/sub-zl\.ap-sub\.top/.test(html) &&
      !/SUPABASE_SERVICE_ROLE/.test(html) &&
      !/\bsk-[A-Za-z0-9]{20,}\b/.test(html),
      'scanned ' + html.length + ' bytes');

    await openSavedTab(page, 'flashcards');
    check('A4 entering the flashcard panel makes no AI request', h.aiLog.length === 0,
      `requests=${h.aiLog.length}`);

    // A5/A6: valid sentence path.
    await clickGenerate(page, '#fc-ai-btn', 'sentence', 'ready');
    const sentenceReq = h.aiLog.filter((r) => r.body && r.body.task === 'sentence')[0];
    check('A5 sentence request carries task/level/word context (no extra fields)',
      !!sentenceReq && sentenceReq.body.task === 'sentence' &&
      sentenceReq.body.hsk_level === 1 && sentenceReq.body.word_id === 'w1' &&
      sentenceReq.body.hanzi === '学习' && sentenceReq.body.pinyin === 'xué xí' &&
      typeof sentenceReq.body.meaning === 'string' && sentenceReq.body.meaning.length > 0 &&
      Object.keys(sentenceReq.body).sort().join(',') ===
        'hanzi,hsk_level,meaning,pinyin,task,word_id',
      JSON.stringify(sentenceReq && sentenceReq.body));

    const sentenceUi = await page.evaluate(() => ({
      hanzi: document.getElementById('fc-ai-hanzi').textContent,
      pinyin: document.getElementById('fc-ai-pinyin').textContent,
      en: document.getElementById('fc-ai-en').textContent,
      hanziHidden: document.getElementById('fc-ai-hanzi').classList.contains('hidden'),
      status: document.getElementById('fc-ai-status').textContent
    }));
    check('A6 sentence renders validated hanzi + pinyin + English in the panel',
      sentenceUi.hanzi === SENTENCE_ITEM.hanzi && sentenceUi.pinyin === SENTENCE_ITEM.pinyin &&
      sentenceUi.en === SENTENCE_ITEM.en && sentenceUi.hanziHidden === false &&
      /AI EXAMPLE \/\/ HSK-01/.test(sentenceUi.status),
      JSON.stringify(sentenceUi));

    // A7: the AI block lives outside #fc-card, so flipping is untouched.
    const flip = await page.evaluate(() => {
      const card = document.getElementById('fc-card');
      const btn = document.getElementById('fc-ai-btn');
      return { insideCard: card.contains(btn), flippedBefore: card.classList.contains('rotate-y-180') };
    });
    await page.locator('#fc-btn-flip').click();
    await wait(100);
    const flipped = await page.evaluate(() => document.getElementById('fc-card').classList.contains('rotate-y-180'));
    await page.locator('#fc-btn-flip').click();
    await wait(100);
    const unflipped = await page.evaluate(() => document.getElementById('fc-card').classList.contains('rotate-y-180'));
    check('A7 AI control sits outside the card and flip still toggles',
      flip.insideCard === false && flip.flippedBefore === false && flipped === true && unflipped === false,
      JSON.stringify({ flip, flipped, unflipped }));

    // A8/A9/A10/A11: valid cloze path, exactly-once masking, saved-word answer.
    await openSavedTab(page, 'cloze');
    await clickGenerate(page, '#cloze-ai-btn', 'cloze', 'ready');
    const clozeReq = h.aiLog.filter((r) => r.body && r.body.task === 'cloze')[0];
    check('A8 cloze request carries the saved word context',
      !!clozeReq && clozeReq.body.hsk_level === 1 && clozeReq.body.word_id === 'w1' &&
      clozeReq.body.hanzi === '学习',
      JSON.stringify(clozeReq && clozeReq.body));

    const masked = await panelText(page, 'cloze-sentence');
    check('A9 cloze masks the target occurrence exactly once as [ ___ ]',
      masked === '我每天早上[ ___ ]中文。' &&
      masked.split('[ ___ ]').length === 2 &&
      masked.indexOf('学习') === -1,
      JSON.stringify(masked));

    const hint = await panelText(page, 'cloze-hint');
    check('A10 hint stays the saved word meaning/pinyin (never AI output)',
      /To study; to learn systematically\./.test(hint) && /\(xué xí\)/.test(hint),
      JSON.stringify(hint));

    await page.locator('#cloze-input').fill('学习');
    await page.locator('#cloze-form button[type="submit"]').click();
    await wait(100);
    const correct = await panelText(page, 'cloze-feedback');
    check('A11 answer checking uses the saved word and reports CORRECT',
      /CORRECT \/\/ 学习 \(xué xí\)/.test(correct), JSON.stringify(correct));

    // A12: NEXT restores the normal static prompt for the next saved word.
    await page.locator('#cloze-next-btn').click();
    await wait(150);
    const nextPrompt = await panelText(page, 'cloze-sentence');
    const nextState = await aiState(page);
    check('A12 NEXT restores static cloze for the next word and clears AI state',
      nextPrompt === '他是我的好 [ ___ ]。' && nextState.cloze.status === 'idle' &&
      nextState.cloze.wordId === 'w2',
      JSON.stringify({ nextPrompt, ai: nextState.cloze }));

    // A13: a cloze containing the target twice must be rejected client-side.
    mode.cloze = 'twice';
    await clickGenerate(page, '#cloze-ai-btn', 'cloze', 'error');
    const rejectedPrompt = await panelText(page, 'cloze-sentence');
    const rejectedStatus = await panelText(page, 'cloze-ai-status');
    check('A13 cloze with the target twice is rejected and static prompt preserved',
      rejectedPrompt === '他是我的好 [ ___ ]。' &&
      rejectedStatus === 'AI UNAVAILABLE — USING SAVED CONTENT',
      JSON.stringify({ rejectedPrompt, rejectedStatus }));

    // A14: a sentence item with Latin characters must be rejected too.
    mode.sentence = 'unsafe';
    await openSavedTab(page, 'flashcards');
    await clickGenerate(page, '#fc-ai-btn', 'sentence', 'error');
    const unsafeUi = await page.evaluate(() => ({
      hanziHidden: document.getElementById('fc-ai-hanzi').classList.contains('hidden'),
      status: document.getElementById('fc-ai-status').textContent,
      staticExample: document.getElementById('fc-back-example').textContent
    }));
    check('A14 unsafe sentence (Latin hanzi) rejected; saved example still shown',
      unsafeUi.hanziHidden === true &&
      unsafeUi.status === 'AI UNAVAILABLE — USING SAVED CONTENT' &&
      unsafeUi.staticExample === '我每天学习中文。',
      JSON.stringify(unsafeUi));

    // A15: repeated sentence targets are rejected just like repeated cloze targets.
    mode.sentence = 'repeated';
    await clickGenerate(page, '#fc-ai-btn', 'sentence', 'error');
    check('A15 sentence with the target twice is rejected; saved example preserved',
      await page.locator('#fc-ai-hanzi').evaluate((el) => el.classList.contains('hidden')) &&
      await panelText(page, 'fc-ai-status') === 'AI UNAVAILABLE — USING SAVED CONTENT');

    // A16: cap_reached shows the gentle limit copy and keeps static content.
    mode.sentence = 'cap';
    await clickGenerate(page, '#fc-ai-btn', 'sentence', 'cap');
    const capUi = await page.evaluate(() => ({
      status: document.getElementById('fc-ai-status').textContent,
      btn: document.getElementById('fc-ai-btn').textContent,
      disabled: document.getElementById('fc-ai-btn').disabled,
      staticExample: document.getElementById('fc-back-example').textContent
    }));
    check('A16 cap_reached shows the daily-limit copy, resets the button and keeps saved content',
      capUi.status === 'AI DAILY LIMIT REACHED — USING SAVED CONTENT' &&
      capUi.btn === 'GENERATE' && capUi.disabled === false &&
      capUi.staticExample === '我每天学习中文。',
      JSON.stringify(capUi));

    // A17: a hard failure shows the generic unavailable copy.
    mode.sentence = 'fail';
    await clickGenerate(page, '#fc-ai-btn', 'sentence', 'error');
    const failCopy = await panelText(page, 'fc-ai-status');
    check('A17 generation_failed shows AI UNAVAILABLE — USING SAVED CONTENT',
      failCopy === 'AI UNAVAILABLE — USING SAVED CONTENT', JSON.stringify(failCopy));

    check('A18 no page errors in the core AI section', h.errors.length === 0, h.errors.join(' | '));
    await h.ctx.close();
  }

  // =========================================================================
  // B. Reading passage: request, session-only story, reader affordances.
  // =========================================================================
  {
    const h = await makeHarness('B', {
      aiHandler: (body) => body && body.task === 'passage'
        ? { status: 200, body: { ok: true, cached: false, item: PASSAGE_ITEM } }
        : { status: 200, body: { ok: false, error: 'generation_failed' } }
    });
    const { page } = h;

    await openReading(page);
    check('B1 entering the reader makes no AI request', h.aiLog.length === 0,
      `requests=${h.aiLog.length}`);

    await clickGenerate(page, '#reader-ai-btn', 'passage', 'ready');
    const passReq = h.aiLog.filter((r) => r.body && r.body.task === 'passage')[0];
    check('B2 passage request uses state.hskLevel and a bounded topic from the active story',
      !!passReq && passReq.body.hsk_level === 1 && passReq.body.topic === '北京的早晨' &&
      typeof passReq.body.topic === 'string' && passReq.body.topic.length <= 60 &&
      Object.keys(passReq.body).sort().join(',') === 'hsk_level,task,topic',
      JSON.stringify(passReq && passReq.body));

    const genState = await aiState(page);
    const reader = await page.evaluate(() => ({
      title: document.getElementById('reader-title').textContent,
      list: document.getElementById('reading-story-list').textContent,
      tokens: document.querySelectorAll('#reader-body button').length,
      pinyinLines: document.querySelectorAll('#reader-body p.font-label').length,
      hskTag: document.getElementById('reader-hsk-tag').textContent
    }));
    check('B3 generated passage is appended, selected and rendered with aligned pinyin lines',
      genState.passage.generatedCount === 1 && genState.passage.storyId === 'gen_1' &&
      reader.title === PASSAGE_ITEM.title && reader.list.indexOf(PASSAGE_ITEM.title) !== -1 &&
      reader.tokens > 0 && reader.pinyinLines === 5 && /HSK-01/.test(reader.hskTag),
      JSON.stringify({ genState: genState.passage, reader }));

    // B4: clickable Han token resolves a definition from the existing DICTIONARY.
    await page.locator('#reader-body button', { hasText: '朋友' }).first().click();
    await page.waitForFunction(() =>
      !document.getElementById('word-drawer-backdrop').classList.contains('hidden'),
      null, { timeout: 10000 });
    const drawer = await page.evaluate(() => ({
      hanzi: document.getElementById('drawer-hanzi').textContent,
      meaning: document.getElementById('drawer-meaning').textContent
    }));
    check('B4 generated-token inspection derives its definition only from DICTIONARY',
      drawer.hanzi === '朋友' && /Friend/.test(drawer.meaning),
      JSON.stringify(drawer));
    await page.locator('#drawer-close-btn').click();
    await page.waitForFunction(() =>
      document.getElementById('word-drawer-backdrop').classList.contains('hidden'));

    // B5: pinyin toggle hides the aligned passage pinyin lines.
    await page.locator('#btn-toggle-pinyin').click();
    await wait(150);
    const pinyinOff = await page.evaluate(() => ({
      lines: document.querySelectorAll('#reader-body p.font-label').length,
      label: document.getElementById('pinyin-toggle-label').textContent
    }));
    await page.locator('#btn-toggle-pinyin').click();
    await wait(150);
    const pinyinOn = await page.evaluate(() => ({
      lines: document.querySelectorAll('#reader-body p.font-label').length,
      label: document.getElementById('pinyin-toggle-label').textContent
    }));
    check('B5 pinyin toggle still hides/shows pinyin on a generated passage',
      pinyinOff.lines === 0 && pinyinOff.label === 'PINYIN: OFF' &&
      pinyinOn.lines === 5 && pinyinOn.label === 'PINYIN: ON',
      JSON.stringify({ pinyinOff, pinyinOn }));

    // B6: read aloud speaks the generated Hanzi.
    await page.evaluate(() => { window.__speech.length = 0; });
    await page.locator('#reader-audio-btn').click();
    await wait(100);
    const speech = await page.evaluate(() => window.__speech.slice());
    check('B6 read aloud speaks the generated passage in zh-CN',
      speech.length === 1 && speech[0].lang === 'zh-CN' &&
      speech[0].text.indexOf('今天天气非常好') !== -1 && speech[0].text.length > 80,
      JSON.stringify(speech.map((s) => ({ lang: s.lang, len: s.text.length }))));

    // B7/B8: mark-read is session-only and never pollutes static read state.
    await page.locator('#btn-mark-read').click();
    await wait(150);
    const readUi = await page.evaluate(() => ({
      btn: document.getElementById('btn-mark-read').textContent,
      generatedReadIds: window.__kiroshiAI.getState().generatedReadIds.slice()
    }));
    const persisted = await US_STATE(page);
    check('B7 mark-read on a generated id is tracked in-session only',
      /COMPLETED/.test(readUi.btn) &&
      readUi.generatedReadIds.indexOf('gen_1') !== -1 &&
      persisted && Array.isArray(persisted.readStoryIds) &&
      persisted.readStoryIds.indexOf('gen_1') === -1,
      JSON.stringify({ readUi, readStoryIds: persisted && persisted.readStoryIds }));

    await reboot(page);
    await openReading(page);
    const afterReload = await page.evaluate(() => ({
      list: document.getElementById('reading-story-list').textContent,
      generatedCount: window.__kiroshiAI.getState().passage.generatedCount,
      readIds: window.__kiroshiSync.getState().readStoryIds.slice(),
      readMarkers: document.querySelectorAll('#reading-story-list button').length
    }));
    check('B8 generated story and its read marker do not survive reload',
      afterReload.generatedCount === 0 &&
      afterReload.list.indexOf(PASSAGE_ITEM.title) === -1 &&
      afterReload.readIds.indexOf('gen_1') === -1 &&
      afterReload.readMarkers === 3,
      JSON.stringify(afterReload));

    check('B9 no page errors in the reading section', h.errors.length === 0, h.errors.join(' | '));
    await h.ctx.close();
  }

  // =========================================================================
  // C. Auth: anon omits Authorization; signed-in sends only the user token.
  // =========================================================================
  {
    const anon = await makeHarness('C-anon', {
      aiHandler: () => ({ status: 200, body: { ok: true, cached: false, item: SENTENCE_ITEM } })
    });
    await openSavedTab(anon.page, 'flashcards');
    await clickGenerate(anon.page, '#fc-ai-btn', 'sentence', 'ready');
    const anonReq = anon.aiLog[0];
    const anonHeaders = (anonReq && anonReq.headers) || {};
    check('C1 anon request uses apikey and sends no Authorization header',
      !!anonReq && anonReq.method === 'POST' &&
      anonHeaders.apikey === PUB_KEY &&
      anonHeaders.authorization === undefined &&
      !JSON.stringify(anonHeaders).toLowerCase().includes('bearer ' + PUB_KEY.toLowerCase()),
      JSON.stringify(Object.keys(anonHeaders)));
    await anon.ctx.close();

    const signed = await makeHarness('C-signed', {
      session: SIGNED_IN_SESSION,
      aiHandler: () => ({ status: 200, body: { ok: true, cached: false, item: SENTENCE_ITEM } })
    });
    await openSavedTab(signed.page, 'flashcards');
    await clickGenerate(signed.page, '#fc-ai-btn', 'sentence', 'ready');
    const signedReq = signed.aiLog[0];
    const signedHeaders = (signedReq && signedReq.headers) || {};
    check('C2 signed-in request sends only the real user access token as Bearer',
      !!signedReq && signedHeaders.apikey === PUB_KEY &&
      signedHeaders.authorization === 'Bearer ' + SIGNED_IN_SESSION.access_token &&
      signedHeaders.authorization !== 'Bearer ' + PUB_KEY,
      JSON.stringify({ apikey: signedHeaders.apikey, auth: signedHeaders.authorization }));
    await signed.ctx.close();
  }

  // =========================================================================
  // D. Stale response protection: a late reply never paints after a card change.
  // =========================================================================
  {
    const h = await makeHarness('D', {
      aiHandler: (body) => body && body.task === 'sentence'
        ? { delayMs: 900, status: 200, body: { ok: true, cached: false, item: SENTENCE_ITEM } }
        : { status: 200, body: { ok: false, error: 'generation_failed' } }
    });
    const { page } = h;
    await openSavedTab(page, 'flashcards');
    const before = await page.evaluate(() => window.__kiroshiSync.getState().savedIds.slice());
    await page.locator('#fc-ai-btn').click();
    // Advance to the next card while the first sentence request is in flight.
    await wait(120);
    await page.locator('#fc-btn-master').click();
    await wait(1400);
    const stale = await page.evaluate(() => ({
      hanziHidden: document.getElementById('fc-ai-hanzi').classList.contains('hidden'),
      hanzi: document.getElementById('fc-ai-hanzi').textContent,
      status: document.getElementById('fc-ai-status').textContent,
      counter: document.getElementById('fc-counter').textContent
    }));
    const staleState = await aiState(page);
    check('D1 delayed sentence for the previous card never paints the new card',
      before.length > 1 && stale.hanziHidden === true && stale.hanzi !== SENTENCE_ITEM.hanzi &&
      stale.status === 'USING SAVED EXAMPLE' && /CARD 2 \//.test(stale.counter),
      JSON.stringify({ stale, counter: stale.counter }));
    check('D2 stale response leaves the sentence task idle for the current word',
      staleState.sentence.status === 'idle' && staleState.sentence.hasItem === false,
      JSON.stringify(staleState.sentence));

    check('D3 no page errors in the stale section', h.errors.length === 0, h.errors.join(' | '));
    await h.ctx.close();
  }

  // =========================================================================
  // F. Layout: the AI controls must be REAL clicks, not covered siblings.
  //    This is a regression guard for a real defect: the flip-card faces were
  //    `absolute inset-0`, so the card had no intrinsic height. Whenever the
  //    arbitrary `min-h-[300px]` utility did not apply (stubbed/unpurged
  //    Tailwind, and any small viewport where the taller face grew) the faces
  //    boxed full width and their content painted down over the study buttons
  //    and the AI panel, so a normal click on GENERATE hit an invisible face
  //    and timed out. The card is now a single-cell grid whose faces contribute
  //    height; this section asserts the topmost hit target at each control's
  //    own centre at desktop and mobile widths, then does an ordinary click.
  // =========================================================================
  {
    const viewports = [
      { name: 'desktop 1280x720', viewport: { width: 1280, height: 720 } },
      { name: 'mobile 390x844', viewport: { width: 390, height: 844 } }
    ];
    for (const vp of viewports) {
      const h = await makeHarness('F-' + vp.viewport.width, {
        viewport: vp.viewport,
        aiHandler: () => ({ status: 200, body: { ok: true, cached: false, item: SENTENCE_ITEM } })
      });
      const { page } = h;
      await openSavedTab(page, 'flashcards');

      const cardBox = await page.evaluate(() => {
        const card = document.getElementById('fc-card');
        const front = document.getElementById('fc-face-front');
        const back = document.getElementById('fc-face-back');
        const c = card.getBoundingClientRect();
        const f = front.getBoundingClientRect();
        const b = back.getBoundingClientRect();
        return {
          card: { h: Math.round(c.height), w: Math.round(c.width) },
          front: { h: Math.round(f.height), w: Math.round(f.width) },
          back: { h: Math.round(b.height), w: Math.round(b.width) },
          // Both faces must stay inside the card: nothing may paint outside the
          // box and intercept a sibling control below it.
          frontInside: f.bottom <= c.bottom + 1 && f.top >= c.top - 1,
          backInside: b.bottom <= c.bottom + 1 && b.top >= c.top - 1
        };
      });
      check('F1 [' + vp.name + '] flip card keeps a real box and both faces stay inside it',
        cardBox.card.h >= 200 && cardBox.card.w > 0 &&
        cardBox.front.h > 0 && cardBox.back.h > 0 &&
        cardBox.frontInside === true && cardBox.backInside === true,
        JSON.stringify(cardBox));

      const masterHit = await clickTargetReport(page, '#fc-btn-master');
      check('F2 [' + vp.name + '] MARK MASTERED is the topmost target (no face overlay)',
        masterHit.ok === true, JSON.stringify(masterHit));

      const aiHit = await clickTargetReport(page, '#fc-ai-btn');
      check('F3 [' + vp.name + '] GENERATE is the topmost target (no face overlay)',
        aiHit.ok === true, JSON.stringify(aiHit));

      // An ordinary click — no force, no dispatchEvent — must work.
      await clickGenerate(page, '#fc-ai-btn', 'sentence', 'ready');
      check('F4 [' + vp.name + '] plain click generates the sentence',
        (await panelText(page, 'fc-ai-hanzi')) === SENTENCE_ITEM.hanzi);

      // Flipping must not re-cover the AI control (the flipped-away face is
      // aria-hidden/inert, so it cannot intercept) and a second real click must
      // still land while the card shows its back face.
      await page.locator('#fc-btn-flip').click({ timeout: 5000 });
      await wait(120);
      const flippedHit = await clickTargetReport(page, '#fc-ai-btn');
      check('F5 [' + vp.name + '] GENERATE stays clickable after flipping the card',
        flippedHit.ok === true, JSON.stringify(flippedHit));

      await clickGenerate(page, '#fc-ai-btn', 'sentence', 'ready');
      const flippedStillWorks = await page.evaluate(() => ({
        hidden: document.getElementById('fc-ai-hanzi').classList.contains('hidden'),
        flipped: document.getElementById('fc-card').classList.contains('rotate-y-180')
      }));
      check('F6 [' + vp.name + '] card stays flipped while the AI panel still updates',
        flippedStillWorks.flipped === true && flippedStillWorks.hidden === false,
        JSON.stringify(flippedStillWorks));

      check('F7 [' + vp.name + '] no page errors in the layout section',
        h.errors.length === 0, h.errors.join(' | '));
      await h.ctx.close();
    }
  }

  check('E1 no page errors anywhere in the suite', globalErrors.length === 0, globalErrors.join(' | '));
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