// KIROSHI — Phase 3 video contract (pure ESM, no dependencies).
//
// This module is the single source of truth shared by:
//   * supabase/functions/video-ingest/index.ts (Deno Edge Function)
//   * scripts/video-contract.mjs (re-export shim)
//   * scripts/import-video.mjs (Node operator CLI)
//   * tests/verify-video-contract.mjs
//
// It is deliberately runtime-neutral: no Node built-ins and no Deno globals.
// It mirrors the invariants enforced in supabase/migrations/0007_videos.sql:
//   * YouTube ids are 11 chars from [A-Za-z0-9_-]; the stored id is 'yt_' + id.
//   * A transcript is an array of caption lines:
//       {zh, pinyin, en, start_seconds, duration_seconds}
//     zh is required and must contain Han; starts are non-decreasing; every
//     duration is positive; payload sizes are bounded.
//   * Publishing requires review and a reviewer, plus exactly one of: a valid
//     non-empty transcript with a source, or an empty transcript (subtitles
//     unavailable) with no source.
//   * Metadata refreshes may only touch the YouTube-owned columns. Transcript,
//     status, HSK, reviewer and discovery provenance are never overwritten by
//     a refresh.
//   * The public catalog only exposes fresh (30 day), embeddable, published
//     rows with a valid transcript.

export const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export const VIDEO_ID_PREFIX = 'yt_';
export const MAX_TRANSCRIPT_LINES = 2000;
export const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
export const MAX_ZH_CHARS = 500;
export const MAX_PINYIN_CHARS = 1000;
export const MAX_EN_CHARS = 1000;
export const MAX_TOTAL_ZH_CHARS = 200_000;
export const MAX_TOTAL_PINYIN_CHARS = 400_000;
export const MAX_TOTAL_EN_CHARS = 400_000;
export const FRESH_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
// Han ranges accepted in zh captions. Kept byte-for-byte in sync with the SQL
// validator (public.video_transcript_valid) so JS and Postgres can never
// disagree about what counts as Han:
//   U+3400-U+4DBF  CJK Unified Ideographs Extension A
//   U+4E00-U+9FFF  CJK Unified Ideographs
//   U+F900-U+FAFF  CJK Compatibility Ideographs
export const HAN_RANGES = Object.freeze([
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xf900, 0xfaff],
]);
export const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

// Discovery / refresh bounds shared by the function, CLI and tests.
export const MAX_SEARCH_RESULTS = 10;
export const MAX_REFRESH_BATCH = 50;
export const MAX_DISCOVER_QUERIES = 10;
export const MAX_QUERY_LENGTH = 120;
export const MAX_SEARCH_CALLS = 24;
export const ACTIONS = Object.freeze(['discover', 'import', 'refresh', 'reject']);
export const DISCOVERY_CATEGORIES = Object.freeze([
  '华语电视剧 第1集',
  '中国电视剧 第1集',
  '台剧 第1集',
  '中文 日常 vlog',
  '中国 旅行 vlog',
  '中国 美食 探店',
  '台湾 生活 vlog',
  '国产动画 第1集',
  '中文 动画 短片',
  '中文 电影 影评',
  '中文 访谈 人物',
  '华语 综艺 第1期',
]);
// Backwards-compatible alias used by early callers.
export const DISCOVER_ACTIONS = ACTIONS;

const VTT_TIMESTAMP_RE =
  /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/;
const CUE_TIMING_RE = /^\s*(\S+)\s*-->\s*(\S+)/;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True for a syntactically valid YouTube video id. */
export function isValidYoutubeId(youtubeId) {
  return typeof youtubeId === 'string' && YOUTUBE_ID_RE.test(youtubeId);
}

/** Deterministic primary key for a YouTube id; null when the id is invalid. */
export function stableVideoId(youtubeId) {
  return isValidYoutubeId(youtubeId) ? VIDEO_ID_PREFIX + youtubeId : null;
}

/**
 * Accept either our stable key ('yt_XXXXXXXXXXX') or a bare YouTube id and
 * return both spellings. Returns null for anything malformed.
 */
