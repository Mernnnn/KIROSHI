// KIROSHI — Phase 4 AI contract verification.
//
// Pure unit assertions against supabase/functions/ai-generate/contract.mjs:
// request validation (every bounded reason), prompt building (level constraint
// + strict JSON demand) and output validation (valid fixtures pass; every
// failure mode rejected; HSK length-band boundaries at 8/15/12/25).
// No network, no database, no dependencies.
//
//   node tests/verify-ai-contract.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  DAILY_USER_CAP,
  MAX_REQUEST_BYTES,
  MAX_TOPIC_CHARS,
  MAX_USER_ID_CHARS,
  MAX_WORD_ID_CHARS,
  TASKS,
  buildPrompt,
  countSentences,
  contextDigest,
  isChineseOnly,
  isPinyinToned,
  parseBearerToken,
  sentenceBand,
  validateAiOutput,
  validateGenerateRequest,
} from '../supabase/functions/ai-generate/contract.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..');
const CONTRACT_PATH = join(ROOT, 'supabase', 'functions', 'ai-generate', 'contract.mjs');
const CONTRACT_SRC = readFileSync(CONTRACT_PATH, 'utf8');

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`FAIL ${name}\n     ${error.message}`);
  }
}

const hanCount = (value) => (value.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) ?? []).length;

const wordRequest = {
  task: 'sentence',
  hsk_level: 2,
  word_id: 'cedict-12345',
  hanzi: '苹果',
  pinyin: 'píng guǒ',
  meaning: 'apple',
};

// ---------------------------------------------------------------------------
// 1. Request validation: every bounded reason
// ---------------------------------------------------------------------------

test('contract exports the enum and bounds', () => {
  assert.deepEqual([...TASKS], ['sentence', 'cloze', 'passage']);
  assert.equal(DAILY_USER_CAP, 30);
  assert.equal(MAX_REQUEST_BYTES, 2048);
  assert.equal(MAX_WORD_ID_CHARS, 200);
  assert.equal(MAX_TOPIC_CHARS, 60);
  assert.equal(MAX_USER_ID_CHARS, 100);
});

test('valid word request normalizes to a word_id cache key', () => {
  const result = validateGenerateRequest(wordRequest);
  assert.equal(result.valid, true);
  assert.equal(result.task, 'sentence');
  assert.equal(result.hskLevel, 2);
  assert.equal(result.wordKey, 'cedict-12345');
  assert.equal(result.userId, 'anon');
  assert.deepEqual(result.context, { hanzi: '苹果', pinyin: 'píng guǒ', meaning: 'apple' });
});

test('valid passage request keys on topic and allows topic to replace word_id', () => {
  const viaTopic = validateGenerateRequest({ task: 'passage', hsk_level: 4, topic: '旅行' });
  assert.equal(viaTopic.valid, true);
  assert.equal(viaTopic.wordKey, 'topic:旅行');
  assert.deepEqual(viaTopic.context, { topic: '旅行' });

  const viaWordId = validateGenerateRequest({ task: 'passage', hsk_level: 4, word_id: '城市生活' });
  assert.equal(viaWordId.valid, true);
  assert.equal(viaWordId.wordKey, 'topic:城市生活');
});

test('request reasons: not_object / bad_task / bad_hsk_level', () => {
  assert.equal(validateGenerateRequest(null).reason, 'not_object');
  assert.equal(validateGenerateRequest('x').reason, 'not_object');
  assert.equal(validateGenerateRequest({ ...wordRequest, task: 'story' }).reason, 'bad_task');
  for (const hsk of [0, 7, 2.5, '2', undefined]) {
    assert.equal(
      validateGenerateRequest({ ...wordRequest, hsk_level: hsk }).reason,
      'bad_hsk_level',
      String(hsk),
    );
  }
});

test('request reasons: bad_user_id bounds', () => {
  assert.equal(
    validateGenerateRequest({ ...wordRequest, user_id: 'u'.repeat(101) }).reason,
    'bad_user_id',
  );
  assert.equal(validateGenerateRequest({ ...wordRequest, user_id: '   ' }).reason, 'bad_user_id');
  const ok = validateGenerateRequest({ ...wordRequest, user_id: 'user-1' });
  assert.equal(ok.valid, true);
  assert.equal(ok.userId, 'user-1');
  assert.equal(validateGenerateRequest({ ...wordRequest, user_id: 'a'.repeat(100) }).valid, true);
});

