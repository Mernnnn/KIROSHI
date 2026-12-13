// KIROSHI — Phase 4 AI generator contract (pure ESM, no dependencies).
//
// Single source of truth for the ai-generate Edge Function and its tests:
//   * supabase/functions/ai-generate/index.ts (Deno Edge Function)
//   * tests/verify-ai-contract.mjs
//   * tests/verify-ai-runtime.mjs
//
// Runtime-neutral: no Node built-ins and no Deno globals.
//
// Task types and the outputs validated here follow PLAN.md §3:
//   sentence  {hanzi, pinyin, meaning, cloze, en}
//   cloze     same shape; the cloze text must contain the target hanzi exactly
//   passage   {title, hanzi, pinyin_lines, en}
//
// Length bands are counted in Han characters (punctuation excluded):
//   sentence/cloze  HSK 1-3: 8-15   HSK 4-6: 12-25
//   passage         80-200

export const TASKS = Object.freeze(['sentence', 'cloze', 'passage']);

export const MAX_WORD_ID_CHARS = 200;
export const MAX_TOPIC_CHARS = 60;
export const MAX_USER_ID_CHARS = 100;
export const MAX_CONTEXT_CHARS = 100;
export const MAX_HANZI_CHARS = 800;
export const MAX_TEXT_CHARS = 800;
export const MAX_REQUEST_BYTES = 32768;
export const MAX_SAVED_WORDS = 20;

// Sentence batches: default single item, or an explicit batch of 3-5.
export const BATCH_MIN = 3;
export const BATCH_MAX = 5;

// Passage sizes. Han bands are proportional to the existing five-sentence
// small passage (80-200).
export const PASSAGE_SIZES = Object.freeze(['small', 'average', 'big']);
const PASSAGE_PLAN = Object.freeze({
  small: { sentences: 5, min: 80, max: 200 },
  average: { sentences: 8, min: 130, max: 330 },
  big: { sentences: 12, min: 190, max: 500 },
});

// Guardrails (PLAN.md §3). Cache hits are free and never counted.
export const DAILY_USER_CAP = 30;
export const DEFAULT_MONTHLY_CAP = 10000;

// Han ranges kept identical to the video contract / SQL validators.
const HAN_SOURCE = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff';
const HAN_RE = new RegExp(`[${HAN_SOURCE}]`);
const HAN_GLOBAL_RE = new RegExp(`[${HAN_SOURCE}]`, 'g');
// Latin letters and digits (ASCII and fullwidth) are never allowed in hanzi.
const NON_CHINESE_RE = new RegExp(
  `[A-Za-z0-9\\uFF10-\\uFF19\\uFF21-\\uFF3A\\uFF41-\\uFF5A]`,
);
// Han + CJK punctuation (U+3000-303F), fullwidth forms (U+FF00-FFEF) + spaces.
const ALLOWED_CHAR_RE = new RegExp(
  `^[\\u3000-\\u303f${HAN_SOURCE}\\uff00-\\uffef\\s]*$`,
);
const TONE_RE = /[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]/;
// A single neutral-tone syllable (no tone marks, no spaces) is accepted.
const NEUTRAL_SYLLABLE_RE = /^[a-zü]+$/;
const SENTENCE_SPLIT_RE = /[。！？!?…\n]+/;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function hanCount(value) {
  return (value.match(HAN_GLOBAL_RE) ?? []).length;
}

function countOccurrences(haystack, needle) {
  if (typeof haystack !== 'string' || typeof needle !== 'string' || needle === '') return 0;
  return haystack.split(needle).length - 1;
}

/** Inclusive Han-length band for a task and HSK level. Passage bands grow with size. */
export function sentenceBand(task, hskLevel, size = 'small') {
  if (task === 'passage') {
    const plan = PASSAGE_PLAN[size] ?? PASSAGE_PLAN.small;
    return [plan.min, plan.max];
  }
  return hskLevel <= 3 ? [8, 15] : [12, 25];
}