export function normalizeVideoKey(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (isValidYoutubeId(raw)) {
    return { youtubeId: raw, videoId: VIDEO_ID_PREFIX + raw };
  }
  if (raw.startsWith(VIDEO_ID_PREFIX)) {
    const youtubeId = raw.slice(VIDEO_ID_PREFIX.length);
    if (isValidYoutubeId(youtubeId)) {
      return { youtubeId, videoId: raw };
    }
  }
  return null;
}

/**
 * Parse an ISO 8601 duration as used by YouTube (P[n]DT[n]H[n]M[n]S).
 * Returns whole seconds, or null when the input is not a supported duration.
 */
export function parseIso8601Duration(value) {
  if (typeof value !== 'string') return null;
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
    value,
  );
  if (!match) return null;
  const [, d, h, m, s] = match;
  if (!d && !h && !m && !s) return null;
  const seconds =
    Number(d ?? 0) * 86400 +
    Number(h ?? 0) * 3600 +
    Number(m ?? 0) * 60 +
    Number(s ?? 0);
  if (!Number.isFinite(seconds)) return null;
  return Math.round(seconds);
}

const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

function normalizeLine(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: 'line_not_object' };
  }
  const zh = typeof raw.zh === 'string' ? raw.zh.trim() : null;
  if (zh === null || zh === '') {
    return { ok: false, reason: 'zh_missing' };
  }
  if (!HAN_RE.test(zh)) {
    return { ok: false, reason: 'zh_no_han' };
  }
  if (zh.length > MAX_ZH_CHARS) {
    return { ok: false, reason: 'zh_too_long' };
  }

  const pinyin = raw.pinyin == null ? '' : raw.pinyin;
  const en = raw.en == null ? '' : raw.en;
  if (typeof pinyin !== 'string' || typeof en !== 'string') {
    return { ok: false, reason: 'translation_not_string' };
  }
  if (pinyin.trim().length > MAX_PINYIN_CHARS) {
    return { ok: false, reason: 'pinyin_too_long' };
  }
  if (en.trim().length > MAX_EN_CHARS) {
    return { ok: false, reason: 'en_too_long' };
  }

  if (!isFiniteNumber(raw.start_seconds) || raw.start_seconds < 0) {
    return { ok: false, reason: 'bad_start' };
  }
  if (!isFiniteNumber(raw.duration_seconds) || raw.duration_seconds <= 0) {
    return { ok: false, reason: 'bad_duration' };
  }

  return {
    ok: true,
    line: {
      zh,
      pinyin: pinyin.trim(),
      en: en.trim(),
      start_seconds: raw.start_seconds,
      duration_seconds: raw.duration_seconds,
    },
  };
}

/**
 * Validate a transcript and return normalized lines.
 * Never throws on wrong JSON types: they simply fail validation.
 * Returns { valid: false, reason } or { valid: true, lines, lineCount }.
 */
export function validateTranscript(transcript) {
  if (!Array.isArray(transcript)) {
    return { valid: false, reason: 'not_array' };
  }
  if (transcript.length < 1) {
    return { valid: false, reason: 'empty' };
  }
  if (transcript.length > MAX_TRANSCRIPT_LINES) {
    return { valid: false, reason: 'too_many_lines' };
  }

  const lines = [];
  let previousStart = 0;
  let totalZh = 0;
  let totalPinyin = 0;
  let totalEn = 0;

  for (const raw of transcript) {
    const result = normalizeLine(raw);
    if (!result.ok) {
      return { valid: false, reason: result.reason };
    }
    const line = result.line;
    if (line.start_seconds < previousStart) {
      return { valid: false, reason: 'starts_not_monotonic' };
    }
    previousStart = line.start_seconds;
    totalZh += line.zh.length;
    totalPinyin += line.pinyin.length;
    totalEn += line.en.length;
    lines.push(line);
  }

  if (totalZh > MAX_TOTAL_ZH_CHARS) {
    return { valid: false, reason: 'zh_total_too_long' };
  }
  if (totalPinyin > MAX_TOTAL_PINYIN_CHARS) {
    return { valid: false, reason: 'pinyin_total_too_long' };
  }
  if (totalEn > MAX_TOTAL_EN_CHARS) {
    return { valid: false, reason: 'en_total_too_long' };
  }

  let bytes;
  try {
    bytes = new TextEncoder().encode(JSON.stringify(lines)).length;
  } catch {
    return { valid: false, reason: 'unserializable' };
  }
  if (bytes > MAX_TRANSCRIPT_BYTES) {
    return { valid: false, reason: 'too_large' };
  }

  return { valid: true, lines, lineCount: lines.length };
}

