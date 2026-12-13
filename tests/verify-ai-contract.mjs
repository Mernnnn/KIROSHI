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
  BATCH_MAX,
  BATCH_MIN,
  DAILY_USER_CAP,
  ESSAY_DIRECTIONS,
  ESSAY_TASKS,
  MAX_ESSAY_ANSWER_CHARS,
  MAX_ESSAY_MISTAKES,
  MAX_ESSAY_SOURCE_CHARS,
  MAX_HANZI_CHARS,
  MAX_REQUEST_BYTES,
  MAX_SAVED_WORDS,
  MAX_TEXT_CHARS,
  MAX_TOPIC_CHARS,
  MAX_USER_ID_CHARS,
  MAX_WORD_ID_CHARS,
  PASSAGE_SIZES,
  TASKS,
  buildPrompt,
  countSentences,
  contextDigest,
  essayBand,
  essayCacheKey,
  isChineseOnly,
  isPinyinToned,
  parseBearerToken,
  passageCacheKey,
  sentenceBand,
  usedWordIds,
  validateAiOutput,
  validateEssayGrade,
  validateEssayOutput,
  validateGenerateRequest,
  validateSentenceBatch,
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
  assert.deepEqual([...TASKS], [
    'sentence', 'cloze', 'passage', 'essay_generate', 'essay_grade',
  ]);
  assert.deepEqual([...ESSAY_TASKS], ['essay_generate', 'essay_grade']);
  assert.deepEqual([...ESSAY_DIRECTIONS], ['en-zh', 'zh-en']);
  assert.deepEqual([...PASSAGE_SIZES], ['small', 'average', 'big']);
  assert.equal(DAILY_USER_CAP, 30);
  assert.equal(MAX_REQUEST_BYTES, 32768);
  assert.equal(MAX_WORD_ID_CHARS, 200);
  assert.equal(MAX_TOPIC_CHARS, 60);
  assert.equal(MAX_USER_ID_CHARS, 100);
  assert.equal(MAX_SAVED_WORDS, 20);
  assert.equal(BATCH_MIN, 3);
  assert.equal(BATCH_MAX, 5);
  // Hanzi cap must accommodate the biggest passage band (500).
  assert.ok(MAX_HANZI_CHARS >= 500, String(MAX_HANZI_CHARS));
  assert.equal(MAX_TEXT_CHARS, 800);
});

test('valid word request normalizes to a word_id cache key', () => {
  const result = validateGenerateRequest(wordRequest);
  assert.equal(result.valid, true);
  assert.equal(result.task, 'sentence');
  assert.equal(result.hskLevel, 2);
  assert.equal(result.wordKey, 'cedict-12345');
  assert.equal(result.userId, 'anon');
  assert.equal(result.count, 1, 'default single count');
  assert.deepEqual(result.context, { hanzi: '苹果', pinyin: 'píng guǒ', meaning: 'apple' });
});