/** True when the hanzi is Han + CJK punctuation only (no Latin/digits). */
export function isChineseOnly(value) {
  if (typeof value !== 'string' || value === '') return false;
  if (NON_CHINESE_RE.test(value)) return false;
  return ALLOWED_CHAR_RE.test(value) && HAN_RE.test(value);
}

/** True for tone-marked pinyin, or a single neutral-tone syllable. */
export function isPinyinToned(value) {
  if (typeof value !== 'string') return false;
  const pinyin = value.trim();
  if (pinyin === '') return false;
  if (TONE_RE.test(pinyin)) return true;
  return NEUTRAL_SYLLABLE_RE.test(pinyin);
}

/** Number of sentences in a Chinese text (split on CJK/ASCII enders). */
export function countSentences(value) {
  if (typeof value !== 'string') return 0;
  return value.split(SENTENCE_SPLIT_RE).filter((part) => part.trim() !== '').length;
}

/**
 * Extract a bearer token from an Authorization header.
 * Accepts exactly one non-empty token and rejects trailing junk.
 */
export function parseBearerToken(header) {
  if (typeof header !== 'string') return null;
  const match = /^Bearer[ \t]+([^ \t]+)[ \t]*$/i.exec(header.trim());
  return match ? match[1] : null;
}

/**
 * Deterministic digest of a word's canonical source context (hanzi/pinyin/
 * meaning), as a 32-char lowercase hex prefix. The cache key appends it so a
 * corrected dictionary entry (or a different source word reusing an id) maps
 * to distinct cached content. Returns null when WebCrypto is unavailable.
 */
async function sha256Hex(canonical) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
}

export async function contextDigest(context) {
  const source = isPlainObject(context) ? context : {};
  const canonical = [source.hanzi, source.pinyin, source.meaning]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .join('\u0000');
  return sha256Hex(canonical);
}

/**
 * Fixed-length cache key for a passage request's full identity (topic, size and
 * saved words). The default (small size, no saved words) keeps the legacy
 * `topic:<topic>` key so existing caches/clients are unchanged; any non-default
 * passage hashes the whole identity to a bounded 34-char key, so it can never
 * exceed the DB's 240-char word_key bound however large the inputs grow.
 * Returns null when WebCrypto is unavailable (caller falls back to the legacy
 * key, which is always short enough).
 */
export async function passageCacheKey(context) {
  const source = isPlainObject(context) ? context : {};
  const topic = text(source.topic);
  const size = PASSAGE_SIZES.includes(source.size) ? source.size : 'small';
  const words = Array.isArray(source.words) ? source.words : [];
  if (size === 'small' && words.length === 0) return `topic:${topic}`;
  const canonical = [
    topic,
    size,
    words
      .map((word) => {
        const entry = isPlainObject(word) ? word : {};
        return [entry.word_id, entry.hanzi, entry.pinyin, entry.meaning]
          .map((value) => (typeof value === 'string' ? value.trim() : ''))
          .join('\u0000');
      })
      .sort()
      .join('\u0001'),
  ].join('\u0002');
  const digest = await sha256Hex(canonical);
  return digest ? `p:${digest}` : null;
}

// ---------------------------------------------------------------------------
// Request validation
// ---------------------------------------------------------------------------

/**
 * Validate a generation request.
 *
 *   {task, hsk_level, word_id, user_id?, hanzi?, pinyin?, meaning?, topic?, count?}
 *
 * word_id is the dictionary id (bounded 200 chars). For a passage a topic
 * (bounded 60 chars) may replace it. user_id is optional and defaults to
 * 'anon'; the Edge Function overrides it with the verified caller identity.
 * A sentence request may ask for a batch with count 3..5 (default 1).
 *
 * Returns { valid:true, task, hskLevel, wordKey, userId, context, count } or
 * { valid:false, reason } with a bounded reason code.
 */
