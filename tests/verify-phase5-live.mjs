// KIROSHI — Phase 5 saved-AI-work live verification (real Chromium + live Supabase).
//
// Verifies the persistence boundary of public.saved_ai_work (0018) end to end
// without any provider AI call: fixtures are inserted through the real REST
// table as the signed-in user, then the shipped app has to render, restore,
// mutate and delete them.
//
//   * REST insert of one passage + one graded essay as account A, then
//     flushThenPull applies them (get_user_state delta array)
//   * reading view renders the passage (title / Hanzi / English), the read
//     marker round-trips through read_stories, and window.__kiroshiAI reports
//     the same persisted rows
//   * fresh browser context restores the passage, essay answer and grade
//   * editing the answer in the UI persists through the debounce to REST
//   * get_user_state(since) returns a saved_ai_work array and honours the delta
//   * an older updated_at upsert cannot overwrite a newer row (0003 trigger)
//   * deletion through the UI writes tombstones; a second device applies them
//     through get_user_state and never resurrects the rows
//   * RLS: account B can neither read nor update A's rows; anon is denied
//   * the DB (not the client) rejects unknown keys, bad kind and bad score
//   * zero page errors
//
// Only the publishable key already shipped in the HTML + the session tokens the
// app itself obtains are used — no service_role key, no secrets.
//
//   node tests/verify-phase5-live.mjs
//
// Env: CHROME_PATH.

import { chromium } from 'playwright-core';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const app = `file://${resolve(ROOT, 'kiroshi_minimalist_web_dashboard.html')}`;
const url = 'https://pwezmenywetxfxzwhase.supabase.co';
const key = 'sb_publishable_NZV-Coy9AJEr6xBltqTdwg_zHg_n9Zd';
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

if (!existsSync(CHROME)) {
  console.error('No Chrome/Chromium executable found. Set CHROME_PATH.');
  process.exit(2);
}