/**
 * Publishing gate: reviewed flag and reviewer are required. A non-empty
 * transcript additionally needs a transcript source; an empty transcript is the
 * explicit subtitles-unavailable state and must carry no source.
 */
export function validatePublishGate(candidate) {
  if (!isPlainObject(candidate)) {
    return { ok: false, reason: 'not_object' };
  }
  if (candidate.reviewed !== true) {
    return { ok: false, reason: 'not_reviewed' };
  }
  if (typeof candidate.reviewed_by !== 'string' || candidate.reviewed_by.trim() === '') {
    return { ok: false, reason: 'missing_reviewer' };
  }
  const hasSource =
    typeof candidate.transcript_source === 'string' &&
    candidate.transcript_source.trim() !== '';
  if (Array.isArray(candidate.transcript) && candidate.transcript.length === 0) {
    if (hasSource) return { ok: false, reason: 'source_without_transcript' };
    return { ok: true, transcript: [] };
  }
  if (!hasSource) {
    return { ok: false, reason: 'missing_source' };
  }
  const transcript = validateTranscript(candidate.transcript);
  if (!transcript.valid) {
    return { ok: false, reason: `transcript:${transcript.reason}` };
  }
  return { ok: true, transcript: transcript.lines };
}

/** Freshness: strictly inside the rolling 30 day window. */
export function isFresh30Days(lastRefreshedAt, now = Date.now()) {
  const refreshed = lastRefreshedAt instanceof Date
    ? lastRefreshedAt.getTime()
    : new Date(lastRefreshedAt).getTime();
  const reference = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(refreshed) || !Number.isFinite(reference)) return false;
  return refreshed > reference - FRESH_WINDOW_MS;
}

/** A YouTube videos.list item may be imported only when public + embeddable. */
export function isPublicEmbeddable(item) {
  return (
    isPlainObject(item) &&
    isPlainObject(item.status) &&
    item.status.privacyStatus === 'public' &&
    item.status.embeddable === true
  );
}