export function validateGenerateRequest(request) {
  if (!isPlainObject(request)) {
    return { valid: false, reason: 'not_object' };
  }
  if (!TASKS.includes(request.task)) {
    return { valid: false, reason: 'bad_task' };
  }
  if (
    !Number.isInteger(request.hsk_level) ||
    request.hsk_level < 1 ||
    request.hsk_level > 6
  ) {
    return { valid: false, reason: 'bad_hsk_level' };
  }

  const userId = request.user_id == null ? 'anon' : text(request.user_id);
  if (userId === '' || userId.length > MAX_USER_ID_CHARS) {
    return { valid: false, reason: 'bad_user_id' };
  }

  let wordKey;
  let context;
  let count = 1;
  if (request.task === 'passage') {
    const topic = text(request.topic) || text(request.word_id);
    if (topic === '' || topic.length > MAX_TOPIC_CHARS) {
      return { valid: false, reason: 'bad_topic' };
    }
    const size = request.size == null ? 'small' : text(request.size);
    if (!PASSAGE_SIZES.includes(size)) {
      return { valid: false, reason: 'bad_size' };
    }
    let words = [];
    if (request.words != null) {
      if (!Array.isArray(request.words) || request.words.length > MAX_SAVED_WORDS) {
        return { valid: false, reason: 'bad_words' };
      }
      for (const word of request.words) {
        const normalized = validateSavedWord(word);
        if (normalized === null) return { valid: false, reason: 'bad_words' };
        words.push(normalized);
      }
    }
    wordKey = `topic:${topic}`;
    context = { topic, size, words };
  } else {
    const wordId = text(request.word_id);
    if (wordId === '' || wordId.length > MAX_WORD_ID_CHARS) {
      return { valid: false, reason: 'bad_word_id' };
    }
    // Batches are a sentence-only feature; cloze behavior is unchanged.
    if (request.count != null) {
      if (request.task !== 'sentence') return { valid: false, reason: 'bad_count' };
      if (
        !Number.isInteger(request.count) ||
        request.count < BATCH_MIN ||
        request.count > BATCH_MAX
      ) {
        return { valid: false, reason: 'bad_count' };
      }
      count = request.count;
    }
    wordKey = wordId;
    const hanzi = text(request.hanzi);
    const pinyin = text(request.pinyin);
    const meaning = text(request.meaning);
    // A word task must anchor on the target hanzi; generating a sentence for an
    // unknown word would produce ungrounded content.
    if (hanzi === '') {
      return { valid: false, reason: 'missing_word_context' };
    }
    for (const value of [hanzi, pinyin, meaning]) {
      if (value.length > MAX_CONTEXT_CHARS) {
        return { valid: false, reason: 'bad_word_context' };
      }
    }
    context = { hanzi, pinyin, meaning };
  }

  return {
    valid: true,
    task: request.task,
    hskLevel: request.hsk_level,
    wordKey,
    userId,
    context,
    count,
  };
}

// One saved-word entry: same bounded shape as a word task's context.
function validateSavedWord(word) {
  if (!isPlainObject(word)) return null;
  const wordId = text(word.word_id);
  const hanzi = text(word.hanzi);
  if (wordId === '' || wordId.length > MAX_WORD_ID_CHARS) return null;
  if (hanzi === '') return null;
  const pinyin = text(word.pinyin);
  const meaning = text(word.meaning);
  for (const value of [hanzi, pinyin, meaning]) {
    if (value.length > MAX_CONTEXT_CHARS) return null;
  }
  return { word_id: wordId, hanzi, pinyin, meaning };
}

// ---------------------------------------------------------------------------
// Prompt building
// ---------------------------------------------------------------------------

/**
 * Build the provider prompt for a validated request.
 * system carries the role and hard constraints; user carries the target word
 * (or topic), task type and level. Both tasks demand strict JSON only.
 */