test('request reasons: bad_word_id and bad_topic bounds', () => {
  assert.equal(validateGenerateRequest({ ...wordRequest, word_id: '' }).reason, 'bad_word_id');
  assert.equal(validateGenerateRequest({ ...wordRequest, word_id: '   ' }).reason, 'bad_word_id');
  assert.equal(
    validateGenerateRequest({ ...wordRequest, word_id: 'x'.repeat(201) }).reason,
    'bad_word_id',
  );
  assert.equal(validateGenerateRequest({ task: 'passage', hsk_level: 1 }).reason, 'bad_topic');
  assert.equal(
    validateGenerateRequest({ task: 'passage', hsk_level: 1, topic: 'x'.repeat(61) }).reason,
    'bad_topic',
  );
  assert.equal(
    validateGenerateRequest({ task: 'passage', hsk_level: 1, topic: 'x'.repeat(60) }).valid,
    true,
  );
});

test('request reasons: bad_word_context bounds', () => {
  assert.equal(
    validateGenerateRequest({ ...wordRequest, hanzi: 'x'.repeat(101) }).reason,
    'bad_word_context',
  );
});

test('word tasks require a non-empty hanzi context', () => {
  assert.equal(
    validateGenerateRequest({ ...wordRequest, hanzi: undefined }).reason,
    'missing_word_context',
  );
  assert.equal(
    validateGenerateRequest({ ...wordRequest, hanzi: '   ' }).reason,
    'missing_word_context',
  );
});

test('parseBearerToken accepts exactly one token and rejects junk', () => {
  assert.equal(parseBearerToken('Bearer abc.def'), 'abc.def');
  assert.equal(parseBearerToken('bearer  token '), 'token');
  assert.equal(parseBearerToken('Basic abc'), null);
  assert.equal(parseBearerToken('Bearer'), null);
  assert.equal(parseBearerToken('Bearer a b'), null);
  assert.equal(parseBearerToken(''), null);
  assert.equal(parseBearerToken(null), null);
});

test('contextDigest is a stable 32-hex prefix that changes with the context', async () => {
  const base = { hanzi: '苹果', pinyin: 'píng guǒ', meaning: 'apple' };
  const a = await contextDigest(base);
  const b = await contextDigest({ ...base, hanzi: ' 苹果 ', meaning: ' apple ' });
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.equal(a, b, 'same canonical context → same digest');
  const changed = await contextDigest({ ...base, meaning: 'a pome fruit' });
  assert.notEqual(a, changed);
  assert.equal(changed.length, 32);
});

// ---------------------------------------------------------------------------
// 2. Prompt building
// ---------------------------------------------------------------------------

test('sentence prompt carries the level ceiling, length band and JSON demand', () => {
  const request = validateGenerateRequest(wordRequest);
  const { system, user } = buildPrompt(request, request.context);
  assert.match(system, /HSK 2/);
  assert.match(system, /8-15/);
  assert.match(system, /simplified/i);
  assert.match(system, /STRICT JSON/);
  assert.match(system, /"hanzi"/);
  assert.match(system, /"cloze"/);
  assert.equal(/"pinyin_lines"/.test(system), false);
  assert.match(user, /HSK 2/);
  assert.match(user, /苹果/);
  assert.match(user, /píng guǒ/);
  assert.match(user, /apple/);
});

test('HSK 4-6 prompt uses the 12-25 band', () => {
  const request = validateGenerateRequest({ ...wordRequest, hsk_level: 5 });
  const { system } = buildPrompt(request, request.context);
  assert.match(system, /12-25/);
  assert.equal(/8-15/.test(system), false);
});

test('cloze prompt demands the target appears in the cloze field', () => {
  const request = validateGenerateRequest({ ...wordRequest, task: 'cloze' });
  const { system, user } = buildPrompt(request, request.context);
  assert.match(system, /"cloze" field must contain the target/);
  assert.match(user, /cloze/);
});