test('valid passage request keys on topic and allows topic to replace word_id', () => {
  const viaTopic = validateGenerateRequest({ task: 'passage', hsk_level: 4, topic: '旅行' });
  assert.equal(viaTopic.valid, true);
  assert.equal(viaTopic.wordKey, 'topic:旅行');
  assert.deepEqual(viaTopic.context, { topic: '旅行', size: 'small', words: [] });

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

test('sentence count accepts 3..5, rejects out-of-range and non-integers', () => {
  for (const count of [3, 4, 5]) {
    const result = validateGenerateRequest({ ...wordRequest, count });
    assert.equal(result.valid, true, String(count));
    assert.equal(result.count, count);
  }
  for (const count of [1, 2, 6, 0, -1, 3.5, '3']) {
    assert.equal(
      validateGenerateRequest({ ...wordRequest, count }).reason,
      'bad_count',
      String(count),
    );
  }
});

test('count is sentence-only; cloze rejects a batch count', () => {
  assert.equal(
    validateGenerateRequest({ ...wordRequest, task: 'cloze', count: 3 }).reason,
    'bad_count',
  );
});

test('passage size defaults to small and accepts the enum', () => {
  const base = { task: 'passage', hsk_level: 3, topic: '公园' };
  assert.equal(validateGenerateRequest(base).context.size, 'small');
  for (const size of PASSAGE_SIZES) {
    const result = validateGenerateRequest({ ...base, size });
    assert.equal(result.valid, true, size);
    assert.equal(result.context.size, size);
  }
  assert.equal(validateGenerateRequest({ ...base, size: 'huge' }).reason, 'bad_size');
  assert.equal(validateGenerateRequest({ ...base, size: '' }).reason, 'bad_size');
});

test('passage saved words: bounded shape, cap and normalization', () => {
  const base = { task: 'passage', hsk_level: 3, topic: '公园' };
  const word = { word_id: 'w-1', hanzi: '苹果', pinyin: 'píng guǒ', meaning: 'apple' };
  const ok = validateGenerateRequest({ ...base, words: [word] });
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.context.words, [word]);

  // Bounds: non-array, over-cap, and malformed entries reject the whole request.
  assert.equal(validateGenerateRequest({ ...base, words: 'x' }).reason, 'bad_words');
  assert.equal(
    validateGenerateRequest({
      ...base,
      words: Array.from({ length: MAX_SAVED_WORDS + 1 }, (_, i) => ({ ...word, word_id: `w-${i}` })),
    }).reason,
    'bad_words',
  );
  assert.equal(
    validateGenerateRequest({
      ...base,
      words: Array.from({ length: MAX_SAVED_WORDS }, (_, i) => ({ ...word, word_id: `w-${i}` })),
    }).valid,
    true,
  );
  for (const bad of [
    null,
    {},
    { ...word, word_id: '' },
    { ...word, hanzi: '   ' },
    { ...word, hanzi: 'x'.repeat(101) },
  ]) {
    assert.equal(validateGenerateRequest({ ...base, words: [bad] }).reason, 'bad_words');
  }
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

test('passageCacheKey keeps the legacy default and bounds non-default keys', async () => {
  // Default: small, no words → legacy key, unchanged for existing caches.
  assert.equal(await passageCacheKey({ topic: '旅行', size: 'small', words: [] }), 'topic:旅行');
  assert.equal(await passageCacheKey({ topic: '旅行' }), 'topic:旅行');

  // Non-default size or words → fixed 'p:<32hex>' key, always <= 34 chars,
  // even with a maximum-length topic and 20 maximum-length saved words.
  const big = await passageCacheKey({
    topic: '字'.repeat(MAX_TOPIC_CHARS),
    size: 'big',
    words: Array.from({ length: MAX_SAVED_WORDS }, (_, i) => ({
      word_id: 'w'.repeat(MAX_WORD_ID_CHARS),
      hanzi: '汉'.repeat(100),
      pinyin: 'p'.repeat(100),
      meaning: 'm'.repeat(100),
    })),
  });
  assert.match(big, /^p:[0-9a-f]{32}$/);
  assert.ok(big.length <= 34, String(big.length));

  // Distinct identities map to distinct keys; defaults differ from sized.
  const small = await passageCacheKey({ topic: '旅行', size: 'small' });
  const average = await passageCacheKey({ topic: '旅行', size: 'average' });
  assert.notEqual(small, average);
  assert.notEqual(
    average,
    await passageCacheKey({ topic: '旅行', size: 'average', words: [{ word_id: 'w', hanzi: '苹果', pinyin: 'píng guǒ', meaning: 'apple' }] }),
  );
  // Order-independent over saved words.
  const w = (id) => ({ word_id: id, hanzi: '苹果', pinyin: 'píng guǒ', meaning: 'apple' });
  assert.equal(
    await passageCacheKey({ topic: '旅行', size: 'average', words: [w('a'), w('b')] }),
    await passageCacheKey({ topic: '旅行', size: 'average', words: [w('b'), w('a')] }),
  );
});

test('usedWordIds reports only saved hanzi actually present in the passage', () => {
  const words = [
    { word_id: 'w-1', hanzi: '苹果', pinyin: 'píng guǒ', meaning: 'apple' },
    { word_id: 'w-2', hanzi: '香蕉', pinyin: 'xiāng jiāo', meaning: 'banana' },
    { word_id: 'w-3', hanzi: '公园', pinyin: 'gōng yuán', meaning: 'park' },
  ];
  assert.deepEqual(usedWordIds('我去公园吃苹果。', words), ['w-1', 'w-3']);
  assert.deepEqual(usedWordIds('今天下雨。', words), []);
  assert.deepEqual(usedWordIds('我去公园。', words), ['w-3']);
  assert.deepEqual(usedWordIds('', words), []);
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
  assert.match(system, /5 sentences/);
  assert.match(system, /"pinyin_lines"/);
  assert.match(system, /"title"/);
  assert.match(user, /旅行/);
  assert.match(user, /passage/);
});

test('batch prompt asks for exactly count distinct items in an items object', () => {
  const request = validateGenerateRequest({ ...wordRequest, count: 4 });
  const { system, user } = buildPrompt(request, request.context);
  assert.match(system, /"items"/);
  assert.match(system, /exactly 4 /);
  assert.match(system, /8-15/);
  assert.match(user, /4 example sentences/);
});

test('passage size scales sentence count and Han band; saved words are listed', () => {
  const words = [{ word_id: 'w-1', hanzi: '公园', pinyin: 'gōng yuán', meaning: 'park' }];
  const average = validateGenerateRequest({
    task: 'passage', hsk_level: 3, topic: '旅行', size: 'average', words,
  });
  const a = buildPrompt(average, average.context);
  assert.match(a.system, /130-330/);
  assert.match(a.system, /8 sentences/);
  assert.match(a.system, /saved vocabulary/i);
  assert.match(a.user, /公园/);
  assert.match(a.user, /Saved word:/);

  const big = validateGenerateRequest({ task: 'passage', hsk_level: 3, topic: '旅行', size: 'big' });
  const b = buildPrompt(big, big.context);
  assert.match(b.system, /190-500/);
  assert.match(b.system, /12 sentences/);
  assert.equal(/Saved word:/.test(b.user), false, 'no words → no saved-word lines');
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
  assert.deepEqual(sentenceBand('passage', 6, 'average'), [130, 330]);
  assert.deepEqual(sentenceBand('passage', 6, 'big'), [190, 500]);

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

// ---------------------------------------------------------------------------
// 5b. Sentence batches: exact size, distinct, all-or-nothing
// ---------------------------------------------------------------------------

const batchItem = (hanzi) => ({
  hanzi,
  pinyin: 'wǒ chī píng guǒ.',
  meaning: 'x',
  cloze: hanzi,
});

test('a batch of exactly count valid distinct items passes', () => {
  const parsed = {
    items: [
      batchItem('我每天吃一个苹果。'),
      batchItem('他今天买了一个苹果。'),
      batchItem('我们都很喜欢吃苹果。'),
    ],
  };
  const result = validateSentenceBatch(3, 2, parsed, '苹果');
  assert.equal(result.valid, true, result.reason);
  assert.equal(result.items.length, 3);
});

test('batch size mismatch and missing items array are rejected', () => {
  const parsed = { items: [batchItem('我每天吃一个苹果。'), batchItem('他今天买了一个苹果。')] };
  assert.equal(validateSentenceBatch(3, 2, parsed, '苹果').reason, 'items_count_mismatch');
  assert.equal(validateSentenceBatch(3, 2, { item: batchItem('我每天吃一个苹果。') }, '苹果').reason, 'items_missing');
  assert.equal(validateSentenceBatch(3, 2, null, '苹果').reason, 'items_missing');
});

test('one invalid item rejects the whole batch (all-or-nothing)', () => {
  const parsed = {
    items: [
      batchItem('我每天吃一个苹果。'),
      { ...batchItem('他今天买了一个苹果。'), hanzi: '他今天买了一个香蕉。' },
      batchItem('我们都很喜欢吃苹果。'),
    ],
  };
  assert.equal(validateSentenceBatch(3, 2, parsed, '苹果').reason, 'missing_target');
});

test('target repeated inside one item rejects the batch', () => {
  const parsed = {
    items: [
      batchItem('我每天吃一个苹果。'),
      batchItem('我吃苹果他也吃苹果。'),
      batchItem('我们都很喜欢吃苹果。'),
    ],
  };
  assert.equal(validateSentenceBatch(3, 2, parsed, '苹果').reason, 'target_repeated');
});

test('duplicate sentences in a batch are rejected', () => {
  const parsed = {
    items: [
      batchItem('我每天吃一个苹果。'),
      batchItem('我每天吃一个苹果。'),
      batchItem('我们都很喜欢吃苹果。'),
    ],
  };
  assert.equal(validateSentenceBatch(3, 2, parsed, '苹果').reason, 'duplicate_sentence');
});

// ---------------------------------------------------------------------------
// 5c. Passage size: bands and pinyin alignment
// ---------------------------------------------------------------------------

test('passage size selects the band and pinyin alignment is size-independent', () => {
  // A 5-sentence ~116-Han passage is valid for small but out of the big band.
  const hanzi = '今天天气非常好，我和朋友一起去了城市里最大的公园。' +
    '我们在公园里看到很多漂亮的花，也听到很多小鸟在树上唱歌。' +
    '中午的时候，我们坐在大树下面吃午饭，还喝了一点儿茶。' +
    '下午我们慢慢走回家，路上买了一些水果和面包。' +
    '这一天我们玩得非常开心，希望下个周末还可以再来这里。';
  const item = {
    title: '去公园玩',
    hanzi,
    pinyin_lines: [
      'jīn tiān tiān qì fēi cháng hǎo.',
      'wǒ men zài gōng yuán lǐ kàn dào hěn duō huā.',
      'zhōng wǔ wǒ men chī wǔ fàn.',
      'xià wǔ wǒ men zǒu huí jiā.',
      'zhè yì tiān wǒ men wán de kāi xīn.',
    ],
    en: 'A day at the park.',
  };
  assert.equal(validateAiOutput('passage', 3, item, null, 'small').valid, true);
  assert.equal(
    validateAiOutput('passage', 3, item, null, 'big').reason,
    'length_out_of_band',
  );
  // Wrong pinyin count rejects under any size, including the default.
  const mismatched = { ...item, pinyin_lines: item.pinyin_lines.slice(0, 4) };
  assert.equal(
    validateAiOutput('passage', 3, mismatched, null, 'small').reason,
    'pinyin_lines_mismatch',
  );
});

// Unit sentence of 19 Han, one sentence. Repeating it yields exact counts.
const PASSAGE_UNIT = '我们每天下午都在公园里一起开心地玩游戏。';
const passageOf = (units) => ({
  title: '公园的一天',
  hanzi: PASSAGE_UNIT.repeat(units),
  pinyin_lines: Array.from({ length: units }, () => 'wǒ men měi tiān wán.'),
  en: 'A day at the park.',
});

test('passage size enforces the exact sentence count (5/8/12)', () => {
  // Correct count for each size passes (and sits inside the band).
  assert.equal(countSentences(passageOf(5).hanzi), 5);
  assert.equal(validateAiOutput('passage', 3, passageOf(5), null, 'small').valid, true);
  assert.equal(validateAiOutput('passage', 3, passageOf(8), null, 'average').valid, true);
  assert.equal(validateAiOutput('passage', 3, passageOf(12), null, 'big').valid, true);

  // One too few / too many sentences for each size is rejected by count, even
  // when the length band is otherwise satisfied.
  assert.equal(
    validateAiOutput('passage', 3, passageOf(6), null, 'small').reason,
    'sentence_count_mismatch',
  );
  assert.equal(
    validateAiOutput('passage', 3, passageOf(7), null, 'small').reason,
    'sentence_count_mismatch',
  );
  assert.equal(
    validateAiOutput('passage', 3, passageOf(7), null, 'average').reason,
    'sentence_count_mismatch',
  );
  assert.equal(
    validateAiOutput('passage', 3, passageOf(9), null, 'average').reason,
    'sentence_count_mismatch',
  );
  assert.equal(
    validateAiOutput('passage', 3, passageOf(11), null, 'big').reason,
    'sentence_count_mismatch',
  );
  assert.equal(
    validateAiOutput('passage', 3, passageOf(13), null, 'big').reason,
    'sentence_count_mismatch',
  );
});

test('boundary-length passage with wrong sentence count is rejected by count', () => {
  // 8 sentences of 19 Han = 152 Han, inside the small band (80-200), but small
  // needs 5 sentences → count mismatch, not length.
  const eight = passageOf(8);
  assert.equal(hanCount(eight.hanzi), 152);
  assert.equal(validateAiOutput('passage', 3, eight, null, 'small').reason, 'sentence_count_mismatch');
  // 11 sentences = 209 Han, inside the average band (130-330), but average
  // needs 8 sentences → count mismatch.
  const eleven = passageOf(11);
  assert.equal(hanCount(eleven.hanzi), 209);
  assert.equal(validateAiOutput('passage', 3, eleven, null, 'average').reason, 'sentence_count_mismatch');
});

test('big passage accepts up to 500 Han characters', () => {
  // Exactly 500 Han across 12 sentences (4 x 41 + 8 x 42), inside the big band.
  const hanSentence = (n) => '我们'.repeat(Math.floor(n / 2)) + (n % 2 ? '好' : '') + '。';
  const hanzi = [41, 41, 41, 41, 42, 42, 42, 42, 42, 42, 42, 42].map(hanSentence).join('');
  assert.equal(hanCount(hanzi), 500);
  assert.equal(countSentences(hanzi), 12);
  const item = {
    title: '公园的一天',
    hanzi,
    pinyin_lines: Array.from({ length: 12 }, () => 'wǒ men měi tiān wán.'),
    en: 'A long day at the park.',
  };
  const result = validateAiOutput('passage', 3, item, null, 'big');
  assert.equal(result.valid, true, result.reason);

  // 501 Han (12 sentences) exceeds the band even though the count is right.
  const over = {
    ...item,
    hanzi: [42, 41, 41, 41, 42, 42, 42, 42, 42, 42, 42, 42].map(hanSentence).join(''),
  };
  assert.equal(hanCount(over.hanzi), 501);
  assert.equal(validateAiOutput('passage', 3, over, null, 'big').reason, 'length_out_of_band');
  assert.deepEqual(sentenceBand('passage', 3, 'big'), [190, 500]);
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
  assert.match(fn, /AI_TIMEOUT_LONG_MS/);
  assert.match(fn, /new AbortController\(\)/);
  // Long-form tasks get the longer timeout; the token budget comes from the
  // prompt, and a length stop is logged as a bounded label.
  assert.match(fn, /task === 'passage' \|\| ESSAY_TASKS\.includes\(task\)/);
  assert.match(fn, /max_tokens: prompt\.maxTokens/);
  assert.match(fn, /finish_reason === 'length'/);
  assert.match(fn, /provider:truncated/);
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
  // The deployed DB bounds word_key to 240 chars; every key shape must fit.
  assert.match(sql, /char_length\(word_key\) between 1 and 240/);
});

test('every cache key shape fits the deployed 240-char DB bound', async () => {
  const DB_MAX = 240;
  // Sentence/cloze: '<word_id 200>#<32 hex>'; a batch adds '#n<count>'.
  assert.ok(200 + 1 + 32 <= DB_MAX);
  assert.ok(200 + 1 + 32 + 3 <= DB_MAX, 'batch key with #n5');
  // Passage default: 'topic:<topic 60>'.
  assert.ok('topic:'.length + 60 <= DB_MAX);
  // Passage non-default: hashed 'p:<32 hex>', independent of input size.
  const worst = await passageCacheKey({
    topic: '字'.repeat(MAX_TOPIC_CHARS),
    size: 'big',
    words: Array.from({ length: MAX_SAVED_WORDS }, (_, i) => ({
      word_id: 'w'.repeat(MAX_WORD_ID_CHARS),
      hanzi: '汉'.repeat(100),
      pinyin: 'p'.repeat(100),
      meaning: 'm'.repeat(100),
    })),
  });
  assert.ok(worst.length <= DB_MAX, `${worst.length} > ${DB_MAX}`);
});

// ---------------------------------------------------------------------------
// Essay: request validation, prompts, cache key, output validation
// ---------------------------------------------------------------------------

const ESSAY_WORDS = [
  { word_id: 'w-park', hanzi: '公园', pinyin: 'gōng yuán', meaning: 'park' },
  { word_id: 'w-apple', hanzi: '苹果', pinyin: 'píng guǒ', meaning: 'apple' },
];

const essayGenBody = (overrides = {}) => ({
  task: 'essay_generate',
  hsk_level: 3,
  direction: 'en-zh',
  size: 'small',
  words: ESSAY_WORDS,
  ...overrides,
});

const essayGradeBody = (overrides = {}) => ({
  task: 'essay_grade',
  hsk_level: 3,
  direction: 'en-zh',
  size: 'small',
  words: ESSAY_WORDS,
  source_text: 'I went to the park with my friend and we ate apples.',
  answer: '我和朋友去了公园，我们吃了苹果。',
  ...overrides,
});

test('essay_generate request normalizes direction/size/words and keys on them', () => {
  const result = validateGenerateRequest(essayGenBody());
  assert.equal(result.valid, true, result.reason);
  assert.equal(result.task, 'essay_generate');
  assert.equal(result.wordKey, 'essay:en-zh:small');
  assert.equal(result.count, 1);
  assert.deepEqual(result.context, { direction: 'en-zh', size: 'small', words: ESSAY_WORDS });
  // Both directions are accepted; size defaults to small.
  const zhEn = validateGenerateRequest(essayGenBody({ direction: 'zh-en', size: undefined }));
  assert.equal(zhEn.valid, true);
  assert.equal(zhEn.context.size, 'small');
  assert.equal(zhEn.context.direction, 'zh-en');
});

test('essay_generate enforces direction, size and the 2..20 word bounds', () => {
  for (const direction of ['', 'zh', 'en_zh']) {
    assert.equal(validateGenerateRequest(essayGenBody({ direction })).reason, 'bad_direction');
  }
  assert.equal(validateGenerateRequest(essayGenBody({ direction: undefined })).reason, 'bad_direction');
  // Surrounding whitespace is trimmed, not rejected.
  assert.equal(validateGenerateRequest(essayGenBody({ direction: 'en-zh ' })).valid, true);
  assert.equal(validateGenerateRequest(essayGenBody({ size: 'huge' })).reason, 'bad_size');

  const word = { word_id: 'w', hanzi: '公园', pinyin: 'gōng yuán', meaning: 'park' };
  // Under the minimum (empty or one word) and over the cap reject.
  assert.equal(validateGenerateRequest(essayGenBody({ words: [] })).reason, 'bad_words');
  assert.equal(validateGenerateRequest(essayGenBody({ words: [word] })).reason, 'bad_words');
  assert.equal(validateGenerateRequest(essayGenBody({ words: undefined })).reason, 'bad_words');
  assert.equal(
    validateGenerateRequest({
      ...essayGenBody(),
      words: Array.from({ length: MAX_SAVED_WORDS + 1 }, (_, i) => ({ ...word, word_id: `w-${i}` })),
    }).reason,
    'bad_words',
  );
  assert.equal(
    validateGenerateRequest({
      ...essayGenBody(),
      words: Array.from({ length: MAX_SAVED_WORDS }, (_, i) => ({ ...word, word_id: `w-${i}` })),
    }).valid,
    true,
  );
  assert.equal(validateGenerateRequest(essayGenBody({ words: [{ word_id: '', hanzi: '公园' }] })).reason, 'bad_words');
  assert.equal(validateGenerateRequest(essayGenBody({ words: 'x' })).reason, 'bad_words');
});

test('essay_generate does not accept a batch count', () => {
  assert.equal(validateGenerateRequest(essayGenBody({ count: 3 })).reason, 'bad_count');
});

test('essay_grade requires bounded source_text and answer in opposite languages', () => {
  const ok = validateGenerateRequest(essayGradeBody());
  assert.equal(ok.valid, true, ok.reason);
  assert.equal(ok.context.source_text, 'I went to the park with my friend and we ate apples.');
  assert.equal(ok.context.answer, '我和朋友去了公园，我们吃了苹果。');
  assert.equal(ok.wordKey, 'essay:en-zh:small');

  // Both fields required and bounded.
  assert.equal(validateGenerateRequest(essayGradeBody({ source_text: '' })).reason, 'bad_source_text');
  assert.equal(validateGenerateRequest(essayGradeBody({ answer: '   ' })).reason, 'bad_answer');
  assert.equal(
    validateGenerateRequest(essayGradeBody({ source_text: 'a'.repeat(MAX_ESSAY_SOURCE_CHARS + 1) })).reason,
    'bad_source_text',
  );
  assert.equal(
    validateGenerateRequest(essayGradeBody({ answer: '我'.repeat(MAX_ESSAY_ANSWER_CHARS + 1) })).reason,
    'bad_answer',
  );
  // Language mismatch: en-zh source must be English and answer Chinese.
  assert.equal(
    validateGenerateRequest(essayGradeBody({ source_text: '我去了公园。' })).reason,
    'bad_source_text',
  );
  assert.equal(
    validateGenerateRequest(essayGradeBody({ answer: 'I went to the park.' })).reason,
    'bad_answer',
  );
  // zh-en mirrors: Chinese source, English answer.
  const zhEn = validateGenerateRequest(essayGradeBody({
    direction: 'zh-en',
    source_text: '我和朋友去了公园。',
    answer: 'I went to the park with my friend.',
  }));
  assert.equal(zhEn.valid, true, zhEn.reason);
});

test('essay prompts demand strict JSON and the right language per direction', () => {
  const enZh = validateGenerateRequest(essayGenBody());
  const a = buildPrompt(enZh, enZh.context);
  assert.match(a.system, /"source_text"/);
  assert.match(a.system, /"reference_translation"/);
  assert.match(a.system, /English: exactly 5 sentences/);
  assert.match(a.system, /simplified Chinese/);
  assert.match(a.system, /80-200 Han/);
  assert.match(a.user, /Saved word: 公园/); // saved word is listed in the user turn
  assert.match(a.user, /park/);
  assert.match(a.user, /English source essay/);
  assert.match(a.user, /公园/);

  const zhEn = validateGenerateRequest(essayGenBody({ direction: 'zh-en', size: 'average' }));
  const b = buildPrompt(zhEn, zhEn.context);
  assert.match(b.system, /simplified Chinese: exactly 8 sentences and 130-330 Han/);
  assert.match(b.system, /reference_translation is natural English|reference_translation is natural English\./);
  assert.match(b.user, /Chinese source essay/);
});

test('essay wordsRule points at the Chinese side for both directions', () => {
  // en-zh: Chinese is the reference, so the saved words belong there.
  const enZh = validateGenerateRequest(essayGenBody());
  const a = buildPrompt(enZh, enZh.context).system;
  assert.match(a, /naturally in reference_translation/);
  assert.match(a, /Keep source_text entirely in English/);
  assert.equal(/naturally in source_text/.test(a), false);

  // zh-en: Chinese is the source, so the saved words belong there.
  const zhEn = validateGenerateRequest(essayGenBody({ direction: 'zh-en' }));
  const b = buildPrompt(zhEn, zhEn.context).system;
  assert.match(b, /naturally in source_text/);
  assert.equal(/naturally in reference_translation/.test(b), false);
});

test('buildPrompt returns an explicit maxTokens per task and size', () => {
  const of = (body) => {
    const request = validateGenerateRequest(body);
    assert.equal(request.valid, true, request.reason);
    return buildPrompt(request, request.context).maxTokens;
  };
  // Word tasks are always one small item.
  assert.equal(of(wordRequest), 4000);
  assert.equal(of({ ...wordRequest, task: 'cloze' }), 4000);
  assert.equal(of({ ...wordRequest, count: 5 }), 4000);
  // Passage and essay long-form sizes get the larger budget.
  assert.equal(of({ task: 'passage', hsk_level: 3, topic: '公园' }), 4000);
  assert.equal(of({ task: 'passage', hsk_level: 3, topic: '公园', size: 'average' }), 6000);
  assert.equal(of({ task: 'passage', hsk_level: 3, topic: '公园', size: 'big' }), 6000);
  assert.equal(of(essayGenBody()), 4000);
  assert.equal(of(essayGenBody({ size: 'big' })), 6000);
  assert.equal(of(essayGradeBody()), 4000);
  assert.equal(of(essayGradeBody({ size: 'average' })), 6000);
});

test('essay_grade prompt carries the source, the answer and strict mistake JSON', () => {
  const request = validateGenerateRequest(essayGradeBody());
  const { system, user } = buildPrompt(request, request.context);
  assert.match(system, /"score"/);
  assert.match(system, /"mistakes"/);
  assert.match(system, /"excerpt"/);
  assert.match(system, /"correction"/);
  assert.match(system, /"explanation"/);
  assert.match(system, /never HTML/);
  assert.match(system, /at most 20/);
  assert.match(user, /I went to the park/);
  assert.match(user, /我和朋友去了公园/);
  assert.match(user, /公园、苹果/); // target vocabulary listed
});

test('essayCacheKey is fixed length, order-independent and direction/size aware', async () => {
  const a = await essayCacheKey({ direction: 'en-zh', size: 'small', words: ESSAY_WORDS });
  assert.match(a, /^g:[0-9a-f]{32}$/);
  assert.ok(a.length <= 34, String(a.length));

  // Order does not matter.
  assert.equal(
    await essayCacheKey({ direction: 'en-zh', size: 'small', words: [ESSAY_WORDS[1], ESSAY_WORDS[0]] }),
    a,
  );
  // Direction and size each change the key.
  assert.notEqual(await essayCacheKey({ direction: 'zh-en', size: 'small', words: ESSAY_WORDS }), a);
  assert.notEqual(await essayCacheKey({ direction: 'en-zh', size: 'big', words: ESSAY_WORDS }), a);
  // A changed word context changes the key.
  assert.notEqual(
    await essayCacheKey({
      direction: 'en-zh',
      size: 'small',
      words: [{ ...ESSAY_WORDS[0], meaning: 'a public garden' }, ESSAY_WORDS[1]],
    }),
    a,
  );
  // Worst-case inputs (20 max-length words) still fit well inside the DB bound.
  const worst = await essayCacheKey({
    direction: 'en-zh',
    size: 'big',
    words: Array.from({ length: MAX_SAVED_WORDS }, () => ({
      word_id: 'w'.repeat(MAX_WORD_ID_CHARS),
      hanzi: '汉'.repeat(100),
      pinyin: 'p'.repeat(100),
      meaning: 'm'.repeat(100),
    })),
  });
  assert.ok(worst.length <= 240 && worst.length <= 34, String(worst.length));
});

const ESSAY_EN_SMALL =
  'The weather was beautiful last Saturday, so I went to the biggest park in the city with my best friend. ' +
  'We saw many colorful flowers and heard small birds singing in the tall green trees. ' +
  'At noon we sat under a big tree and ate bread and apples together. ' +
  'In the afternoon we walked home slowly and bought some milk on the way. ' +
  'We had a wonderful day and hope to visit the same park again next weekend.';

const ESSAY_ZH_SMALL =
  '今天天气非常好，我和朋友一起去了城市里最大的公园。' +
  '我们在公园里看到很多漂亮的花，也听到很多小鸟在树上唱歌。' +
  '中午的时候，我们坐在大树下面吃午饭，还吃了一些苹果。' +
  '下午我们慢慢走回家，路上买了一些水果和面包。' +
  '这一天我们玩得非常开心，希望下个周末还可以再来这里。';

test('valid en-zh essay fixture passes; zh-en mirrors the language roles', () => {
  const result = validateEssayOutput('en-zh', 'small', 3, {
    source_text: ESSAY_EN_SMALL,
    reference_translation: ESSAY_ZH_SMALL,
  });
  assert.equal(result.valid, true, result.reason);
  assert.equal(result.item.source_text, ESSAY_EN_SMALL);
  assert.equal(result.item.reference_translation, ESSAY_ZH_SMALL);

  const mirrored = validateEssayOutput('zh-en', 'small', 3, {
    source_text: ESSAY_ZH_SMALL,
    reference_translation: ESSAY_EN_SMALL,
  });
  assert.equal(mirrored.valid, true, mirrored.reason);

  // Swapping the roles is rejected in both directions.
  assert.equal(
    validateEssayOutput('en-zh', 'small', 3, {
      source_text: ESSAY_ZH_SMALL,
      reference_translation: ESSAY_EN_SMALL,
    }).reason,
    'english_invalid',
    'Chinese source under en-zh is not English',
  );
});

test('essay output rejects wrong language, band, sentence count and markup', () => {
  const good = { source_text: ESSAY_EN_SMALL, reference_translation: ESSAY_ZH_SMALL };
  // Language roles swapped: Chinese in the English slot.
  const swapped = validateEssayOutput('en-zh', 'small', 3, {
    source_text: ESSAY_ZH_SMALL,
    reference_translation: ESSAY_EN_SMALL,
  });
  assert.equal(swapped.valid, false);
  // Too short English (one sentence, few words).
  assert.equal(
    validateEssayOutput('en-zh', 'small', 3, { ...good, source_text: 'I went to the park.' }).reason,
    'english_length_out_of_band',
  );
  // Right word band, wrong sentence count: merge two sentences.
  const fourSentences = ESSAY_EN_SMALL.replace('trees. At noon', 'trees, and at noon');
  assert.equal(
    validateEssayOutput('en-zh', 'small', 3, { ...good, source_text: fourSentences }).reason,
    'sentence_count_mismatch',
  );
  // Chinese too short for the small band.
  assert.equal(
    validateEssayOutput('en-zh', 'small', 3, { ...good, reference_translation: '今天很好。' }).reason,
    'chinese_length_out_of_band',
  );
  // Markup in either side is rejected.
  assert.equal(
    validateEssayOutput('en-zh', 'small', 3, { ...good, source_text: `${ESSAY_EN_SMALL}<b>x</b>` }).reason,
    'markup_not_allowed',
  );
  assert.equal(
    validateEssayOutput('en-zh', 'small', 3, { ...good, reference_translation: `${ESSAY_ZH_SMALL}<b>x</b>` }).reason,
    'markup_not_allowed',
  );
  // Missing fields and bad size/level/direction reject.
  assert.equal(validateEssayOutput('en-zh', 'small', 3, { source_text: ESSAY_EN_SMALL }).reason, 'reference_invalid');
  assert.equal(validateEssayOutput('en-zh', 'huge', 3, good).reason, 'bad_size');
  assert.equal(validateEssayOutput('xx', 'small', 3, good).reason, 'bad_direction');
  assert.equal(validateEssayOutput('en-zh', 'small', 9, good).reason, 'bad_hsk_level');
  assert.equal(validateEssayOutput('en-zh', 'small', 3, null).reason, 'not_object');
});

test('essay output size bands scale for small/average/big', () => {
  assert.deepEqual(
    [essayBand('small').sentences, essayBand('average').sentences, essayBand('big').sentences],
    [5, 8, 12],
  );
  // A ~62-word / ~83-Han essay fits small but is under the average and big bands.
  const shortEn =
    'My friend and I went to the park near our home last Saturday morning. ' +
    'We saw many red flowers and heard birds singing in the tall trees. ' +
    'At noon we sat under a tree and ate bread with apples. ' +
    'Later we walked home slowly and bought milk on the way. ' +
    'We had a great day and want to go again next weekend.';
  const shortZh =
    '今天天气很好，我和朋友去了家附近的公园。' +
    '我们看到很多红色的花，也听到小鸟在树上唱歌。' +
    '中午我们坐在大树下吃面包和苹果。' +
    '后来我们慢慢走回家，路上买了牛奶。' +
    '我们玩得很开心，希望下个周末再去。';
  const short = { source_text: shortEn, reference_translation: shortZh };
  assert.equal(validateEssayOutput('en-zh', 'small', 3, short).valid, true);
  assert.equal(validateEssayOutput('en-zh', 'average', 3, short).reason, 'english_length_out_of_band');
  assert.equal(validateEssayOutput('en-zh', 'big', 3, short).reason, 'english_length_out_of_band');
});

test('valid essay grade fixture passes; score and mistakes are normalized', () => {
  const result = validateEssayGrade({
    score: 82,
    mistakes: [
      { excerpt: '去了公园', correction: '去了那个公园', explanation: 'Add 那个 for "that park".' },
      { excerpt: '吃苹果', correction: '吃了苹果', explanation: 'Use 了 for a completed action.' },
    ],
    feedback: 'Clear and mostly accurate; watch aspect markers.',
  });
  assert.equal(result.valid, true, result.reason);
  assert.equal(result.item.score, 82);
  assert.equal(result.item.mistakes.length, 2);
  assert.deepEqual(result.item.mistakes[1], {
    excerpt: '吃苹果',
    correction: '吃了苹果',
    explanation: 'Use 了 for a completed action.',
  });
  // An empty mistakes array is allowed (a perfect answer).
  assert.equal(validateEssayGrade({ score: 100, mistakes: [], feedback: 'Perfect.' }).valid, true);
});

test('essay grade rejects malformed output all-or-nothing', () => {
  // Score must be an integer 0..100.
  for (const score of [-1, 101, 82.5, '82', null, undefined]) {
    assert.equal(
      validateEssayGrade({ score, mistakes: [], feedback: 'ok' }).reason,
      'bad_score',
      String(score),
    );
  }
  assert.equal(validateEssayGrade({ mistakes: [], feedback: 'ok' }).reason, 'bad_score');
  // mistakes must be an array within the cap.
  assert.equal(validateEssayGrade({ score: 80, feedback: 'ok' }).reason, 'mistakes_missing');
  assert.equal(validateEssayGrade({ score: 80, mistakes: 'x', feedback: 'ok' }).reason, 'mistakes_missing');
  assert.equal(
    validateEssayGrade({
      score: 80,
      mistakes: Array.from({ length: MAX_ESSAY_MISTAKES + 1 }, () => ({
        excerpt: 'a', correction: 'b', explanation: 'c',
      })),
      feedback: 'ok',
    }).reason,
    'too_many_mistakes',
  );
  // One malformed mistake rejects the whole grade.
  const badMistake = { score: 80, mistakes: [{ excerpt: 'a', correction: '<b>b</b>', explanation: 'c' }], feedback: 'ok' };
  assert.equal(validateEssayGrade(badMistake).reason, 'bad_mistake');
  assert.equal(
    validateEssayGrade({ score: 80, mistakes: [{ excerpt: 'a', correction: 'b' }], feedback: 'ok' }).reason,
    'bad_mistake',
  );
  assert.equal(
    validateEssayGrade({ score: 80, mistakes: [null], feedback: 'ok' }).reason,
    'bad_mistake',
  );
  // Empty / oversized / markup strings reject.
  assert.equal(validateEssayGrade({ score: 80, mistakes: [], feedback: '   ' }).reason, 'bad_feedback');
  assert.equal(
    validateEssayGrade({ score: 80, mistakes: [], feedback: '<i>ok</i>' }).reason,
    'bad_feedback',
  );
  assert.equal(
    validateEssayGrade({ score: 80, mistakes: [], feedback: 'x'.repeat(1001) }).reason,
    'bad_feedback',
  );
  assert.equal(validateEssayGrade(null).reason, 'not_object');
});

test('essay tasks are rejected by the sentence/passage output validator', () => {
  assert.equal(validateAiOutput('essay_generate', 3, { hanzi: 'x' }).reason, 'bad_task');
  assert.equal(validateAiOutput('essay_grade', 3, { score: 90 }).reason, 'bad_task');
});

// ---------------------------------------------------------------------------

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;

console.log(`\n${passed}/${results.length} contract assertions passed`);

if (failed > 0) {
  console.error(`${failed} assertion(s) failed`);
  process.exit(1);
}