export function buildPrompt(request, wordContext = {}) {
  const level = request.hskLevel;
  const [min, max] = sentenceBand(request.task, level, request.context?.size);
  const context = isPlainObject(wordContext) ? wordContext : {};
  const topic = text(context.topic);

  if (request.task === 'passage') {
    const size = PASSAGE_SIZES.includes(context.size) ? context.size : 'small';
    const { sentences } = PASSAGE_PLAN[size];
    const words = Array.isArray(context.words) ? context.words : [];
    const system = [
      'Return only one JSON object with "title", "hanzi", "pinyin_lines" and "en".',
      `Write an HSK ${level} passage of ${sentences} sentences and ${min}-${max} simplified Chinese Han characters.`,
      'Use vocabulary at or below the requested HSK level.',
      '"pinyin_lines" contains one tone-marked line per sentence. en is concise English. No markdown.',
      words.length > 0
        ? 'Weave the saved vocabulary below naturally into the passage where it fits.'
        : '',
    ]
      .filter((line) => line !== '')
      .join(' ');
    const lines = [`Topic: ${topic}`];
    for (const word of words) {
      lines.push(`Saved word: ${word.hanzi} (${word.pinyin}) — ${word.meaning}`);
    }
    lines.push('Write the passage now.');
    return { system, user: lines.join('\n') };
  }

  if (request.count > 1) {
    const count = request.count;
    const guidance = `Return a JSON object {"items":[...]} with exactly ${count} distinct example sentence objects. Each object has hanzi, pinyin, meaning, cloze and en. Set both hanzi and cloze to the same complete sentence. Set meaning to the target word meaning (not the sentence translation). Set en to a concise English translation, at most 25 words. Every sentence must contain ${text(context.hanzi)} exactly once, and the sentences must differ from each other.`;
    const system = [
      `You are a Chinese language teacher writing material for HSK ${level} learners.`,
      'Hard constraints:',
      '- Use simplified Chinese characters and CJK punctuation only (。，！？、：；“”‘’（）).',
      '  Never use Latin letters, digits or emoji.',
      `- Vocabulary ceiling: HSK ${level} or easier. Do not use words above HSK ${level}.`,
      `- Write ${count} example sentences, each of ${min}-${max} Chinese characters, each using the target word exactly once.`,
      '- "pinyin" must be tone-marked pinyin for the sentence.',
      `Return STRICT JSON only, exactly: {"items":[{"hanzi":"...","pinyin":"...","meaning":"...","cloze":"...","en":"..."}]}`,
      'Return JSON only: no markdown, no commentary.',
      guidance,
    ]
      .filter((line) => line !== '')
      .join('\n');
    const word = [
      `Hanzi: ${text(context.hanzi) || '(unknown)'}`,
      `Pinyin: ${text(context.pinyin) || '(unknown)'}`,
      `Meaning: ${text(context.meaning) || '(unknown)'}`,
    ].join('\n');
    const user = [
      `Task: ${count} example sentences`,
      `Level: HSK ${level}`,
      'Target word:',
      word,
    ].join('\n');
    return { system, user };
  }

  const fieldGuidance = `Set both hanzi and cloze to the exact same complete sentence. Set meaning to the target word meaning, not the sentence translation. Set en to a concise English translation of the sentence, at most 25 words. The sentence must contain ${text(context.hanzi)} exactly once.`;
  const system = [
    `You are a Chinese language teacher writing material for HSK ${level} learners.`,
    'Hard constraints:',
    '- Use simplified Chinese characters and CJK punctuation only (。，！？、：；“”‘’（）).',
    '  Never use Latin letters, digits or emoji.',
    `- Vocabulary ceiling: HSK ${level} or easier. Do not use words above HSK ${level}.`,
    `- Write one example sentence of ${min}-${max} Chinese characters that uses the target word exactly once.`,
    request.task === 'cloze'
      ? '- The "cloze" field must contain the target hanzi exactly once; the client masks it.'
      : '',
    '- "pinyin" must be tone-marked pinyin for the sentence.',
    'Return STRICT JSON only, exactly: {"hanzi":"...","pinyin":"...","meaning":"...","cloze":"...","en":"..."}',
    'Return JSON only: no markdown, no commentary.',
    fieldGuidance,
  ]
    .filter((line) => line !== '')
    .join('\n');

  const word = [
    `Hanzi: ${text(context.hanzi) || '(unknown)'}`,
    `Pinyin: ${text(context.pinyin) || '(unknown)'}`,
    `Meaning: ${text(context.meaning) || '(unknown)'}`,
  ].join('\n');

  const user = [
    `Task: ${request.task === 'cloze' ? 'cloze sentence' : 'example sentence'}`,
    `Level: HSK ${level}`,
    'Target word:',
    word,
  ].join('\n');

  return { system, user };
}