test('passage prompt uses 80-200 and demands pinyin_lines parallel to sentences', () => {
  const request = validateGenerateRequest({ task: 'passage', hsk_level: 3, topic: '旅行' });
  const { system, user } = buildPrompt(request, request.context);
  assert.match(system, /80-200/);
  assert.match(system, /"pinyin_lines"/);
  assert.match(system, /"title"/);
  assert.match(user, /旅行/);
  assert.match(user, /passage/);
});

// ---------------------------------------------------------------------------
// 3. Output validation: helpers
// ---------------------------------------------------------------------------

test('lane helpers: chinese-only, toned pinyin, band, sentence count', () => {
  assert.equal(isChineseOnly('我吃苹果。'), true);
  assert.equal(isChineseOnly('我吃 apple'), false);
  assert.equal(isChineseOnly('我吃2个'), false);
  assert.equal(isChineseOnly(''), false);

  assert.equal(isPinyinToned('wǒ chī'), true);
  assert.equal(isPinyinToned('wo chi'), false);
  assert.equal(isPinyinToned('de'), true); // single neutral syllable
  assert.equal(isPinyinToned('wǒ de'), true);
  assert.equal(isPinyinToned(''), false);

  assert.deepEqual(sentenceBand('sentence', 3), [8, 15]);
  assert.deepEqual(sentenceBand('cloze', 4), [12, 25]);
  assert.deepEqual(sentenceBand('passage', 6), [80, 200]);

  assert.equal(countSentences('我吃苹果。你吃苹果！'), 2);
});

// ---------------------------------------------------------------------------
// 4. Output validation: valid fixtures
// ---------------------------------------------------------------------------

test('valid sentence fixture passes', () => {
  const item = {
    hanzi: '我每天吃一个苹果。',
    pinyin: 'wǒ měi tiān chī yí gè píng guǒ.',
    meaning: 'I eat an apple every day.',
    cloze: '我每天吃一个苹果。',
    en: 'I eat an apple every day.',
  };
  assert.equal(hanCount(item.hanzi), 8);
  const result = validateAiOutput('sentence', 2, item);
  assert.equal(result.valid, true, result.reason);
  assert.equal(result.item.hanzi, item.hanzi);
  assert.equal(result.item.en, item.en);
});

test('valid cloze fixture passes when the target appears', () => {
  const item = {
    hanzi: '我每天早上都吃一个苹果。',
    pinyin: 'wǒ měi tiān zǎo shang dōu chī yí gè píng guǒ.',
    meaning: 'I eat an apple every morning.',
    cloze: '我每天早上都吃一个苹果。',
  };
  const result = validateAiOutput('cloze', 2, item, '苹果');
  assert.equal(result.valid, true, result.reason);
});

test('valid passage fixture passes with matching pinyin_lines', () => {
  const hanzi = '今天天气非常好，我和朋友一起去了城市里最大的公园。' +
    '我们在公园里看到很多漂亮的花，也听到很多小鸟在树上唱歌。' +
    '中午的时候，我们坐在大树下面吃午饭，还喝了一点儿茶。' +
    '下午我们慢慢走回家，路上买了一些水果和面包。' +
    '这一天我们玩得非常开心，希望下个周末还可以再来这里。';
  const item = {
    title: '去公园玩',
    hanzi,
    pinyin_lines: [
      'jīn tiān tiān qì fēi cháng hǎo, wǒ hé péng you yì qǐ qù le chéng shì lǐ zuì dà de gōng yuán.',
      'wǒ men zài gōng yuán lǐ kàn dào hěn duō piào liang de huā, yě tīng dào hěn duō xiǎo niǎo zài shù shàng chàng gē.',
      'zhōng wǔ de shí hou, wǒ men zuò zài dà shù xià miàn chī wǔ fàn, hái hē le yì diǎnr chá.',
      'xià wǔ wǒ men màn man zǒu huí jiā, lù shàng mǎi le yì xiē shuǐ guǒ hé miàn bāo.',
      'zhè yì tiān wǒ men wán de fēi cháng kāi xīn, xī wàng xià gè zhōu mò hái kě yǐ zài lái zhè lǐ.',
    ],
    en: 'The weather was great and I went to the biggest park in the city with a friend.',
  };
  assert.ok(hanCount(hanzi) >= 80 && hanCount(hanzi) <= 200, String(hanCount(hanzi)));
  assert.equal(countSentences(hanzi), 5);
  const result = validateAiOutput('passage', 3, item);
  assert.equal(result.valid, true, result.reason);
  assert.equal(result.item.pinyin_lines.length, 5);
});