function toIso(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function bestThumbnail(snippet) {
  const thumbs = snippet?.thumbnails;
  if (!isPlainObject(thumbs)) return null;
  for (const key of ['maxres', 'standard', 'high', 'medium', 'default']) {
    const url = thumbs[key]?.url;
    if (typeof url === 'string' && url.trim() !== '') return url;
  }
  return null;
}

/**
 * Build the metadata-only update for a YouTube videos.list item.
 * The returned object contains ONLY the YouTube-owned columns; transcript,
 * status, hsk_level, reviewer, source and discovery_query are deliberately
 * absent so a refresh can never clobber curation.
 */
export function buildMetadataUpdate(item, now = new Date()) {
  if (!isPlainObject(item)) {
    throw new TypeError('buildMetadataUpdate expects a videos.list item');
  }
  const snippet = isPlainObject(item.snippet) ? item.snippet : {};
  const contentDetails = isPlainObject(item.contentDetails) ? item.contentDetails : {};
  const status = isPlainObject(item.status) ? item.status : {};
  const timestamp = toIso(now) ?? new Date().toISOString();

  const update = {
    last_refreshed_at: timestamp,
    updated_at: timestamp,
  };

  if (typeof snippet.title === 'string') update.title = snippet.title;
  if (typeof snippet.channelTitle === 'string') update.channel_name = snippet.channelTitle;
  if (typeof snippet.channelId === 'string') update.channel_id = snippet.channelId;

  const seconds = parseIso8601Duration(contentDetails.duration);
  if (seconds !== null) update.duration_seconds = seconds;

  const published = toIso(snippet.publishedAt);
  if (published !== null) update.published_at = published;

  const thumbnail = bestThumbnail(snippet);
  if (thumbnail !== null) update.thumbnail_url = thumbnail;

  if (typeof status.embeddable === 'boolean') update.embeddable = status.embeddable;

  const caption = contentDetails.caption;
  if (caption === 'true') update.caption_available = true;
  else if (caption === 'false') update.caption_available = false;

  return update;
}

/**
 * Build the minimal payload that retires an unavailable row (missing from
 * YouTube, private or nonembeddable). Only lifecycle columns move: transcript,
 * reviewer, source and discovery provenance are deliberately untouched.
 */
export function buildUnavailableRejectUpdate(now = new Date()) {
  const timestamp = toIso(now) ?? new Date().toISOString();
  return {
    status: 'rejected',
    last_refreshed_at: timestamp,
    updated_at: timestamp,
  };
}

/**
 * Build the review row inserted by discovery for a new public/embeddable item.
 * Returns null when the item cannot satisfy the table's NOT NULL / bounded
 * column contract, so one bad item cannot poison a multi-row insert.
 */
// ---------------------------------------------------------------------------
// Content-first discovery gate
// ---------------------------------------------------------------------------

// This is deliberately a modest relevance filter, not an enjoyment classifier.
// Human review still decides whether a video is compelling, in Chinese and at a
// suitable legacy HSK 2.0 level. Discovery must not fill the queue with lessons
// merely because their titles contain "HSK".
const LESSON_TEXT_RE =
  /(?:\bHSK\s*[1-9]\b|\blearn\s+(?:mandarin|chinese)\b|\bchinese\s+(?:lesson|listening|class|course|grammar|vocabulary)\b|\bmandarin\s+(?:lesson|class|course)\b|中文(?:教学|课程|教程|课堂)|汉语(?:教学|课程|教程|课堂)|学习中文|学习汉语|学中文|学汉语|听力练习|语法课|词汇课)/i;

/**
 * Return null when the item is a valid discovery candidate, otherwise a
 * bounded, enumerable reason string. Single source of truth for the gate:
 * isDiscoveryCandidate must delegate to this, not duplicate it.
 */
export function discoverySkipReason(item) {
  if (!isPublicEmbeddable(item)) return 'unavailable';
  const snippet = isPlainObject(item.snippet) ? item.snippet : {};
  const contentDetails = isPlainObject(item.contentDetails) ? item.contentDetails : {};
  const duration = parseIso8601Duration(contentDetails.duration);
  if (duration === null) return 'no_duration';
  if (duration < 180) return 'too_short';
  const text = [snippet.title, snippet.channelTitle]
    .filter((value) => typeof value === 'string')
    .join(' ');
  if (LESSON_TEXT_RE.test(text)) return 'lesson_like_title';
  return null;
}

/** True when discovery may queue the item; see discoverySkipReason. */
export function isDiscoveryCandidate(item) {
  return discoverySkipReason(item) === null;
}

export function buildCandidateInsert(level, discoveryQuery, item, now = new Date()) {
  if (!isPlainObject(item)) return null;
  if (level !== null && (!Number.isInteger(level) || level < 1 || level > 6)) return null;
  const youtubeId = item.id;
  if (!isValidYoutubeId(youtubeId)) return null;
  if (!isPublicEmbeddable(item)) return null;

  const snippet = isPlainObject(item.snippet) ? item.snippet : {};
  const contentDetails = isPlainObject(item.contentDetails) ? item.contentDetails : {};

  const title = typeof snippet.title === 'string' ? snippet.title.trim() : '';
  if (title === '' || title.length > 300) return null;

  const channelName = typeof snippet.channelTitle === 'string' ? snippet.channelTitle.trim() : '';
  if (channelName === '' || channelName.length > 200) return null;

  const channelId = typeof snippet.channelId === 'string' ? snippet.channelId.trim() : '';
  if (channelId === '' || channelId.length > 200) return null;

  const thumbnail = bestThumbnail(snippet);
  if (thumbnail === null || thumbnail.length > 2000) return null;

  const durationSeconds = parseIso8601Duration(contentDetails.duration);
  if (durationSeconds === null) return null;

  const publishedAt = toIso(snippet.publishedAt);
  if (publishedAt === null) return null;

  const timestamp = toIso(now) ?? new Date().toISOString();
  const query = typeof discoveryQuery === 'string' && discoveryQuery.trim() !== ''
    ? discoveryQuery.trim().slice(0, 200)
    : null;

  return {
    id: VIDEO_ID_PREFIX + youtubeId,
    youtube_id: youtubeId,
    title,
    hsk_level: level,
    channel_name: channelName,
    channel_id: channelId,
    duration_seconds: durationSeconds,
    published_at: publishedAt,
    thumbnail_url: thumbnail,
    transcript: [],
    transcript_source: null,
    reviewed_by: null,
    reviewed_at: null,
    status: 'review',
    caption_available: contentDetails.caption === 'true',
    embeddable: true,
    discovery_query: query,
    last_refreshed_at: timestamp,
    created_at: timestamp,
    updated_at: timestamp,
  };
}

// ---------------------------------------------------------------------------
// Caption parsing (WebVTT and SubRip)
// ---------------------------------------------------------------------------

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(text) {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, name) => NAMED_ENTITIES[name]);
}

