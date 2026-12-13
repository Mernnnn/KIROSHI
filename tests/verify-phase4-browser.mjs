// KIROSHI — Phase 4 end-user AI wiring verification (no real backend).
//
// Drives the shipped dashboard in Chromium against a locally started
// `python3 -m http.server`, with a fully mocked network edge:
//   * esm.sh supabase-js import -> a tiny client stub whose auth.getSession()
//     returns a configurable session (anonymous or signed-in) and whose RPCs
//     are ordinary cross-origin fetches the route mocks observe.
//   * /functions/v1/ai-generate -> deterministic fixtures, batches, malformed
//     items, cap/failure envelopes and delayed responses for stale tests.
//   * tailwind CDN              -> only the `.hidden` utility is needed.
//
// Everything below is executable: no generation on load or on tab entry, the
// fifth AI EXAMPLES tab in tab order, saved-word + sentence-count selectors,
// RANDOM resolving to a concrete saved word at click time, 3/4/5 batches with
// all-or-nothing validation (count mismatch, duplicate, partial rejection),
// legacy single-item compatibility, reading size + saved-word context,
// used_word_ids display, generated-passage deletion, and stale safety across
// word/count/tab/size/session/deletion changes.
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
let TEST_SESSION = ${sessionJson};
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
  // Test hook: emit an auth-state transition so a session change can happen
  // while a request is in flight.
  window.__testAuthEmit = function (event, nextSession) {
    TEST_SESSION = nextSession || null;
    listeners.forEach(function (cb) {
      try { cb(event, TEST_SESSION); } catch (e) {}
    });
  };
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

// The client mirrors the server contract: every sentence in a batch must
// anchor on the SAME target word exactly once, stay inside the HSK length band
// and carry toned pinyin. Batch fixtures are therefore generated from the
// word the request actually named (RANDOM included), not hard-coded to 学习.
//
// Each frame is 11-13 Han characters plus the target, so it is inside BOTH the
// HSK 1-3 band (8-15) and the HSK 4-6 band (12-25) for any 1-2 char word.
const SENTENCE_FRAMES = [
  { pre: '我每天都会认真地', post: '中文和汉语', pinyin: 'wǒ měi tiān dōu huì rèn zhēn de' },
  { pre: '他们一起', post: '新的生词和句子', pinyin: 'tā men yì qǐ' },
  { pre: '老师希望我们', post: '标准普通话', pinyin: 'lǎo shī xī wàng wǒ men' },
  { pre: '昨天下午我努力', post: '了三个小时', pinyin: 'zuó tiān xià wǔ wǒ nǔ lì' },
  { pre: '下次考试以前要', post: '这个内容', pinyin: 'xià cì kǎo shì yǐ qián yào' }
];

const FRAME_PINYIN_TAIL = 'zhōng wén hé hàn yǔ.';

/** N distinct valid sentences anchored on one target word. */
function sentenceBatch(target, n) {
  const word = typeof target === 'string' ? target : '学习';
  const count = Math.min(Math.max(n || 3, 1), SENTENCE_FRAMES.length);
  const items = [];
  for (let i = 0; i < count; i++) {
    const frame = SENTENCE_FRAMES[i];
    const hanzi = frame.pre + word + frame.post + '。';
    items.push({
      hanzi: hanzi,
      pinyin: frame.pinyin + ' ' + FRAME_PINYIN_TAIL,
      meaning: 'Sentence ' + (i + 1) + ' practising ' + word + '.',
      cloze: hanzi,
      en: 'Sentence ' + (i + 1) + ' practising ' + word + '.'
    });
  }
  return items;
}

// w1 学习, nine Han characters, target appears exactly once.
const CLOZE_ITEM = {
  hanzi: '我每天早上学习中文。',
  pinyin: 'wǒ měi tiān zǎo shang xué xí zhōng wén.',
  meaning: 'I study Chinese every morning.',
  cloze: '我每天早上学习中文。'
};

// Both word tasks require exactly one target occurrence in each sentence field.
const REPEATED_TARGET_ITEM = {
  hanzi: '学习中文我每天学习。',
  pinyin: 'xué xí zhōng wén wǒ měi tiān xué xí.',
  meaning: 'to study',
  cloze: '学习中文我每天学习。',
  en: 'I study Chinese every day.'
};

// A passage is validated by Han-character band only (sentence counts belong to
// the prompt), so each size fixture is sliced from this ordered corpus:
//   small   = 6 sentences  -> 92 Han   (band 80-200)
//   average = 9 sentences  -> 145 Han  (band 130-330)
//   big     = 13 sentences -> 212 Han  (band 190-500)
// 学习 appears in sentence 2 (w1) and 朋友 in sentences 1 and 11 (w2), so the
// server-derived used_word_ids are stable for every size.
const PASSAGE_SENTENCES = [
  { hanzi: '今天天气非常好，我和朋友一起去公园散步，感觉心情非常愉快。', pinyin: 'jīn tiān tiān qì fēi cháng hǎo, wǒ hé péng you yì qǐ qù gōng yuán sàn bù.' },
  { hanzi: '我每天早上学习中文，觉得很有意思，也认识了很多新的朋友。', pinyin: 'wǒ měi tiān zǎo shang xué xí zhōng wén, jué de hěn yǒu yì si.' },
  { hanzi: '公园里的花都开了，颜色非常漂亮，很多小鸟在树上唱歌。', pinyin: 'gōng yuán lǐ de huā dōu kāi le, yán sè fēi cháng piào liang.' },
  { hanzi: '我们坐在大树下面，一边喝茶一边聊天，一边看着远处的风景。', pinyin: 'wǒ men zuò zài dà shù xià miàn, yì biān hē chá yì biān liáo tiān.' },
  { hanzi: '小鸟在树上唱歌，声音非常好听。', pinyin: 'xiǎo niǎo zài shù shàng chàng gē, shēng yīn fēi cháng hǎo tīng.' },
  { hanzi: '中午的时候，我们吃了自己准备的午饭。', pinyin: 'zhōng wǔ de shí hou, wǒ men chī le zì jǐ zhǔn bèi de wǔ fàn.' },
  { hanzi: '下午我们慢慢走回家，路上买了一些水果。', pinyin: 'xià wǔ wǒ men màn man zǒu huí jiā, lù shàng mǎi le yì xiē shuǐ guǒ.' },
  { hanzi: '回到家以后，我认真地写完了今天的作业。', pinyin: 'huí dào jiā yǐ hòu, wǒ rèn zhēn de xiě wán le jīn tiān de zuò yè.' },
  { hanzi: '晚上我和家人一起看电视，也讨论明天的计划。', pinyin: 'wǎn shang wǒ hé jiā rén yì qǐ kàn diàn shì, yě tǎo lùn míng tiān de jì huà.' },
  { hanzi: '这一天虽然有点累，但是我们过得非常开心。', pinyin: 'zhè yì tiān suī rán yǒu diǎn lèi, dàn shì wǒ men guò de fēi cháng kāi xīn.' },
  { hanzi: '我希望下个周末还能和朋友一起去郊外。', pinyin: 'wǒ xī wàng xià gè zhōu mò hái néng hé péng you yì qǐ qù jiāo wài.' },
  { hanzi: '只要我们不放弃，就一定能看到很大的进步。', pinyin: 'zhǐ yào wǒ men bù fàng qì, jiù yí dìng néng kàn dào hěn dà de jìn bù.' },
  { hanzi: '每天练习一点，进步就会越来越大。', pinyin: 'měi tiān liàn xí yì diǎn, jìn bù jiù huì yuè lái yuè dà.' }
];