// ---------------------------------------------------------------------------
// 5. Output validation: failure modes
// ---------------------------------------------------------------------------

const baseSentence = () => ({
  hanzi: '我每天吃一个苹果。',
  pinyin: 'wǒ měi tiān chī yí gè píng guǒ.',
  meaning: 'I eat an apple every day.',
  cloze: '我每天吃一个苹果。',
});

test('rejects Latin characters in hanzi', () => {
  const item = { ...baseSentence(), hanzi: '我每天吃apple。' };
  assert.equal(validateAiOutput('sentence', 2, item).reason, 'hanzi_not_chinese');
});

test('rejects digits in hanzi', () => {
  const item = { ...baseSentence(), hanzi: '我每天吃2个苹果。' };
  assert.equal(validateAiOutput('sentence', 2, item).reason, 'hanzi_not_chinese');
});

test('rejects missing tone marks', () => {
  const item = { ...baseSentence(), pinyin: 'wo mei tian chi yi ge ping guo' };
  assert.equal(validateAiOutput('sentence', 2, item).reason, 'pinyin_not_toned');
});

test('rejects an empty English meaning', () => {
  const item = { ...baseSentence(), meaning: '   ' };
  assert.equal(validateAiOutput('sentence', 2, item).reason, 'meaning_missing');
});

test('rejects a sentence outside the HSK band (too short / too long)', () => {
  const short = { ...baseSentence(), hanzi: '我吃苹果。' }; // 4 Han
  assert.equal(validateAiOutput('sentence', 2, short).reason, 'length_out_of_band');
  const long = {
    ...baseSentence(),
    hanzi: '我每天早上都很想吃一个苹果和面包还有牛奶。', // >15 Han
  };
  assert.equal(validateAiOutput('sentence', 2, long).reason, 'length_out_of_band');
});

test('rejects a cloze that does not contain the target', () => {
  const item = { ...baseSentence(), cloze: '我每天吃一个香蕉。' };
  assert.equal(validateAiOutput('cloze', 2, item, '苹果').reason, 'cloze_missing_target');
});

test('cloze target must appear exactly once in the sentence', () => {
  // Target appears twice in the sentence: mask boundary is ambiguous.
  const twice = {
    hanzi: '我吃苹果他也吃苹果。',
    pinyin: 'wǒ chī píng guǒ tā yě chī píng guǒ.',
    meaning: 'x',
    cloze: '我吃苹果他也吃苹果。',
  };
  assert.equal(validateAiOutput('cloze', 2, twice, '苹果').reason, 'target_repeated');
});

test('sentence task also enforces the target exactly once', () => {
  const missing = {
    hanzi: '我每天吃一个香蕉。',
    pinyin: 'wǒ měi tiān chī yí gè xiāng jiāo.',
    meaning: 'I eat a banana daily.',
    cloze: '我每天吃一个香蕉。',
  };
  assert.equal(validateAiOutput('sentence', 2, missing, '苹果').reason, 'missing_target');

  const twice = {
    hanzi: '我吃苹果他也吃苹果。',
    pinyin: 'wǒ chī píng guǒ tā yě chī píng guǒ.',
    meaning: 'x',
    cloze: '我吃苹果他也吃苹果。',
  };
  assert.equal(validateAiOutput('sentence', 2, twice, '苹果').reason, 'target_repeated');

  const once = {
    hanzi: '我每天吃一个苹果呀。',
    pinyin: 'wǒ měi tiān chī yí gè píng guǒ ya.',
    meaning: 'I eat an apple daily.',
    cloze: '我每天吃一个苹果呀。',
  };
  assert.equal(validateAiOutput('sentence', 2, once, '苹果').valid, true);
});