function stripCueMarkup(text) {
  return decodeEntities(
    text
      // VTT inline timestamps, SRT/HTML tags, ASS override blocks.
      .replace(/<[^>]*>/g, '')
      .replace(/\{\\[^}]*\}/g, ''),
  )
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '')
    .join(' ');
}

function parseTimestamp(value) {
  const match = VTT_TIMESTAMP_RE.exec(value.trim());
  if (!match) return null;
  const [, hours, minutes, seconds, fraction] = match;
  const h = Number(hours ?? 0);
  const m = Number(minutes);
  const s = Number(seconds);
  if (m > 59 || s > 59) return null;
  const ms = fraction ? Number(fraction.padEnd(3, '0')) : 0;
  return h * 3600 + m * 60 + s + ms / 1000;
}

/**
 * Parse VTT or SRT captions into transcript lines.
 * Handles BOM, CRLF, cue identifiers, WEBVTT header/NOTE blocks, dot or comma
 * timestamps and inline markup. Cues with non-positive duration are dropped.
 */
export function parseCaption(input) {
  if (typeof input !== 'string' || input.trim() === '') return [];

  const text = input
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');

  const blocks = text.split(/\n{2,}/);
  const lines = [];

  for (const block of blocks) {
    const rawLines = block
      .split('\n')
      .map((line) => line.trim())
      .filter((line, index, all) => !(index === all.length - 1 && line === ''));
    if (rawLines.length === 0) continue;

    const first = rawLines[0].toUpperCase();
    if (first.startsWith('WEBVTT')) continue;
    if (/^(NOTE|STYLE|REGION)(\s|$)/.test(first)) continue;

    let timingIndex = rawLines.findIndex((line) => CUE_TIMING_RE.test(line));
    if (timingIndex === -1) continue;

    const timing = CUE_TIMING_RE.exec(rawLines[timingIndex]);
    const start = parseTimestamp(timing[1]);
    const end = parseTimestamp(timing[2]);
    if (start === null || end === null) continue;

    const duration = end - start;
    if (!(duration > 0)) continue;

    const body = rawLines
      .slice(timingIndex + 1)
      .join('\n');
    const zh = stripCueMarkup(body);
    if (zh === '') continue;

    lines.push({
      zh,
      pinyin: '',
      en: '',
      start_seconds: start,
      duration_seconds: duration,
    });
  }

  return lines;
}

/**
 * Validate a discovery request: optional legacy levels are checked but never
 * used to choose content; max is 1..10; extra queries are bounded; explicit
 * operator ids (stable key or YouTube id) bypass search and go straight to
 * videos.list.
 */
