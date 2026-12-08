// KIROSHI Phase 2 live verification — real Chromium, live Supabase, no route mocks.
//
// Covers the shared CC-CEDICT dictionary integration and the saved-deck
// guarantees around it:
//   * remote search/render: 桌子 (zhuō zi), 学习 via hanzi / xuexi / xué xí
//   * HSK 1-6 filtering of remote results
//   * 丁 homograph senses all render (zhēng / Dīng / dīng)
//   * deterministic remote id saved -> cloud row -> reload / fresh browser /
//     account switch
//   * per-account isolation of the persisted saved-definition cache
//   * offline reload paints 桌子 IMMEDIATELY in the saved bank and in every
//     study mode without any successful dictionary RPC
//   * no silent cap on saved definitions (350 entries, beyond the 300 LRU)
//   * global CC-CEDICT / HSK attribution links
//
// Only the public publishable key already shipped in the HTML is used.
// Requires the app's own Supabase project (dictionary_entries + RPCs applied)
// and a local Chrome install.
//
// Transient network/RPC failures are retried rather than asserted on: the app
// intentionally degrades to its curated-only dictionary when a remote call
// fails, so a single flaky round-trip is a harness problem, not a data defect.
// Genuine failures (wrong Hanzi/pinyin, a dropped saved word, a truncated
// cache) still fail deterministically after the retries are exhausted.

import { chromium } from 'playwright-core';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const app = `file://${resolve(ROOT, 'kiroshi_minimalist_web_dashboard.html')}`;
const url = 'https://pwezmenywetxfxzwhase.supabase.co';
const key = 'sb_publishable_NZV-Coy9AJEr6xBltqTdwg_zHg_n9Zd';
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const SAVED_CACHE_PREFIX = 'kiroshi_saved_remote_v1';
const STATE_KEY = 'kiroshi_zh_dashboard_v2';
const USER_STORAGE_PREFIX = 'kiroshi_zh_dashboard_v2_u_';
const DICT_RPC_RE = /\/rpc\/(search_dictionary|get_dictionary_words)/;