// ---------------------------------------------------------------------------
// Output validation
// ---------------------------------------------------------------------------

function validateHanzi(hanzi, min, max) {
  const value = text(hanzi);
  if (value === '') return { ok: false, reason: 'hanzi_missing' };
  if (value.length > MAX_HANZI_CHARS) return { ok: false, reason: 'hanzi_too_long' };
  if (!isChineseOnly(value)) return { ok: false, reason: 'hanzi_not_chinese' };
  const count = hanCount(value);
  if (count < min || count > max) return { ok: false, reason: 'length_out_of_band' };
  return { ok: true, value };
}

function validatePinyin(pinyin) {
  if (text(pinyin) === '') return { ok: false, reason: 'pinyin_missing' };
  if (text(pinyin).length > MAX_TEXT_CHARS) return { ok: false, reason: 'pinyin_too_long' };
  if (!isPinyinToned(pinyin)) return { ok: false, reason: 'pinyin_not_toned' };
  return { ok: true, value: text(pinyin) };
}

function validateEnglish(meaning) {
  if (text(meaning) === '') return { ok: false, reason: 'meaning_missing' };
  if (text(meaning).length > MAX_TEXT_CHARS) {
    return { ok: false, reason: 'meaning_too_long' };
  }
  return { ok: true, value: text(meaning) };
}

/**
 * Strictly validate parsed provider output.
 *
 * validateAiOutput(task, hskLevel, parsed, targetHanzi?, size?) →
 *   { valid:true, item } or { valid:false, reason }.
 *
 * targetHanzi is the dictionary word for a cloze task; when provided the cloze
 * text must contain it exactly (the client derives the blank by masking it).
 * size selects the passage Han band (small/average/big).
 */