export function validateDiscoverRequest(request) {
  if (!isPlainObject(request)) {
    return { valid: false, reason: 'not_object' };
  }
  const levels = request.levels === undefined ? [] : request.levels;
  const { max } = request;
  if (!Array.isArray(levels)) {
    return { valid: false, reason: 'levels_required' };
  }
  if (levels.length > 6) {
    return { valid: false, reason: 'too_many_levels' };
  }
  const seen = new Set();
  for (const level of levels) {
    if (!Number.isInteger(level) || level < 1 || level > 6) {
      return { valid: false, reason: 'bad_level' };
    }
    if (seen.has(level)) {
      return { valid: false, reason: 'duplicate_level' };
    }
    seen.add(level);
  }
  if (!Number.isInteger(max) || max < 1 || max > 10) {
    return { valid: false, reason: 'bad_max' };
  }

  const queries = normalizeDiscoveryQueries(request.queries);
  if (queries === null) {
    return { valid: false, reason: 'bad_queries' };
  }

  const ids = normalizeVideoKeys(request.ids, MAX_REFRESH_BATCH);
  if (!ids.valid) return ids;

  return {
    valid: true,
    levels: [...seen].sort((a, b) => a - b),
    max,
    queries,
    ids: ids.keys,
  };
}

/**
 * Optional discovery query list: null for a malformed value, otherwise a
 * de-duplicated array of trimmed strings (<= MAX_DISCOVER_QUERIES).
 */
export function normalizeDiscoveryQueries(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_DISCOVER_QUERIES) return null;
  const out = [];
  const seen = new Set();
  for (const raw of value) {
    if (typeof raw !== 'string') return null;
    const query = raw.trim();
    if (query === '') continue;
    if (query.length > MAX_QUERY_LENGTH) return null;
    if (seen.has(query)) continue;
    seen.add(query);
    out.push(query);
  }
  return out;
}

/**
 * Normalize an id list (stable key or YouTube id) into {youtubeId, videoId}.
 * Returns { valid:true, keys } or { valid:false, reason }.
 */
export function normalizeVideoKeys(values, max = MAX_REFRESH_BATCH) {
  if (values == null) return { valid: true, keys: [] };
  if (!Array.isArray(values)) return { valid: false, reason: 'ids_not_array' };
  if (values.length > max) return { valid: false, reason: 'too_many_ids' };
  const keys = [];
  const seen = new Set();
  for (const value of values) {
    const key = normalizeVideoKey(value);
    if (!key) return { valid: false, reason: 'bad_video_id' };
    if (seen.has(key.youtubeId)) continue;
    seen.add(key.youtubeId);
    keys.push(key);
  }
  return { valid: true, keys };
}

/**
 * Validate an import request and return a normalized payload.
 *
 * transcript may be an empty array, which means "subtitles unavailable" and is
 * valid ONLY when transcript_source is null/absent. A non-empty transcript keeps
 * every existing rule and must carry a source. Everything else is unchanged.
 */
export function validateImportRequest(request) {
  if (!isPlainObject(request)) {
    return { valid: false, reason: 'not_object' };
  }
  const key = normalizeVideoKey(
    request.youtube_id ?? request.video_id ?? request.id,
  );
  if (!key) return { valid: false, reason: 'bad_video_id' };

  if (!Number.isInteger(request.hsk_level) || request.hsk_level < 1 || request.hsk_level > 6) {
    return { valid: false, reason: 'bad_hsk' };
  }

  const noSubtitles =
    Array.isArray(request.transcript) && request.transcript.length === 0;
  let transcript;
  if (noSubtitles) {
    if (request.transcript_source != null) {
      return { valid: false, reason: 'transcript:source_without_lines' };
    }
    transcript = { valid: true, lines: [] };
  } else {
    transcript = validateTranscript(request.transcript);
    if (!transcript.valid) {
      return { valid: false, reason: `transcript:${transcript.reason}` };
    }
  }

  if (
    request.transcript_source != null &&
    (typeof request.transcript_source !== 'string' || request.transcript_source.trim() === '')
  ) {
    return { valid: false, reason: 'bad_source' };
  }
  if (
    request.reviewed_by != null &&
    (typeof request.reviewed_by !== 'string' || request.reviewed_by.trim() === '')
  ) {
    return { valid: false, reason: 'bad_reviewer' };
  }
  if (
    request.allow_rejected != null &&
    typeof request.allow_rejected !== 'boolean'
  ) {
    return { valid: false, reason: 'bad_allow_rejected' };
  }

  return {
    valid: true,
    youtubeId: key.youtubeId,
    videoId: key.videoId,
    hskLevel: request.hsk_level,
    transcript: transcript.lines,
    reviewed: request.reviewed === true,
    reviewedBy: typeof request.reviewed_by === 'string' ? request.reviewed_by.trim() : '',
    transcriptSource:
      typeof request.transcript_source === 'string' ? request.transcript_source.trim() : '',
    // Rejected rows are terminal until an operator deliberately overrides.
    allowRejected: request.allow_rejected === true,
  };
}