const results = [];
const errors = [];
const check = (name, value, detail = '') => {
  results.push(!!value);
  console.log(`${value ? 'PASS' : 'FAIL'} ${name}${detail ? ' ' + detail : ''}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Track in-flight dictionary RPCs per page so each assertion can wait for the
// query to genuinely settle instead of sleeping a fixed amount.
const rpcTrackers = new WeakMap();
function trackRpc(page) {
  const t = { seq: 0, pending: new Set() };
  rpcTrackers.set(page, t);
  page.on('request', (req) => {
    if (DICT_RPC_RE.test(req.url())) { t.seq++; t.pending.add(req); }
  });
  const done = (req) => { t.pending.delete(req); };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  return t;
}
function trackErrors(page, label) {
  page.on('pageerror', (e) => errors.push(`[${label}] ${e.message}`));
}
function statusOf(page) {
  return page.evaluate(() => ({
    label: document.getElementById('dict-status-label')?.textContent || '',
    count: document.querySelectorAll('#dict-grid article').length
  }));
}

async function rest(path, token) {
  const r = await fetch(`${url}/rest/v1/${path}`, {
    headers: { apikey: key, authorization: `Bearer ${token}` }
  });
  let body = null;
  try { body = await r.json(); } catch (e) {}
  return { status: r.status, body };
}
// Direct RPC probe with a small retry: a flaky DNS/TLS handshake on one attempt
// must not be reported as a data defect.
async function rpc(name, params, token) {
  let last = { status: 0, body: null, error: '' };
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const r = await fetch(`${url}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: {
          apikey: key,
          authorization: `Bearer ${token || key}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify(params || {})
      });
      const text = await r.text();
      let body = null;
      try { body = JSON.parse(text); } catch (e) { body = text; }
      last = { status: r.status, body, error: '' };
      if (r.status === 200 && Array.isArray(body)) return last;
    } catch (e) {
      last = { status: 0, body: null, error: e.message };
    }
    await wait(600);
  }
  return last;
}

async function waitFor(page, fn, arg, ms = 25000) {
  await page.waitForFunction(fn, arg, { timeout: ms });
}
async function ready(page) {
  await page.goto(app);
  await waitFor(page, () => !!window.__kiroshiSync);
  await page.evaluate(() => window.__kiroshiSync.whenReady);
  await page.waitForFunction(() => !!window.__kiroshiSupabase, null, { timeout: 25000 });
}
// Sign-up can be rejected by Supabase's auth rate limiter when the suite runs
// back-to-back. Surface the real message and retry with a fresh address instead
// of failing with an opaque timeout.
async function createAccount(page, label = '') {
  let lastErr = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const email = `kiroshi-p2-${Date.now()}-${randomBytes(4).toString('hex')}@example.com`;
    const password = `K!${randomBytes(18).toString('base64url')}a9`;
    await page.locator('[data-auth-open]:visible').first().click();
    const switchBtn = page.locator('#auth-switch');
    if ((await switchBtn.textContent() || '').includes('CREATE')) await switchBtn.click();
    await page.locator('#auth-email').fill(email);
    await page.locator('#auth-password').fill(password);
    await page.locator('#auth-form').evaluate((f) => f.requestSubmit());
    try {
      await waitFor(page, () => !!window.__kiroshiSync.getUser(), null, 20000);
      return { email, password, id: await page.evaluate(() => window.__kiroshiSync.getUser().id) };
    } catch (e) {
      lastErr = await page.evaluate(() => {
        const err = document.getElementById('auth-error');
        return (err && !err.classList.contains('hidden') ? err.textContent : '') || 'no auth error surfaced';
      });
      // Reset the modal for another attempt.
      await page.keyboard.press('Escape').catch(() => {});
      if (attempt < 2) await wait(4000 * (attempt + 1));
    }
  }
  throw new Error(`sign-up failed${label ? ' (' + label + ')' : ''}: ${lastErr}`);
}
async function signOut(page) {
  const btn = page.locator('[data-auth-signout]:visible').first();
  if (await btn.count()) await btn.click();
  await waitFor(page, () => !!window.__kiroshiSync && !window.__kiroshiSync.getUser());
}
async function signIn(page, acct) {
  await page.locator('[data-auth-open]:visible').first().click();
  await page.locator('#auth-email').fill(acct.email);
  await page.locator('#auth-password').fill(acct.password);
  await page.locator('#auth-form').evaluate((f) => f.requestSubmit());
  try {
    await waitFor(page, (id) => !!window.__kiroshiSync && window.__kiroshiSync.getUser()?.id === id, acct.id, 60000);
  } catch (e) {
    const detail = await page.evaluate(() => ({
      error: document.getElementById('auth-error')?.textContent || '',
      button: document.getElementById('auth-submit')?.textContent || '',
      disabled: document.getElementById('auth-submit')?.disabled,
      client: !!window.__kiroshiSupabase,
      user: window.__kiroshiSync?.getUser()?.id || null
    }));
    throw new Error(`sign-in did not establish ${acct.id}: ${JSON.stringify(detail)}`, { cause: e });
  }
  await page.evaluate(() => window.__kiroshiSync.flushThenPull());
}
async function gotoView(page, view) {
  await page.locator(`nav [data-nav-target="${view}"]:visible`).first().click();
  await page.waitForFunction((v) => {
    const el = document.getElementById('view-' + v);
    return el && !el.classList.contains('hidden');
  }, view);
}
// Fill the search box, then wait for the debounce and any remote RPC to settle.
async function search(page, q) {
  const t = rpcTrackers.get(page) || trackRpc(page);
  const seqBefore = t.seq;
  await page.locator('#dict-search').fill(q);
  await wait(400); // DICT_DEBOUNCE_MS (250) + render
  const deadline = Date.now() + 30000;
  let sawRequest = false;
  while (Date.now() < deadline) {
    if (t.seq > seqBefore) sawRequest = true;
    const s = await statusOf(page);
    if (!/SEARCHING/.test(s.label) && t.pending.size === 0) {
      if (sawRequest) break;
      await wait(250); // cached query: give the render a beat to settle
      if (t.pending.size === 0) break;
    }
    await wait(100);
  }
  await wait(150);
  return page.locator('#dict-status-label').textContent();
}
// Click an HSK filter and wait for a stable, non-loading grid.
async function pickHsk(page, level) {
  const t = rpcTrackers.get(page) || trackRpc(page);
  const seqBefore = t.seq;
  await page.locator(`.dict-filter-btn[data-hsk="${level}"]`).click();
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const s = await statusOf(page);
    // A previous render may still show zero cards under SEARCHING while the
    // new HSK RPC is in flight. Wait for this request and its render to settle.
    if (!/SEARCHING/.test(s.label) && t.pending.size === 0 && t.seq > seqBefore) {
      await wait(200);
      const after = await statusOf(page);
      if (!/SEARCHING/.test(after.label) && after.count === s.count) return s.label;
    }
    await wait(150);
  }
  return page.locator('#dict-status-label').textContent();
}
async function cards(page) {
  return page.$$eval('#dict-grid article', (els) => els.map((el) => ({
    hanzi: el.querySelector('h3')?.textContent?.trim() || '',
    pinyin: el.querySelector('p.font-label')?.textContent?.trim() || '',
    meaning: el.querySelector('p.font-body')?.textContent?.trim() || '',
    saveId: el.querySelector('[data-save]')?.getAttribute('data-save') || '',
    header: [...el.querySelectorAll('header span')].map((s) => s.textContent.trim()).join(' | ')
  })));
}
async function bank(page) {
  return page.$$eval('#saved-bank-grid article', (els) => els.map((el) => ({
    hanzi: el.querySelector('h3')?.textContent?.trim() || '',
    pinyin: el.querySelector('p.font-label')?.textContent?.trim() || '',
    saveId: el.querySelector('[data-save]')?.getAttribute('data-save') || ''
  })));
}
// Re-issue a remote search until the expected card is on screen. A transient
// RPC failure makes the app degrade to its curated-only fallback by design, so
// retry with backoff instead of asserting on one flaky round-trip.
async function ensureCard(page, saveId, q, attempts = 6) {
  let lastLabel = '';
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await page.locator(`#dict-grid [data-save="${saveId}"]`).count()) return true;
    await page.locator('#dict-search').fill('');
    await wait(200);
    lastLabel = await search(page, q);
    await wait(400);
    if (await page.locator(`#dict-grid [data-save="${saveId}"]`).count()) return true;
    console.log(`  … retry ${attempt + 1}/${attempts} for ${q}: ${lastLabel}`);
    await wait(1000 * (attempt + 1));
  }
  console.log(`  … gave up on ${q}: ${lastLabel}`);
  return (await page.locator(`#dict-grid [data-save="${saveId}"]`).count()) > 0;
}
// Poll the saved bank until `predicate` holds; cloud deltas arrive async.
async function waitForBank(page, predicate, label, ms = 20000) {
  const deadline = Date.now() + ms;
  let last = [];
  while (Date.now() < deadline) {
    last = await bank(page);
    if (predicate(last)) return last;
    await page.waitForTimeout(250);
  }
  console.log(`  … waitForBank(${label}) timed out: ${JSON.stringify(last.map((c) => c.hanzi))}`);
  return last;
}
async function sessionToken(page) {
  return page.evaluate(() => window.__kiroshiSupabase.auth.getSession().then((r) => r.data.session.access_token));
}
// Empty the deck so a study-mode assertion can only be satisfied by one card.
async function emptyDeck(page) {
  await gotoView(page, 'saved');
  for (let i = 0; i < 30; i++) {
    const n = await page.locator('#saved-bank-grid [data-save]').count();
    if (n === 0) break;
    await page.locator('#saved-bank-grid [data-save]').first().click();
  }
}

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
try {
  // ================= A. live remote search and rendering =================
  const ctxA = await browser.newContext();
  const page = await ctxA.newPage();
  trackErrors(page, 'A');
  trackRpc(page);
  await ready(page);
  check('Boot: app + live Supabase initialize', true);

  const dbTable = await rpc('search_dictionary', { q: '桌子', p_hsk: null, p_limit: 60 });
  const tableRow = (dbTable.body || []).find((r) => r.simplified === '桌子');
  check('Live RPC resolves 桌子', dbTable.status === 200 && !!tableRow, JSON.stringify(tableRow || dbTable.body));
  const tableId = tableRow ? 'cedict_' + tableRow.id : null;

  await gotoView(page, 'dictionary');
  let label = await search(page, '桌子');
  let list = await cards(page);
  const tableCard = list.find((c) => c.hanzi === '桌子');
  check('Hanzi query 桌子 renders remote card 桌子 / zhuō zi',
    !!tableCard && /zhuō zi/i.test(tableCard.pinyin), `${label} // ${JSON.stringify(list.map((c) => c.hanzi))}`);
  check('桌子 card labelled CC-CEDICT + HSK-01',
    !!tableCard && /CC-CEDICT/.test(tableCard.header) && /HSK-01/.test(tableCard.header), JSON.stringify(tableCard || null));

  // 学习 must resolve to the legacy w1 deck id for every input form, once only.
  for (const q of ['学习', 'xuexi', 'xué xí']) {
    label = await search(page, q);
    list = await cards(page);
    const learn = list.filter((c) => c.hanzi === '学习');
    check(`Query "${q}" renders exactly one 学习 (legacy w1)`,
      learn.length === 1 && learn[0].saveId === 'w1' && /xué xí/i.test(learn[0].pinyin),
      `count=${learn.length} // ${label}`);
  }

  // The tone-fold translation must not map o -> v; mixed-script case is exact.
  for (const [q, hanzi, pinyin] of [['pengyou', '朋友', 'péng you'], ['kalaok', '卡拉OK', 'kǎ lā O K'], ['卡拉OK', '卡拉OK', 'kǎ lā O K'], ['T恤', 'T恤', 'T xù']]) {
    label = await search(page, q);
    list = await cards(page);
    check(`Query "${q}" resolves ${hanzi} without tone-fold corruption`,
      list.some((c) => c.hanzi === hanzi && c.pinyin === pinyin),
      `${label} // ${JSON.stringify(list.filter((c) => c.hanzi === hanzi))}`);
  }
  for (const q of ['%', '_', '\\', 'a%b', 'a_b']) {
    const direct = await rpc('search_dictionary', { q, p_hsk: null, p_limit: 100 });
    const valid = direct.status === 200 && Array.isArray(direct.body) && direct.body.length < 100
      && (!['%', '_'].includes(q) || direct.body.every((r) => r.simplified.includes(q) || r.traditional.includes(q)));
    check(`RPC treats ${JSON.stringify(q)} literally, not as a wildcard`, valid,
      `status=${direct.status} rows=${direct.body?.length}`);
  }

  // HSK filtering applies to remote results too.
  await search(page, 'table');
  list = await cards(page);
  check('HSK ALL search "table" includes 桌子', list.some((c) => c.hanzi === '桌子'), `cards=${list.length}`);
  let hskLabel = await pickHsk(page, '1');
  list = await cards(page);
  const hsk1 = list.find((c) => c.hanzi === '桌子');
  check('HSK 1 filter keeps 桌子 (hsk 1)',
    !!hsk1 && /HSK-01/.test(hsk1.header), `cards=${list.length} // ${hskLabel}`);
  hskLabel = await pickHsk(page, '6');
  list = await cards(page);
  check('HSK 6 filter excludes 桌子',
    !list.some((c) => c.hanzi === '桌子'), `cards=${list.length} // ${hskLabel}`);
  hskLabel = await pickHsk(page, 'ALL');
  list = await cards(page);
  check('HSK ALL restores 桌子', list.some((c) => c.hanzi === '桌子'), `cards=${list.length} // ${hskLabel}`);

  // 丁 is a homograph: every CC-CEDICT sense row is a distinct id and must show.
  label = await search(page, '丁');
  list = await cards(page);
  const ding = list.filter((c) => c.hanzi === '丁');
  const dingPinyin = [...new Set(ding.map((c) => c.pinyin))];
  check('丁 homograph renders >= 3 distinct senses',
    ding.length >= 3 && dingPinyin.length >= 3, `rows=${ding.length} pinyin=${JSON.stringify(dingPinyin)} // ${label}`);
  check('丁 senses include zhēng / Dīng / dīng',
    ['zhēng', 'Dīng', 'dīng'].every((p) => dingPinyin.includes(p)), JSON.stringify(dingPinyin));

  const attr = await page.evaluate(() => {
    const cc = document.querySelector('[data-attribution="cc-cedict"]');
    const hsk = document.querySelector('[data-attribution="hsk"]');
    return {
      ccText: cc?.textContent || '',
      ccHrefs: [...(cc?.querySelectorAll('a') || [])].map((a) => a.href),
      hskText: hsk?.textContent || '',
      hskHrefs: [...(hsk?.querySelectorAll('a') || [])].map((a) => a.href),
      dictLink: document.querySelector('#view-dictionary a[href*="mdbg.net"]')?.href || ''
    };
  });
  check('Attribution: CC-CEDICT + CC BY-SA link',
    /CC-CEDICT/.test(attr.ccText) && /CC BY-SA 4\.0/.test(attr.ccText)
    && attr.ccHrefs.some((h) => h.includes('mdbg.net'))
    && attr.ccHrefs.some((h) => h.includes('creativecommons.org/licenses/by-sa/4.0')),
    JSON.stringify(attr.ccHrefs));
  check('Attribution: HSK list + MIT link',
    /HSK VOCABULARY LISTS/.test(attr.hskText) && /MIT/.test(attr.hskText)
    && attr.hskHrefs.some((h) => h.includes('clem109/hsk-vocabulary')),
    JSON.stringify(attr.hskHrefs));
  check('Attribution: dictionary view data link', attr.dictLink.includes('mdbg.net'), attr.dictLink);

  // ================= B. save / sync / isolation =================
  const acctA = await createAccount(page, 'account A');
  check('Sign-up through UI (account A)', !!acctA.id);
  await gotoView(page, 'dictionary');
  check('Remote 桌子 card available for authenticated save', await ensureCard(page, tableId, '桌子'));
  await page.locator(`[data-save="${tableId}"]`).click();
  await page.evaluate(() => window.__kiroshiSync.flushThenPull());
  const aState = await page.evaluate(() => window.__kiroshiSync.getState());
  check('Save remote 桌子 uses deterministic id', aState.savedIds.includes(tableId), tableId);
  const tokenA = await sessionToken(page);
  const cloudA = await rest('saved_words?select=word_id,status,deleted_at', tokenA);
  check('Cloud row persists deterministic id',
    cloudA.status === 200 && cloudA.body.some((r) => r.word_id === tableId && !r.deleted_at),
    `rows=${cloudA.body?.length}`);

  await gotoView(page, 'saved');
  let deck = await bank(page);
  check('Saved bank shows 桌子 immediately after save',
    deck.some((c) => c.hanzi === '桌子' && c.saveId === tableId), `deck=${deck.length}`);

  // ---- account switch inside one browser: cache + deck + cloud isolation ----
  // A's cached payload is written synchronously by the save above, so this check
  // never depends on an optional hydration round-trip.
  const aCacheKey = SAVED_CACHE_PREFIX + '::' + USER_STORAGE_PREFIX + acctA.id;
  const aCache = await page.evaluate(({ k, id }) => {
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return { ok: false }; }
    return { ok: !!raw && !!raw[id] && raw[id].hanzi === '桌子' };
  }, { k: aCacheKey, id: tableId });
  check('Account A saved-def cache holds 桌子 payload', aCache.ok, aCacheKey);

  await signOut(page);
  const anonDeck = await bank(page).catch(() => []);
  check('Sign-out: anonymous deck never shows A word',
    !anonDeck.some((c) => c.saveId === tableId), `anonDeck=${anonDeck.length}`);
  const acctB = await createAccount(page, 'account B');
  await page.waitForTimeout(1500);
  const bState = await page.evaluate(() => window.__kiroshiSync.getState());
  check('Account B deck isolated from A', !bState.savedIds.includes(tableId));
  const tokenB = await sessionToken(page);
  const cloudB = await rest('saved_words?select=word_id', tokenB);
  check('Account B cloud isolated from A',
    cloudB.status === 200 && !cloudB.body.some((r) => r.word_id === tableId));
  const bCacheKey = SAVED_CACHE_PREFIX + '::' + USER_STORAGE_PREFIX + acctB.id;
  const bCache = await page.evaluate(({ k, id }) => {
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return { leaked: true }; }
    return { leaked: !!raw && !!raw[id] };
  }, { k: bCacheKey, id: tableId });
  const cacheKeys = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.indexOf('kiroshi_saved_remote_v1') === 0));
  check('Saved-def cache is per-account (A payload never in B scope)',
    aCacheKey !== bCacheKey && !bCache.leaked && cacheKeys.indexOf(aCacheKey) !== -1,
    JSON.stringify({ cacheKeys, bCacheKey }));
  await signOut(page);
  await signIn(page, acctA);
  await page.waitForTimeout(1000);
  deck = await bank(page);
  check('Returning account A restores 桌子',
    deck.some((c) => c.hanzi === '桌子' && c.saveId === tableId), `deck=${deck.length}`);

  // ---- reload in the same browser session ----
  await page.reload();
  await waitFor(page, (id) => !!window.__kiroshiSync && window.__kiroshiSync.getUser()?.id === id, acctA.id);
  await page.evaluate(() => window.__kiroshiSync.whenReady);
  await wait(1200);
  deck = await bank(page);
  check('Reload restores 桌子 in saved bank', deck.some((c) => c.hanzi === '桌子'), `deck=${deck.length}`);

  // ---- fresh browser profile: cloud persistence only ----
  const ctxFresh = await browser.newContext();
  const fresh = await ctxFresh.newPage();
  trackErrors(fresh, 'fresh');
  trackRpc(fresh);
  await ready(fresh);
  await signIn(fresh, acctA);
  await fresh.waitForFunction((id) => window.__kiroshiSync.getState().savedIds.includes(id), tableId, { timeout: 25000 }).catch(() => {});
  await fresh.waitForTimeout(1500);
  await gotoView(fresh, 'saved');
  const freshDeck = await waitForBank(fresh, (d) => d.some((c) => c.hanzi === '桌子'), 'fresh 桌子');
  check('Fresh browser restores 桌子 from cloud',
    freshDeck.some((c) => c.hanzi === '桌子'), `deck=${freshDeck.length}`);
  // A fresh profile has no persisted payload, so the definition can only come
  // from the live get_dictionary_words hydration. Pinyin proves it resolved.
  const freshHydrated = await fresh.waitForFunction(() => {
    const cards = [...document.querySelectorAll('#saved-bank-grid article')];
    const card = cards.find((el) => (el.querySelector('h3')?.textContent || '').includes('桌子'));
    const pinyin = card?.querySelector('p.font-label')?.textContent || '';
    return /zhuō zi/i.test(pinyin) ? pinyin : false;
  }, null, { timeout: 20000 }).then((h) => h.jsonValue()).catch(() => '');
  check('Fresh browser hydrates 桌子 definition from dictionary RPC',
    /zhuō zi/i.test(freshHydrated), `pinyin=${JSON.stringify(freshHydrated)}`);
  await ctxFresh.close();

  // ---- B2. anonymous remote save is claimed by a new account ----
  // The sign-up claim path moves an anonymous deck across a storage-scope
  // change; a remote word must keep its payload through that transition.
  const ctxClaim = await browser.newContext();
  const claim = await ctxClaim.newPage();
  trackErrors(claim, 'claim');
  trackRpc(claim);
  await ready(claim);
  await gotoView(claim, 'dictionary');
  check('Anonymous save: 桌子 card present', await ensureCard(claim, tableId, '桌子'));
  await claim.locator(`[data-save="${tableId}"]`).click();
  check('Anonymous deck holds remote 桌子',
    await claim.evaluate((id) => window.__kiroshiSync.getState().savedIds.includes(id), tableId));
  const acctClaim = await createAccount(claim, 'claim account');
  await claim.evaluate(() => window.__kiroshiSync.flushThenPull());
  const claimState = await claim.evaluate((id) => ({
    has: window.__kiroshiSync.getState().savedIds.includes(id),
    key: window.__kiroshiIsolation.activeKey()
  }), tableId);
  const claimCache = await claim.evaluate(({ id, uid }) => {
    try {
      const d = JSON.parse(localStorage.getItem('kiroshi_saved_remote_v1::kiroshi_zh_dashboard_v2_u_' + uid) || '{}');
      return d[id] ? d[id].hanzi : null;
    } catch (e) { return null; }
  }, { id: tableId, uid: acctClaim.id });
  check('Sign-up claims anonymous 桌子 into the account scope',
    claimState.has === true && claimState.key === USER_STORAGE_PREFIX + acctClaim.id && claimCache === '桌子',
    `${JSON.stringify(claimState)} cachedHanzi=${JSON.stringify(claimCache)}`);
  await gotoView(claim, 'saved');
  const claimDeck = await waitForBank(claim, (d) => d.some((c) => c.hanzi === '桌子'), 'claimed 桌子');
  check('Claimed deck renders 桌子', claimDeck.some((c) => c.hanzi === '桌子'), `deck=${claimDeck.length}`);
  const tokenClaim = await sessionToken(claim);
  const cloudClaim = await rest('saved_words?select=word_id', tokenClaim);
  check('Claimed remote word persisted to cloud',
    cloudClaim.status === 200 && cloudClaim.body.some((r) => r.word_id === tableId), `rows=${cloudClaim.body?.length}`);
  await claim.reload();
  await waitFor(claim, (id) => !!window.__kiroshiSync && window.__kiroshiSync.getUser()?.id === id, acctClaim.id);
  await claim.waitForTimeout(1500);
  const claimDeckReload = await waitForBank(claim, (d) => d.some((c) => c.hanzi === '桌子'), 'claimed 桌子 reload');
  check('Claimed 桌子 survives reload',
    claimDeckReload.some((c) => c.hanzi === '桌子'), `deck=${claimDeckReload.length}`);
  await ctxClaim.close();

  // ---- B3. an older deterministic save of a legacy row keeps its exact id ----
  const ctxAlias = await browser.newContext();
  const alias = await ctxAlias.newPage();
  trackErrors(alias, 'alias');
  trackRpc(alias);
  await ready(alias);
  const learnRow = (await rpc('search_dictionary', { q: '学习', p_hsk: null, p_limit: 10 })).body
    ?.find((r) => r.legacy_id === 'w1');
  const learnRemoteId = learnRow ? 'cedict_' + learnRow.id : null;
  check('Legacy fixture exposes deterministic 学习 id', !!learnRemoteId, learnRemoteId || 'missing');
  await alias.evaluate(({ id, key }) => {
    const state = window.__kiroshiSync.getState();
    state.activeView = 'saved';
    state.savedIds = [id];
    localStorage.setItem(key, JSON.stringify(state));
  }, { id: learnRemoteId, key: STATE_KEY });
  await alias.reload();
  await alias.waitForFunction((id) => {
    const cards = [...document.querySelectorAll('#saved-bank-grid article')];
    return cards.some((el) => el.querySelector('[data-save]')?.getAttribute('data-save') === id
      && el.querySelector('h3')?.textContent === '学习');
  }, learnRemoteId, { timeout: 25000 });
  check('Older deterministic legacy-row save hydrates under its exact id', true);
  const aliasCache = await alias.evaluate(({ id, key }) => {
    const cache = JSON.parse(localStorage.getItem('kiroshi_saved_remote_v1::' + key) || '{}');
    return { has: !!cache[id], saved: window.__kiroshiSync.getState().savedIds };
  }, { id: learnRemoteId, key: STATE_KEY });
  check('Hydrated deterministic alias is persisted for offline use',
    aliasCache.has && aliasCache.saved.includes(learnRemoteId), JSON.stringify(aliasCache));
  await ctxAlias.close();

  // ================= C. offline reload paints immediately =================
  const ctxOff = await browser.newContext();
  const off = await ctxOff.newPage();
  trackErrors(off, 'offline');
  trackRpc(off);
  let offlineRpcSuccess = 0;
  off.on('response', (res) => {
    if (DICT_RPC_RE.test(res.url())) {
      const status = res.status();
      if (status >= 200 && status < 300) offlineRpcSuccess++;
    }
  });
  await ready(off);
  await gotoView(off, 'dictionary');
  await search(off, '桌子');
  await emptyDeck(off);
  check('Deck emptied before offline save', (await bank(off)).length === 0);
  await gotoView(off, 'dictionary');
  // Go back to the dictionary and save: the query is served from the in-memory
  // LRU, so this proves a cached remote card can still be saved.
  check('Remote search card available for offline save', await ensureCard(off, tableId, '桌子'));
  await off.locator(`[data-save="${tableId}"]`).click();
  await gotoView(off, 'saved');
  const preDeck = await bank(off);
  check('Online: 桌子 saved into deck',
    preDeck.length === 1 && preDeck[0].hanzi === '桌子', `deck=${JSON.stringify(preDeck)}`);
  const offlineView = await off.evaluate(() => window.__kiroshiSync.getState().activeView);
  check('activeView persisted as saved before offline', offlineView === 'saved', offlineView);
  const cacheBefore = await off.evaluate((k) => {
    const raw = localStorage.getItem(k);
    return raw ? Object.keys(JSON.parse(raw)).length : -1;
  }, SAVED_CACHE_PREFIX + '::' + STATE_KEY);
  check('Saved-remote payload persisted before offline', cacheBefore === 1, `entries=${cacheBefore}`);

  await ctxOff.setOffline(true);
  offlineRpcSuccess = 0;
  await off.goto(app, { waitUntil: 'domcontentloaded' });
  // Read the DOM as soon as the document is parsed: nothing may wait on network.
  const immediate = await off.evaluate(() => {
    const els = [...document.querySelectorAll('#saved-bank-grid article')];
    const view = document.getElementById('view-saved');
    const cs = view ? getComputedStyle(view) : null;
    return {
      cards: els.map((el) => ({
        hanzi: el.querySelector('h3')?.textContent?.trim() || '',
        pinyin: el.querySelector('p.font-label')?.textContent?.trim() || ''
      })),
      label: document.getElementById('saved-count-label')?.textContent || '',
      view: window.__kiroshiSync?.getState?.().activeView || null,
      visible: !!cs && cs.display !== 'none' && cs.visibility !== 'hidden',
      hanziInDom: (document.getElementById('saved-bank-grid')?.textContent || '').includes('桌子'),
      readyState: document.readyState
    };
  });
  check('Offline reload boots on saved view',
    immediate.view === 'saved', `${immediate.view} / readyState=${immediate.readyState}`);
  check('Offline reload: 桌子 renders IMMEDIATELY in saved bank',
    immediate.cards.some((c) => c.hanzi === '桌子' && /zhuō zi/i.test(c.pinyin)) && immediate.hanziInDom,
    JSON.stringify(immediate.cards));
  check('Offline saved view is visible', immediate.visible, String(immediate.visible));

  await off.locator('.study-tab[data-study-mode="flashcards"]').click();
  const fc = await off.evaluate(() => ({
    hanzi: document.getElementById('fc-front-hanzi')?.textContent?.trim() || '',
    pinyin: document.getElementById('fc-back-pinyin')?.textContent?.trim() || '',
    empty: !document.getElementById('flashcards-empty')?.classList.contains('hidden')
  }));
  check('Offline flashcards render 桌子',
    fc.hanzi === '桌子' && /zhuō zi/i.test(fc.pinyin) && !fc.empty, JSON.stringify(fc));

  await off.locator('.study-tab[data-study-mode="cloze"]').click();
  const cz = await off.evaluate(() => ({
    sentence: document.getElementById('cloze-sentence')?.textContent?.trim() || '',
    hint: document.getElementById('cloze-hint')?.textContent?.trim() || '',
    empty: !document.getElementById('cloze-empty')?.classList.contains('hidden')
  }));
  await off.locator('#cloze-reveal-btn').click();
  const czReveal = await off.evaluate(() => document.getElementById('cloze-feedback')?.textContent?.trim() || '');
  check('Offline cloze is the 桌子 card (reveal shows 桌子)',
    !cz.empty && /桌子/.test(czReveal) && /zhuō zi/i.test(czReveal), `${JSON.stringify(cz)} reveal="${czReveal}"`);
  check('Offline cloze prompt never leaks the answer',
    !cz.empty && !/桌子/.test(cz.sentence) && /___/.test(cz.sentence) && /table; desk/i.test(cz.hint),
    JSON.stringify(cz));

  await off.locator('.study-tab[data-study-mode="audio"]').click();
  const aq = await off.evaluate(() => ({
    options: [...document.querySelectorAll('#aq-options .aq-option')]
      .map((b) => (b.textContent || '').replace(/\s+/g, ' ').trim()),
    empty: !document.getElementById('audio-empty')?.classList.contains('hidden')
  }));
  check('Offline audio quiz renders 桌子 option',
    aq.options.some((t) => t.includes('桌子')) && !aq.empty, JSON.stringify(aq.options));

  check('Offline reload: zero successful dictionary RPCs', offlineRpcSuccess === 0, `successful=${offlineRpcSuccess}`);
  const offState = await off.evaluate(() => window.__kiroshiSync.getState());
  check('Offline deck intact after mode switching', offState.savedIds.includes(tableId));
  await ctxOff.close();

  // ---- C2. paint is never gated on a dictionary RPC (online, RPC hangs) ----
  const ctxHang = await browser.newContext();
  const hang = await ctxHang.newPage();
  trackErrors(hang, 'hang');
  trackRpc(hang);
  await ready(hang);
  await gotoView(hang, 'dictionary');
  await search(hang, '桌子');
  await emptyDeck(hang);
  await gotoView(hang, 'dictionary');
  check('Remote search card available for hang test', await ensureCard(hang, tableId, '桌子'));
  await hang.locator(`[data-save="${tableId}"]`).click();
  await gotoView(hang, 'saved');
  await hang.route('**/rest/v1/rpc/get_dictionary_words**', async (route) => {
    await wait(60000); // never completes inside the test window
    await route.abort().catch(() => {});
  });
  await hang.reload({ waitUntil: 'domcontentloaded' });
  const hangImmediate = await hang.evaluate(() => {
    const els = [...document.querySelectorAll('#saved-bank-grid article')];
    return {
      n: els.length,
      hanzi: els[0]?.querySelector('h3')?.textContent?.trim() || '',
      view: window.__kiroshiSync?.getState?.().activeView || null
    };
  });
  check('Saved bank paints 桌子 without a completed dictionary RPC',
    hangImmediate.n === 1 && hangImmediate.hanzi === '桌子' && hangImmediate.view === 'saved',
    JSON.stringify(hangImmediate));
  await ctxHang.close();

  // ================= D. no silent saved-definition cap =================
  // 350 entries deliberately crosses the 300-entry transient LRU cap: a cap on
  // persistence, or LRU eviction leaking into saved data, would show up here.
  const BIG_N = 350;
  const ctxBig = await browser.newContext();
  const big = await ctxBig.newPage();
  trackErrors(big, 'big');
  trackRpc(big);
  await ready(big);
  const bigInfo = await big.evaluate(({ prefix, stateKey, count }) => {
    const ids = [];
    const defs = {};
    for (let i = 0; i < count; i++) {
      const id = 'cedict_syn' + String(i).padStart(4, '0');
      ids.push(id);
      defs[id] = { id, hanzi: '测' + String(i).padStart(3, '0'), pinyin: 'ce ' + i, hsk: 1, pos: 'WORD', meaning: 'Synthetic entry ' + i, example: '', cloze: '' };
    }
    const state = {
      activeView: 'saved', savedIds: ids, masteredIds: [], readStoryIds: [],
      watchedVideoIds: [], customWords: [], streak: 3, lastActiveDate: '',
      pinyinOn: true, hskLevel: 1
    };
    localStorage.setItem(stateKey, JSON.stringify(state));
    localStorage.setItem(prefix + '::' + stateKey, JSON.stringify(defs));
    return { count: ids.length, cacheKey: prefix + '::' + stateKey };
  }, { prefix: SAVED_CACHE_PREFIX, stateKey: STATE_KEY, count: BIG_N });
  await big.reload();
  await waitFor(big, (n) => !!window.__kiroshiSync && window.__kiroshiSync.getState().savedIds.length === n, BIG_N);
  await big.waitForFunction((n) => document.querySelectorAll('#saved-bank-grid article').length === n, BIG_N, { timeout: 25000 }).catch(() => {});
  const bigDeck = await bank(big);
  check(`${BIG_N} synthetic saved entries all render (crosses 300 LRU, no cap)`,
    bigDeck.length === BIG_N, `rendered=${bigDeck.length}`);
  const bigLabel = (await big.locator('#saved-count-label').textContent())?.trim();
  check(`Deck count label shows ${BIG_N}`, bigLabel === `${BIG_N} IN DECK`, String(bigLabel));
  const bigCache = await big.evaluate((k) => {
    const raw = localStorage.getItem(k);
    return raw ? Object.keys(JSON.parse(raw)).length : -1;
  }, bigInfo.cacheKey);
  check('Persisted defs retain all entries', bigCache === BIG_N, `entries=${bigCache}`);
  const lastDefOk = await big.evaluate((count) => {
    const id = 'cedict_syn' + String(count - 1).padStart(4, '0');
    const card = [...document.querySelectorAll('#saved-bank-grid article')]
      .find((el) => el.querySelector('[data-save]')?.getAttribute('data-save') === id);
    return !!card && (card.querySelector('p.font-body')?.textContent || '').includes('Synthetic entry ' + (count - 1));
  }, BIG_N);
  check('Last-entry payload intact (beyond LRU cap)', lastDefOk);
  await big.locator('#saved-bank-grid [data-save]').first().click();
  await big.waitForTimeout(400);
  const afterRemoveCache = await big.evaluate((k) => {
    const raw = localStorage.getItem(k);
    return raw ? Object.keys(JSON.parse(raw)).length : -1;
  }, bigInfo.cacheKey);
  const afterRemoveDeck = await bank(big);
  check(`Removal keeps remaining ${BIG_N - 1} defs persisted`,
    afterRemoveCache === BIG_N - 1 && afterRemoveDeck.length === BIG_N - 1,
    `cache=${afterRemoveCache} deck=${afterRemoveDeck.length}`);
  await ctxBig.close();

  check('No runtime errors', errors.length === 0, errors.join(' | '));
} catch (e) {
  check('Harness execution', false, e.message + '\n' + (e.stack || ''));
  console.log('PAGE ERRORS:', errors.join(' | '));
} finally {
  await browser.close();
}
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);