test('rejects a passage with pinyin_lines not parallel to sentences', () => {
  const hanzi = '今天天气非常好，我和朋友一起去了城市里最大的公园。' +
    '我们在公园里看到很多漂亮的花，也听到很多小鸟在树上唱歌。' +
    '中午的时候，我们坐在大树下面吃午饭，还喝了一点儿茶。' +
    '下午我们慢慢走回家，路上买了一些水果和面包。' +
    '这一天我们玩得非常开心，希望下个周末还可以再来这里。';
  const item = {
    title: '去公园玩',
    hanzi,
    pinyin_lines: ['jīn tiān tiān qì fēi cháng hǎo.'],
    en: 'The weather was great.',
  };
  assert.equal(validateAiOutput('passage', 3, item).reason, 'pinyin_lines_mismatch');
});

test('rejects a passage outside 80-200 Han characters', () => {
  const item = {
    title: '短',
    hanzi: '今天天气很好。',
    pinyin_lines: ['jīn tiān tiān qì hěn hǎo.'],
    en: 'Nice weather.',
  };
  assert.equal(validateAiOutput('passage', 3, item).reason, 'length_out_of_band');
});

test('rejects malformed shapes and bad task/level', () => {
  assert.equal(validateAiOutput('sentence', 2, null).reason, 'not_object');
  assert.equal(validateAiOutput('sentence', 2, []).reason, 'not_object');
  assert.equal(validateAiOutput('nope', 2, baseSentence()).reason, 'bad_task');
  assert.equal(validateAiOutput('sentence', 9, baseSentence()).reason, 'bad_hsk_level');
  assert.equal(validateAiOutput('sentence', 2, { ...baseSentence(), hanzi: '' }).reason, 'hanzi_missing');
  assert.equal(validateAiOutput('sentence', 2, { ...baseSentence(), cloze: '' }).reason, 'cloze_missing');
});

// ---------------------------------------------------------------------------
// 6. HSK length-band boundaries: 8 / 15 / 12 / 25 characters
// ---------------------------------------------------------------------------

test('HSK 1-3 band boundaries: 8 and 15 inclusive, 7 and 16 rejected', () => {
  const mk = (hanzi) => ({
    hanzi,
    pinyin: 'wǒ chī píng guǒ.',
    meaning: 'x',
    cloze: hanzi,
  });
  const eight = '我每天吃一个苹果'; // 8
  const fifteen = '我今天早上真的很想吃一个红苹果'; // 15
  assert.equal(hanCount(eight), 8);
  assert.equal(hanCount(fifteen), 15);
  assert.equal(validateAiOutput('sentence', 3, mk(eight)).valid, true);
  assert.equal(validateAiOutput('sentence', 3, mk(fifteen)).valid, true);

  const seven = '我每天吃个苹果'; // 7
  assert.equal(hanCount(seven), 7);
  assert.equal(validateAiOutput('sentence', 3, mk(seven)).reason, 'length_out_of_band');
  const sixteen = '我今天早上真的非常想吃一个红苹果'; // 16
  assert.equal(hanCount(sixteen), 16);
  assert.equal(validateAiOutput('sentence', 3, mk(sixteen)).reason, 'length_out_of_band');
});

test('HSK 4-6 band boundaries: 12 and 25 inclusive, 11 and 26 rejected', () => {
  const mk = (hanzi) => ({
    hanzi,
    pinyin: 'wǒ chī píng guǒ.',
    meaning: 'x',
    cloze: hanzi,
  });
  const twelve = '虽然今天很累但是我还是去学习'; // 13? verify below
  assert.ok(hanCount(twelve) >= 12, String(hanCount(twelve)));
  // Construct exact boundaries from repeated Han: deterministic counts.
  const eleven = '一'.repeat(11);
  const twelve2 = '二'.repeat(12);
  const twentyfive = '三'.repeat(25);
  const twentysix = '四'.repeat(26);
  assert.equal(validateAiOutput('sentence', 4, mk(twelve2)).valid, true);
  assert.equal(validateAiOutput('sentence', 4, mk(twentyfive)).valid, true);
  assert.equal(
    validateAiOutput('sentence', 4, mk(eleven)).reason,
    'length_out_of_band',
  );
  assert.equal(
    validateAiOutput('sentence', 4, mk(twentysix)).reason,
    'length_out_of_band',
  );
});