/**
 * Validate a refresh request: explicit ids, the stale-published sweep, or the
 * scheduled due-soon sweep (28 days, two days before public expiry), with a
 * hard per-run chunk cap of MAX_REFRESH_BATCH (50).
 */
export function validateRefreshRequest(request) {
  if (request != null && !isPlainObject(request)) {
    return { valid: false, reason: 'not_object' };
  }
  const body = request ?? {};
  if (body.due_soon != null && typeof body.due_soon !== 'boolean') {
    return { valid: false, reason: 'bad_due_soon' };
  }
  const ids = normalizeVideoKeys(body.ids, MAX_REFRESH_BATCH);
  if (!ids.valid) return ids;
  const limit = body.limit == null ? MAX_REFRESH_BATCH : body.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_REFRESH_BATCH) {
    return { valid: false, reason: 'bad_limit' };
  }
  const stale = body.stale == null ? true : body.stale;
  if (typeof stale !== 'boolean') {
    return { valid: false, reason: 'bad_stale' };
  }
  if (ids.keys.length === 0 && stale !== true) {
    return { valid: false, reason: 'empty_refresh' };
  }
  return { valid: true, keys: ids.keys, limit, stale };
}

/** Validate a reject request: at least one stable/YouTube id. */
export function validateRejectRequest(request) {
  if (!isPlainObject(request)) {
    return { valid: false, reason: 'not_object' };
  }
  const rawIds = request.ids ?? request.id ?? request.youtube_id ?? request.video_id;
  const values = rawIds == null ? [] : Array.isArray(rawIds) ? rawIds : [rawIds];
  const ids = normalizeVideoKeys(values, MAX_REFRESH_BATCH);
  if (!ids.valid) return ids;
  if (ids.keys.length === 0) {
    return { valid: false, reason: 'ids_required' };
  }
  return { valid: true, keys: ids.keys };
}

// ---------------------------------------------------------------------------
// Ingest authentication helpers
// ---------------------------------------------------------------------------

/**
 * Extract a bearer token from an Authorization header.
 * Accepts exactly one non-empty token and rejects trailing junk.
 */
export function parseBearerToken(header) {
  if (typeof header !== 'string') return null;
  const match = /^Bearer[ \t]+([^ \t]+)[ \t]*$/i.exec(header.trim());
  return match ? match[1] : null;
}

/** SHA-256 digest as a fixed 32-byte Uint8Array, or null on bad input. */
export async function sha256Digest(value) {
  if (typeof value !== 'string' || value === '') return null;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const bytes = new TextEncoder().encode(value);
  const digest = await subtle.digest('SHA-256', bytes);
  return new Uint8Array(digest);
}

/**
 * Fixed-length XOR comparison over byte arrays. Both inputs are digest-sized
 * (32 bytes) in practice; lengths are checked first and the loop always runs
 * to the end so timing does not leak a matching prefix.
 */
export function constantTimeEqualBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false;
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Constant-time bearer check: digest both sides with SHA-256, then compare the
 * fixed-length digests with an XOR accumulator. Never compares raw secrets.
 */
export async function verifyIngestKey(provided, expected) {
  if (typeof provided !== 'string' || provided === '') return false;
  if (typeof expected !== 'string' || expected === '') return false;
  const [a, b] = await Promise.all([sha256Digest(provided), sha256Digest(expected)]);
  if (!a || !b) return false;
  return constantTimeEqualBytes(a, b);
}