const results = [];
const errors = [];
const check = (name, value, detail = '') => {
  results.push(!!value);
  console.log(`${value ? 'PASS' : 'FAIL'} ${name}${detail ? ' ' + detail : ''}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const trackErrors = (page, label) => {
  page.on('pageerror', (e) => errors.push(`[${label}] ${e.message}`));
};

// ---------------------------------------------------------------------------
// REST helpers (publishable key + the app's own session token)
// ---------------------------------------------------------------------------

async function fetchRetry(target, init) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await fetch(target, init);
      // Cloudflare/PostgREST occasionally returns a transient 5xx between
      // adjacent valid requests. Retry only those temporary service failures;
      // deterministic 4xx RLS/CHECK responses are the assertions themselves.
      if ((response.status === 520 || response.status === 522 || response.status === 524) && attempt < 3) {
        await response.text().catch(() => {});
        await wait(600 * (attempt + 1));
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await wait(600 * (attempt + 1));
    }
  }
  throw lastError;
}

async function rest(path, token, opts = {}) {
  // The publishable key is the only credential here: as apikey, and as the
  // bearer for the anonymous role when no session token is given. No secrets.
  const headers = { apikey: key, authorization: `Bearer ${token || key}` };
  const init = { method: opts.method || 'GET', headers };
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  if (opts.prefer) headers.prefer = opts.prefer;
  const r = await fetchRetry(`${url}/rest/v1/${path}`, init);
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch (e) { body = text; }
  return { status: r.status, body };
}
const rows = (res) => (Array.isArray(res.body) ? res.body : []);
const insertWork = (token, row) =>
  rest('saved_ai_work', token, { method: 'POST', body: row, prefer: 'return=representation' });
const patchWork = (token, query, row) =>
  rest(`saved_ai_work?${query}`, token, { method: 'PATCH', body: row, prefer: 'return=representation' });
// Exactly what the app's flushQueue sends: an upsert (INSERT ... ON CONFLICT DO
// UPDATE), so the 0003 BEFORE UPDATE trigger runs on the same path production uses.
const upsertWork = (token, row) =>
  rest('saved_ai_work', token, {
    method: 'POST', body: row,
    prefer: 'return=representation,resolution=merge-duplicates'
  });

async function getUserState(token, since) {
  const r = await fetchRetry(`${url}/rest/v1/rpc/get_user_state`, {
    method: 'POST',
    headers: { apikey: key, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(since ? { since } : {})
  });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch (e) { body = text; }
  return { status: r.status, body };
}

async function pollRest(fn, ms = 25000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await fn().catch(() => null);
    if (value) return value;
    await wait(400);
  }
  return null;
}

// ---------------------------------------------------------------------------
// App helpers (sign-up / sign-in copied from verify-phase2-live.mjs)
// ---------------------------------------------------------------------------

async function waitFor(page, fn, arg, ms = 25000) {
  await page.waitForFunction(fn, arg, { timeout: ms });
}
async function ready(page) {
  await page.goto(app);
  await waitFor(page, () => !!window.__kiroshiSync);
  await page.evaluate(() => window.__kiroshiSync.whenReady);
  await page.waitForFunction(() => !!window.__kiroshiSupabase, null, { timeout: 25000 });
}
async function createAccount(page, label = '') {
  let lastErr = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const email = `kiroshi-p5-${Date.now()}-${randomBytes(4).toString('hex')}@example.com`;
    const password = `K!${randomBytes(18).toString('base64url')}a9`;
    // The auth gate is mandatory while signed out: syncAuthGate() opens it on
    // boot, and #app-root is inert behind it, so its own trigger cannot be
    // clicked. Use the dialog the app already shows.
    await page.locator('#auth-modal-backdrop').waitFor({ state: 'visible' });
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
      await page.keyboard.press('Escape').catch(() => {});
      if (attempt < 2) await wait(4000 * (attempt + 1));
    }
  }
  throw new Error(`sign-up failed${label ? ' (' + label + ')' : ''}: ${lastErr}`);
}
async function signIn(page, acct) {
  // Same mandatory gate: it is already open and #app-root is inert while signed out.
  await page.locator('#auth-modal-backdrop').waitFor({ state: 'visible' });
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
async function sessionToken(page) {
  return page.evaluate(() => window.__kiroshiSupabase.auth.getSession().then((r) => r.data.session.access_token));
}
// Repeatedly push the local queue and pull until the predicate holds.
// `full: <userId>` clears the delta cursor before every attempt: fixtures and
// tombstones carry the writing device's clock, which 0003 documents may lag the
// server_time cursor, so a full pull is the only deterministic convergence test.
async function syncUntil(page, fn, arg, { ms = 30000, full = null } = {}) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (full) {
      await page.evaluate((uid) => {
        try { localStorage.removeItem('kiroshi_last_sync_' + uid); } catch (e) {}
      }, full);
    }
    await page.evaluate(() => window.__kiroshiSync.flushThenPull()).catch(() => {});
    await wait(500);
    if (await page.evaluate(fn, arg).catch(() => false)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Fixtures — exact 0018 shapes (copied from ai-generate contract bounds)
// ---------------------------------------------------------------------------

const RUN = Date.now().toString(36) + randomBytes(3).toString('hex');
const passageId = `gen_p5_${RUN}_p`;
const essayId = `gen_p5_${RUN}_e`;
const lwwId = `gen_p5_${RUN}_lww`;

// Two 。 sentences, so aiBuildGeneratedStory's sentence/pinyin count check holds.
const PASSAGE = {
  title: `测试课文 ${RUN}`,
  hanzi: '我学习中文。他是我的朋友。',
  pinyin_lines: ['wǒ xué xí zhōng wén。', 'tā shì wǒ de péng you。'],
  en: 'I study Chinese. He is my friend.',
  size: 'small',
  used_word_ids: ['w1', 'w2']
};
const ESSAY = {
  source: 'The weather is very good today.',
  reference: '今天天气很好。',
  direction: 'en-zh',
  size: 'small',
  words: ['w1', 'w2'],
  answer: '今天天气非常好。',
  grade: {
    score: 88,
    mistakes: [{ excerpt: '非常', correction: '很好', explanation: 'Use 很好 for simple praise.' }],
    feedback: 'Clear and accurate translation.'
  }
};
const ESSAY_UNGRADED = { ...ESSAY, answer: '', grade: null };
const NEW_ANSWER = '今天天气真的很好。';

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
try {
  // ================= A. account A + REST fixtures =================
  const ctxA = await browser.newContext();
  const page = await ctxA.newPage();
  trackErrors(page, 'A');
  await ready(page);
  const acctA = await createAccount(page, 'account A');
  check('Sign-up through UI (account A)', !!acctA.id);
  const tokenA = await sessionToken(page);
  check('Session token available for A (publishable key only)', !!tokenA);

  // Both fixtures are stamped an hour in the past so every later write this suite
  // drives (read marker, essay edit, tombstones) is guaranteed to advance
  // updated_at — 0003 silently skips a write that does not advance it, which
  // would otherwise turn a correct client into a false LWW failure on a host
  // whose clock lags Supabase's.
  const past = new Date(Date.now() - 3600 * 1000).toISOString();
  const insPassage = await insertWork(tokenA, {
    user_id: acctA.id, id: passageId, kind: 'passage', content: PASSAGE, updated_at: past
  });
  const insEssay = await insertWork(tokenA, {
    user_id: acctA.id, id: essayId, kind: 'essay', content: ESSAY, updated_at: past
  });
  check('REST insert accepts a valid passage fixture', insPassage.status === 201,
    `status=${insPassage.status} ${JSON.stringify(insPassage.body)}`);
  check('REST insert accepts a valid graded essay fixture', insEssay.status === 201,
    `status=${insEssay.status} ${JSON.stringify(insEssay.body)}`);

  // The fixtures are backdated (see below), so the sign-up cursor written by
  // onSignedIn's pull already sits past them: pull full state to see them.
  const applied = await syncUntil(page, (ids) => {
    const list = window.__kiroshiSync.getState().savedAiWork || [];
    return ids.every((id) => list.some((r) => r.id === id && !r.deletedAt));
  }, [passageId, essayId], { full: acctA.id });
  check('flushThenPull applies both rows from get_user_state', applied);
  const aWork = await page.evaluate(() => window.__kiroshiSync.getState().savedAiWork);
  const aPassage = aWork.find((r) => r.id === passageId);
  const aEssay = aWork.find((r) => r.id === essayId);
  check('Pulled passage content matches the REST row',
    !!aPassage && aPassage.content.title === PASSAGE.title && aPassage.content.hanzi === PASSAGE.hanzi);
  check('Pulled essay restores answer and grade',
    !!aEssay && aEssay.content.answer === ESSAY.answer && aEssay.content.grade?.score === 88);

  // ================= B. reading render + read marker =================
  await gotoView(page, 'reading');
  const storyBtn = page.locator('#reading-story-list button', { hasText: PASSAGE.title });
  check('Reading list shows the generated passage', (await storyBtn.count()) === 1);
  // Non-fatal: a missing row must fail its own assertion above, not abort the
  // rest of the suite with an unhandled click timeout.
  await storyBtn.first().click().catch(() => {});
  const shown = await page.evaluate(() => ({
    title: document.getElementById('reader-title').textContent,
    // Hanzi spans only: pinyin sits in a sibling span inside each word button,
    // so reader-body.textContent interleaves it and would not match a sentence.
    hanzi: [...document.querySelectorAll('#reader-body .hanzi-font')]
      .map((el) => el.textContent).join(''),
    english: document.getElementById('reader-english').textContent
  }));
  check('Reader renders title / both Hanzi sentences / English',
    shown.title === PASSAGE.title
    && shown.hanzi.includes('我学习中文。') && shown.hanzi.includes('他是我的朋友。')
    && shown.english.includes('I study Chinese'), JSON.stringify(shown));

  await page.locator('#btn-mark-read').click();
  const readSynced = await pollRest(async () => {
    await page.evaluate(() => window.__kiroshiSync.flushThenPull()).catch(() => {});
    const r = await rest(`read_stories?story_id=eq.${passageId}&select=story_id,deleted_at`, tokenA);
    const row = rows(r).find((x) => x.story_id === passageId);
    return row && !row.deleted_at ? row : null;
  });
  check('Read marker persists through read_stories', !!readSynced);
  check('Reader shows COMPLETED after marking read',
    (await page.locator('#btn-mark-read').textContent() || '').includes('COMPLETED'));

  // ================= C. essay render (answer + grade) =================
  await gotoView(page, 'saved');
  await page.locator('#view-saved .study-tab[data-study-mode="essay"]').click();
  const essayRow = page.locator(`[data-essay-saved-row="${essayId}"]`);
  // A missing row must fail its own assertion, not abort the whole suite.
  await essayRow.waitFor({ timeout: 20000 }).catch(() => {});
  check('Saved essays list shows the graded fixture row',
    (await essayRow.count()) === 1 && (await essayRow.textContent() || '').includes('SCORE 88'));
  await page.locator(`[data-essay-saved-open="${essayId}"]`).click().catch(() => {});
  const essayShown = await page.evaluate(() => ({
    answer: document.getElementById('essay-answer').value,
    resultHidden: document.getElementById('essay-result').classList.contains('hidden'),
    score: document.getElementById('essay-score').textContent,
    mistakes: document.getElementById('essay-mistakes').textContent,
    feedback: document.getElementById('essay-feedback').textContent,
    reference: document.getElementById('essay-reference').textContent
  }));
  check('Opening the saved essay restores answer, score, mistakes, reference',
    essayShown.answer === ESSAY.answer && !essayShown.resultHidden
    && essayShown.score.includes('88')
    && essayShown.mistakes.includes('非常') && essayShown.mistakes.includes('很好')
    && essayShown.feedback.includes('Clear and accurate')
    && essayShown.reference.includes('今天天气很好'), JSON.stringify(essayShown));

  // The shipped debug surface must summarise the same persisted rows (kinds,
  // read flag, answered/graded flags) — it is what other phase suites read.
  const aiDebug = await page.evaluate((ids) => {
    const list = window.__kiroshiAI.getState().savedAiWork || [];
    return {
      passage: list.find((r) => r.id === ids.passageId) || null,
      essay: list.find((r) => r.id === ids.essayId) || null,
      readIds: window.__kiroshiAI.getState().generatedReadIds
    };
  }, { passageId, essayId });
  check('Debug state summaries match the persisted rows',
    aiDebug.passage?.kind === 'passage' && aiDebug.passage.read === true
    && aiDebug.essay?.kind === 'essay' && aiDebug.essay.graded === true
    && aiDebug.essay.answered === true && aiDebug.readIds.includes(passageId),
    JSON.stringify(aiDebug));

  // ================= D. fresh context restore =================
  const ctxC = await browser.newContext();
  const pageC = await ctxC.newPage();
  trackErrors(pageC, 'C');
  await ready(pageC);
  await signIn(pageC, acctA);
  const restored = await syncUntil(pageC, ({ ids, storyId }) => {
    const s = window.__kiroshiSync.getState();
    const list = s.savedAiWork || [];
    return ids.every((id) => list.some((r) => r.id === id && !r.deletedAt))
      && s.readStoryIds.includes(storyId);
  }, { ids: [passageId, essayId], storyId: passageId }, { full: acctA.id });
  check('Fresh browser context restores both saved rows and the read marker', restored);

  await gotoView(pageC, 'reading');
  const cStory = pageC.locator('#reading-story-list button', { hasText: PASSAGE.title });
  await cStory.first().waitFor({ timeout: 20000 }).catch(() => {});
  check('Fresh context lists the passage as READ',
    (await cStory.count()) > 0 && (await cStory.first().textContent() || '').includes('READ ✓'));
  await cStory.first().click().catch(() => {});
  check('Fresh context renders the restored passage',
    (await pageC.locator('#reader-english').textContent() || '').includes('I study Chinese'));

  await gotoView(pageC, 'saved');
  await pageC.locator('#view-saved .study-tab[data-study-mode="essay"]').click();
  await pageC.locator(`[data-essay-saved-row="${essayId}"]`).waitFor({ timeout: 20000 }).catch(() => {});
  await pageC.locator(`[data-essay-saved-open="${essayId}"]`).click().catch(() => {});
  const restoredEssay = await pageC.evaluate(() => ({
    answer: document.getElementById('essay-answer').value,
    score: document.getElementById('essay-score').textContent
  }));
  check('Fresh context restores essay answer + grade',
    restoredEssay.answer === ESSAY.answer && restoredEssay.score.includes('88'),
    JSON.stringify(restoredEssay));

  // ================= E. UI edit persists to the real table =================
  await page.locator('#essay-answer').fill(NEW_ANSWER);
  await wait(1000); // ESSAY_ANSWER_DEBOUNCE_MS (600) + save
  const persisted = await pollRest(async () => {
    await page.evaluate(() => window.__kiroshiSync.flushThenPull());
    const r = await rest(`saved_ai_work?id=eq.${essayId}&select=content`, tokenA);
    const row = rows(r)[0];
    return row && row.content.answer === NEW_ANSWER ? row : null;
  });
  check('Answer typed in the UI reaches the saved_ai_work row', !!persisted);
  check('Editing the answer drops the stale grade in the saved row',
    !!persisted && persisted.content.grade === null);

  // ================= F. get_user_state delta behaviour =================
  // Both fixtures were inserted backdated by one hour, and the essay was just
  // edited by the UI. Both rows and both cursors below come from THIS host's
  // clock, so their relative order holds no matter how it drifts from Supabase.
  const sinceOld = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  const sinceNew = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const wideDelta = await getUserState(tokenA, sinceOld);
  const wideRows = wideDelta.body?.saved_ai_work;
  const wideIds = Array.isArray(wideRows) ? wideRows.map((r) => r.id) : [];
  check('get_user_state always returns a saved_ai_work array',
    wideDelta.status === 200 && Array.isArray(wideRows));
  check('Delta since 2h ago includes both rows',
    wideIds.includes(passageId) && wideIds.includes(essayId), JSON.stringify(wideIds));
  const narrowDelta = await getUserState(tokenA, sinceNew);
  const narrowIds = (narrowDelta.body?.saved_ai_work || []).map((r) => r.id);
  check('Delta since 30m ago returns only the newer row (cursor honoured)',
    narrowDelta.status === 200 && Array.isArray(narrowDelta.body?.saved_ai_work)
    && narrowIds.includes(essayId) && !narrowIds.includes(passageId),
    JSON.stringify(narrowIds));
  const futureDelta = await getUserState(tokenA, '2100-01-01T00:00:00Z');
  check('Delta with a future cursor returns an empty saved_ai_work array',
    Array.isArray(futureDelta.body?.saved_ai_work) && futureDelta.body.saved_ai_work.length === 0);

  // ================= G. deletion through the UI writes tombstones =================
  // Click failures are non-fatal: the assertions below still run and report the
  // real cause (a missing row/tombstone) instead of an aborting timeout.
  await gotoView(page, 'reading');
  await page.locator('#reading-story-list button', { hasText: PASSAGE.title }).first().click().catch(() => {});
  await page.locator('#reader-delete-btn').click().catch(() => {});
  await gotoView(page, 'saved');
  await page.locator('#view-saved .study-tab[data-study-mode="essay"]').click();
  await page.locator(`[data-essay-saved-delete="${essayId}"]`).click().catch(() => {});

  const tombstones = await pollRest(async () => {
    await page.evaluate(() => window.__kiroshiSync.flushThenPull());
    const r = await rest(`saved_ai_work?select=id,deleted_at&user_id=eq.${acctA.id}`, tokenA);
    const list = rows(r);
    const p = list.find((x) => x.id === passageId);
    const e = list.find((x) => x.id === essayId);
    return p?.deleted_at && e?.deleted_at ? { p, e } : null;
  });
  check('UI deletion writes a passage tombstone', !!tombstones?.p);
  check('UI deletion writes an essay tombstone', !!tombstones?.e);
  check('Deleting the passage also tombstones its read marker',
    !!(await pollRest(async () => {
      await page.evaluate(() => window.__kiroshiSync.flushThenPull()).catch(() => {});
      const r = await rest(`read_stories?story_id=eq.${passageId}&select=deleted_at`, tokenA);
      return rows(r)[0]?.deleted_at ? true : null;
    })));
  const afterDelete = await page.evaluate(() => {
    const list = window.__kiroshiSync.getState().savedAiWork || [];
    return {
      deleted: list.filter((r) => r.deletedAt).map((r) => r.id)
    };
  });
  check('Deleted rows stay in local state as tombstones',
    afterDelete.deleted.includes(passageId) && afterDelete.deleted.includes(essayId),
    JSON.stringify(afterDelete.deleted));
  // Re-render the reader from state, so this is not reading a stale panel.
  await gotoView(page, 'reading');
  check('Deleted passage leaves the reading list',
    (await page.locator('#reading-story-list button', { hasText: PASSAGE.title }).count()) === 0);

  const tombDelta = await getUserState(tokenA, '2000-01-01T00:00:00Z');
  const tombRows = tombDelta.body?.saved_ai_work || [];
  check('get_user_state delta returns the tombstones',
    tombRows.some((r) => r.id === passageId && r.deleted_at)
    && tombRows.some((r) => r.id === essayId && r.deleted_at));

  // ================= H. second device applies the tombstones =================
  // Full pull: the cursor is a server timestamp while the tombstones carry the
  // writing device's clock, and 0003 documents that a lagging device clock can
  // fall behind it. A fresh device has no cursor and must converge regardless.
  const cApplied = await syncUntil(pageC, (ids) => {
    const list = window.__kiroshiSync.getState().savedAiWork || [];
    return ids.every((id) => list.some((r) => r.id === id && !!r.deletedAt));
  }, [passageId, essayId], { full: acctA.id });
  check('Second device converges on the tombstone delta', cApplied);
  await gotoView(pageC, 'reading');
  check('Tombstoned passage is not resurrected on the second device',
    (await pageC.locator('#reading-story-list button', { hasText: PASSAGE.title }).count()) === 0);
  await gotoView(pageC, 'saved');
  await pageC.locator('#view-saved .study-tab[data-study-mode="essay"]').click();
  const essayListEmpty = await pageC.evaluate(() => ({
    rows: document.querySelectorAll('#essay-saved-list [data-essay-saved-row]').length,
    text: document.getElementById('essay-saved-list').textContent
  }));
  check('Tombstoned essay is not resurrected on the second device',
    essayListEmpty.rows === 0 && essayListEmpty.text.includes('NO SAVED ESSAYS'),
    JSON.stringify(essayListEmpty));

  // ================= I. RLS: account B and anon =================
  const ctxB = await browser.newContext();
  const pageB = await ctxB.newPage();
  trackErrors(pageB, 'B');
  await ready(pageB);
  const acctB = await createAccount(pageB, 'account B');
  const tokenB = await sessionToken(pageB);
  check('Sign-up through UI (account B)', !!acctB.id && !!tokenB);

  const bRead = await rest('saved_ai_work?select=id,user_id,deleted_at', tokenB);
  check('B cannot read any saved_ai_work row via RLS',
    bRead.status === 200 && rows(bRead).length === 0, JSON.stringify(bRead.body));
  const bReadA = await rest(`saved_ai_work?select=id&user_id=eq.${acctA.id}`, tokenB);
  check('B cannot read A rows even when filtering on user_id',
    bReadA.status === 200 && rows(bReadA).length === 0);
  const bUpdate = await patchWork(tokenB, `id=eq.${passageId}`, { deleted_at: null, updated_at: new Date().toISOString() });
  // RLS makes the row invisible to B, so the update affects no rows: PostgREST
  // answers 204/200+[] (or 404 when it reports no match). No row is returned.
  check('B cannot update an A row',
    (bUpdate.status < 300 && rows(bUpdate).length === 0) || bUpdate.status === 404,
    `status=${bUpdate.status} ${JSON.stringify(bUpdate.body)}`);
  const bInsert = await insertWork(tokenB, { user_id: acctA.id, id: `gen_p5_${RUN}_b`, kind: 'passage', content: PASSAGE });
  check('B cannot insert a row owned by A', bInsert.status >= 400 && bInsert.status < 500,
    `status=${bInsert.status} ${JSON.stringify(bInsert.body)}`);
  const aStill = await rest(`saved_ai_work?id=eq.${passageId}&select=deleted_at`, tokenA);
  check('A row is unchanged after B update attempt', !!rows(aStill)[0]?.deleted_at);

  const anonRead = await rest('saved_ai_work?select=id', null);
  // 0018 revokes table access from anon, so a permission error is expected; an
  // empty 200 would also be safe. Any A row leaking to anon fails this.
  check('Anon cannot read saved_ai_work rows',
    anonRead.status >= 400 || rows(anonRead).length === 0,
    `status=${anonRead.status} rows=${rows(anonRead).length}`);
  const anonInsert = await rest('saved_ai_work', null, {
    method: 'POST',
    body: { user_id: acctA.id, id: `gen_p5_${RUN}_anon`, kind: 'passage', content: PASSAGE }
  });
  check('Anon is denied saved_ai_work insert', anonInsert.status >= 400,
    `status=${anonInsert.status}`);

  // The app's own channel: B's get_user_state must return no A work either.
  const bState = await getUserState(tokenB);
  const bWorkIds = (bState.body?.saved_ai_work || []).map((r) => r.id);
  check('B get_user_state returns no A work', bState.status === 200
    && !bWorkIds.includes(passageId) && !bWorkIds.includes(essayId),
    JSON.stringify(bWorkIds));

  // ================= J. DB-level content validation =================
  // Exactly the six valid passage keys plus one extra: key count 7 fails the
  // validator's exact-key-set check (unknown-key rejection, not a missing field).
  const unknownKey = {
    title: PASSAGE.title, hanzi: PASSAGE.hanzi, pinyin_lines: PASSAGE.pinyin_lines,
    en: PASSAGE.en, size: 'small', used_word_ids: ['w1'], extra_field: 'x'
  };
  const badKind = `${RUN}_badkind`;
  const badUnknown = `${RUN}_unknown`;
  const badScore = `${RUN}_score`;
  const badScoreType = `${RUN}_scoretype`;
  const rejects = await Promise.all([
    insertWork(tokenA, { user_id: acctA.id, id: badUnknown, kind: 'passage', content: unknownKey }),
    insertWork(tokenA, { user_id: acctA.id, id: badKind, kind: 'graded', content: ESSAY }),
    insertWork(tokenA, {
      user_id: acctA.id, id: badScore, kind: 'essay',
      content: { ...ESSAY_UNGRADED, grade: { ...ESSAY.grade, score: 101 } }
    }),
    insertWork(tokenA, {
      user_id: acctA.id, id: badScoreType, kind: 'essay',
      content: { ...ESSAY_UNGRADED, grade: { ...ESSAY.grade, score: 88.5 } }
    })
  ]);
  const isCheckReject = (r) => r.status >= 400 && r.status < 500 && r.body?.code === '23514';
  check('DB rejects a passage with an unknown key', isCheckReject(rejects[0]),
    `status=${rejects[0].status} ${JSON.stringify(rejects[0].body)}`);
  check('DB rejects an unknown kind', isCheckReject(rejects[1]));
  check('DB rejects a grade score above 100', isCheckReject(rejects[2]));
  check('DB rejects a non-integer grade score', isCheckReject(rejects[3]));
  // These ids must not exist. A GET is enough to prove it; if a validator ever
  // regressed and one got through, tombstone it so this run leaves nothing live.
  const strayList = [badUnknown, badKind, badScore, badScoreType].join(',');
  const stray = await rest(`saved_ai_work?select=id&id=in.(${strayList})`, tokenA);
  check('Invalid rows never exist', stray.status === 200 && rows(stray).length === 0,
    `status=${stray.status} rows=${JSON.stringify(stray.body)}`);
  if (rows(stray).length > 0) {
    await patchWork(tokenA, `id=in.(${strayList})`, {
      deleted_at: new Date().toISOString(),
      updated_at: new Date(Date.now() + 2000).toISOString()
    });
  }

  // ================= K. 0003 LWW guard blocks an older upsert =================
  // A throwaway row with a DISTINCT title (a same-titled row would show up in
  // the reader if any later pull happened to apply it). The stale write is a
  // real upsert on (user_id, id) — the same statement the app's queue issues.
  const lwwTitle = `lww-newer-${RUN}`;
  const lwwNew = new Date().toISOString();
  const lwwOld = new Date(Date.now() - 60000).toISOString();
  const lwwInsert = await upsertWork(tokenA, {
    user_id: acctA.id, id: lwwId, kind: 'passage',
    content: { ...PASSAGE, title: lwwTitle }, updated_at: lwwNew
  });
  check('LWW fixture upserted with a client timestamp', lwwInsert.status === 201,
    `status=${lwwInsert.status} ${JSON.stringify(lwwInsert.body)}`);
  const older = await upsertWork(tokenA, {
    user_id: acctA.id, id: lwwId, kind: 'passage',
    content: { ...PASSAGE, title: 'stale overwrite' }, updated_at: lwwOld
  });
  const afterLww = await rest(`saved_ai_work?id=eq.${lwwId}&select=content,updated_at`, tokenA);
  check('Older updated_at upsert does not overwrite a newer row',
    older.status < 300 && rows(afterLww)[0]?.content?.title === lwwTitle,
    `status=${older.status} stored=${JSON.stringify(afterLww.body)}`);

  // ================= L. anonymous work is claimed once =================
  // Seed only the anonymous storage scope, then sign up through the real UI.
  // This exercises the shipped claim path rather than inserting as the user.
  const ctxClaim = await browser.newContext();
  const claimPage = await ctxClaim.newPage();
  trackErrors(claimPage, 'claim');
  await claimPage.addInitScript(({ id, content }) => {
    localStorage.setItem('kiroshi_zh_dashboard_v2', JSON.stringify({
      savedAiWork: [{ id, kind: 'passage', content, updatedAt: Date.now() }]
    }));
  }, { id: `gen_p5_${RUN}_claim`, content: PASSAGE });
  await ready(claimPage);
  const claimId = `gen_p5_${RUN}_claim`;
  check('Anonymous generated work renders locally before sign-up',
    await claimPage.evaluate((id) => window.__kiroshiAI.getState().savedWorkIds.includes(id), claimId));
  const acctClaim = await createAccount(claimPage, 'claim account');
  const tokenClaim = await sessionToken(claimPage);
  const claimed = await pollRest(async () => {
    await claimPage.evaluate(() => window.__kiroshiSync.flushThenPull());
    const r = await rest(`saved_ai_work?id=eq.${claimId}&select=id,content,deleted_at`, tokenClaim);
    const row = rows(r)[0];
    return row && !row.deleted_at && row.content.title === PASSAGE.title ? row : null;
  });
  check('Sign-up claims anonymous generated work into the real account', !!claimed);
  check('Claimed work stays in the new account scope',
    await claimPage.evaluate(({ id, uid }) => window.__kiroshiAI.getState().savedWorkIds.includes(id)
      && window.__kiroshiIsolation.activeKey() === 'kiroshi_zh_dashboard_v2_u_' + uid,
    { id: claimId, uid: acctClaim.id }));
  await patchWork(tokenClaim, `id=eq.${claimId}`, {
    deleted_at: new Date(Date.now() + 2000).toISOString(),
    updated_at: new Date(Date.now() + 2000).toISOString()
  });
  await ctxClaim.close();

  // ================= M. cleanup own test rows =================
  // Accounts cannot be deleted with the publishable key. The passage, essay and
  // read-marker rows are already tombstoned by the UI path above; only the LWW
  // fixture (never pulled into the UI) still needs a tombstone. Nothing outside
  // this run's ids is touched.
  const cleanup = await patchWork(tokenA, `id=eq.${lwwId}`, {
    // +1s so the write strictly advances updated_at (0003 skips a same-ms row).
    deleted_at: new Date(Date.now() + 1000).toISOString(),
    updated_at: new Date(Date.now() + 1000).toISOString()
  });
  const lwwFinal = await rest(`saved_ai_work?id=eq.${lwwId}&select=deleted_at`, tokenA);
  check('Cleanup tombstones only this run\'s own row',
    cleanup.status < 300 && !!rows(lwwFinal)[0]?.deleted_at,
    `status=${cleanup.status} deleted_at=${rows(lwwFinal)[0]?.deleted_at}`);

  // Suite-wide: every row this run created must now be a tombstone.
  const aLeft = await rest(`saved_ai_work?select=id,deleted_at&user_id=eq.${acctA.id}`, tokenA);
  const aLive = rows(aLeft).filter((r) => !r.deleted_at).map((r) => r.id);
  check('No live test rows left behind for A', aLive.length === 0, JSON.stringify(aLive));

  check('No page errors across all browser contexts', errors.length === 0, errors.join(' | '));
  await ctxB.close();
  await ctxC.close();
  await ctxA.close();
} catch (e) {
  check('Harness execution', false, e.message + '\n' + (e.stack || ''));
  console.log('PAGE ERRORS:', errors.join(' | '));
} finally {
  await browser.close();
}
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);