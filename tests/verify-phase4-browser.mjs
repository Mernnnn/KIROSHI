// KIROSHI — Phase 4 end-user AI wiring verification (no real backend).
//
// Drives the shipped dashboard in Chromium against a locally started
// `python3 -m http.server`, with a fully mocked network edge:
//   * esm.sh supabase-js import -> a tiny client stub whose auth.getSession()
//     returns a configurable session (anonymous or signed-in) and whose RPCs
//     are ordinary cross-origin fetches the route mocks observe.
//   * /functions/v1/ai-generate -> deterministic fixtures, batches, essays,
//     grades, malformed items, cap/failure envelopes and delayed responses for
//     stale tests.
//   * tailwind CDN              -> only the `.hidden` utility is needed.
//   * youtube.com/iframe_api    -> aborted, so the VIDEOS warm-up stays offline.
//
// Everything below is executable: no generation on load or on tab entry, the
// third ESSAY WRITING tab in tab order, saved-word + sentence-count selectors,
// RANDOM resolving to a concrete saved word at click time, 3/4/5 batches with
// all-or-nothing validation (count mismatch, duplicate, partial rejection),
// legacy single-item compatibility, the essay multi-select in both directions
// with no pregrade answer leak, grading with strict mirror validation, reading
// size + saved-word context, used_word_ids display, generated-passage deletion,
// and stale safety across word/count/tab/size/selection/deletion changes.
//
// The M section at the end covers the phone chrome only (view nav + study tab
// strip at 320/390/768) so a cramped nav or a broken tab grid fails the suite.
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
// Recorded writes so queue behaviour is observable from the test process.
window.__testWrites = [];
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
    from: function (table) {
      return {
        upsert: function (row, options) {
          // Record every upsert (table + row + conflict target) so a test can
          // assert the queue actually mirrored saved_ai_work, not just that the
          // page did not throw.
          try {
            window.__testWrites.push({
              table: table,
              row: row,
              onConflict: (options && options.onConflict) || '',
              at: Date.now()
            });
          } catch (e) {}
          return Promise.resolve({ data: null, error: null });
        },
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
    // Tailwind's preflight sets border-box globally. Without it, any element
    // that combines width:100% with its own padding/border (every form control
    // here) reports a box a few px wider than its parent, which would make the
    // layout checks fail on the stub rather than on the real stylesheet.
    '*,::before,::after{box-sizing:border-box}',
    // The page's own headline-lg type token (36px/40px, see the Tailwind
    // config in the HTML). The AI EXAMPLES sentence is asserted to be
    // substantially larger than the 18px title size it used to use, which is
    // only verifiable if the stub applies a real font-size.
    '.text-headline-lg{font-size:36px;line-height:40px}',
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

// Essay fixtures. Both halves must satisfy the mirror validator exactly:
//   small   = 5 sentences, Chinese 80-200 Han, English 40-90 words.
// The Chinese reference below is 112 Han / 5 sentences; the English source is
// 58 words / 5 sentences, so en-zh and zh-en both validate against SMALL.
const ESSAY_ZH_REFERENCE = [
  '今天天气非常好，我和朋友一起去公园散步，感觉心情非常愉快。',
  '我每天早上学习中文，觉得很有意思，也认识了很多新的朋友。',
  '公园里的花都开了，颜色非常漂亮，很多小鸟在树上唱歌。',
  '我们坐在大树下面，一边喝茶一边聊天，一边看着远处的风景。',
  '小鸟在树上唱歌，声音非常好听。'
].join('');

const ESSAY_EN_SOURCE = [
  'My friend and I went to the park early in the morning.',
  'We wanted to study Chinese together in a quiet place.',
  'The flowers were open and the birds were singing in the tall trees.',
  'We drank tea and talked about our plans for the next week.',
  'It was a simple day, but we both felt very happy.'
].join(' ');

/** A valid small essay in the requested direction. */
function essayFixture(direction) {
  return direction === 'zh-en'
    ? { source_text: ESSAY_ZH_REFERENCE, reference_translation: ESSAY_EN_SOURCE }
    : { source_text: ESSAY_EN_SOURCE, reference_translation: ESSAY_ZH_REFERENCE };
}

// A valid grade. Mistakes point at fragments a learner could plausibly write.
const ESSAY_GRADE_ITEM = {
  score: 78,
  mistakes: [
    { excerpt: 'go to park', correction: 'went to the park', explanation: 'Use the past tense and the article here.' },
    { excerpt: 'we drink tea', correction: 'we drank tea', explanation: 'The narrative is in the past, so drink must be drank.' }
  ],
  feedback: 'Your meaning is clear and the vocabulary is appropriate. Watch your past-tense verbs and articles.'
};

// AI EXAMPLES lookup fixture. The sentence is SENTENCE_FRAMES[0] applied to
// 学习, which the real validator accepts (15 Han, inside the HSK 1-3 band, and
// 学习 appears exactly once). Its segmentation is deliberately mixed:
//   认真  -> curated (2 chars, proves longest-match beats the single chars)
//   学习  -> curated w1, and saved in the default deck
//   我/每/天/都/会/地/中/文/和/汉/语 -> in NO local entry, so they must stay
//           honest "translation unavailable" tokens rather than get invented
//           definitions.
const EXAMPLES_LOOKUP_WORD = '学习';
const EXAMPLES_LOOKUP_SENTENCE =
  SENTENCE_FRAMES[0].pre + EXAMPLES_LOOKUP_WORD + SENTENCE_FRAMES[0].post + '。';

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

  // The mobile-chrome section visits VIDEOS, whose render path warms the
  // official IFrame API. Keep that hermetic and offline-safe: the page handles
  // a missing API (file://-style fallback copy), it must not reach the network.
  page.route(/youtube\.com\/iframe_api/, (route) => route.abort().catch(() => {}));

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
    session: opts.session === null ? null : (opts.session || SIGNED_IN_SESSION),
    handler: opts.handler || (() => ({ status: 200, body: [] })),
    aiHandler: opts.aiHandler || (() => ({ status: 200, body: { ok: false, error: 'generation_failed' } })),
    aiLog: [],
    log: [],
    errors: []
  };
  await ctx.addInitScript(initScript, {
    stateKey: STORAGE_KEY + '_u_' + (opts.session || SIGNED_IN_SESSION).user.id,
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
}, STORAGE_KEY + '_u_user-phase4');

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

// Click a control that STARTS a request and wait for the loading phase.
// `settled` only advances when a reply is applied, so it cannot observe an
// in-flight request — poll the status instead. Used by the stale-guard tests,
// which must mutate state while a reply is deliberately still in the air.
async function clickExpectLoading(page, selector, task) {
  await page.locator(selector).click({ timeout: 10000 });
  await page.waitForFunction((t) => window.__kiroshiAI.getState()[t].status === 'loading',
    task, { timeout: 10000 });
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

// Everything the AI EXAMPLES word lookup is allowed to show for the first card.
// `anyDetailText` is the whole set of detail regions, which is how the dismissal
// checks prove a closed lookup is CLEARED and not merely hidden.
const examplesLookupUi = (page) => page.evaluate(() => {
  const first = document.querySelector('#examples-results article');
  const wrap = first ? first.querySelector('[data-examples-hanzi]') : null;
  const btns = wrap ? Array.from(wrap.querySelectorAll('button[data-examples-word]')) : [];
  const details = first ? Array.from(first.querySelectorAll('[id^="examples-detail-"]')) : [];
  const open = details.filter((d) => !d.classList.contains('hidden'));
  const lines = (el) => (el ? Array.from(el.querySelectorAll('p')).map((p) => p.textContent) : []);
  return {
    text: wrap ? wrap.textContent : '',
    fontSize: wrap ? parseFloat(window.getComputedStyle(wrap).fontSize) : 0,
    token: wrap ? wrap.getAttribute('data-design-text-token') : '',
    buttons: btns.map((b) => b.textContent),
    expanded: btns.filter((b) => b.getAttribute('aria-expanded') === 'true').map((b) => b.textContent),
    openCount: open.length,
    detailLines: lines(open[0]),
    anyDetailText: details.map((d) => d.textContent).join(''),
    allClosed: open.length === 0
  };
});

// Activate one word inside the first generated sentence, exactly as a user does.
const clickExamplesWord = (page, words) =>
  page.locator('#examples-results article').first()
    .locator('button[data-examples-word="' + words + '"]').first()
    .click({ timeout: 10000 });

// Everything the ESSAY WRITING panel is allowed to show, sampled in one pass.
// `bodyText` is the whole panel's textContent, which is how the pregrade leak
// check proves the reference translation is nowhere in the DOM (a hidden node
// still contributes text, so `referenceText` alone is not enough).
const essayUi = (page) => page.evaluate(() => {
  const panel = document.getElementById('study-panel-essay');
  const task = document.getElementById('essay-task');
  const result = document.getElementById('essay-result');
  const btn = document.getElementById('essay-generate-btn');
  const gradeBtn = document.getElementById('essay-grade-btn');
  const answer = document.getElementById('essay-answer');
  const list = document.getElementById('essay-word-list');
  const boxes = list ? Array.from(list.querySelectorAll('input[type="checkbox"]')) : [];
  const text = (id) => {
    const el = document.getElementById(id);
    return el ? el.textContent : '';
  };
  return {
    wordIds: boxes.map((b) => b.value),
    selected: boxes.filter((b) => b.checked).map((b) => b.value),
    direction: (document.getElementById('essay-direction-select') || {}).value || '',
    size: (document.getElementById('essay-size-select') || {}).value || '',
    status: text('essay-status'),
    generateDisabled: btn ? btn.disabled : true,
    generateLabel: btn ? btn.textContent : '',
    taskVisible: !!task && !task.classList.contains('hidden'),
    taskHidden: !task || task.classList.contains('hidden'),
    taskLabel: text('essay-task-label'),
    sourceText: text('essay-source-text'),
    chips: text('essay-selected-words'),
    hasAnswerBox: !!answer,
    answer: answer ? answer.value : '',
    gradeDisabled: gradeBtn ? gradeBtn.disabled : true,
    gradeStatus: text('essay-grade-status'),
    resultVisible: !!result && !result.classList.contains('hidden'),
    resultHidden: !result || result.classList.contains('hidden'),
    score: text('essay-score'),
    mistakes: text('essay-mistakes'),
    feedback: text('essay-feedback'),
    referenceText: text('essay-reference'),
    bodyText: panel ? panel.textContent : '',
    // Phase 5: the persisted-essay library inside the same tab.
    savedCount: (text('essay-saved-status') || '').trim(),
    savedRows: Array.from(document.querySelectorAll('#essay-saved-list [data-essay-saved-row]'))
      .map((r) => r.getAttribute('data-essay-saved-row')),
    savedText: text('essay-saved-list'),
    openPressed: Array.from(document.querySelectorAll('#essay-saved-list [data-essay-saved-open]'))
      .filter((b) => b.getAttribute('aria-pressed') === 'true')
      .map((b) => b.getAttribute('data-essay-saved-open'))
  };
});

// Tick one saved word in the checkbox list, exactly as a user would.
async function clickEssayWord(page, wordId) {
  await page.locator(`#essay-word-list input[type="checkbox"][data-essay-word="${wordId}"]`).check({ timeout: 10000 });
}

// Untick a saved word. `.check()` is idempotent and would not fire a change
// event on an already-checked box, so deselecting needs its own action.
async function unclickEssayWord(page, wordId) {
  await page.locator(`#essay-word-list input[type="checkbox"][data-essay-word="${wordId}"]`).uncheck({ timeout: 10000 });
}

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
    check('A2 debug handle reports idle examples/essay/passage before any click',
      st0.examples.status === 'idle' && st0.essay.status === 'idle' &&
      st0.essay.gradeStatus === 'idle' &&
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
      modes.join(',') === 'bank,flashcards,essay,audio,examples' &&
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
  // A2. AI EXAMPLES word lookup: the generated Chinese sentence is rendered
  //     substantially larger and is tappable per word, resolving against the
  //     already-loaded local dictionary with NO network call. Known words show
  //     hanzi/pinyin/meaning, unmatched characters say so honestly, and the
  //     detail is dismissed by Escape, an outside click, another word, or a
  //     selection change — never left stale.
  // =========================================================================
  {
    const h = await makeHarness('A2', {
      aiHandler: (body) => {
        if (!body) return { status: 400, body: { ok: false, error: 'bad_request' } };
        if (body.task !== 'sentence') {
          return { status: 200, body: { ok: false, error: 'generation_failed' } };
        }
        // The real client rejects any batch whose length differs from `count`,
        // so this must answer with the full set. Card 1 is the lookup fixture.
        return {
          status: 200,
          body: { ok: true, cached: false, items: sentenceBatch(EXAMPLES_LOOKUP_WORD, body.count || 3) }
        };
      }
    });
    const { page } = h;
    await openSavedTab(page, 'examples');
    await page.locator('#examples-word-select').selectOption('w1');
    await clickGenerate(page, '#examples-generate-btn', 'examples', 'ready');

    // ---- the sentence is bigger and fully preserved ----
    const big = await examplesLookupUi(page);
    check('A2-1 the AI EXAMPLES sentence renders at a substantially larger size',
      big.text === EXAMPLES_LOOKUP_SENTENCE && big.fontSize >= 30 &&
      big.token === 'headline-lg',
      JSON.stringify({ fontSize: big.fontSize, token: big.token, text: big.text }));

    // ---- it is split into real word buttons, longest match first ----
    // The trailing punctuation is rendered as text, not a button, so the button
    // text is compared against the sentence with its full stop removed.
    const lookupHanOnly = EXAMPLES_LOOKUP_SENTENCE.replace('。', '');
    check('A2-2 the sentence is segmented into tappable words, not one string',
      big.buttons.join('') === lookupHanOnly && big.buttons.length > 1 &&
      big.buttons.indexOf('学习') !== -1 &&
      // 学习 is saved AND curated, so it must survive as one token rather than
      // being split into characters that could also resolve.
      big.buttons.indexOf('认') === -1 && big.buttons.indexOf('真') === -1,
      JSON.stringify({ buttons: big.buttons }));

    const requestsBeforeWordTap = h.aiLog.length;

    // ---- a known word opens a local detail ----
    await clickExamplesWord(page, '学习');
    await wait(120);
    const known = await examplesLookupUi(page);
    check('A2-3 tapping a known word shows hanzi, pinyin and meaning locally',
      known.openCount === 1 && known.detailLines[0] === '学习' &&
      /xué xí/.test(known.anyDetailText) && /To study/.test(known.anyDetailText) &&
      known.expanded.join(',') === '学习',
      JSON.stringify({ open: known.openCount, lines: known.detailLines, all: known.anyDetailText }));
    check('A2-4 word lookup never issues a network request',
      h.aiLog.length === requestsBeforeWordTap,
      JSON.stringify({ requests: h.aiLog.length, before: requestsBeforeWordTap }));

    // ---- only one detail can be open; another word takes its place ----
    await clickExamplesWord(page, '认真');
    await wait(120);
    const moved = await examplesLookupUi(page);
    check('A2-5 tapping another word moves the single open detail to it',
      moved.openCount === 1 && moved.detailLines[0] === '认真' &&
      /rèn zhēn/.test(moved.anyDetailText) &&
      moved.expanded.join(',') === '认真',
      JSON.stringify({ open: moved.openCount, line: moved.detailLines[0], expanded: moved.expanded }));

    // ---- an unmatched character is honest ----
    await clickExamplesWord(page, '我');
    await wait(120);
    const unknown = await examplesLookupUi(page);
    check('A2-6 an unmatched character shows an explicit translation-unavailable state',
      unknown.openCount === 1 && unknown.detailLines[0] === '我' &&
      /TRANSLATION UNAVAILABLE/.test(unknown.anyDetailText) &&
      // No pinyin and no gloss may be invented for it.
      !/[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]/.test(unknown.anyDetailText) &&
      unknown.detailLines.length === 2,
      JSON.stringify({ lines: unknown.detailLines, all: unknown.anyDetailText }));

    // ---- Escape dismisses AND clears ----
    await page.keyboard.press('Escape');
    await wait(120);
    const escaped = await examplesLookupUi(page);
    check('A2-7 Escape closes the lookup and clears its text',
      escaped.allClosed === true && escaped.anyDetailText === '' &&
      escaped.expanded.length === 0 && escaped.text === EXAMPLES_LOOKUP_SENTENCE,
      JSON.stringify({ closed: escaped.allClosed, text: escaped.anyDetailText }));

    // ---- keyboard: Tab to a word, Enter opens it, Escape closes it ----
    // The words are real <button>s, so they must be reachable and operable
    // without a pointer, and `aria-expanded` must track the state.
    await page.locator('#examples-results button[data-examples-word="学习"]').first()
      .focus();
    const focusedWord = await page.evaluate(() => {
      const el = document.activeElement;
      return { tag: el ? el.tagName : '', word: el ? el.getAttribute('data-examples-word') : null };
    });
    await page.keyboard.press('Enter');
    await wait(120);
    const viaKeyboard = await examplesLookupUi(page);
    check('A2-7a a sentence word is keyboard focusable and Enter opens it',
      focusedWord.tag === 'BUTTON' && focusedWord.word === '学习' &&
      viaKeyboard.openCount === 1 && /xué xí/.test(viaKeyboard.anyDetailText) &&
      viaKeyboard.expanded.join(',') === '学习',
      JSON.stringify({ focused: focusedWord, open: viaKeyboard.openCount }));
    await page.keyboard.press('Escape');
    await wait(120);
    const kbClosed = await examplesLookupUi(page);
    check('A2-7b Escape also works from the keyboard-opened state',
      kbClosed.allClosed === true && kbClosed.anyDetailText === '' &&
      kbClosed.expanded.length === 0,
      JSON.stringify({ closed: kbClosed.allClosed }));

    // ---- an outside click dismisses AND clears ----
    await clickExamplesWord(page, '学习');
    await wait(120);
    check('A2-8a the lookup re-opens before the outside-click check',
      (await examplesLookupUi(page)).openCount === 1);
    await page.locator('#examples-status').click();
    await wait(120);
    const outside = await examplesLookupUi(page);
    check('A2-8 an outside click closes the lookup and clears its text',
      outside.allClosed === true && outside.anyDetailText === '' &&
      outside.expanded.length === 0,
      JSON.stringify({ closed: outside.allClosed, text: outside.anyDetailText }));

    // ---- a second tap on the same word toggles it shut ----
    await clickExamplesWord(page, '学习');
    await wait(100);
    await clickExamplesWord(page, '学习');
    await wait(120);
    const toggled = await examplesLookupUi(page);
    check('A2-9 tapping the same word twice closes its own detail',
      toggled.allClosed === true && toggled.anyDetailText === '',
      JSON.stringify({ closed: toggled.allClosed }));

    // ---- changing the source word dismisses a stale lookup ----
    await clickExamplesWord(page, '学习');
    await wait(120);
    check('A2-10a the lookup is open before the selection change',
      (await examplesLookupUi(page)).openCount === 1);
    await page.locator('#examples-word-select').selectOption('w2');
    await wait(150);
    const afterSelect = await page.evaluate(() => ({
      cards: document.querySelectorAll('#examples-results article').length,
      details: Array.from(document.querySelectorAll('[id^="examples-detail-"]'))
        .map((d) => d.textContent).join('')
    }));
    check('A2-10 changing the source word drops the batch and the open lookup',
      afterSelect.cards === 0 && afterSelect.details === '',
      JSON.stringify(afterSelect));

    check('A2-11 no page errors in the word-lookup section', h.errors.length === 0,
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
  // B2. ESSAY WRITING: third tab in the same position, multi-select of at
  //     least 2 saved words, both directions, explicit generate, no pregrade
  //     answer leak, grading with strict mirror validation, malformed output,
  //     cap/failure honesty, and session-only state.
  // =========================================================================
  {
    const mode = { gen: 'valid', grade: 'valid' };
    const h = await makeHarness('B2', {
      aiHandler: (body) => {
        if (!body) return { status: 400, body: { ok: false, error: 'bad_request' } };
        if (body.task === 'essay_generate') {
          if (mode.gen === 'cap') return { status: 429, body: { ok: false, error: 'cap_reached' } };
          if (mode.gen === 'fail') return { status: 502, body: { ok: false, error: 'generation_failed' } };
          const item = essayFixture(body.direction === 'zh-en' ? 'zh-en' : 'en-zh');
          if (mode.gen === 'markup') {
            return { status: 200, body: { ok: true, item: Object.assign({}, item, { source_text: '<b>' + item.source_text + '</b>' }) } };
          }
          if (mode.gen === 'wrong_language') {
            // en-zh must have an ENGLISH source; a Chinese source is invalid.
            return { status: 200, body: { ok: true, item: essayFixture('zh-en') } };
          }
          if (mode.gen === 'missing_reference') {
            return { status: 200, body: { ok: true, item: { source_text: item.source_text } } };
          }
          return { status: 200, body: { ok: true, cached: false, item: item, used_word_ids: ['w1', 'w2'] } };
        }
        if (body.task === 'essay_grade') {
          if (mode.grade === 'cap') return { status: 429, body: { ok: false, error: 'cap_reached' } };
          if (mode.grade === 'fail') return { status: 502, body: { ok: false, error: 'generation_failed' } };
          if (mode.grade === 'bad_score') {
            return { status: 200, body: { ok: true, item: Object.assign({}, ESSAY_GRADE_ITEM, { score: 140 }) } };
          }
          if (mode.grade === 'float_score') {
            return { status: 200, body: { ok: true, item: Object.assign({}, ESSAY_GRADE_ITEM, { score: 78.5 }) } };
          }
          if (mode.grade === 'too_many') {
            const mistakes = [];
            for (let i = 0; i < 21; i++) {
              mistakes.push({ excerpt: 'e' + i, correction: 'c' + i, explanation: 'x' + i });
            }
            return { status: 200, body: { ok: true, item: Object.assign({}, ESSAY_GRADE_ITEM, { mistakes: mistakes }) } };
          }
          if (mode.grade === 'html') {
            const mistakes = [Object.assign({}, ESSAY_GRADE_ITEM.mistakes[0], { explanation: '<img src=x onerror=alert(1)>' })];
            return { status: 200, body: { ok: true, item: Object.assign({}, ESSAY_GRADE_ITEM, { mistakes: mistakes }) } };
          }
          if (mode.grade === 'long_field') {
            const mistakes = [Object.assign({}, ESSAY_GRADE_ITEM.mistakes[0], { explanation: 'x'.repeat(400) })];
            return { status: 200, body: { ok: true, item: Object.assign({}, ESSAY_GRADE_ITEM, { mistakes: mistakes }) } };
          }
          if (mode.grade === 'no_feedback') {
            return { status: 200, body: { ok: true, item: { score: 90, mistakes: [] } } };
          }
          return { status: 200, body: { ok: true, item: ESSAY_GRADE_ITEM } };
        }
        return { status: 200, body: { ok: false, error: 'generation_failed' } };
      }
    });
    const { page } = h;

    // B2-1/B2-2: tab position + label.
    await gotoView(page, 'saved');
    const essayTabOrder = await page.evaluate(() => Array.from(document.querySelectorAll('.study-tab')).map((t) => ({
      mode: t.getAttribute('data-study-mode'),
      label: (t.textContent || '').replace(/\s+/g, ' ').trim()
    })));
    check('B2-1 ESSAY WRITING replaces cloze in the third tab position',
      essayTabOrder.map((t) => t.mode).join(',') === 'bank,flashcards,essay,audio,examples',
      JSON.stringify(essayTabOrder.map((t) => t.mode)));
    check('B2-2 third tab is labelled ESSAY WRITING and no cloze UI remains',
      /ESSAY WRITING/.test(essayTabOrder[2].label) &&
      !/CLOZE/.test(essayTabOrder.map((t) => t.label).join('|')) &&
      await page.evaluate(() => !document.getElementById('study-panel-cloze') &&
        !document.getElementById('cloze-ai-btn') && !document.getElementById('cloze-form')),
      JSON.stringify(essayTabOrder[2]));

    // B2-3: entering the tab makes no AI request.
    await openSavedTab(page, 'essay');
    check('B2-3 entering the ESSAY WRITING tab makes no AI request', h.aiLog.length === 0,
      `requests=${h.aiLog.length}`);

    // B2-4: word list is the saved deck, GENERATE starts disabled, empty deck
    // state contract is present.
    const essayInit = await essayUi(page);
    check('B2-4 the checkbox list lists exactly the saved deck with none selected',
      essayInit.wordIds.join(',') === SAVED_DEFAULT.join(',') &&
      essayInit.selected.length === 0 &&
      essayInit.generateDisabled === true &&
      essayInit.direction === 'en-zh' && essayInit.size === 'small',
      JSON.stringify({ words: essayInit.wordIds, dir: essayInit.direction, size: essayInit.size }));

    // B2-5: selecting ONE word still cannot generate.
    await clickEssayWord(page, 'w1');
    await wait(80);
    const oneSel = await essayUi(page);
    check('B2-5 one selected word keeps GENERATE disabled and makes no request',
      oneSel.selected.join(',') === 'w1' && oneSel.generateDisabled === true && h.aiLog.length === 0,
      JSON.stringify({ selected: oneSel.selected, disabled: oneSel.generateDisabled }));

    // B2-6: two words unlock GENERATE, still without any request.
    await clickEssayWord(page, 'w2');
    await wait(80);
    const twoSel = await essayUi(page);
    check('B2-6 two selected words enable GENERATE with no request',
      twoSel.selected.join(',') === 'w1,w2' && twoSel.generateDisabled === false && h.aiLog.length === 0,
      JSON.stringify({ selected: twoSel.selected, disabled: twoSel.generateDisabled }));

    // B2-7: direction/size changes alone never request.
    await page.locator('#essay-direction-select').selectOption('zh-en');
    await page.locator('#essay-size-select').selectOption('average');
    await wait(250);
    check('B2-7 changing direction/size selects issues no AI request', h.aiLog.length === 0,
      `requests=${h.aiLog.length}`);
    // Back to the default direction for the en-zh flow.
    await page.locator('#essay-direction-select').selectOption('en-zh');
    await page.locator('#essay-size-select').selectOption('small');
    await wait(120);

    // B2-8: explicit Generate sends the exact wire contract.
    await clickGenerate(page, '#essay-generate-btn', 'essay', 'ready');
    const genReq = h.aiLog[0];
    const reqWords = (genReq && genReq.body.words) || [];
    check('B2-8 generate sends task/hsk/direction/size and only the selected words',
      !!genReq && genReq.method === 'POST' &&
      genReq.body.task === 'essay_generate' &&
      genReq.body.direction === 'en-zh' && genReq.body.size === 'small' &&
      genReq.body.hsk_level === 1 &&
      Object.keys(genReq.body).sort().join(',') === 'direction,hsk_level,size,task,words' &&
      reqWords.map((w) => w.word_id).join(',') === 'w1,w2' &&
      reqWords.every((w) => Object.keys(w).sort().join(',') === 'hanzi,meaning,pinyin,word_id') &&
      reqWords[0].hanzi === '学习',
      JSON.stringify(genReq && genReq.body));

    // B2-9: only source_text is on screen — the reference must not leak.
    const taskUi = await essayUi(page);
    check('B2-9 the task shows source_text only and never the reference translation',
      taskUi.taskVisible === true &&
      taskUi.sourceText === ESSAY_EN_SOURCE &&
      taskUi.referenceText === '' &&
      taskUi.resultHidden === true &&
      taskUi.bodyText.indexOf(ESSAY_ZH_REFERENCE) === -1,
      JSON.stringify({ source: taskUi.sourceText.slice(0, 40), ref: taskUi.referenceText, resultHidden: taskUi.resultHidden }));
    check('B2-10 the selected words and the answer textarea are shown with GRADE disabled',
      taskUi.chips.indexOf('学习') !== -1 && taskUi.chips.indexOf('朋友') !== -1 &&
      taskUi.hasAnswerBox === true && taskUi.gradeDisabled === true,
      JSON.stringify({ chips: taskUi.chips, gradeDisabled: taskUi.gradeDisabled }));

    // B2-11: typing alone never grades; GRADE unlocks on non-empty answer.
    await page.locator('#essay-answer').fill('   ');
    await wait(120);
    const blankAnswer = await essayUi(page);
    check('B2-11 a whitespace-only answer keeps GRADE disabled and sends nothing',
      blankAnswer.gradeDisabled === true && h.aiLog.length === 1,
      JSON.stringify({ disabled: blankAnswer.gradeDisabled, requests: h.aiLog.length }));

    await page.locator('#essay-answer').fill('My friend and I go to park early. We drink tea and talk.');
    await wait(120);
    const filledAnswer = await essayUi(page);
    check('B2-12 a non-empty answer enables GRADE without any request',
      filledAnswer.gradeDisabled === false && h.aiLog.length === 1,
      JSON.stringify({ disabled: filledAnswer.gradeDisabled, requests: h.aiLog.length }));

    // B2-13: the grade request carries everything the server needs.
    await clickGenerate(page, '#essay-grade-btn', 'essay_grade', 'ready');
    const gradeReq = h.aiLog[1];
    check('B2-13 grade sends task essay_grade with hsk/direction/size/words/source_text/answer',
      !!gradeReq && gradeReq.body.task === 'essay_grade' &&
      gradeReq.body.hsk_level === 1 && gradeReq.body.direction === 'en-zh' &&
      gradeReq.body.size === 'small' &&
      gradeReq.body.source_text === ESSAY_EN_SOURCE &&
      gradeReq.body.answer === 'My friend and I go to park early. We drink tea and talk.' &&
      (gradeReq.body.words || []).map((w) => w.word_id).join(',') === 'w1,w2' &&
      Object.keys(gradeReq.body).sort().join(',') === 'answer,direction,hsk_level,size,source_text,task,words',
      JSON.stringify(gradeReq && gradeReq.body));

    // B2-14: score, mistakes, feedback and the reference all render after grade.
    const graded = await essayUi(page);
    check('B2-14 grading renders score, specific mistakes, feedback and the reference',
      /SCORE: 78 \/ 100/.test(graded.score) &&
      graded.resultVisible === true &&
      /go to park/.test(graded.mistakes) && /went to the park/.test(graded.mistakes) &&
      /past tense/.test(graded.mistakes) &&
      /Your meaning is clear/.test(graded.feedback) &&
      graded.referenceText === ESSAY_ZH_REFERENCE,
      JSON.stringify({ score: graded.score, mistakes: graded.mistakes.slice(0, 60) }));

    // B2-14b: used_word_ids from the server are reported, intersected with what
    // was actually requested (a provider claim can never add an unsent id).
    const usedState = await aiState(page);
    check('B2-14b server used_word_ids are reported, bounded by the request',
      Array.isArray(usedState.essay.usedWordIds) &&
      usedState.essay.usedWordIds.join(',') === 'w1,w2' &&
      usedState.essay.usedWordIds.every((id) => ['w1', 'w2'].indexOf(id) !== -1) &&
      /ESSAY READY/.test((await essayUi(page)).status),
      JSON.stringify(usedState.essay.usedWordIds));

    // Graded text is inserted as text, never parsed as markup. The DOM shape is
    // the evidence: only inert layout wrappers may exist under each graded
    // node. The hostile payload itself (<img onerror>) is exercised by the
    // B2-16 'html' case, which must reject the whole grade instead.
    check('B2-15 score/mistakes/feedback/reference are text nodes, not injected HTML',
      await page.evaluate(() => {
        const allowed = ['UL', 'LI', 'SPAN', 'P', 'DIV'];
        return ['essay-score', 'essay-mistakes', 'essay-feedback', 'essay-reference'].every((id) => {
          const el = document.getElementById(id);
          if (!el) return false;
          // A sink that used innerHTML on this payload would materialise the
          // fixture's <img onerror> as an IMG element. Layout wrappers are the
          // only elements permitted, so any payload tag fails this.
          if (el.querySelector('img,script,b,i,a,iframe,svg,object,embed') !== null) return false;
          return Array.from(el.querySelectorAll('*')).every((n) => allowed.indexOf(n.tagName) !== -1);
        });
      }));

    // ---- malformed grade responses are all-or-nothing ----
    const gradeFailures = [
      ['bad_score', 'a score outside 0..100'],
      ['float_score', 'a non-integer score'],
      ['too_many', 'more than 20 mistakes'],
      ['html', 'markup in a mistake explanation'],
      ['long_field', 'an over-long mistake field'],
      ['no_feedback', 'a missing feedback string']
    ];
    let gradeFailOk = true;
    for (const [kind, label] of gradeFailures) {
      mode.grade = kind;
      const before = h.aiLog.length;
      // Sample `settled` BEFORE the click inside clickGenerate: a fast mocked
      // reply can land before an after-the-fact sample, which would hang.
      await clickGenerate(page, '#essay-grade-btn', 'essay_grade', 'error');
      const bad = await essayUi(page);
      const ok = bad.resultHidden === true && bad.score === '' && bad.referenceText === '' &&
        bad.sourceText === ESSAY_EN_SOURCE &&
        h.aiLog.length === before + 1;
      if (!ok) {
        gradeFailOk = false;
        check('B2-16 ' + label + ' is rejected', false, JSON.stringify({ score: bad.score, ref: bad.referenceText }));
      }
    }
    check('B2-16 every malformed grade is rejected whole and the task stays intact',
      gradeFailOk, 'cases=' + gradeFailures.length);

    mode.grade = 'valid';

    // ---- cap / failure on grade keep the answer and the source ----
    mode.grade = 'cap';
    await clickGenerate(page, '#essay-grade-btn', 'essay_grade', 'cap');
    const capGrade = await essayUi(page);
    check('B2-17 grade cap shows explicit limit copy, keeps source + answer, paints no result',
      /AI DAILY LIMIT REACHED/.test(capGrade.gradeStatus) &&
      capGrade.sourceText === ESSAY_EN_SOURCE &&
      capGrade.answer === 'My friend and I go to park early. We drink tea and talk.' &&
      capGrade.resultHidden === true &&
      capGrade.gradeDisabled === false,
      JSON.stringify({ status: capGrade.gradeStatus, answer: capGrade.answer.slice(0, 20) }));

    mode.grade = 'fail';
    await clickGenerate(page, '#essay-grade-btn', 'essay_grade', 'error');
    const failGrade = await essayUi(page);
    check('B2-18 grade failure is honest and preserves source, answer and selection',
      /AI UNAVAILABLE/.test(failGrade.gradeStatus) && /NOT GRADED/.test(failGrade.gradeStatus) &&
      failGrade.sourceText === ESSAY_EN_SOURCE &&
      failGrade.answer === 'My friend and I go to park early. We drink tea and talk.' &&
      failGrade.selected.join(',') === 'w1,w2' &&
      failGrade.resultHidden === true,
      JSON.stringify({ status: failGrade.gradeStatus }));

    mode.grade = 'valid';

    // ---- editing the answer after a grade drops the grade, not the task ----
    // A rendered score/mistakes/reference describe the answer that was graded.
    // Once the text changes they must go, while the task and the typed text stay
    // so the learner never loses work they just wrote.
    await clickGenerate(page, '#essay-grade-btn', 'essay_grade', 'ready');
    await page.locator('#essay-answer').fill('My friend and I go to park early. We drink tea and talk!');
    await wait(150);
    const afterEdit = await essayUi(page);
    check('B2-18b editing a graded answer drops the grade and keeps the task',
      afterEdit.resultHidden === true && afterEdit.score === '' &&
      afterEdit.referenceText === '' && afterEdit.mistakes === '' &&
      afterEdit.gradeStatus === '' &&
      afterEdit.taskVisible === true && afterEdit.sourceText === ESSAY_EN_SOURCE &&
      afterEdit.answer === 'My friend and I go to park early. We drink tea and talk!' &&
      afterEdit.gradeDisabled === false,
      JSON.stringify({ score: afterEdit.score, status: afterEdit.gradeStatus, answer: afterEdit.answer.slice(-8) }));
    // Retype the answer so GRADE is usable again for the regenerate test below.
    await page.locator('#essay-answer').fill('My friend and I go to park early. We drink tea and talk.');
    await wait(120);

    // ---- regenerate clears the previous grade and the answer ----
    await clickGenerate(page, '#essay-generate-btn', 'essay', 'ready');
    const regenerated = await essayUi(page);
    check('B2-19 regenerating drops the grade, the answer and the reference',
      regenerated.resultHidden === true && regenerated.answer === '' &&
      regenerated.referenceText === '' && regenerated.gradeDisabled === true &&
      regenerated.sourceText === ESSAY_EN_SOURCE,
      JSON.stringify({ answer: regenerated.answer, resultHidden: regenerated.resultHidden }));

    // ---- malformed generation responses ----
    const genFailures = [
      ['markup', 'markup in source_text'],
      ['wrong_language', 'a Chinese source for en-zh'],
      ['missing_reference', 'a missing reference translation']
    ];
    let genFailOk = true;
    for (const [kind, label] of genFailures) {
      mode.gen = kind;
      await clickGenerate(page, '#essay-generate-btn', 'essay', 'error');
      const badGen = await essayUi(page);
      const ok = badGen.taskVisible === false && badGen.resultHidden === true &&
        /AI UNAVAILABLE/.test(badGen.status);
      if (!ok) {
        genFailOk = false;
        check('B2-20 ' + label + ' is rejected', false, JSON.stringify({ status: badGen.status, task: badGen.taskVisible }));
      }
    }
    check('B2-20 every malformed essay is rejected whole with honest copy',
      genFailOk, 'cases=' + genFailures.length);

    mode.gen = 'cap';
    await clickGenerate(page, '#essay-generate-btn', 'essay', 'cap');
    const capGen = await essayUi(page);
    check('B2-21 generation cap shows explicit limit copy, re-enables GENERATE, paints nothing',
      /AI DAILY LIMIT REACHED/.test(capGen.status) && capGen.generateDisabled === false &&
      capGen.taskVisible === false,
      JSON.stringify({ status: capGen.status }));

    mode.gen = 'fail';
    await clickGenerate(page, '#essay-generate-btn', 'essay', 'error');
    const failGen = await essayUi(page);
    check('B2-22 generation failure is reported, never faked',
      /AI UNAVAILABLE/.test(failGen.status) && /NO ESSAY/.test(failGen.status) &&
      failGen.taskVisible === false,
      JSON.stringify({ status: failGen.status }));

    mode.gen = 'valid';

    // B2-23: re-picking the value a selector already has is not a change, so it
    // must not discard the task. A learner who re-opens the size dropdown and
    // taps the same option should not lose the essay they are translating.
    await clickGenerate(page, '#essay-generate-btn', 'essay', 'ready');
    const logAfterGenerate = h.aiLog.length;
    await page.locator('#essay-size-select').selectOption('small');
    await page.locator('#essay-direction-select').selectOption('en-zh');
    await wait(200);
    const sameValue = await essayUi(page);
    const sameValueState = await aiState(page);
    check('B2-23 re-selecting the current direction/size keeps the generated task',
      sameValue.taskVisible === true && sameValue.sourceText === ESSAY_EN_SOURCE &&
      sameValueState.essay.status === 'ready' &&
      sameValueState.essay.hasItem === true && h.aiLog.length === logAfterGenerate,
      JSON.stringify({ status: sameValueState.essay.status, task: sameValue.taskVisible, requests: h.aiLog.length }));

    // ---- the deck is the hard bound on what can be selected ----
    // Generate a task, then shrink the deck to a single word. Whatever guard
    // fires first (leaving the tab or noticing the deck), the user-visible
    // contract is the same: no task is left on screen and GENERATE is disabled,
    // because a one-word deck can never produce an essay.
    await clickGenerate(page, '#essay-generate-btn', 'essay', 'ready');
    await page.locator('.study-tab[data-study-mode="bank"]').click();
    for (const id of ['w2', 'w5', 'w9', 'w13', 'w18']) {
      await page.locator('#saved-bank-grid [data-save="' + id + '"]').first().click();
      await wait(60);
    }
    await openSavedTab(page, 'essay');
    const thinDeck = await essayUi(page);
    const thinDeckState = await aiState(page);
    check('B2-24 a one-word deck leaves no task and disables GENERATE',
      thinDeck.wordIds.join(',') === 'w1' &&
      thinDeck.generateDisabled === true && thinDeck.taskVisible === false &&
      thinDeckState.essay.status === 'idle' && thinDeckState.essay.hasItem === false &&
      /AT LEAST 2/.test(thinDeck.status),
      JSON.stringify({ words: thinDeck.wordIds, status: thinDeck.status }));

    // An empty deck shows the explicit empty state instead of a bare panel.
    await page.locator('.study-tab[data-study-mode="bank"]').click();
    await page.locator('#saved-bank-grid [data-save="w1"]').first().click();
    await wait(120);
    await openSavedTab(page, 'essay');
    const emptyDeck = await page.evaluate(() => ({
      innerHidden: document.getElementById('essay-inner').classList.contains('hidden'),
      emptyHidden: document.getElementById('essay-empty').classList.contains('hidden'),
      emptyText: document.getElementById('essay-empty').textContent,
      status: document.getElementById('essay-status').textContent,
      boxes: document.querySelectorAll('#essay-word-list input[type="checkbox"]').length
    }));
    check('B2-25 an empty deck shows the explicit empty state with no word rows',
      emptyDeck.innerHidden === true && emptyDeck.emptyHidden === false &&
      /DECK EMPTY/.test(emptyDeck.emptyText) && emptyDeck.boxes === 0,
      JSON.stringify(emptyDeck));

    check('B2-26 no page errors in the essay section', h.errors.length === 0, h.errors.join(' | '));
    await h.ctx.close();
  }

  // =========================================================================
  // B3. ESSAY WRITING: the zh-en direction, and stale guards on selection /
  //     direction / size / tab / session swaps.
  // =========================================================================
  {
    const mode = { delay: 0 };
    const h = await makeHarness('B3', {
      aiHandler: (body) => {
        if (!body) return { status: 400, body: { ok: false, error: 'bad_request' } };
        if (body.task === 'essay_generate') {
          // Answer in the direction that was REQUESTED: the client mirror
          // rejects a zh-en-shaped item for an en-zh request (and vice versa),
          // so a fixed direction here would fake a failure rather than test one.
          const item = essayFixture(body.direction === 'zh-en' ? 'zh-en' : 'en-zh');
          if (mode.delay) return { delayMs: mode.delay, status: 200, body: { ok: true, item: item } };
          return { status: 200, body: { ok: true, item: item } };
        }
        if (body.task === 'essay_grade') {
          if (mode.delay) return { delayMs: mode.delay, status: 200, body: { ok: true, item: ESSAY_GRADE_ITEM } };
          return { status: 200, body: { ok: true, item: ESSAY_GRADE_ITEM } };
        }
        return { status: 200, body: { ok: false, error: 'generation_failed' } };
      }
    });
    const { page } = h;
    await openSavedTab(page, 'essay');
    await clickEssayWord(page, 'w1');
    await clickEssayWord(page, 'w2');
    await page.locator('#essay-direction-select').selectOption('zh-en');
    await wait(120);

    // B3-1/B3-2: zh-en sends the Chinese source and shows Chinese pregrade.
    await clickGenerate(page, '#essay-generate-btn', 'essay', 'ready');
    const zhReq = h.aiLog[0];
    const zhUi = await essayUi(page);
    check('B3-1 zh-en sends direction=zh-en and the same bounded word context',
      zhReq.body.direction === 'zh-en' && zhReq.body.size === 'small' &&
      (zhReq.body.words || []).length === 2,
      JSON.stringify(zhReq.body.direction));
    check('B3-2 zh-en shows the CHINESE source only and hides the English reference',
      zhUi.taskLabel.indexOf('CHINESE') !== -1 &&
      zhUi.sourceText === ESSAY_ZH_REFERENCE &&
      zhUi.referenceText === '' &&
      zhUi.bodyText.indexOf(ESSAY_EN_SOURCE) === -1,
      JSON.stringify({ label: zhUi.taskLabel, src: zhUi.sourceText.slice(0, 20) }));

    // B3-3: grading zh-en keeps the same contract.
    await page.locator('#essay-answer').fill('My friend and I went to the park in the morning.');
    await clickGenerate(page, '#essay-grade-btn', 'essay_grade', 'ready');
    const zhGradeReq = h.aiLog[1];
    check('B3-3 zh-en grade sends the Chinese source_text and the English answer',
      zhGradeReq.body.direction === 'zh-en' &&
      zhGradeReq.body.source_text === ESSAY_ZH_REFERENCE &&
      zhGradeReq.body.answer === 'My friend and I went to the park in the morning.' &&
      (await essayUi(page)).referenceText === ESSAY_EN_SOURCE,
      JSON.stringify({ dir: zhGradeReq.body.direction }));

    // B3-4: changing the SELECTION mid-flight abandons the reply.
    mode.delay = 900;
    await clickExpectLoading(page, '#essay-generate-btn', 'essay');
    // Add a 3rd word mid-flight: the selection still holds the 2-word minimum,
    // so a cleared task proves the seq guard, not a disabled button.
    await clickEssayWord(page, 'w5');
    await wait(1400);
    const staleSelection = await aiState(page);
    const staleSelectionUi = await essayUi(page);
    check('B3-4 a delayed essay never paints after the word selection changes',
      staleSelection.essay.status === 'idle' && staleSelection.essay.hasItem === false &&
      staleSelectionUi.taskVisible === false && staleSelectionUi.resultHidden === true &&
      staleSelectionUi.selected.length === 3 && staleSelectionUi.generateDisabled === false,
      JSON.stringify({ state: staleSelection.essay.status, sel: staleSelectionUi.selected }));

    // B3-5: changing the DIRECTION mid-flight abandons the reply. The direction
    // is still zh-en from B3-1, so this selects the OTHER value: re-picking the
    // same value is not a change and must not invalidate anything.
    await unclickEssayWord(page, 'w5');
    await wait(120);
    mode.delay = 900;
    await clickExpectLoading(page, '#essay-generate-btn', 'essay');
    await page.locator('#essay-direction-select').selectOption('en-zh');
    await wait(1400);
    const staleDir = await aiState(page);
    const staleDirUi = await essayUi(page);
    check('B3-5 a delayed essay never paints after the direction changes',
      staleDir.essay.status === 'idle' && staleDir.essay.hasItem === false &&
      staleDir.essay.direction === 'en-zh' && staleDirUi.taskVisible === false &&
      staleDirUi.direction === 'en-zh',
      JSON.stringify({ state: staleDir.essay, dir: staleDirUi.direction }));

    // B3-6: changing the SIZE mid-flight abandons the reply.
    await page.locator('#essay-size-select').selectOption('small');
    await wait(120);
    mode.delay = 900;
    await clickExpectLoading(page, '#essay-generate-btn', 'essay');
    await page.locator('#essay-size-select').selectOption('big');
    await wait(1400);
    const staleSize = await aiState(page);
    const staleSizeUi = await essayUi(page);
    check('B3-6 a delayed essay never paints after the size changes',
      staleSize.essay.status === 'idle' && staleSize.essay.size === 'big' &&
      staleSize.essay.hasItem === false && staleSizeUi.taskVisible === false,
      JSON.stringify({ state: staleSize.essay.status, size: staleSize.essay.size }));

    // B3-7: leaving the tab mid-flight abandons the reply and clears the panel.
    await page.locator('#essay-size-select').selectOption('small');
    await wait(120);
    mode.delay = 900;
    await clickExpectLoading(page, '#essay-generate-btn', 'essay');
    await page.locator('.study-tab[data-study-mode="audio"]').click();
    await wait(1400);
    const staleTab = await aiState(page);
    check('B3-7 a delayed essay never paints after leaving the tab',
      staleTab.essay.status === 'idle' && staleTab.essay.hasItem === false,
      JSON.stringify(staleTab.essay));

    // B3-8: a session swap mid-flight drops the task, the selection and the
    // direction, and re-entering the tab starts clean.
    mode.delay = 900;
    await openSavedTab(page, 'essay');
    await clickEssayWord(page, 'w1');
    await clickEssayWord(page, 'w2');
    await clickExpectLoading(page, '#essay-generate-btn', 'essay');
    await page.evaluate(() => window.__testAuthEmit('SIGNED_IN', {
      access_token: 'eyJhbGciOiJIUzI1NiJ9.essay-second',
      user: { id: 'user-essay-other', email: 'essay-other@example.com' }
    }));
    await wait(1400);
    const afterSwap = await aiState(page);
    await openSavedTab(page, 'essay');
    const swapUi = await essayUi(page);
    check('B3-8 a session swap discards the in-flight essay, the selection and the direction',
      afterSwap.essay.status === 'idle' && afterSwap.essay.hasItem === false &&
      afterSwap.essay.wordIds.length === 0 &&
      swapUi.selected.length === 0 && swapUi.taskVisible === false &&
      swapUi.direction === 'en-zh' && swapUi.size === 'small',
      JSON.stringify({ state: afterSwap.essay, sel: swapUi.selected, dir: swapUi.direction }));

    // B3-9: Phase 5 replaces the session-only rule. Re-entering the tab still
    // starts with an EMPTY panel (no auto-open), but a generated essay is now
    // PERSISTED into the active scope's state and listed in the SAVED ESSAYS
    // library. (Reload restoration is asserted in section G, against a harness
    // whose session survives the reload; section B3 swapped to a second account
    // above, and this stub resets to an anonymous session on reload.)
    mode.delay = 0;
    await clickEssayWord(page, 'w1');
    await clickEssayWord(page, 'w2');
    await clickGenerate(page, '#essay-generate-btn', 'essay', 'ready');
    const persistedEssay = await page.evaluate(() => {
      const st = window.__kiroshiAI.getState();
      return {
        essays: st.savedAiWork.filter((r) => r.kind === 'essay' && !r.deleted).map((r) => r.id),
        ids: st.savedWorkIds.slice(),
        gradedFlags: st.savedAiWork.filter((r) => r.kind === 'essay').map((r) => !!r.graded)
      };
    });
    const essayLib = await essayUi(page);
    check('B3-9 a generated essay is persisted in state and listed in the library',
      persistedEssay.essays.length >= 1 &&
      persistedEssay.essays.every((id) => persistedEssay.ids.indexOf(id) !== -1) &&
      essayLib.savedRows.length === persistedEssay.essays.length &&
      persistedEssay.essays.every((id) => essayLib.savedRows.indexOf(id) !== -1),
      JSON.stringify({ essays: persistedEssay.essays, rows: essayLib.savedRows }));

    // Leaving and re-entering the tab starts clean but keeps the library.
    await page.locator('.study-tab[data-study-mode="audio"]').click();
    await wait(120);
    await openSavedTab(page, 'essay');
    const reentered = await essayUi(page);
    check('B3-9b leaving the essay tab clears the panel but keeps the saved library',
      reentered.taskVisible === false && reentered.selected.length === 0 &&
      reentered.savedRows.length === persistedEssay.essays.length,
      JSON.stringify({ task: reentered.taskVisible, rows: reentered.savedRows }));

    check('B3-10 no page errors in the zh-en/stale section', h.errors.length === 0, h.errors.join(' | '));
    await h.ctx.close();
  }

  // =========================================================================
  // B4. Per-task abort budget. The Edge Function allows 25s for short tasks and
  //     60s for passage/essay (index.ts:timeoutFor). A client budget shorter
  //     than the server's would abort responses the server was going to deliver,
  //     so the mirror is asserted against the real function, not a comment.
  // =========================================================================
  {
    const h = await makeHarness('B4', {
      aiHandler: (body) => {
        if (!body) return { status: 400, body: { ok: false, error: 'bad_request' } };
        return { status: 200, body: { ok: false, error: 'generation_failed' } };
      }
    });
    const { page } = h;
    await openSavedTab(page, 'examples');
    const budgets = await page.evaluate(() => ({
      sentence: window.__kiroshiAI.timeoutMs('sentence'),
      cloze: window.__kiroshiAI.timeoutMs('cloze'),
      passage: window.__kiroshiAI.timeoutMs('passage'),
      essayGenerate: window.__kiroshiAI.timeoutMs('essay_generate'),
      essayGrade: window.__kiroshiAI.timeoutMs('essay_grade')
    }));
    check('B4-1 short tasks keep a 25s budget',
      budgets.sentence === 25000 && budgets.cloze === 25000,
      JSON.stringify(budgets));
    check('B4-2 passage and both essay tasks get the 60s long-form budget',
      budgets.passage === 60000 && budgets.essayGenerate === 60000 &&
      budgets.essayGrade === 60000,
      JSON.stringify(budgets));
    check("B4-3 no task is ever given a budget below the server's, and none is unbounded",
      Object.keys(budgets).every((k) => budgets[k] >= 25000 && budgets[k] <= 60000),
      JSON.stringify(budgets));
    // An unknown/absent task must fall back to the SHORT budget: guessing long
    // would turn a broken call into a two-minute hang.
    const unknownBudget = await page.evaluate(() => ({
      undef: window.__kiroshiAI.timeoutMs(undefined),
      bogus: window.__kiroshiAI.timeoutMs('not_a_task')
    }));
    check('B4-4 an unknown task falls back to the short budget',
      unknownBudget.undef === 25000 && unknownBudget.bogus === 25000,
      JSON.stringify(unknownBudget));

    // The budget must be applied to the REAL fetch, not merely exported. Waiting an
    // actual 25s/60s is impractical, so this instruments the browser primitives
    // the client uses: capture the delay the client arms, fire that timer for
    // real, and prove the abort reason reaches the UI as a failure (the stale
    // guard then keeps the panel honest). This is the regression that mattered —
    // a 20s client budget aborting a valid 45s server response.
    const abortWiring = await page.evaluate(() => {
      const RealAC = window.AbortController;
      const RealSetTimeout = window.setTimeout;
      const RealFetch = window.fetch;
      const state = { delays: [], aborted: 0, pending: null, signals: [] };
      window.AbortController = function () {
        const ctl = new RealAC();
        const realAbort = ctl.abort.bind(ctl);
        ctl.abort = function () { state.aborted += 1; realAbort(); };
        return ctl;
      };
      // Capture only the long-form budget; run everything else normally.
      window.setTimeout = function (fn, ms) {
        if (ms === 25000 || ms === 60000) {
          state.delays.push(ms);
          state.pending = fn;
          return 0;
        }
        return RealSetTimeout.apply(window, arguments);
      };
      // Models a provider still generating: never resolves on its own, but
      // rejects the moment the client's abort signal fires.
      window.fetch = function (url, opts) {
        const signal = opts && opts.signal;
        state.signals.push(!!signal);
        return new Promise(function (resolve, reject) {
          if (signal) {
            signal.addEventListener('abort', function () {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }
        });
      };
      const restore = function () {
        window.setTimeout = RealSetTimeout;
        window.fetch = RealFetch;
        window.AbortController = RealAC;
      };
      // Not awaited: the in-flight request only settles once the timer fires.
      window.__kiroshiAI.generate('passage');
      return new Promise(function (resolve) {
        // Let the client reach fetch and arm its timer, then fire it for real.
        RealSetTimeout(function () {
          const armed = state.delays.slice();
          const hadSignal = state.signals.length > 0 && state.signals[0] === true;
          if (typeof state.pending === 'function') state.pending();
          RealSetTimeout(function () {
            const out = { armed: armed, aborted: state.aborted, hadSignal: hadSignal };
            restore();
            resolve(out);
          }, 100);
        }, 100);
      });
    });
    check('B4-5 the long-form passage arms the 60s budget, not 25s or 20s',
      abortWiring.armed.length > 0 && abortWiring.armed.indexOf(60000) !== -1 &&
      abortWiring.armed.indexOf(25000) === -1 && abortWiring.hadSignal === true,
      JSON.stringify(abortWiring));
    check('B4-6 firing the armed timer aborts the in-flight request',
      abortWiring.aborted >= 1, JSON.stringify(abortWiring));
    // And the aborted call must be applied as a failure, never left hanging or
    // quietly reported as ready. `settled` advancing proves the abort actually
    // reached the UI path (nothing else in this harness generated a passage).
    await wait(200);
    const afterAbort = (await aiState(page)).passage;
    check('B4-7 an aborted long-form request settles as an error, not ready',
      afterAbort.status === 'error' && afterAbort.settled >= 1,
      JSON.stringify({ status: afterAbort.status, settled: afterAbort.settled }));

    check('B4-8 no page errors in the timeout section', h.errors.length === 0,
      h.errors.join(' | '));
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
    // Phase 5: the id is a stable gen_<uuid> minted at generation, so the
    // marker is checked against the ACTIVE story id rather than a session
    // sequence number.
    const bigStoryId = bigState.passage.storyId;
    check('C10a generated passage id is a stable gen_ UUID',
      typeof bigStoryId === 'string' && bigStoryId.indexOf('gen_') === 0 &&
      bigStoryId.length === 40, String(bigStoryId));

    await page.locator('#btn-mark-read').click();
    await wait(150);
    const markedIds = (await aiState(page)).generatedReadIds;
    check('C10 mark-read records the generated story read marker',
      markedIds.indexOf(bigStoryId) !== -1, JSON.stringify({ markedIds, bigStoryId }));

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
      afterDelete.generatedReadIds.indexOf(bigStoryId) === -1 &&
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

    // C15: Phase 5 replaced the session-only rule. Generated passages are now
    // persisted per state scope, so an ANONYMOUS reload restores nothing that
    // was deleted (both records carry tombstones) and generation still requires
    // an explicit click. This is the anon half of the persistence contract; the
    // signed-in restore path is covered in section G.
    await reboot(page);
    await openReading(page);
    const afterReload = await page.evaluate(() => ({
      list: document.getElementById('reading-story-list').textContent,
      generatedCount: window.__kiroshiAI.getState().passage.generatedCount,
      storyTitles: window.__kiroshiAI.getState().passage.generatedIds.length,
      staticTitle: document.getElementById('reader-title').textContent
    }));
    check('C15 deleted generated passages do not resurrect after a reload',
      afterReload.generatedCount === 0 && afterReload.storyTitles === 0 &&
      afterReload.list.indexOf(PASSAGE_AVERAGE_ITEM.title) === -1 &&
      afterReload.list.indexOf(PASSAGE_BIG_ITEM.title) === -1 &&
      afterReload.staticTitle === '北京的早晨',
      JSON.stringify(afterReload));

    check('C16 no page errors in the reading section', h.errors.length === 0, h.errors.join(' | '));
    await h.ctx.close();
  }

  // =========================================================================
  // D. Auth: a signed-out gate cannot be dismissed; signed-in uses only the user token.
  // =========================================================================
  {
    const batchOk = (body) => {
      const n = (body && body.count) || 3;
      return { status: 200, body: { ok: true, cached: false, items: sentenceBatch(body && body.hanzi, n) } };
    };
    const anon = await makeHarness('D-anon', { session: null, aiHandler: batchOk });
    const gate = await anon.page.evaluate(() => ({
      visible: !document.getElementById('auth-modal-backdrop').classList.contains('hidden'),
      inert: document.getElementById('app-root').inert,
      closeHidden: document.getElementById('auth-modal-close').classList.contains('hidden')
    }));
    check('D1 signed-out visitors get an inert app and an unclosable account gate',
      gate.visible && gate.inert && gate.closeHidden, JSON.stringify(gate));
    await anon.page.waitForFunction(() => document.activeElement && document.activeElement.id === 'auth-email');
    await anon.page.keyboard.press('Shift+Tab');
    const trapped = await anon.page.evaluate(() => document.getElementById('auth-modal-backdrop').contains(document.activeElement));
    await anon.page.locator('#auth-modal-backdrop').evaluate((el) => el.click());
    await anon.page.keyboard.press('Escape');
    const stillGated = await anon.page.evaluate(() => ({
      visible: !document.getElementById('auth-modal-backdrop').classList.contains('hidden'),
      inert: document.getElementById('app-root').inert
    }));
    check('D1b the gate traps focus and ignores backdrop and Escape dismissal',
      trapped && stillGated.visible && stillGated.inert, JSON.stringify(stillGated));
    await anon.page.evaluate((session) => window.__testAuthEmit('SIGNED_IN', session), SIGNED_IN_SESSION);
    await anon.page.waitForFunction(() => document.getElementById('auth-modal-backdrop').classList.contains('hidden') && !document.getElementById('app-root').inert);
    await openSavedTab(anon.page, 'examples');
    await clickGenerate(anon.page, '#examples-generate-btn', 'examples', 'ready');
    const firstReq = anon.aiLog[0];
    check('D1c successful authentication unlocks normal signed-in generation',
      !!firstReq && firstReq.headers.authorization === 'Bearer ' + SIGNED_IN_SESSION.access_token,
      JSON.stringify(firstReq && firstReq.headers));
    await anon.page.evaluate(() => window.__testAuthEmit('SIGNED_OUT', null));
    await anon.page.waitForFunction(() => !document.getElementById('auth-modal-backdrop').classList.contains('hidden') && document.getElementById('app-root').inert);
    check('D1d signing out restores the account gate', true);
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
          if (body.task === 'essay_generate') {
            return { status: 200, body: { ok: true, cached: false, item: essayFixture(body.direction === 'zh-en' ? 'zh-en' : 'en-zh') } };
          }
          if (body.task === 'essay_grade') {
            return { status: 200, body: { ok: true, item: ESSAY_GRADE_ITEM } };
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
      // Pin the source word so the sentence is deterministic: with RANDOM the
      // batch could be built around any saved word, and the lookup assertions
      // below address 学习 by name.
      await page.locator('#examples-word-select').selectOption('w1');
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

      // The sentence words are the new interactive surface: each one must be a
      // real hit target at both widths, and its detail must fit the panel.
      const exampleWordHit = await clickTargetReport(
        page, '#examples-results button[data-examples-word="学习"]');
      check('F6a [' + vp.name + '] a tappable sentence word is the topmost target',
        exampleWordHit.ok === true, JSON.stringify(exampleWordHit));
      await clickExamplesWord(page, '学习');
      await wait(120);
      const lookupUi = await examplesLookupUi(page);
      check('F6b [' + vp.name + '] tapping the word opens its detail',
        lookupUi.openCount === 1 && /xué xí/.test(lookupUi.anyDetailText),
        JSON.stringify({ open: lookupUi.openCount }));
      const examplesOverflow = await page.evaluate(() => {
        const panel = document.getElementById('study-panel-examples');
        const offenders = [];
        panel.querySelectorAll('*').forEach((el) => {
          if (el.tagName === 'OPTION' || el.tagName === 'BR') return;
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) return;
          if (r.right > window.innerWidth + 1 || r.left < -1) {
            offenders.push((el.id ? '#' + el.id : el.tagName.toLowerCase()) + ':' +
              Math.round(r.left) + '-' + Math.round(r.right));
          }
        });
        return {
          offenders: offenders.slice(0, 5),
          count: offenders.length,
          panelScroll: panel.scrollWidth,
          panelClient: panel.clientWidth
        };
      });
      check('F6c [' + vp.name + '] the worded sentence and its detail never overflow',
        examplesOverflow.count === 0 &&
        examplesOverflow.panelScroll <= examplesOverflow.panelClient + 1,
        JSON.stringify(examplesOverflow));
      await page.keyboard.press('Escape');
      await wait(80);

      // ESSAY WRITING: the new controls must be real hit targets at both
      // widths, and the multi-select must actually take a click.
      await openSavedTab(page, 'essay');
      const essayDirHit = await clickTargetReport(page, '#essay-direction-select');
      check('F7 [' + vp.name + '] essay direction selector is the topmost target',
        essayDirHit.ok === true, JSON.stringify(essayDirHit));
      const essaySizeHit = await clickTargetReport(page, '#essay-size-select');
      check('F8 [' + vp.name + '] essay size selector is the topmost target',
        essaySizeHit.ok === true, JSON.stringify(essaySizeHit));
      const essayWordHit = await clickTargetReport(
        page, '#essay-word-list input[type="checkbox"][data-essay-word="w1"]');
      check('F9 [' + vp.name + '] a saved-word checkbox is the topmost target',
        essayWordHit.ok === true, JSON.stringify(essayWordHit));
      await clickEssayWord(page, 'w1');
      await clickEssayWord(page, 'w2');
      const essayGenHit = await clickTargetReport(page, '#essay-generate-btn');
      check('F10 [' + vp.name + '] essay GENERATE is the topmost target',
        essayGenHit.ok === true, JSON.stringify(essayGenHit));
      await clickGenerate(page, '#essay-generate-btn', 'essay', 'ready');
      const essayAnswerHit = await clickTargetReport(page, '#essay-answer');
      check('F11 [' + vp.name + '] the essay answer box is the topmost target',
        essayAnswerHit.ok === true, JSON.stringify(essayAnswerHit));
      await page.locator('#essay-answer').fill('A short learner translation.');
      const essayGradeHit = await clickTargetReport(page, '#essay-grade-btn');
      check('F12 [' + vp.name + '] essay GRADE is the topmost target',
        essayGradeHit.ok === true, JSON.stringify(essayGradeHit));
      await clickGenerate(page, '#essay-grade-btn', 'essay_grade', 'ready');
      check('F13 [' + vp.name + '] a plain click grades the essay and paints the score',
        /SCORE:/.test((await essayUi(page)).score));

      // The task must not overflow its own panel at either width. `<option>`
      // boxes are excluded: a closed select reports its options at odd widths in
      // some engines, and they are not visible layout anyway.
      const essayOverflow = await page.evaluate(() => {
        const panel = document.getElementById('study-panel-essay');
        const offenders = [];
        panel.querySelectorAll('*').forEach((el) => {
          if (el.tagName === 'OPTION' || el.tagName === 'BR') return;
          const r = el.getBoundingClientRect();
          // A node with no box (display:none, e.g. the hidden empty state or a
          // collapsed result card) cannot overflow anything.
          if (r.width === 0 && r.height === 0) return;
          if (r.right > window.innerWidth + 1 || r.left < -1) {
            offenders.push((el.id ? '#' + el.id : el.tagName.toLowerCase()) + ':' +
              Math.round(r.left) + '-' + Math.round(r.right));
          }
        });
        return {
          offenders: offenders.slice(0, 5),
          count: offenders.length,
          panelScroll: panel.scrollWidth,
          panelClient: panel.clientWidth,
          viewport: window.innerWidth
        };
      });
      check('F14 [' + vp.name + '] no essay control overflows the viewport horizontally',
        essayOverflow.count === 0 && essayOverflow.panelScroll <= essayOverflow.panelClient + 1,
        JSON.stringify(essayOverflow));

      await openReading(page);
      const sizeHit = await clickTargetReport(page, '#reader-size-select');
      check('F15 [' + vp.name + '] passage size selector is the topmost target', sizeHit.ok === true,
        JSON.stringify(sizeHit));
      const readHit = await clickTargetReport(page, '#reader-ai-btn');
      check('F16 [' + vp.name + '] GENERATE PASSAGE is the topmost target', readHit.ok === true,
        JSON.stringify(readHit));
      await clickGenerate(page, '#reader-ai-btn', 'passage', 'ready');
      const deleteHit = await clickTargetReport(page, '#reader-delete-btn');
      check('F17 [' + vp.name + '] DELETE on a generated passage is the topmost target',
        deleteHit.ok === true, JSON.stringify(deleteHit));

      check('F18 [' + vp.name + '] no page errors in the layout section',
        h.errors.length === 0, h.errors.join(' | '));
      await h.ctx.close();
    }
  }

  // =========================================================================
  // M. MOBILE CHROME: the two dense strips are the only chrome on a phone, so
  //    at 320/390/768 the document must not scroll sideways, the five views
  //    must stay one reachable row of >=44px targets with a consistent gap,
  //    and the five study modes must lay out cleanly (2-column grid below
  //    640px, one row above) with no overlap, no blank trailing cell, and all
  //    five labels intact and clickable.
  // =========================================================================
  {
    const NAV_VIEWS = ['dashboard', 'dictionary', 'saved', 'reading', 'videos'];
    const STUDY_MODES = ['bank', 'flashcards', 'essay', 'audio', 'examples'];
    const STUDY_LABELS = ['WORD BANK', '3D FLASHCARDS', 'ESSAY WRITING', 'AUDIO QUIZ', 'AI EXAMPLES'];

    for (const width of [320, 390, 768]) {
      const label = 'M[' + width + ']';
      // Signed in: an anonymous session shows the account gate and makes
      // #app-root inert, so the nav tabs would not be clickable at all.
      const h = await makeHarness('M-' + width, {
        session: SIGNED_IN_SESSION,
        viewport: { width, height: 844 }
      });
      const { page } = h;

      // -- no horizontal document overflow --
      const doc = await page.evaluate(() => {
        const root = document.documentElement;
        const offenders = [];
        if (root.scrollWidth > root.clientWidth + 1) {
          // Name the culprits so a failure points at real layout, not a number.
          document.querySelectorAll('body *').forEach((el) => {
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) return;
            if (r.right > root.clientWidth + 1) {
              offenders.push((el.id ? '#' + el.id : el.tagName.toLowerCase()) +
                ':' + Math.round(r.left) + '-' + Math.round(r.right));
            }
          });
        }
        return {
          docScroll: root.scrollWidth,
          docClient: root.clientWidth,
          bodyScroll: document.body.scrollWidth,
          inner: window.innerWidth,
          offenders: offenders.slice(0, 6),
          offenderCount: offenders.length
        };
      });
      check(label + ' the document does not scroll sideways',
        doc.docScroll <= doc.docClient + 1 &&
        doc.bodyScroll <= doc.docClient + 1 &&
        doc.docClient <= doc.inner + 1,
        JSON.stringify(doc));

      // -- view nav: one row, 44px targets, consistent separation --
      const nav = await page.evaluate(() => {
        const scroller = document.querySelector('header nav[aria-label="Dashboard views"]');
        if (!scroller) return { missing: true };
        const tabs = Array.from(scroller.querySelectorAll('.nav-tab'));
        const boxes = tabs.map((b) => {
          const r = b.getBoundingClientRect();
          return {
            view: b.getAttribute('data-nav-target'),
            w: Math.round(r.width),
            h: Math.round(r.height),
            left: r.left,
            right: r.right,
            top: Math.round(r.top)
          };
        });
        const gaps = [];
        for (let i = 1; i < boxes.length; i++) {
          gaps.push(Math.round(boxes[i].left - boxes[i - 1].right));
        }
        const cs = getComputedStyle(scroller);
        const cr = scroller.getBoundingClientRect();
        return {
          count: tabs.length,
          boxes,
          gaps,
          rows: Array.from(new Set(boxes.map((b) => b.top))).length,
          overflowX: cs.overflowX,
          scrollW: scroller.scrollWidth,
          rect: { left: cr.left, right: cr.right, w: Math.round(cr.width) }
        };
      });
      // Normalize so a missing element fails the checks instead of throwing
      // while the detail string is being built.
      const navOk = nav.missing !== true;
      const navSafe = navOk ? nav : {
        count: 0, boxes: [], gaps: [], rows: 0, overflowX: '',
        scrollW: 0, rect: { left: 0, right: 0, w: 0 }
      };
      check(label + ' all five view tabs sit on one row inside a scroller',
        navOk && navSafe.count === 5 && navSafe.rows === 1,
        JSON.stringify({ count: navSafe.count, rows: navSafe.rows, overflowX: navSafe.overflowX }));
      check(label + ' every view tab is a usable >=44px target',
        navOk && navSafe.boxes.every((b) => b.h >= 44 && b.w >= 44),
        JSON.stringify(navSafe.boxes));
      check(label + ' view tabs keep a consistent >=8px gap',
        navOk && navSafe.gaps.length === 4 &&
        navSafe.gaps.every((g) => g >= 7) &&
        Math.max.apply(null, navSafe.gaps) - Math.min.apply(null, navSafe.gaps) <= 1,
        JSON.stringify(navSafe.gaps));
      // The strip scrolls instead of clipping its ends: the first tab starts at
      // the scroller's left edge and the last one ends inside its scrollable
      // width, so no tab is cut off by the container.
      check(label + ' no view tab is clipped out of the nav scroller',
        navOk && navSafe.boxes.length === 5 &&
        Math.abs(navSafe.boxes[0].left - navSafe.rect.left) <= 2 &&
        navSafe.boxes[4].right - navSafe.rect.left <= navSafe.scrollW + 1,
        JSON.stringify({ first: navSafe.boxes.length ? navSafe.boxes[0].left : null,
          last: navSafe.boxes.length ? navSafe.boxes[4].right : null,
          scroller: navSafe.rect, scrollW: navSafe.scrollW }));

      // Each view tab must really be reachable and take a plain click, which
      // also proves the row scrolls rather than clipping its last tab. The
      // document must also stay inside the viewport once each view renders.
      let navReached = 0;
      const navFailures = [];
      const viewOverflow = [];
      for (const view of NAV_VIEWS) {
        try {
          await gotoView(page, view);
          const state = await page.evaluate((v) => {
            const el = document.getElementById('view-' + v);
            const doc = document.documentElement;
            return {
              active: !!el && !el.classList.contains('hidden'),
              docScroll: doc.scrollWidth,
              docClient: doc.clientWidth
            };
          }, view);
          if (state.active) navReached++; else navFailures.push(view + ':inactive');
          if (state.docScroll > state.docClient + 1) {
            viewOverflow.push(view + ':' + state.docScroll + '>' + state.docClient);
          }
        } catch (e) {
          navFailures.push(view + ':' + String((e && e.message) || e).slice(0, 60));
        }
      }
      check(label + ' every view tab is reachable and switches the view',
        navReached === NAV_VIEWS.length, JSON.stringify(navFailures));
      check(label + ' no view pushes the document wider than the viewport',
        viewOverflow.length === 0, JSON.stringify(viewOverflow));

      // -- study tabs: clean 2-column grid, no overlap, labels fit --
      await gotoView(page, 'saved');
      const study = await page.evaluate(() => {
        const container = document.getElementById('study-tabs');
        if (!container) return { missing: true };
        const cr = container.getBoundingClientRect();
        const cells = Array.from(container.querySelectorAll('.study-tab')).map((t) => {
          const r = t.getBoundingClientRect();
          const span = t.querySelector('span:last-child');
          const sr = span ? span.getBoundingClientRect() : null;
          // A wrapped label is fine; a label reaching outside its own tab box
          // (or collapsing to nothing) is not. `scrollWidth` is useless here:
          // the label is an inline span, so its clientWidth is always 0.
          const clipped = sr
            ? (sr.width < 1 || sr.height < 1 ||
               sr.right > r.right + 1 || sr.left < r.left - 1 ||
               sr.bottom > r.bottom + 1 || sr.top < r.top - 1)
            : true;
          return {
            mode: t.getAttribute('data-study-mode'),
            label: span ? span.textContent.trim().toUpperCase() : null,
            w: Math.round(r.width),
            h: Math.round(r.height),
            left: Math.round(r.left),
            right: Math.round(r.right),
            top: Math.round(r.top),
            bottom: Math.round(r.bottom),
            clipped
          };
        });
        const overlaps = [];
        for (let i = 0; i < cells.length; i++) {
          for (let j = i + 1; j < cells.length; j++) {
            const a = cells[i];
            const b = cells[j];
            if (a.left < b.right - 1 && b.left < a.right - 1 &&
                a.top < b.bottom - 1 && b.top < a.bottom - 1) {
              overlaps.push(a.mode + '/' + b.mode);
            }
          }
        }
        const outside = cells.filter((c) =>
          c.left < cr.left - 1 || c.right > cr.right + 1 || c.bottom > cr.bottom + 1)
          .map((c) => c.mode);
        const rows = {};
        cells.forEach((c) => { (rows[c.top] = rows[c.top] || []).push(c); });
        const rowList = Object.keys(rows).map((k) => Number(k)).sort((a, b) => a - b)
          .map((k) => rows[k].map((c) => ({ mode: c.mode, w: c.w, left: c.left })));
        const cs = getComputedStyle(container);
        return {
          container: { left: Math.round(cr.left), right: Math.round(cr.right), w: Math.round(cr.width) },
          display: cs.display,
          cells,
          overlaps,
          outside,
          rowList,
          containerScroll: container.scrollWidth,
          containerClient: container.clientWidth
        };
      });
      const studyCells = study.missing === true ? [] : study.cells;
      // Phones get the 2-column grid; tablets keep one horizontal row, so the
      // grid shape is asserted only at phone widths. Both shapes must keep the
      // five labels intact and every cell clickable.
      const isGrid = width < 640;
      const studyOk = study.missing !== true;
      const rowsSafe = studyOk ? study.rowList : [];
      const containerSafe = studyOk ? study.container : { left: 0, right: 0, w: 0 };
      const displaySafe = studyOk ? study.display : '';
      const overlapsSafe = studyOk ? study.overlaps : [];
      const outsideSafe = studyOk ? study.outside : [];
      check(label + (isGrid
          ? ' the study tab strip is a 2-column grid with a closing fifth cell'
          : ' the study tab strip stays a single row on a tablet'),
        studyOk && (isGrid
          ? displaySafe === 'grid' && rowsSafe.length === 3 &&
            rowsSafe[0].length === 2 && rowsSafe[1].length === 2 &&
            rowsSafe[2].length === 1
          : rowsSafe.length === 1 && rowsSafe[0].length === 5),
        JSON.stringify({ display: displaySafe, rows: rowsSafe.map((r) => r.map((c) => c.mode)) }));
      check(label + ' the fifth study tab closes the strip without a blank cell',
        studyOk && (isGrid
          ? rowsSafe.length === 3 && Math.abs(rowsSafe[2][0].w - containerSafe.w) <= 2
          : rowsSafe.length === 1 && rowsSafe[0].length === 5),
        JSON.stringify({ lastRow: rowsSafe[rowsSafe.length - 1], container: containerSafe }));
      if (isGrid) {
        // A grid that closes must not need its own scroller: the fifth cell
        // spans both columns and nothing dangles past the strip.
        check(label + ' the study grid needs no horizontal scroller of its own',
          studyOk && study.containerScroll <= study.containerClient + 1,
          JSON.stringify({ scroll: studyOk ? study.containerScroll : null,
            client: studyOk ? study.containerClient : null }));
      }
      const savedDoc = await page.evaluate(() => ({
        docScroll: document.documentElement.scrollWidth,
        docClient: document.documentElement.clientWidth,
        bodyScroll: document.body.scrollWidth
      }));
      check(label + ' the saved view with the study strip open does not scroll sideways',
        savedDoc.docScroll <= savedDoc.docClient + 1 &&
        savedDoc.bodyScroll <= savedDoc.docClient + 1,
        JSON.stringify(savedDoc));
      check(label + ' study tabs never overlap each other',
        studyCells.length === 5 && overlapsSafe.length === 0,
        JSON.stringify({ overlaps: overlapsSafe }));
      if (isGrid) {
        check(label + ' every study cell stays inside the strip',
          outsideSafe.length === 0, JSON.stringify({ outside: outsideSafe }));
      }
      check(label + ' every study tab is a usable >=44px target',
        studyCells.length === 5 && studyCells.every((c) => c.h >= 44 && c.w >= 44),
        JSON.stringify(studyCells.map((c) => [c.mode, c.w, c.h])));
      check(label + ' all five study labels are intact and never clipped',
        studyCells.length === 5 &&
        studyCells.map((c) => c.label).join('|') === STUDY_LABELS.join('|') &&
        studyCells.every((c) => c.clipped === false),
        JSON.stringify(studyCells.map((c) => [c.label, c.clipped])));

      // Every study tab must take a plain click and open its own panel.
      let studyReached = 0;
      const studyFailures = [];
      for (const mode of STUDY_MODES) {
        try {
          await openSavedTab(page, mode);
          const ok = await page.evaluate((m) => {
            const el = document.getElementById('study-panel-' + m);
            return !!el && !el.classList.contains('hidden');
          }, mode);
          if (ok) studyReached++; else studyFailures.push(mode + ':inactive');
        } catch (e) {
          studyFailures.push(mode + ':' + String((e && e.message) || e).slice(0, 60));
        }
      }
      check(label + ' every study tab is clickable and opens its panel',
        studyReached === STUDY_MODES.length, JSON.stringify(studyFailures));

      check(label + ' no page errors in the mobile chrome section',
        h.errors.length === 0, h.errors.join(' | '));
      await h.ctx.close();
    }
  }

  // =========================================================================
  // H. PHASE 5 PERSISTENCE: saved_ai_work is the source of truth for generated
  //    readings and essays. Covers stable gen_ ids across a reload, the queue's
  //    upsert/tombstone rows, read markers riding read_stories, essay
  //    answer+grade restore, the multi-item library, account isolation and
  //    malformed rows being dropped before they can render.
  // =========================================================================
  {
    const aiOk = (body) => {
      if (!body) return { status: 200, body: { ok: false, error: 'generation_failed' } };
      if (body.task === 'passage') {
        const size = body.size || 'small';
        const item = Object.assign({}, passageFixture(size), { used_word_ids: ['w2', 'w1'] });
        return { status: 200, body: { ok: true, cached: false, item } };
      }
      if (body.task === 'essay_generate') {
        return {
          status: 200,
          body: { ok: true, item: essayFixture(body.direction === 'zh-en' ? 'zh-en' : 'en-zh') }
        };
      }
      if (body.task === 'essay_grade') {
        return { status: 200, body: { ok: true, item: ESSAY_GRADE_ITEM } };
      }
      return { status: 200, body: { ok: false, error: 'generation_failed' } };
    };
    const savedWorkWrites = (page) => page.evaluate(() =>
      (window.__testWrites || []).filter((w) => w.table === 'saved_ai_work'));
    const readWrites = (page) => page.evaluate(() =>
      (window.__testWrites || []).filter((w) => w.table === 'read_stories'));
    const flushNow = (page) => page.evaluate(() => window.__kiroshiSync.flush());

    // ---- H1-H6: a signed-in passage persists, syncs and restores ----
    {
      const h = await makeHarness('H-passage', { session: SIGNED_IN_SESSION, aiHandler: aiOk });
      const { page } = h;
      await openReading(page);
      await clickGenerate(page, '#reader-ai-btn', 'passage', 'ready');

      const afterGen = await page.evaluate(() => {
        const st = window.__kiroshiAI.getState();
        return {
          ids: st.passage.generatedIds.slice(),
          records: st.savedAiWork.filter((r) => r.kind === 'passage').map((r) => ({
            id: r.id, deleted: r.deleted, read: r.read, size: r.size
          }))
        };
      });
      check('H1 generation persists exactly one passage record with a stable gen_ id',
        afterGen.records.length === 1 &&
        afterGen.ids.length === 1 &&
        afterGen.records[0].id === afterGen.ids[0] &&
        afterGen.records[0].id.indexOf('gen_') === 0 &&
        afterGen.records[0].id.length === 40 &&
        afterGen.records[0].deleted === false,
        JSON.stringify(afterGen));

      await flushNow(page);
      const genWrites = await savedWorkWrites(page);
      const upsertRow = genWrites.filter((w) => w.row && w.row.deleted_at === null).pop();
      check('H2 the queue upserts saved_ai_work with the 0018 columns and PK target',
        !!upsertRow && upsertRow.onConflict === 'user_id,id' &&
        upsertRow.row.kind === 'passage' &&
        upsertRow.row.user_id === SIGNED_IN_SESSION.user.id &&
        upsertRow.row.id === afterGen.records[0].id &&
        Object.keys(upsertRow.row.content).sort().join(',') ===
          'en,hanzi,pinyin_lines,size,title,used_word_ids' &&
        upsertRow.row.content.size === 'small' &&
        Array.isArray(upsertRow.row.content.pinyin_lines),
        JSON.stringify(upsertRow && { kind: upsertRow.row.kind, keys: Object.keys(upsertRow.row.content) }));

      // Read marker: one shared store (read_stories), no side-channel set.
      await page.locator('#btn-mark-read').click();
      await wait(120);
      await flushNow(page);
      const storyId = afterGen.records[0].id;
      const markerWrites = await readWrites(page);
      const markerRow = markerWrites.filter((w) => w.row && w.row.story_id === storyId).pop();
      const readState = await aiState(page);
      check('H3 a generated reading\'s read marker syncs through read_stories',
        !!markerRow && markerRow.onConflict === 'user_id,story_id' &&
        markerRow.row.deleted_at === null &&
        readState.generatedReadIds.indexOf(storyId) !== -1,
        JSON.stringify({ row: markerRow && markerRow.row.story_id, ids: readState.generatedReadIds }));

      // Reload: same id, same title, still read.
      await reboot(page);
      await openReading(page);
      const afterReload = await page.evaluate(() => ({
        ids: window.__kiroshiAI.getState().passage.generatedIds.slice(),
        count: window.__kiroshiAI.getState().passage.generatedCount,
        list: document.getElementById('reading-story-list').textContent,
        title: document.getElementById('reader-title').textContent,
        markLabel: document.getElementById('btn-mark-read').textContent,
        deleteHidden: document.getElementById('reader-delete-btn').classList.contains('hidden')
      }));
      check('H4 a signed-in generated passage reloads with the SAME id, title and read state',
        afterReload.count === 1 && afterReload.ids.length === 1 &&
        afterReload.ids[0] === storyId &&
        afterReload.title === PASSAGE_ITEM.title &&
        afterReload.list.indexOf(PASSAGE_ITEM.title) !== -1 &&
        /COMPLETED/.test(afterReload.markLabel) &&
        afterReload.deleteHidden === false,
        JSON.stringify(afterReload));

      // Delete -> tombstone row, then no resurrection after a reload.
      await page.locator('#reader-delete-btn').click();
      await wait(150);
      await flushNow(page);
      const tombWrites = await savedWorkWrites(page);
      const tombRow = tombWrites.filter((w) => w.row && w.row.id === storyId &&
        w.row.deleted_at !== null).pop();
      check('H5 deleting a generated passage writes a saved_ai_work tombstone',
        !!tombRow && tombRow.onConflict === 'user_id,id' &&
        tombRow.row.kind === 'passage' &&
        !!tombRow.row.content && typeof tombRow.row.content.hanzi === 'string',
        JSON.stringify(tombRow && { id: tombRow.row.id, deleted: tombRow.row.deleted_at }));

      await reboot(page);
      await openReading(page);
      const afterDeleteReload = await page.evaluate(() => ({
        count: window.__kiroshiAI.getState().passage.generatedCount,
        list: document.getElementById('reading-story-list').textContent,
        title: document.getElementById('reader-title').textContent
      }));
      check('H6 a deleted passage never resurrects after a reload',
        afterDeleteReload.count === 0 &&
        afterDeleteReload.list.indexOf(PASSAGE_ITEM.title) === -1 &&
        afterDeleteReload.title === '北京的早晨',
        JSON.stringify(afterDeleteReload));

      check('H7 no page errors in the passage persistence case', h.errors.length === 0, h.errors.join(' | '));
      await h.ctx.close();
    }

    // ---- H8-H14: essay task/answer/grade persist, and the library restores it ----
    {
      const h = await makeHarness('H-essay', { session: SIGNED_IN_SESSION, aiHandler: aiOk });
      const { page } = h;
      await openSavedTab(page, 'essay');
      const emptyLib = await essayUi(page);
      check('H8 the essay library starts empty with an explicit message',
        emptyLib.savedRows.length === 0 && /0 SAVED/.test(emptyLib.savedCount) &&
        /NO SAVED ESSAYS/.test(emptyLib.savedText),
        JSON.stringify({ count: emptyLib.savedCount, text: emptyLib.savedText }));

      await clickEssayWord(page, 'w1');
      await clickEssayWord(page, 'w2');
      await clickGenerate(page, '#essay-generate-btn', 'essay', 'ready');
      const afterGen = await page.evaluate(() => {
        const st = window.__kiroshiAI.getState();
        const essays = st.savedAiWork.filter((r) => r.kind === 'essay' && !r.deleted);
        return { ids: essays.map((r) => r.id), answers: essays.map((r) => r.answered), graded: essays.map((r) => r.graded) };
      });
      const libAfterGen = await essayUi(page);
      check('H9 generation persists one essay record and lists it in the library',
        afterGen.ids.length === 1 && afterGen.answers[0] === false &&
        afterGen.graded[0] === false &&
        libAfterGen.savedRows.length === 1 && libAfterGen.savedRows[0] === afterGen.ids[0] &&
        /1 SAVED/.test(libAfterGen.savedCount),
        JSON.stringify({ ids: afterGen.ids, rows: libAfterGen.savedRows }));

      // Typing persists through the debounce (no explicit save button exists).
      await page.locator('#essay-answer').fill('My friend and I went to the park early.');
      await wait(900);
      const afterTyping = await page.evaluate(() => {
        const st = window.__kiroshiAI.getState();
        return st.savedAiWork.filter((r) => r.kind === 'essay' && !r.deleted)
          .map((r) => ({ answered: r.answered, graded: r.graded }));
      });
      check('H10 a debounced answer edit persists without a save button',
        afterTyping.length === 1 && afterTyping[0].answered === true &&
        afterTyping[0].graded === false,
        JSON.stringify(afterTyping));

      await clickGenerate(page, '#essay-grade-btn', 'essay_grade', 'ready');
      await flushNow(page);
      const essayId = afterGen.ids[0];
      const essayWrites = await savedWorkWrites(page);
      const gradedWrite = essayWrites.filter((w) => w.row && w.row.id === essayId &&
        w.row.deleted_at === null && w.row.content && w.row.content.grade).pop();
      check('H11 a successful grade is written into the saved essay content',
        !!gradedWrite &&
        gradedWrite.row.content.grade.score === ESSAY_GRADE_ITEM.score &&
        gradedWrite.row.content.grade.mistakes.length === ESSAY_GRADE_ITEM.mistakes.length &&
        gradedWrite.row.content.answer.indexOf('My friend and I') === 0 &&
        gradedWrite.row.content.words.length === 2,
        JSON.stringify(gradedWrite && gradedWrite.row.content && {
          score: gradedWrite.row.content.grade && gradedWrite.row.content.grade.score,
          words: gradedWrite.row.content.words
        }));

      // Reload: the panel is clean, the library still holds the essay, and
      // OPEN restores task + answer + grade.
      await reboot(page);
      await openSavedTab(page, 'essay');
      const afterReload = await essayUi(page);
      check('H12 the persisted essay survives a reload in the library, panel clean',
        afterReload.taskVisible === false &&
        afterReload.savedRows.length === 1 && afterReload.savedRows[0] === essayId,
        JSON.stringify({ task: afterReload.taskVisible, rows: afterReload.savedRows }));

      await page.locator('[data-essay-saved-open="' + essayId + '"]').click();
      await wait(150);
      const reopened = await essayUi(page);
      check('H13 OPEN restores the task, the answer, the grade and the marked row',
        reopened.taskVisible === true &&
        reopened.sourceText === ESSAY_EN_SOURCE &&
        reopened.answer.indexOf('My friend and I went to the park') === 0 &&
        /78/.test(reopened.score) &&
        reopened.openPressed.length === 1 && reopened.openPressed[0] === essayId &&
        reopened.selected.length === 2,
        JSON.stringify({ task: reopened.taskVisible, answer: reopened.answer.slice(0, 24), score: reopened.score }));

      // Multiple items: a second essay must not overwrite the first.
      await page.locator('#essay-answer').fill('');
      await page.locator('.study-tab[data-study-mode="bank"]').click();
      await openSavedTab(page, 'essay');
      await clickEssayWord(page, 'w5');
      await clickEssayWord(page, 'w9');
      await clickGenerate(page, '#essay-generate-btn', 'essay', 'ready');
      const twoLib = await essayUi(page);
      const twoState = await page.evaluate(() =>
        window.__kiroshiAI.getState().savedAiWork
          .filter((r) => r.kind === 'essay' && !r.deleted).map((r) => r.id));
      check('H14 a second essay is added alongside the first, not over it',
        twoState.length === 2 && twoState.indexOf(essayId) !== -1 &&
        twoLib.savedRows.length === 2 &&
        twoLib.savedRows.every((id) => twoState.indexOf(id) !== -1),
        JSON.stringify({ ids: twoState, rows: twoLib.savedRows }));

      // Delete one through the library, then confirm the other remains.
      await page.locator('[data-essay-saved-delete="' + essayId + '"]').click();
      await wait(150);
      await flushNow(page);
      const delTomb = await page.evaluate(() => {
        const st = window.__kiroshiAI.getState();
        return st.savedAiWork.filter((r) => r.kind === 'essay')
          .map((r) => ({ id: r.id, deleted: r.deleted }));
      });
      const remainingLib = await essayUi(page);
      const tombWriteEssay = (await savedWorkWrites(page))
        .filter((w) => w.row && w.row.id === essayId && w.row.deleted_at !== null).pop();
      check('H15 deleting one saved essay tombstones it and keeps the other',
        delTomb.filter((r) => !r.deleted).length === 1 &&
        delTomb.some((r) => r.id === essayId && r.deleted === true) &&
        remainingLib.savedRows.length === 1 &&
        remainingLib.savedRows.indexOf(essayId) === -1 && !!tombWriteEssay,
        JSON.stringify({ state: delTomb, rows: remainingLib.savedRows }));

      check('H16 no page errors in the essay persistence case', h.errors.length === 0, h.errors.join(' | '));
      await h.ctx.close();
    }

    // ---- H17-H20: account isolation ----
    {
      const h = await makeHarness('H-accounts', { session: SIGNED_IN_SESSION, aiHandler: aiOk });
      const { page } = h;
      await openReading(page);
      await clickGenerate(page, '#reader-ai-btn', 'passage', 'ready');
      const aIds = await page.evaluate(() => window.__kiroshiAI.getState().savedWorkIds.slice());
      check('H17 account A sees its own generated passage',
        aIds.length === 1 && aIds[0].indexOf('gen_') === 0, JSON.stringify(aIds));

      // Swap to a second account: nothing of A's may leak.
      await page.evaluate(() => window.__testAuthEmit('SIGNED_IN', {
        access_token: 'eyJhbGciOiJIUzI1NiJ9.phase5.b-account',
        user: { id: 'user-phase5-b', email: 'phase5b@example.com' }
      }));
      await wait(250);
      const bIds = await page.evaluate(() => window.__kiroshiAI.getState().savedWorkIds.slice());
      const bPassages = await page.evaluate(() => window.__kiroshiAI.getState().passage.generatedCount);
      check('H18 a second account inherits none of the first account\'s saved work',
        bIds.length === 0 && bPassages === 0, JSON.stringify({ ids: bIds, passages: bPassages }));

      // Swap back: A's cache is restored, still with the original id.
      await page.evaluate((s) => window.__testAuthEmit('SIGNED_IN', s), SIGNED_IN_SESSION);
      await wait(250);
      const backIds = await page.evaluate(() => window.__kiroshiAI.getState().savedWorkIds.slice());
      check('H19 switching back restores the first account\'s own saved work',
        backIds.length === 1 && backIds[0] === aIds[0], JSON.stringify(backIds));

      check('H20 no page errors in the account isolation case', h.errors.length === 0, h.errors.join(' | '));
      await h.ctx.close();
    }

    // ---- H21-H23: malformed persisted rows are rejected, not rendered ----
    {
      const validPassage = {
        id: 'gen_valid0000-0000-4000-8000-000000000001',
        kind: 'passage',
        content: {
          title: PASSAGE_ITEM.title,
          hanzi: PASSAGE_ITEM.hanzi,
          pinyin_lines: PASSAGE_ITEM.pinyin_lines,
          en: PASSAGE_ITEM.en,
          size: 'small',
          used_word_ids: ['w1', 'w2']
        },
        updatedAt: Date.now()
      };
      const h = await makeHarness('H-malformed', {
        session: SIGNED_IN_SESSION,
        aiHandler: aiOk,
        state: {
          activeView: 'reading',
          savedIds: SAVED_DEFAULT.slice(),
          masteredIds: ['w1', 'w2'],
          readStoryIds: ['s1'],
          watchedVideoIds: [],
          customWords: [],
          streak: 1,
          lastActiveDate: '',
          pinyinOn: true,
          hskLevel: 1,
          savedAiWork: [
            validPassage,
            // unknown extra key -> whole record dropped
            {
              id: 'gen_bad00001', kind: 'passage', updatedAt: Date.now(),
              content: Object.assign({}, validPassage.content, { secret: 'nope' })
            },
            // wrong kind
            { id: 'gen_bad00002', kind: 'video', content: {}, updatedAt: Date.now() },
            // out-of-band size
            {
              id: 'gen_bad00003', kind: 'passage', updatedAt: Date.now(),
              content: Object.assign({}, validPassage.content, { size: 'huge' })
            },
            // essay with a malformed grade (score out of range)
            {
              id: 'gen_bad00004', kind: 'essay', updatedAt: Date.now(),
              content: {
                source: ESSAY_EN_SOURCE, reference: ESSAY_ZH_REFERENCE,
                direction: 'en-zh', size: 'small', words: ['w1', 'w2'], answer: '',
                grade: { score: 140, mistakes: [], feedback: 'bad' }
              }
            },
            // not an object at all
            'nope',
            null
          ]
        }
      });
      const { page } = h;
      await openReading(page);
      const malformed = await page.evaluate(() => {
        const st = window.__kiroshiAI.getState();
        return {
          ids: st.savedWorkIds.slice(),
          records: st.savedAiWork.map((r) => r.id),
          count: st.passage.generatedCount,
          list: document.getElementById('reading-story-list').textContent
        };
      });
      check('H21 exactly one well-formed record survives a malformed savedAiWork list',
        malformed.ids.length === 1 && malformed.ids[0] === validPassage.id &&
        malformed.records.length === 1 && malformed.count === 1,
        JSON.stringify({ ids: malformed.ids, records: malformed.records }));

      check('H22 the malformed rows never reach the rendered story list',
        malformed.list.indexOf(PASSAGE_ITEM.title) !== -1 &&
        malformed.list.indexOf('gen_bad') === -1,
        JSON.stringify({ list: malformed.list.slice(0, 120) }));

      // The sanitized state must also be what gets persisted back.
      const storedIds = await page.evaluate(() => {
        const raw = JSON.parse(localStorage.getItem(
          'kiroshi_zh_dashboard_v2_u_' + 'user-phase4') || 'null');
        return raw && Array.isArray(raw.savedAiWork)
          ? raw.savedAiWork.map((r) => r && r.id) : null;
      });
      check('H23 a malformed row can never be re-persisted from validated state',
        storedIds === null || storedIds.every((id) => id === validPassage.id),
        JSON.stringify(storedIds));

      check('H24 no page errors in the malformed-row case', h.errors.length === 0, h.errors.join(' | '));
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