const PASSAGE_COUNTS = { small: 5, average: 8, big: 12 };
const PASSAGE_TITLES = { small: '去公园玩', average: '公园的一天', big: '快乐的一天' };

function passageFixture(size) {
  const n = PASSAGE_COUNTS[size];
  const slice = PASSAGE_SENTENCES.slice(0, n);
  return {
    title: PASSAGE_TITLES[size],
    hanzi: slice.map((s) => s.hanzi).join(''),
    pinyin_lines: slice.map((s) => s.pinyin),
    en: 'The weather was great and I spent a happy day in the park with my family.'
  };
}

const PASSAGE_ITEM = passageFixture('small');
const PASSAGE_AVERAGE_ITEM = passageFixture('average');
const PASSAGE_BIG_ITEM = passageFixture('big');

const SIGNED_IN_SESSION = {
  access_token: 'eyJhbGciOiJIUzI1NiJ9.phase4.test-signature',
  user: { id: 'user-phase4', email: 'phase4@example.com' }
};

const SAVED_DEFAULT = ['w1', 'w2', 'w5', 'w9', 'w13', 'w18'];

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let browser = null;
let BASE = '';
const APP_URL = () => BASE + '/' + APP_REL;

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

async function gotoView(page, view) {
  await page.locator('.nav-tab[data-nav-target="' + view + '"]').click();
  await page.waitForFunction((v) => {
    const el = document.getElementById('view-' + v);
    return el && !el.classList.contains('hidden');
  }, view, { timeout: 10000 });
}

async function openSavedTab(page, mode) {
  await gotoView(page, 'saved');
  await page.locator('.study-tab[data-study-mode="' + mode + '"]').click();
  await page.waitForFunction((m) => {
    const el = document.getElementById('study-panel-' + m);
    return el && !el.classList.contains('hidden');
  }, mode, { timeout: 10000 });
}

const openReading = (page) => gotoView(page, 'reading');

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

const examplesUi = (page) => page.evaluate(() => ({
  status: document.getElementById('examples-status').textContent,
  btn: document.getElementById('examples-generate-btn').textContent,
  disabled: document.getElementById('examples-generate-btn').disabled,
  cards: document.querySelectorAll('#examples-results article').length,
  firstHanzi: (document.querySelector('#examples-results article .hanzi-font') || {}).textContent || '',
  sourceHanzi: document.getElementById('examples-source-hanzi').textContent,
  sourceHidden: document.getElementById('examples-source').classList.contains('hidden'),
  wordOptions: Array.from(document.getElementById('examples-word-select').options).map((o) => o.value),
  countOptions: Array.from(document.getElementById('examples-count-select').options).map((o) => o.value),
  wordValue: document.getElementById('examples-word-select').value,
  countValue: document.getElementById('examples-count-select').value
}));