export function validateAiOutput(task, hskLevel, parsed, targetHanzi = null, size = 'small') {
  if (!TASKS.includes(task)) return { valid: false, reason: 'bad_task' };
  if (!Number.isInteger(hskLevel) || hskLevel < 1 || hskLevel > 6) {
    return { valid: false, reason: 'bad_hsk_level' };
  }
  if (!isPlainObject(parsed)) return { valid: false, reason: 'not_object' };

  const [min, max] = sentenceBand(task, hskLevel, size);
  const hanzi = validateHanzi(parsed.hanzi, min, max);
  if (!hanzi.ok) return { valid: false, reason: hanzi.reason };

  if (task === 'passage') {
    const plan = PASSAGE_PLAN[PASSAGE_SIZES.includes(size) ? size : 'small'];
    if (countSentences(hanzi.value) !== plan.sentences) {
      return { valid: false, reason: 'sentence_count_mismatch' };
    }
    const title = text(parsed.title);
    if (title === '' || title.length > MAX_TOPIC_CHARS) {
      return { valid: false, reason: 'title_missing' };
    }
    if (!isChineseOnly(title)) {
      return { valid: false, reason: 'title_not_chinese' };
    }
    const en = validateEnglish(parsed.en);
    if (!en.ok) return { valid: false, reason: en.reason };

    const lines = parsed.pinyin_lines;
    if (!Array.isArray(lines) || lines.length === 0) {
      return { valid: false, reason: 'pinyin_lines_missing' };
    }
    if (lines.length !== countSentences(hanzi.value)) {
      return { valid: false, reason: 'pinyin_lines_mismatch' };
    }
    const pinyinLines = [];
    for (const line of lines) {
      const pinyin = validatePinyin(line);
      if (!pinyin.ok) return { valid: false, reason: pinyin.reason };
      pinyinLines.push(pinyin.value);
    }
    return { valid: true, item: { title, hanzi: hanzi.value, pinyin_lines: pinyinLines, en: en.value } };
  }

  const pinyin = validatePinyin(parsed.pinyin);
  if (!pinyin.ok) return { valid: false, reason: pinyin.reason };
  const meaning = validateEnglish(parsed.meaning);
  if (!meaning.ok) return { valid: false, reason: meaning.reason };

  const cloze = text(parsed.cloze);
  if (cloze === '') return { valid: false, reason: 'cloze_missing' };
  if (!isChineseOnly(cloze)) return { valid: false, reason: 'cloze_not_chinese' };
  if (typeof targetHanzi === 'string' && targetHanzi.trim() !== '') {
    const target = targetHanzi.trim();
    if (!hanzi.value.includes(target)) {
      return { valid: false, reason: 'missing_target' };
    }
    // The UI masks exactly one occurrence, so the target must appear exactly
    // once in both the sentence and the cloze text.
    if (countOccurrences(hanzi.value, target) !== 1) {
      return { valid: false, reason: 'target_repeated' };
    }
    if (!cloze.includes(target)) {
      return { valid: false, reason: 'cloze_missing_target' };
    }
    if (countOccurrences(cloze, target) !== 1) {
      return { valid: false, reason: 'cloze_target_repeated' };
    }
  }

  const item = {
    hanzi: hanzi.value,
    pinyin: pinyin.value,
    meaning: meaning.value,
    cloze,
  };
  if (typeof parsed.en === 'string' && parsed.en.trim() !== '') {
    item.en = parsed.en.trim();
  }
  return { valid: true, item };
}

/**
 * Strictly validate a sentence batch: the parsed object must be
 * {items:[...]} with exactly `count` items (3-5). All items are validated
 * against the single-item rules (target exactly once, band, pinyin, cloze);
 * any failure rejects the whole batch. Sentences must be distinct.
 *
 * → { valid:true, items } or { valid:false, reason }.
 */
export function validateSentenceBatch(count, hskLevel, parsed, targetHanzi) {
  if (!isPlainObject(parsed) || !Array.isArray(parsed.items)) {
    return { valid: false, reason: 'items_missing' };
  }
  if (parsed.items.length !== count) {
    return { valid: false, reason: 'items_count_mismatch' };
  }
  const items = [];
  const seen = new Set();
  for (const entry of parsed.items) {
    const result = validateAiOutput('sentence', hskLevel, entry, targetHanzi);
    if (!result.valid) return { valid: false, reason: result.reason };
    if (seen.has(result.item.hanzi)) {
      return { valid: false, reason: 'duplicate_sentence' };
    }
    seen.add(result.item.hanzi);
    items.push(result.item);
  }
  return { valid: true, items };
}

/**
 * Word ids of saved words whose hanzi actually occurs in the passage text.
 * Derived here (not trusted from the provider) so the result is deterministic
 * and cannot over-report. Only full-context saved words are considered.
 */
export function usedWordIds(hanzi, words) {
  if (typeof hanzi !== 'string' || !Array.isArray(words)) return [];
  const used = [];
  for (const word of words) {
    if (!isPlainObject(word)) continue;
    const id = text(word.word_id);
    const target = text(word.hanzi);
    if (id === '' || target === '') continue;
    if (hanzi.includes(target) && !used.includes(id)) used.push(id);
  }
  return used;
}
