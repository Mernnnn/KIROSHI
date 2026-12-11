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
export const MAX_HANZI_CHARS = 400;
export const MAX_TEXT_CHARS = 400;
export const MAX_REQUEST_BYTES = 2048;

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

/** Inclusive Han-length band for a task and HSK level. */
export function sentenceBand(task, hskLevel) {
  if (task === 'passage') return [80, 200];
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
export async function contextDigest(context) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const source = isPlainObject(context) ? context : {};
  const canonical = [source.hanzi, source.pinyin, source.meaning]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .join('\u0000');
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
}

// ---------------------------------------------------------------------------
// Request validation
// ---------------------------------------------------------------------------

/**
 * Validate a generation request.
 *
 *   {task, hsk_level, word_id, user_id?, hanzi?, pinyin?, meaning?, topic?}
 *
 * word_id is the dictionary id (bounded 200 chars). For a passage a topic
 * (bounded 60 chars) may replace it. user_id is optional and defaults to
 * 'anon'; the Edge Function overrides it with the verified caller identity.
 *
 * Returns { valid:true, task, hskLevel, wordKey, userId, context } or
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
  if (request.task === 'passage') {
    const topic = text(request.topic) || text(request.word_id);
    if (topic === '' || topic.length > MAX_TOPIC_CHARS) {
      return { valid: false, reason: 'bad_topic' };
    }
    wordKey = `topic:${topic}`;
    context = { topic };
  } else {
    const wordId = text(request.word_id);
    if (wordId === '' || wordId.length > MAX_WORD_ID_CHARS) {
      return { valid: false, reason: 'bad_word_id' };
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
  };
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
  const [min, max] = sentenceBand(request.task, level);
  const context = isPlainObject(wordContext) ? wordContext : {};
  const topic = text(context.topic);

  if (request.task === 'passage') {
    return {
      system: [
        'Return only one JSON object with "title", "hanzi", "pinyin_lines" and "en".',
        `Write a five-sentence HSK ${level} passage of ${min}-${max} simplified Chinese Han characters.`,
        'Each sentence has 16-25 Han characters. Use vocabulary at or below the requested HSK level.',
        '"pinyin_lines" contains one tone-marked line per sentence. en is concise English. No markdown.',
      ].join(' '),
      user: `Topic: ${topic}\nWrite the passage now.`,
    };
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
 * validateAiOutput(task, hskLevel, parsed, targetHanzi?) →
 *   { valid:true, item } or { valid:false, reason }.
 *
 * targetHanzi is the dictionary word for a cloze task; when provided the cloze
 * text must contain it exactly (the client derives the blank by masking it).
 */
export function validateAiOutput(task, hskLevel, parsed, targetHanzi = null) {
  if (!TASKS.includes(task)) return { valid: false, reason: 'bad_task' };
  if (!Number.isInteger(hskLevel) || hskLevel < 1 || hskLevel > 6) {
    return { valid: false, reason: 'bad_hsk_level' };
  }
  if (!isPlainObject(parsed)) return { valid: false, reason: 'not_object' };

  const [min, max] = sentenceBand(task, hskLevel);
  const hanzi = validateHanzi(parsed.hanzi, min, max);
  if (!hanzi.ok) return { valid: false, reason: hanzi.reason };

  if (task === 'passage') {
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