// Real-click safety: scroll the control into view, then assert that the element
// is actually the topmost hit target at its own centre. This is what a plain
// Playwright click needs; a transparent/overflowing sibling that covers the
// control makes this fail instead of timing out later.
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
  // A. AI EXAMPLES tab: order, no request on entry/selection, selectors,
  //    RANDOM -> concrete word, batches of 3/4/5, source display.
  // =========================================================================
  {
    const mode = { batch: 'valid' };
    const h = await makeHarness('A', {
      aiHandler: (body) => {
        if (!body) return { status: 400, body: { ok: false, error: 'bad_request' } };
        if (body.task !== 'sentence') return { status: 200, body: { ok: false, error: 'generation_failed' } };
        if (mode.batch === 'cap') return { status: 429, body: { ok: false, error: 'cap_reached' } };
        if (mode.batch === 'fail') return { status: 502, body: { ok: false, error: 'generation_failed' } };
        const n = body.count || 3;
        // Batches are anchored on the word the request named, so a RANDOM pick
        // yields a batch that the client mirror will actually accept.
        const set = sentenceBatch(body.hanzi, n);
        if (mode.batch === 'legacy') {
          return { status: 200, body: { ok: true, cached: false, item: set[0] } };
        }
        if (mode.batch === 'mismatch') {
          return { status: 200, body: { ok: true, cached: false, items: set.slice(0, 2) } };
        }
        if (mode.batch === 'duplicate') {
          return { status: 200, body: { ok: true, cached: false, items: [set[0], set[0], set[0]] } };
        }
        if (mode.batch === 'partial') {
          const bad = Object.assign({}, set[1], { hanzi: '我喜欢study中文。' });
          return { status: 200, body: { ok: true, cached: false, items: [set[0], bad, set[2]] } };
        }
        return { status: 200, body: { ok: true, cached: false, items: set } };
      }
    });
    const { page } = h;

    // A1/A2: no automatic generation on boot.
    check('A1 no AI request is made during boot', h.aiLog.length === 0,
      `requests=${h.aiLog.length}`);
    const st0 = await aiState(page);
    check('A2 debug handle reports idle examples/cloze/passage before any click',
      st0.examples.status === 'idle' && st0.cloze.status === 'idle' &&
      st0.passage.status === 'idle' && st0.passage.generatedCount === 0,
      JSON.stringify(st0.examples));

    // A3: no provider secret ever ships in the HTML.
    const html = await (await fetch(APP_URL())).text();
    check('A3 shipped HTML contains no provider key/model host or AI_PROVIDER_KEY',
      !/AI_PROVIDER_KEY/.test(html) &&
      !/sub-zl\.ap-sub\.top/.test(html) &&
      !/SUPABASE_SERVICE_ROLE/.test(html) &&
      !/\bsk-[A-Za-z0-9]{20,}\b/.test(html),
      'scanned ' + html.length + ' bytes');

    // A4/A5: the fifth tab sits immediately after AUDIO QUIZ, and the inline
    // flashcard AI panel is gone.
    await gotoView(page, 'saved');
    const tabOrder = await page.evaluate(() => Array.from(document.querySelectorAll('.study-tab')).map((t) => ({
      mode: t.getAttribute('data-study-mode'),
      label: (t.textContent || '').replace(/\s+/g, ' ').trim()
    })));
    const modes = tabOrder.map((t) => t.mode);
    const audioIdx = modes.indexOf('audio');
    check('A4 AI EXAMPLES is the fifth study tab, immediately after AUDIO QUIZ',
      modes.length === 5 &&
      modes.join(',') === 'bank,flashcards,cloze,audio,examples' &&
      audioIdx === 3 && modes[audioIdx + 1] === 'examples',
      JSON.stringify(modes));
    check('A5 fifth tab is labelled AI EXAMPLES',
      /AI EXAMPLES/.test(tabOrder[4] ? tabOrder[4].label : ''),
      JSON.stringify(tabOrder[4]));
    const inline = await page.evaluate(() => {
      const fc = document.getElementById('study-panel-flashcards');
      return {
        fcButton: !!document.getElementById('fc-ai-btn'),
        fcPanel: !!document.getElementById('fc-ai-status'),
        title: fc ? (fc.textContent || '').indexOf('AI EXAMPLE SENTENCE') !== -1 : true
      };
    });
    check('A6 inline flashcard AI panel removed; flashcard controls intact',
      inline.fcButton === false && inline.fcPanel === false && inline.title === false &&
      await page.evaluate(() => !!document.getElementById('fc-btn-flip') &&
        !!document.getElementById('fc-btn-master') && !!document.getElementById('fc-btn-again')),
      JSON.stringify(inline));

    await page.locator('.study-tab[data-study-mode="flashcards"]').click();
    await wait(120);
    check('A7 entering the flashcard panel makes no AI request', h.aiLog.length === 0,
      `requests=${h.aiLog.length}`);

    // A8/A9: entering AI EXAMPLES issues no request, and the selectors list the
    // actual saved words plus a default RANDOM.
    await openSavedTab(page, 'examples');
    const entry = await examplesUi(page);
    check('A8 entering the AI EXAMPLES tab makes no AI request', h.aiLog.length === 0,
      `requests=${h.aiLog.length}`);
    check('A9 word selector lists RANDOM (default) + exactly the saved deck',
      entry.wordOptions[0] === '__random__' &&
      entry.wordOptions.length === SAVED_DEFAULT.length + 1 &&
      SAVED_DEFAULT.every((id) => entry.wordOptions.indexOf(id) !== -1) &&
      entry.wordValue === '__random__',
      JSON.stringify(entry.wordOptions));
    check('A10 sentence-count selector offers 3/4/5 with 3 selected by default',
      entry.countOptions.join(',') === '3,4,5' && entry.countValue === '3',
      JSON.stringify({ countOptions: entry.countOptions, countValue: entry.countValue }));

    // A11: a selector change alone never requests.
    await page.locator('#examples-word-select').selectOption('w1');
    await page.locator('#examples-count-select').selectOption('5');
    await wait(250);
    check('A11 changing word/count selects issues no AI request', h.aiLog.length === 0,
      `requests=${h.aiLog.length}`);

    // A12/A13: explicit Generate on a chosen word sends that word + count.
    await page.locator('#examples-count-select').selectOption('3');
    await clickGenerate(page, '#examples-generate-btn', 'examples', 'ready');
    const req1 = h.aiLog[0];
    check('A12 generate sends the chosen word, HSK level and requested count only',
      !!req1 && req1.method === 'POST' && req1.body.task === 'sentence' &&
      req1.body.word_id === 'w1' && req1.body.hanzi === '学习' &&
      req1.body.pinyin === 'xué xí' && req1.body.hsk_level === 1 &&
      req1.body.count === 3 &&
      Object.keys(req1.body).sort().join(',') === 'count,hanzi,hsk_level,meaning,pinyin,task,word_id',
      JSON.stringify(req1 && req1.body));

    const b3 = await examplesUi(page);
    const b3first = sentenceBatch('学习', 3)[0].hanzi;
    check('A13 a 3-sentence batch renders three validated sentences',
      b3.cards === 3 && b3.firstHanzi === b3first &&
      /AI EXAMPLES \/\/ HSK-01 \/\/ 3 OF 3/.test(b3.status),
      JSON.stringify({ cards: b3.cards, firstHanzi: b3.firstHanzi, status: b3.status }));
    check('A14 selected word is displayed with hanzi/pinyin/meaning above the results',
      b3.sourceHanzi === '学习' && b3.sourceHidden === false &&
      (await panelText(page, 'examples-source-pinyin')) === 'xué xí' &&
      /To study/.test(await panelText(page, 'examples-source-meaning')),
      JSON.stringify({ sourceHanzi: b3.sourceHanzi }));

    // A15: a 5-sentence request sends count 5 and renders five items.
    await page.locator('#examples-count-select').selectOption('5');
    await clickGenerate(page, '#examples-generate-btn', 'examples', 'ready');
    const req5 = h.aiLog[h.aiLog.length - 1];
    const b5 = await examplesUi(page);
    check('A15 a 5-sentence batch sends count 5 and renders five sentences',
      req5.body.count === 5 && b5.cards === 5 &&
      /5 OF 5/.test(b5.status) &&
      /SENTENCE 5 \/ 5/.test(await panelText(page, 'examples-results')),
      JSON.stringify({ count: req5.body.count, cards: b5.cards, status: b5.status }));

    // A16: RANDOM resolves to one concrete saved word at click time, and the
    // displayed source word is exactly the one the request used.
    await page.locator('#examples-count-select').selectOption('3');
    await page.locator('#examples-word-select').selectOption('__random__');
    const before = h.aiLog.length;
    await clickGenerate(page, '#examples-generate-btn', 'examples', 'ready');
    const randReq = h.aiLog[before];
    const randUi = await examplesUi(page);
    check('A16 RANDOM resolves to a concrete saved word and displays it',
      !!randReq && SAVED_DEFAULT.indexOf(randReq.body.word_id) !== -1 &&
      randUi.sourceHanzi.length > 0 && randUi.sourceHanzi === randReq.body.hanzi &&
      randUi.cards === 3,
      JSON.stringify({ wordId: randReq && randReq.body.word_id, source: randUi.sourceHanzi }));

    // A17: a batch is bound to a word that is still saved. Removing that exact
    // word from the deck (here via the WORD BANK panel) must not leave its
    // sentences on screen.
    await page.locator('#examples-word-select').selectOption('w1');
    await clickGenerate(page, '#examples-generate-btn', 'examples', 'ready');
    const beforeRemoval = h.aiLog.length;
    await page.locator('.study-tab[data-study-mode="bank"]').click();
    await page.locator('#saved-bank-grid [data-save="w1"]').first().click();
    await wait(120);
    await openSavedTab(page, 'examples');
    const afterRemoval = await examplesUi(page);
    const afterRemovalState = (await aiState(page)).examples;
    check('A17 removing the source word from the deck drops its batch',
      afterRemoval.cards === 0 && afterRemovalState.status === 'idle' &&
      afterRemovalState.wordId === null && afterRemoval.sourceHidden === true &&
      afterRemoval.wordOptions.indexOf('w1') === -1 &&
      h.aiLog.length === beforeRemoval,
      JSON.stringify({ cards: afterRemoval.cards, status: afterRemovalState.status, options: afterRemoval.wordOptions }));

    check('A18 no page errors in the examples tab section', h.errors.length === 0,
      h.errors.join(' | '));
    await h.ctx.close();
  }

  // =========================================================================
  // B. Batch integrity: all-or-nothing rejection, count mismatch, duplicates,
  //    legacy single-item compatibility, cap/failure honesty.
  // =========================================================================
  {
    const mode = { batch: 'valid' };
    const h = await makeHarness('B', {
      aiHandler: (body) => {
        if (!body || body.task !== 'sentence') {
          return { status: 200, body: { ok: false, error: 'generation_failed' } };
        }
        const n = body.count || 3;
        const set = sentenceBatch(body.hanzi, n);
        if (mode.batch === 'partial') {
          const bad = Object.assign({}, set[1], { hanzi: '我喜欢study中文。' });
          return { status: 200, body: { ok: true, cached: false, items: [set[0], bad, set[2]] } };
        }
        if (mode.batch === 'mismatch') {
          return { status: 200, body: { ok: true, cached: false, items: set.slice(0, 2) } };
        }
        if (mode.batch === 'duplicate') {
          return { status: 200, body: { ok: true, cached: false, items: [set[0], set[0], set[0]] } };
        }
        if (mode.batch === 'legacy') {
          return { status: 200, body: { ok: true, cached: false, item: set[0] } };
        }
        if (mode.batch === 'cap') return { status: 429, body: { ok: false, error: 'cap_reached' } };
        if (mode.batch === 'fail') return { status: 502, body: { ok: false, error: 'generation_failed' } };
        return { status: 200, body: { ok: true, cached: false, items: set } };
      }
    });
    const { page } = h;
    await openSavedTab(page, 'examples');
    await page.locator('#examples-word-select').selectOption('w1');

    // B1: one unsafe item rejects the whole batch (nothing paints).
    mode.batch = 'partial';
    await clickGenerate(page, '#examples-generate-btn', 'examples', 'error');
    const partial = await examplesUi(page);
    const partialState = (await aiState(page)).examples;
    check('B1 a partially invalid batch is rejected entirely (no partial paint)',
      partial.cards === 0 && partial.status === 'AI UNAVAILABLE — NO EXAMPLES SHOWN' &&
      partialState.itemCount === 0,
      JSON.stringify({ cards: partial.cards, status: partial.status }));

    // B2: fewer items than requested is a broken batch, not a partial set.
    mode.batch = 'mismatch';
    await clickGenerate(page, '#examples-generate-btn', 'examples', 'error');
    const mismatch = await examplesUi(page);
    check('B2 a batch with fewer items than requested is rejected',
      mismatch.cards === 0 && mismatch.status === 'AI UNAVAILABLE — NO EXAMPLES SHOWN',
      JSON.stringify({ cards: mismatch.cards, status: mismatch.status }));

    // B3: duplicate sentences are rejected like the server contract.
    mode.batch = 'duplicate';
    await clickGenerate(page, '#examples-generate-btn', 'examples', 'error');
    check('B3 duplicate sentences are rejected',
      (await examplesUi(page)).cards === 0 &&
      (await examplesUi(page)).status === 'AI UNAVAILABLE — NO EXAMPLES SHOWN');

    // B4: the current single-item envelope still renders, honestly labelled.
    mode.batch = 'legacy';
    await page.locator('#examples-count-select').selectOption('3');
    await clickGenerate(page, '#examples-generate-btn', 'examples', 'ready');
    const legacy = await examplesUi(page);
    const legacyState = (await aiState(page)).examples;
    check('B4 legacy single-item response renders one sentence and says so',
      legacy.cards === 1 && /1 OF 3/.test(legacy.status) &&
      /SERVER RETURNED FEWER/.test(legacy.status) &&
      legacyState.itemCount === 1 && legacyState.requested === 3,
      JSON.stringify({ cards: legacy.cards, status: legacy.status }));

    // B5: cap_reached is a separate, honest limit state.
    mode.batch = 'cap';
    await clickGenerate(page, '#examples-generate-btn', 'examples', 'cap');
    const capUi = await examplesUi(page);
    check('B5 cap_reached shows the limit copy, re-enables GENERATE and paints nothing',
      capUi.status === 'AI DAILY LIMIT REACHED — TRY AGAIN LATER' &&
      capUi.btn === 'GENERATE' && capUi.disabled === false && capUi.cards === 0,
      JSON.stringify({ status: capUi.status, btn: capUi.btn, cards: capUi.cards }));

    // B6: a hard failure is reported, never faked.
    mode.batch = 'fail';
    await clickGenerate(page, '#examples-generate-btn', 'examples', 'error');
    const failUi = await examplesUi(page);
    check('B6 generation_failed shows AI UNAVAILABLE — NO EXAMPLES SHOWN',
      failUi.status === 'AI UNAVAILABLE — NO EXAMPLES SHOWN' && failUi.cards === 0,
      JSON.stringify(failUi.status));

    // B7: the 4-sentence option is a real, distinct request.
    mode.batch = 'valid';
    await page.locator('#examples-count-select').selectOption('4');
    await clickGenerate(page, '#examples-generate-btn', 'examples', 'ready');
    const req4 = h.aiLog[h.aiLog.length - 1];
    const b4 = await examplesUi(page);
    check('B7 the 4-sentence option sends count 4 and renders four sentences',
      req4.body.count === 4 && b4.cards === 4 && /4 OF 4/.test(b4.status),
      JSON.stringify({ count: req4.body.count, cards: b4.cards }));

    check('B8 no page errors in the batch section', h.errors.length === 0, h.errors.join(' | '));
    await h.ctx.close();
  }

  // =========================================================================
  // B2. Cloze: unchanged single-item contract. No `count` is ever sent, the
  //     target must appear exactly once, and a rejected item never replaces
  //     the saved cloze sentence.
  // =========================================================================
  {
    const mode = { cloze: 'valid' };
    const h = await makeHarness('B2', {
      aiHandler: (body) => {
        if (!body || body.task !== 'cloze') {
          return { status: 200, body: { ok: false, error: 'generation_failed' } };
        }
        if (mode.cloze === 'repeat') {
          return { status: 200, body: { ok: true, cached: false, item: REPEATED_TARGET_ITEM } };
        }
        if (mode.cloze === 'cap') return { status: 429, body: { ok: false, error: 'cap_reached' } };
        return { status: 200, body: { ok: true, cached: false, item: CLOZE_ITEM } };
      }
    });
    const { page } = h;
    await openSavedTab(page, 'cloze');
    check('B2-1 entering the cloze panel makes no AI request', h.aiLog.length === 0,
      `requests=${h.aiLog.length}`);

    await clickGenerate(page, '#cloze-ai-btn', 'cloze', 'ready');
    const clozeReq = h.aiLog[0];
    check('B2-2 cloze request stays single-item (no count) and names the saved word',
      !!clozeReq && clozeReq.body.task === 'cloze' &&
      clozeReq.body.word_id === 'w1' && clozeReq.body.hanzi === '学习' &&
      Object.keys(clozeReq.body).sort().join(',') === 'hanzi,hsk_level,meaning,pinyin,task,word_id',
      JSON.stringify(clozeReq && clozeReq.body));

    const masked = await panelText(page, 'cloze-sentence');
    check('B2-3 a validated AI cloze masks exactly one occurrence in the prompt',
      masked === '我每天早上[ ___ ]中文。' &&
      (await panelText(page, 'cloze-ai-status')) === 'AI CLOZE // HSK-01',
      JSON.stringify(masked));

    // A repeat of the target is rejected and the saved prompt stays visible.
    mode.cloze = 'repeat';
    await clickGenerate(page, '#cloze-ai-btn', 'cloze', 'error');
    const afterRepeat = await page.evaluate(() => ({
      prompt: document.getElementById('cloze-sentence').textContent,
      status: document.getElementById('cloze-ai-status').textContent
    }));
    check('B2-4 a cloze repeating the target is rejected and the saved prompt survives',
      afterRepeat.status === 'AI UNAVAILABLE — USING SAVED CONTENT' &&
      afterRepeat.prompt === '我每天 [ ___ ] 中文。',
      JSON.stringify(afterRepeat));

    mode.cloze = 'cap';
    await clickGenerate(page, '#cloze-ai-btn', 'cloze', 'cap');
    check('B2-5 cap_reached keeps the shared limit copy for cloze',
      (await panelText(page, 'cloze-ai-status')) === 'AI DAILY LIMIT REACHED — USING SAVED CONTENT');

    check('B2-6 no page errors in the cloze section', h.errors.length === 0, h.errors.join(' | '));
    await h.ctx.close();
  }

  // =========================================================================
  // C. Reading: size selector, saved-word context, used_word_ids display,
  //    generated-passage deletion, static-story preservation.
  // =========================================================================
  {
    const h = await makeHarness('C', {
      aiHandler: (body) => {
        if (!body || body.task !== 'passage') {
          return { status: 200, body: { ok: false, error: 'generation_failed' } };
        }
        const size = body.size || 'small';
        const item = Object.assign({}, passageFixture(size), { used_word_ids: ['w2', 'w1'] });
        return { status: 200, body: { ok: true, cached: false, item } };
      }
    });
    const { page } = h;

    await openReading(page);
    check('C1 entering the reader makes no AI request', h.aiLog.length === 0,
      `requests=${h.aiLog.length}`);
    const sizeSel = await page.evaluate(() => {
      const sel = document.getElementById('reader-size-select');
      return {
        values: Array.from(sel.options).map((o) => o.value),
        labels: Array.from(sel.options).map((o) => (o.textContent || '').trim()),
        value: sel.value
      };
    });
    check('C2 size selector offers small/average/big with SMALL selected by default',
      sizeSel.values.join(',') === 'small,average,big' && sizeSel.value === 'small' &&
      sizeSel.labels.join(',') === 'SMALL,AVERAGE,BIG',
      JSON.stringify(sizeSel));

    // C3: changing the size never requests.
    await page.locator('#reader-size-select').selectOption('average');
    await wait(250);
    check('C3 changing the size selector issues no AI request', h.aiLog.length === 0,
      `requests=${h.aiLog.length}`);

    // C4: explicit click sends the size and the saved-word context.
    await clickGenerate(page, '#reader-ai-btn', 'passage', 'ready');
    const req = h.aiLog[0];
    const words = (req && req.body.words) || [];
    check('C4 passage request carries size + bounded saved-word context',
      !!req && req.body.task === 'passage' && req.body.size === 'average' &&
      req.body.hsk_level === 1 && req.body.topic === '北京的早晨' &&
      Object.keys(req.body).sort().join(',') === 'hsk_level,size,task,topic,words' &&
      Array.isArray(words) && words.length === SAVED_DEFAULT.length &&
      words.every((w) => typeof w.word_id === 'string' && typeof w.hanzi === 'string' &&
        typeof w.pinyin === 'string' && typeof w.meaning === 'string' &&
        Object.keys(w).sort().join(',') === 'hanzi,meaning,pinyin,word_id') &&
      words[0].word_id === 'w1' && words[0].hanzi === '学习',
      JSON.stringify(req && req.body));

    // C5: the generated average passage is validated against the AVERAGE band.
    const genState = await aiState(page);
    const reader = await page.evaluate(() => ({
      title: document.getElementById('reader-title').textContent,
      list: document.getElementById('reading-story-list').textContent,
      deleteHidden: document.getElementById('reader-delete-btn').classList.contains('hidden'),
      source: document.getElementById('reader-ai-source').textContent,
      sourceHidden: document.getElementById('reader-ai-source').classList.contains('hidden'),
      status: document.getElementById('reader-ai-status').textContent
    }));
    check('C5 an average-sized passage is accepted against the average band',
      genState.passage.status === 'ready' && genState.passage.size === 'average' &&
      reader.title === PASSAGE_AVERAGE_ITEM.title && reader.list.indexOf(PASSAGE_AVERAGE_ITEM.title) !== -1,
      JSON.stringify({ passage: genState.passage, title: reader.title }));

    // C6: used_word_ids are shown as the saved words the passage actually used.
    check('C6 used_word_ids render the saved words actually used',
      reader.sourceHidden === false &&
      /SAVED WORDS USED \/\/ 2 OF 6/.test(reader.source) &&
      reader.source.indexOf('学习') !== -1 && reader.source.indexOf('朋友') !== -1,
      JSON.stringify(reader.source));

    // C7: a generated passage offers DELETE; a static story does not.
    check('C7 generated passage exposes DELETE', reader.deleteHidden === false);
    await page.locator('#reading-story-list button', { hasText: '北京的早晨' }).first().click();
    await wait(150);
    const staticUi = await page.evaluate(() => ({
      deleteHidden: document.getElementById('reader-delete-btn').classList.contains('hidden'),
      sourceHidden: document.getElementById('reader-ai-source').classList.contains('hidden')
    }));
    check('C8 static stories have no DELETE control and no AI source block',
      staticUi.deleteHidden === true && staticUi.sourceHidden === true,
      JSON.stringify(staticUi));

    // C9: a big-sized request is accepted against the big band.
    await page.locator('#reader-size-select').selectOption('big');
    await clickGenerate(page, '#reader-ai-btn', 'passage', 'ready');
    const bigReq = h.aiLog[h.aiLog.length - 1];
    const bigState = await aiState(page);
    check('C9 a big-sized passage is accepted against the big band',
      bigReq.body.size === 'big' && bigState.passage.status === 'ready' &&
      bigState.passage.generatedCount === 2,
      JSON.stringify({ size: bigReq.body.size, count: bigState.passage.generatedCount }));

    // C10: mark-read a generated story, then delete it -> entry and marker gone,
    // a remaining story is selected, and static stories survive.
    await page.locator('#btn-mark-read').click();
    await wait(150);
    const markedIds = (await aiState(page)).generatedReadIds;
    check('C10 mark-read records the generated story read marker',
      markedIds.indexOf('gen_2') !== -1, JSON.stringify(markedIds));

    await page.locator('#reader-delete-btn').click();
    await wait(200);
    const afterDelete = await page.evaluate(() => ({
      list: Array.from(document.querySelectorAll('#reading-story-list button')).map((b) => (b.textContent || '').replace(/\s+/g, ' ').trim()),
      body: document.getElementById('reader-body').textContent,
      title: document.getElementById('reader-title').textContent,
      deleteHidden: document.getElementById('reader-delete-btn').classList.contains('hidden'),
      state: window.__kiroshiAI.getState().passage,
      generatedReadIds: window.__kiroshiAI.getState().generatedReadIds.slice(),
      staticTitles: ['北京的早晨', '城市与秩序', '坚持与突破']
    }));
    check('C11 deleting a generated passage removes only that entry',
      afterDelete.list.length === 4 &&
      afterDelete.list.join('|').indexOf(PASSAGE_BIG_ITEM.title) === -1 &&
      afterDelete.staticTitles.every((t) => afterDelete.list.join('|').indexOf(t) !== -1),
      JSON.stringify(afterDelete.list));
    check('C12 delete drops the generated read marker and selects a remaining story',
      afterDelete.generatedReadIds.indexOf('gen_2') === -1 &&
      afterDelete.state.generatedCount === 1 &&
      afterDelete.state.deletedCount === 1 &&
      afterDelete.list.some((l) => l.indexOf(afterDelete.title) !== -1) &&
      afterDelete.body.trim().length > 0,
      JSON.stringify({ state: afterDelete.state, ids: afterDelete.generatedReadIds, title: afterDelete.title }));

    // C13: the surviving generated passage is still deletable; the static
    // stories were never touched by the first delete.
    check('C13 the surviving generated passage still offers DELETE',
      afterDelete.deleteHidden === false &&
      afterDelete.title === PASSAGE_AVERAGE_ITEM.title,
      JSON.stringify({ title: afterDelete.title, deleteHidden: afterDelete.deleteHidden }));

    // C14: deleting the last generated passage leaves the reader on a static
    // story with no DELETE control and no AI source block.
    await page.locator('#reader-delete-btn').click();
    await wait(200);
    const afterLastDelete = await page.evaluate(() => ({
      list: Array.from(document.querySelectorAll('#reading-story-list button')).map((b) => (b.textContent || '').replace(/\s+/g, ' ').trim()),
      title: document.getElementById('reader-title').textContent,
      body: document.getElementById('reader-body').textContent,
      deleteHidden: document.getElementById('reader-delete-btn').classList.contains('hidden'),
      sourceHidden: document.getElementById('reader-ai-source').classList.contains('hidden'),
      state: window.__kiroshiAI.getState().passage,
      staticTitles: ['北京的早晨', '城市与秩序', '坚持与突破']
    }));
    check('C14 deleting the last generated passage leaves a valid static reader',
      afterLastDelete.list.length === 3 &&
      afterLastDelete.staticTitles.every((t) => afterLastDelete.list.some((l) => l.indexOf(t) !== -1)) &&
      afterLastDelete.staticTitles.indexOf(afterLastDelete.title) !== -1 &&
      afterLastDelete.deleteHidden === true && afterLastDelete.sourceHidden === true &&
      afterLastDelete.state.generatedCount === 0 &&
      afterLastDelete.body.trim().length > 0,
      JSON.stringify({ title: afterLastDelete.title, list: afterLastDelete.list, state: afterLastDelete.state }));

    // C15: generated stories never persist.
    await reboot(page);
    await openReading(page);
    const afterReload = await page.evaluate(() => ({
      list: document.getElementById('reading-story-list').textContent,
      generatedCount: window.__kiroshiAI.getState().passage.generatedCount
    }));
    check('C15 generated passages never survive a reload',
      afterReload.generatedCount === 0 &&
      afterReload.list.indexOf(PASSAGE_AVERAGE_ITEM.title) === -1 &&
      afterReload.list.indexOf(PASSAGE_BIG_ITEM.title) === -1,
      JSON.stringify(afterReload));

    check('C16 no page errors in the reading section', h.errors.length === 0, h.errors.join(' | '));
    await h.ctx.close();
  }

  // =========================================================================
  // D. Auth: anon omits Authorization; signed-in sends only the user token.
  // =========================================================================
  {
    const batchOk = (body) => {
      const n = (body && body.count) || 3;
      return { status: 200, body: { ok: true, cached: false, items: sentenceBatch(body && body.hanzi, n) } };
    };
    const anon = await makeHarness('D-anon', { aiHandler: batchOk });
    await openSavedTab(anon.page, 'examples');
    await clickGenerate(anon.page, '#examples-generate-btn', 'examples', 'ready');
    const anonReq = anon.aiLog[0];
    const anonHeaders = (anonReq && anonReq.headers) || {};
    check('D1 anon request uses apikey and sends no Authorization header',
      !!anonReq && anonReq.method === 'POST' &&
      anonHeaders.apikey === PUB_KEY &&
      anonHeaders.authorization === undefined &&
      !JSON.stringify(anonHeaders).toLowerCase().includes('bearer ' + PUB_KEY.toLowerCase()),
      JSON.stringify(Object.keys(anonHeaders)));
    await anon.ctx.close();

    const signed = await makeHarness('D-signed', { session: SIGNED_IN_SESSION, aiHandler: batchOk });
    await openSavedTab(signed.page, 'examples');
    await clickGenerate(signed.page, '#examples-generate-btn', 'examples', 'ready');
    const signedReq = signed.aiLog[0];
    const signedHeaders = (signedReq && signedReq.headers) || {};
    check('D2 signed-in request sends only the real user access token as Bearer',
      !!signedReq && signedHeaders.apikey === PUB_KEY &&
      signedHeaders.authorization === 'Bearer ' + SIGNED_IN_SESSION.access_token &&
      signedHeaders.authorization !== 'Bearer ' + PUB_KEY,
      JSON.stringify({ apikey: signedHeaders.apikey, auth: signedHeaders.authorization }));
    await signed.ctx.close();
  }

  // =========================================================================
  // E. Stale safety: a late reply never paints after a word, count, tab, size
  //    or session change, and deletion cannot be resurrected.
  // =========================================================================
  {
    // E1/E2: delayed batch for w1 must not paint after switching to w2.
    const h = await makeHarness('E-examples', {
      aiHandler: (body) => body && body.task === 'sentence'
        ? { delayMs: 900, status: 200, body: { ok: true, cached: false, items: sentenceBatch(body.hanzi, body.count || 3) } }
        : { status: 200, body: { ok: false, error: 'generation_failed' } }
    });
    const { page } = h;
    await openSavedTab(page, 'examples');
    await page.locator('#examples-word-select').selectOption('w1');
    await page.locator('#examples-generate-btn').click();
    await wait(120);
    await page.locator('#examples-word-select').selectOption('w2');
    await wait(1400);
    const staleWord = await examplesUi(page);
    const staleWordState = (await aiState(page)).examples;
    check('E1 a delayed batch for the previous word never paints the new word',
      staleWord.cards === 0 && staleWordState.status === 'idle' &&
      staleWordState.itemCount === 0 && staleWord.sourceHanzi === '朋友',
      JSON.stringify({ cards: staleWord.cards, status: staleWordState.status, source: staleWord.sourceHanzi }));

    // E2: changing the count mid-flight abandons the reply too.
    await page.locator('#examples-word-select').selectOption('w1');
    await page.locator('#examples-count-select').selectOption('3');
    await page.locator('#examples-generate-btn').click();
    await wait(120);
    await page.locator('#examples-count-select').selectOption('5');
    await wait(1400);
    const staleCount = await examplesUi(page);
    const staleCountState = (await aiState(page)).examples;
    check('E2 a delayed batch never paints after the count selector changes',
      staleCount.cards === 0 && staleCountState.status === 'idle' &&
      staleCount.countValue === '5',
      JSON.stringify({ cards: staleCount.cards, status: staleCountState.status, count: staleCount.countValue }));

    // E3: leaving the tab mid-flight abandons the reply.
    await page.locator('#examples-generate-btn').click();
    await wait(120);
    await page.locator('.study-tab[data-study-mode="audio"]').click();
    await wait(1400);
    const staleTab = await aiState(page);
    check('E3 a delayed batch never paints after leaving the tab',
      staleTab.examples.status === 'idle' && staleTab.examples.itemCount === 0,
      JSON.stringify(staleTab.examples));
    check('E4 no page errors in the examples stale section', h.errors.length === 0, h.errors.join(' | '));
    await h.ctx.close();

    // E5: delayed passage must not paint after the size selector changes.
    const hp = await makeHarness('E-passage', {
      aiHandler: (body) => body && body.task === 'passage'
        ? { delayMs: 900, status: 200, body: { ok: true, cached: false, item: PASSAGE_ITEM } }
        : { status: 200, body: { ok: false, error: 'generation_failed' } }
    });
    await openReading(hp.page);
    await hp.page.locator('#reader-ai-btn').click();
    await wait(120);
    await hp.page.locator('#reader-size-select').selectOption('big');
    await wait(1400);
    const staleSize = await aiState(hp.page);
    const staleSizeUi = await hp.page.evaluate(() => ({
      title: document.getElementById('reader-title').textContent,
      status: document.getElementById('reader-ai-status').textContent
    }));
    check('E5 a delayed passage never paints after the size selector changes',
      staleSize.passage.status === 'idle' && staleSize.passage.generatedCount === 0 &&
      staleSizeUi.title === '北京的早晨' && staleSizeUi.status === '',
      JSON.stringify({ passage: staleSize.passage, ui: staleSizeUi }));
    await hp.ctx.close();

    // E6: deleting a generated story cannot be resurrected by an in-flight reply.
    const hd = await makeHarness('E-delete', {
      aiHandler: (body) => {
        if (!body || body.task !== 'passage') return { status: 200, body: { ok: false, error: 'generation_failed' } };
        return hd.delayNext
          ? { delayMs: 900, status: 200, body: { ok: true, cached: false, item: PASSAGE_ITEM } }
          : { status: 200, body: { ok: true, cached: false, item: PASSAGE_ITEM } };
      }
    });
    hd.delayNext = false;
    await openReading(hd.page);
    await clickGenerate(hd.page, '#reader-ai-btn', 'passage', 'ready');
    const firstCount = (await aiState(hd.page)).passage.generatedCount;
    hd.delayNext = true;
    await hd.page.locator('#reader-ai-btn').click();
    await wait(150);
    await hd.page.locator('#reader-delete-btn').click();
    await wait(1400);
    const afterStaleDelete = await hd.page.evaluate(() => ({
      state: window.__kiroshiAI.getState().passage,
      list: Array.from(document.querySelectorAll('#reading-story-list button')).map((b) => b.textContent)
    }));
    check('E6 deleting a generated story is not resurrected by a late reply',
      firstCount === 1 &&
      afterStaleDelete.state.generatedCount === 0 &&
      afterStaleDelete.state.status === 'idle' &&
      afterStaleDelete.list.length === 3,
      JSON.stringify({ firstCount, state: afterStaleDelete.state, listLength: afterStaleDelete.list.length }));
    check('E7 no page errors in the passage stale section', hd.errors.length === 0, hd.errors.join(' | '));
    await hd.ctx.close();

    // E8: an account/session swap mid-flight drops the pending batch, and the
    // tab recomputes its selectors against the NEW deck instead of showing the
    // previous account's word.
    const hs = await makeHarness('E-session', {
      aiHandler: (body) => body && body.task === 'sentence'
        ? { delayMs: 900, status: 200, body: { ok: true, cached: false, items: sentenceBatch(body.hanzi, body.count || 3) } }
        : { status: 200, body: { ok: false, error: 'generation_failed' } }
    });
    await openSavedTab(hs.page, 'examples');
    await hs.page.locator('#examples-word-select').selectOption('w1');
    await hs.page.locator('#examples-generate-btn').click();
    await wait(120);
    await hs.page.evaluate(() => window.__testAuthEmit('SIGNED_IN', {
      access_token: 'eyJhbGciOiJIUzI1NiJ9.second-account',
      user: { id: 'user-other', email: 'other@example.com' }
    }));
    await wait(1400);
    const afterSwap = await aiState(hs.page);
    // Re-enter the tab: this is where a reset selection must be visible.
    await openSavedTab(hs.page, 'examples');
    const swapUi = await examplesUi(hs.page);
    check('E8 a session swap discards the in-flight batch and the word selection',
      afterSwap.examples.status === 'idle' && afterSwap.examples.itemCount === 0 &&
      afterSwap.examples.wordId === null &&
      swapUi.cards === 0 && swapUi.wordValue === '__random__',
      JSON.stringify({ examples: afterSwap.examples, wordValue: swapUi.wordValue, cards: swapUi.cards }));
    check('E9 no page errors in the session stale case', hs.errors.length === 0, hs.errors.join(' | '));
    await hs.ctx.close();
  }

  // =========================================================================
  // F. Layout: every new AI control must be a REAL click target (no overlay,
  //    no zero-size box) at desktop and mobile widths, then work on a plain
  //    click. This is a regression guard: the flip-card faces used to overlay
  //    controls below the card when Tailwind utilities did not apply.
  // =========================================================================
  {
    const viewports = [
      { name: 'desktop 1280x720', viewport: { width: 1280, height: 720 } },
      { name: 'mobile 390x844', viewport: { width: 390, height: 844 } }
    ];
    for (const vp of viewports) {
      const h = await makeHarness('F-' + vp.viewport.width, {
        viewport: vp.viewport,
        aiHandler: (body) => {
          if (!body) return { status: 200, body: { ok: false, error: 'generation_failed' } };
          if (body.task === 'sentence') {
            return { status: 200, body: { ok: true, cached: false, items: sentenceBatch(body.hanzi, body.count || 3) } };
          }
          if (body.task === 'passage') {
            return { status: 200, body: { ok: true, cached: false, item: PASSAGE_ITEM } };
          }
          return { status: 200, body: { ok: false, error: 'generation_failed' } };
        }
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
          frontInside: f.bottom <= c.bottom + 1 && f.top >= c.top - 1,
          backInside: b.bottom <= c.bottom + 1 && b.top >= c.top - 1
        };
      });
      check('F1 [' + vp.name + '] flip card keeps a real box and both faces stay inside it',
        cardBox.card.h >= 200 && cardBox.card.w > 0 &&
        cardBox.frontInside === true && cardBox.backInside === true,
        JSON.stringify(cardBox));

      const masterHit = await clickTargetReport(page, '#fc-btn-master');
      check('F2 [' + vp.name + '] MARK MASTERED is the topmost target',
        masterHit.ok === true, JSON.stringify(masterHit));

      await openSavedTab(page, 'examples');
      const wordHit = await clickTargetReport(page, '#examples-word-select');
      check('F3 [' + vp.name + '] word selector is the topmost target', wordHit.ok === true,
        JSON.stringify(wordHit));
      const countHit = await clickTargetReport(page, '#examples-count-select');
      check('F4 [' + vp.name + '] sentence-count selector is the topmost target', countHit.ok === true,
        JSON.stringify(countHit));
      const genHit = await clickTargetReport(page, '#examples-generate-btn');
      check('F5 [' + vp.name + '] examples GENERATE is the topmost target', genHit.ok === true,
        JSON.stringify(genHit));

      await clickGenerate(page, '#examples-generate-btn', 'examples', 'ready');
      check('F6 [' + vp.name + '] a plain click generates the batch',
        (await examplesUi(page)).cards === 3);

      await openReading(page);
      const sizeHit = await clickTargetReport(page, '#reader-size-select');
      check('F7 [' + vp.name + '] passage size selector is the topmost target', sizeHit.ok === true,
        JSON.stringify(sizeHit));
      const readHit = await clickTargetReport(page, '#reader-ai-btn');
      check('F8 [' + vp.name + '] GENERATE PASSAGE is the topmost target', readHit.ok === true,
        JSON.stringify(readHit));
      await clickGenerate(page, '#reader-ai-btn', 'passage', 'ready');
      const deleteHit = await clickTargetReport(page, '#reader-delete-btn');
      check('F9 [' + vp.name + '] DELETE on a generated passage is the topmost target',
        deleteHit.ok === true, JSON.stringify(deleteHit));

      check('F10 [' + vp.name + '] no page errors in the layout section',
        h.errors.length === 0, h.errors.join(' | '));
      await h.ctx.close();
    }
  }

  check('G1 no page errors anywhere in the suite', globalErrors.length === 0, globalErrors.join(' | '));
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