// ---------------------------------------------------------------------------
// 7. Static contract hygiene
// ---------------------------------------------------------------------------

test('contract has no Node or Deno globals', () => {
  for (const forbidden of ['process.', 'require(', 'Buffer.', 'Deno.']) {
    assert.equal(CONTRACT_SRC.includes(forbidden), false, forbidden);
  }
});

// ---------------------------------------------------------------------------
// 8. Static Edge Function wiring (the import/export contract)
// ---------------------------------------------------------------------------

test('every named import in index.ts is exported by contract.mjs', () => {
  const fnPath = join(ROOT, 'supabase', 'functions', 'ai-generate', 'index.ts');
  const fn = readFileSync(fnPath, 'utf8');
  const importMatch = /import\s*\{([\s\S]*?)\}\s*from\s*'\.\/contract\.mjs'/.exec(fn);
  assert.ok(importMatch, 'index.ts must import from ./contract.mjs');
  const imported = importMatch[1]
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  const exported = new Set(
    [...CONTRACT_SRC.matchAll(/export\s+(?:const|function|async function)\s+([A-Za-z0-9_]+)/g)]
      .map((m) => m[1]),
  );
  assert.ok(imported.length > 0);
  for (const name of imported) {
    assert.equal(exported.has(name), true, `contract.mjs does not export ${name}`);
  }
});

test('the function source parses and maps failures to the documented statuses', () => {
  const fnPath = join(ROOT, 'supabase', 'functions', 'ai-generate', 'index.ts');
  const fn = readFileSync(fnPath, 'utf8');
  // POST-only + CORS preflight, bounded bodies and timeouts.
  assert.match(fn, /request\.method === 'OPTIONS'/);
  assert.match(fn, /'access-control-allow-origin'/);
  assert.match(fn, /MAX_REQUEST_BYTES/);
  assert.match(fn, /AI_TIMEOUT_MS/);
  assert.match(fn, /new AbortController\(\)/);
  // Atomic reservation before the provider call; release on failure.
  assert.match(fn, /rpc\/ai_reserve_generation/);
  assert.match(fn, /releaseGeneration\(/);
  assert.match(fn, /resolution=ignore-duplicates/);
  assert.match(fn, /generation_failed/);
  assert.match(fn, /cap_reached/);
  // No literal secrets in the source.
  assert.equal(/eyJ[A-Za-z0-9_-]{20,}/.test(fn), false);
  assert.equal(/sk-[A-Za-z0-9]{20,}/.test(fn), false);
});

test('migration is service-role-only with RLS and an atomic reserve RPC', () => {
  const sql = readFileSync(join(ROOT, 'supabase', 'migrations', '0016_ai_cache.sql'), 'utf8');
  assert.match(sql, /alter table public\.ai_cache enable row level security/);
  assert.match(sql, /revoke all on public\.ai_cache from anon, authenticated/);
  assert.match(sql, /grant all on public\.ai_cache to service_role/);
  assert.match(sql, /create or replace function public\.ai_reserve_generation/);
  assert.match(sql, /pg_advisory_xact_lock\(/);
  assert.match(sql, /alter table public\.ai_generations enable row level security/);
  assert.match(sql, /grant execute on function public\.ai_reserve_generation[\s\S]*?to service_role/);
  assert.equal(/grant[\s\S]{0,80}to anon/.test(sql), false, 'no anon grant');
  // No unused 'for later' columns: the ledger lives in ai_generations.
  assert.equal(/generated_count/.test(sql), false, 'no unused generated_count');
  assert.equal(/created_by/.test(sql), false, 'no unused created_by');
});

// ---------------------------------------------------------------------------

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;

console.log(`\n${passed}/${results.length} contract assertions passed`);

if (failed > 0) {
  console.error(`${failed} assertion(s) failed`);
  process.exit(1);
}