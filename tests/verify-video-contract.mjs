// KIROSHI — Phase 3 video contract verification.
//
// Runs pure unit assertions against the shared video contract (canonical module
// under supabase/functions/video-ingest/contract.mjs, re-exported by
// scripts/video-contract.mjs), real auth checks against the contract helpers,
// and static assertions against the migration, Edge Function, config and CLI.
// No network, no database, no dependencies.
//
//   node tests/verify-video-contract.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  ACTIONS,
  MAX_REFRESH_BATCH,
  MAX_SEARCH_RESULTS,
  FRESH_WINDOW_MS,
  HAN_RANGES,
  buildCandidateInsert,
  buildMetadataUpdate,
  buildUnavailableRejectUpdate,
  constantTimeEqualBytes,
  discoverySkipReason,
  isFresh30Days,
  isDiscoveryCandidate,
  isPublicEmbeddable,
  isValidYoutubeId,
  normalizeVideoKey,
  normalizeVideoKeys,
  parseBearerToken,
  parseCaption,
  parseIso8601Duration,
  sha256Digest,
  stableVideoId,
  validateDiscoverRequest,
  validateImportRequest,
  validatePublishGate,
  validateRefreshRequest,
  validateRejectRequest,
  validateTranscript,
  verifyIngestKey,
} from '../scripts/video-contract.mjs';

// The canonical module and the Node shim must expose the same surface.
import * as canonical from '../supabase/functions/video-ingest/contract.mjs';
import * as shim from '../scripts/video-contract.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..');
const MIGRATION_PATH = join(ROOT, 'supabase', 'migrations', '0007_videos.sql');
const MIGRATION_0008_PATH = join(ROOT, 'supabase', 'migrations', '0008_content_first_discovery.sql');
const FUNCTION_PATH = join(ROOT, 'supabase', 'functions', 'video-ingest', 'index.ts');
const CONTRACT_PATH = join(ROOT, 'supabase', 'functions', 'video-ingest', 'contract.mjs');
const CONFIG_PATH = join(ROOT, 'supabase', 'config.toml');
const CLI_PATH = join(ROOT, 'scripts', 'import-video.mjs');
const SQL = readFileSync(MIGRATION_PATH, 'utf8');
const SQL_0008 = readFileSync(MIGRATION_0008_PATH, 'utf8');
const FN = readFileSync(FUNCTION_PATH, 'utf8');
const CONTRACT_SRC = readFileSync(CONTRACT_PATH, 'utf8');
const CONFIG = readFileSync(CONFIG_PATH, 'utf8');
const CLI = readFileSync(CLI_PATH, 'utf8');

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

async function testAsync(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`FAIL ${name}\n     ${error.message}`);
  }
}

function slice(from, to) {
  const start = SQL.indexOf(from);
  assert.notEqual(start, -1, `missing SQL anchor: ${from}`);
  if (to === undefined) return SQL.slice(start);
  const end = SQL.indexOf(to, start + from.length);
  assert.notEqual(end, -1, `missing SQL terminator: ${to}`);
  return SQL.slice(start, end);
}

const goodLines = [
  { zh: '你好', pinyin: 'nǐ hǎo', en: 'hello', start_seconds: 0, duration_seconds: 2.4 },
  { zh: '世界', pinyin: 'shì jiè', en: 'world', start_seconds: 2.4, duration_seconds: 1.6 },
];

const GOOD_VIDEO_ITEM = {
  id: 'dQw4w9WgXcQ',
  snippet: {
    title: 'Learn Chinese — Greetings',
    channelTitle: 'KIROSHI Learn',
    channelId: 'UC1234567890abcdefghij',
    publishedAt: '2026-01-02T03:04:05Z',
    thumbnails: {
      default: { url: 'https://i.ytimg.com/vi/x/default.jpg' },
      high: { url: 'https://i.ytimg.com/vi/x/high.jpg' },
    },
  },
  contentDetails: { duration: 'PT1H2M3S', caption: 'true' },
  status: { privacyStatus: 'public', embeddable: true },
};

// ---------------------------------------------------------------------------
// 1. YouTube ids
// ---------------------------------------------------------------------------

test('youtube id accepts 11 chars from [A-Za-z0-9_-]', () => {
  assert.equal(isValidYoutubeId('dQw4w9WgXcQ'), true);
  assert.equal(isValidYoutubeId('___________'), true);
  assert.equal(isValidYoutubeId('-----------'), true);
});

test('youtube id rejects wrong lengths', () => {
  assert.equal(isValidYoutubeId('dQw4w9WgXc'), false);
  assert.equal(isValidYoutubeId('dQw4w9WgXcQQ'), false);
  assert.equal(isValidYoutubeId(''), false);
});

test('youtube id rejects disallowed characters and wrong types', () => {
  assert.equal(isValidYoutubeId('dQw4w9WgXc!'), false);
  assert.equal(isValidYoutubeId('dQw4w9WgXcé'), false);
  assert.equal(isValidYoutubeId(null), false);
  assert.equal(isValidYoutubeId(12345678901), false);
});

test('stableVideoId prefixes yt_ deterministically', () => {
  assert.equal(stableVideoId('dQw4w9WgXcQ'), 'yt_dQw4w9WgXcQ');
  assert.equal(stableVideoId('dQw4w9WgXcQ'), stableVideoId('dQw4w9WgXcQ'));
});

test('stableVideoId returns null for invalid ids', () => {
  assert.equal(stableVideoId('short'), null);
  assert.equal(stableVideoId(undefined), null);
});

// ---------------------------------------------------------------------------
// 2. ISO 8601 durations
// ---------------------------------------------------------------------------

test('duration parses minutes and seconds', () => {
  assert.equal(parseIso8601Duration('PT4M13S'), 253);
});

test('duration parses hours, minutes, seconds', () => {
  assert.equal(parseIso8601Duration('PT1H2M3S'), 3723);
});

test('duration parses days', () => {
  assert.equal(parseIso8601Duration('P1DT1H'), 90000);
  assert.equal(parseIso8601Duration('P2D'), 172800);
});

test('duration rounds fractional seconds', () => {
  assert.equal(parseIso8601Duration('PT1.5S'), 2);
});

test('duration rejects malformed input', () => {
  assert.equal(parseIso8601Duration('PT'), null);
  assert.equal(parseIso8601Duration('1H2M'), null);
  assert.equal(parseIso8601Duration('P1Y'), null);
  assert.equal(parseIso8601Duration(''), null);
  assert.equal(parseIso8601Duration(3723), null);
});

// ---------------------------------------------------------------------------
// 3. Transcript validation
// ---------------------------------------------------------------------------

test('transcript accepts well-formed lines and trims text', () => {
  const result = validateTranscript([
    { zh: '  你好  ', pinyin: ' nǐ hǎo ', en: ' hello ', start_seconds: 0, duration_seconds: 2 },
    { zh: '世界', start_seconds: 2, duration_seconds: 1 },
  ]);
  assert.equal(result.valid, true);
  assert.equal(result.lineCount, 2);
  assert.equal(result.lines[0].zh, '你好');
  assert.equal(result.lines[0].pinyin, 'nǐ hǎo');
  assert.equal(result.lines[0].en, 'hello');
  assert.equal(result.lines[1].pinyin, '');
  assert.equal(result.lines[1].en, '');
});

test('transcript rejects non-array JSON types without throwing', () => {
  for (const bad of [null, undefined, {}, 'text', 42, true]) {
    const result = validateTranscript(bad);
    assert.equal(result.valid, false);
  }
});

test('transcript rejects empty array', () => {
  assert.deepEqual(validateTranscript([]), { valid: false, reason: 'empty' });
});

test('transcript rejects non-object lines', () => {
  for (const bad of ['你好', 42, null, ['你好']]) {
    assert.equal(validateTranscript([bad]).reason, 'line_not_object');
  }
});

test('transcript rejects missing or empty zh', () => {
  assert.equal(validateTranscript([{ start_seconds: 0, duration_seconds: 1 }]).reason, 'zh_missing');
  assert.equal(
    validateTranscript([{ zh: '   ', start_seconds: 0, duration_seconds: 1 }]).reason,
    'zh_missing',
  );
});

test('transcript rejects zh without Han characters', () => {
  assert.equal(
    validateTranscript([{ zh: 'hello', start_seconds: 0, duration_seconds: 1 }]).reason,
    'zh_no_han',
  );
});

test('transcript rejects zh over the per-line cap', () => {
  const zh = '好'.repeat(501);
  assert.equal(
    validateTranscript([{ zh, start_seconds: 0, duration_seconds: 1 }]).reason,
    'zh_too_long',
  );
});

test('HAN_RANGES matches the SQL Han acceptance set', () => {
  assert.deepEqual(
    HAN_RANGES.map(([lo, hi]) => [lo.toString(16), hi.toString(16)]),
    [
      ['3400', '4dbf'],
      ['4e00', '9fff'],
      ['f900', 'faff'],
    ],
  );
});

test('transcript accepts Han from every documented range', () => {
  for (const [lo, hi] of HAN_RANGES) {
    for (const codePoint of [lo, hi]) {
      const zh = String.fromCodePoint(codePoint);
      const result = validateTranscript([{ zh, start_seconds: 0, duration_seconds: 1 }]);
      assert.equal(result.valid, true, `U+${codePoint.toString(16)}`);
    }
  }
});

test('transcript rejects the gap between compatibility and unified ideographs', () => {
  // U+FAFF is the compatibility upper bound; U+FB00 (ligature) is not Han.
  assert.equal(HAN_RANGES[2][1], 0xfaff);
  assert.equal(
    validateTranscript([{ zh: '\uFB00', start_seconds: 0, duration_seconds: 1 }]).reason,
    'zh_no_han',
  );
});

test('transcript rejects non-string pinyin or en', () => {
  assert.equal(
    validateTranscript([{ zh: '你好', pinyin: 1, start_seconds: 0, duration_seconds: 1 }]).reason,
    'translation_not_string',
  );
  assert.equal(
    validateTranscript([{ zh: '你好', en: {}, start_seconds: 0, duration_seconds: 1 }]).reason,
    'translation_not_string',
  );
});

test('transcript rejects negative start_seconds', () => {
  assert.equal(
    validateTranscript([{ zh: '你好', start_seconds: -1, duration_seconds: 1 }]).reason,
    'bad_start',
  );
});

test('transcript rejects non-positive durations', () => {
  assert.equal(
    validateTranscript([{ zh: '你好', start_seconds: 0, duration_seconds: 0 }]).reason,
    'bad_duration',
  );
  assert.equal(
    validateTranscript([{ zh: '你好', start_seconds: 0, duration_seconds: -2 }]).reason,
    'bad_duration',
  );
});

test('transcript rejects non-numeric timing', () => {
  assert.equal(
    validateTranscript([{ zh: '你好', start_seconds: '0', duration_seconds: 1 }]).reason,
    'bad_start',
  );
  assert.equal(
    validateTranscript([{ zh: '你好', start_seconds: 0, duration_seconds: Infinity }]).reason,
    'bad_duration',
  );
});

test('transcript rejects decreasing starts', () => {
  const result = validateTranscript([
    { zh: '你好', start_seconds: 5, duration_seconds: 1 },
    { zh: '世界', start_seconds: 4, duration_seconds: 1 },
  ]);
  assert.equal(result.reason, 'starts_not_monotonic');
});

test('transcript accepts equal consecutive starts', () => {
  const result = validateTranscript([
    { zh: '你好', start_seconds: 5, duration_seconds: 1 },
    { zh: '世界', start_seconds: 5, duration_seconds: 1 },
  ]);
  assert.equal(result.valid, true);
});

test('transcript rejects more than 2000 lines', () => {
  const lines = Array.from({ length: 2001 }, (_, i) => ({
    zh: '你好',
    start_seconds: i,
    duration_seconds: 1,
  }));
  assert.equal(validateTranscript(lines).reason, 'too_many_lines');
});

test('transcript accepts exactly 2000 lines', () => {
  const lines = Array.from({ length: 2000 }, (_, i) => ({
    zh: '你好',
    start_seconds: i,
    duration_seconds: 1,
  }));
  assert.equal(validateTranscript(lines).valid, true);
});

// ---------------------------------------------------------------------------
// 4. Publish gate
// ---------------------------------------------------------------------------

const publishedCandidate = {
  reviewed: true,
  reviewed_by: 'imran',
  transcript_source: 'youtube-auto-zh',
  transcript: goodLines,
};

test('publish gate accepts a reviewed candidate with source and transcript', () => {
  const result = validatePublishGate(publishedCandidate);
  assert.equal(result.ok, true);
  assert.equal(result.transcript.length, 2);
});

test('publish gate requires reviewed === true', () => {
  assert.equal(validatePublishGate({ ...publishedCandidate, reviewed: false }).reason, 'not_reviewed');
  assert.equal(validatePublishGate({ ...publishedCandidate, reviewed: 'yes' }).reason, 'not_reviewed');
});

test('publish gate requires a non-empty reviewer', () => {
  assert.equal(validatePublishGate({ ...publishedCandidate, reviewed_by: '  ' }).reason, 'missing_reviewer');
  assert.equal(validatePublishGate({ ...publishedCandidate, reviewed_by: null }).reason, 'missing_reviewer');
});

test('publish gate requires a transcript source', () => {
  assert.equal(
    validatePublishGate({ ...publishedCandidate, transcript_source: '' }).reason,
    'missing_source',
  );
});

test('publish gate allows an empty transcript only without a source', () => {
  const noSubtitles = validatePublishGate({
    reviewed: true,
    reviewed_by: 'imran',
    transcript: [],
  });
  assert.equal(noSubtitles.ok, true);
  assert.deepEqual(noSubtitles.transcript, []);
  assert.equal(
    validatePublishGate({ ...publishedCandidate, transcript: [] }).reason,
    'source_without_transcript',
  );
});

test('publish gate rejects a malformed transcript', () => {
  const result = validatePublishGate({ ...publishedCandidate, transcript: 'not-json' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /^transcript:/);
});

// ---------------------------------------------------------------------------
// 5. Metadata whitelist
// ---------------------------------------------------------------------------

const metadata = buildMetadataUpdate(GOOD_VIDEO_ITEM, new Date('2026-03-01T00:00:00Z'));
const METADATA_KEYS = Object.keys(metadata).sort();

test('metadata update whitelists only YouTube-owned columns', () => {
  assert.deepEqual(METADATA_KEYS, [
    'caption_available',
    'channel_id',
    'channel_name',
    'duration_seconds',
    'embeddable',
    'last_refreshed_at',
    'published_at',
    'thumbnail_url',
    'title',
    'updated_at',
  ]);
});

test('metadata update never carries curation fields', () => {
  for (const forbidden of [
    'transcript',
    'status',
    'hsk_level',
    'reviewed_by',
    'reviewed_at',
    'transcript_source',
    'discovery_query',
    'youtube_id',
    'id',
  ]) {
    assert.equal(Object.hasOwn(metadata, forbidden), false, forbidden);
  }
});

test('metadata update ignores curation fields present on the item', () => {
  const hostile = {
    ...GOOD_VIDEO_ITEM,
    transcript: [{ zh: '攻击', start_seconds: 0, duration_seconds: 1 }],
    status: 'published',
    hsk_level: 6,
    reviewed_by: 'attacker',
    transcript_source: 'injected',
    discovery_query: 'injected',
  };
  const update = buildMetadataUpdate(hostile, '2026-03-01T00:00:00Z');
  assert.equal(Object.hasOwn(update, 'transcript'), false);
  assert.equal(Object.hasOwn(update, 'status'), false);
  assert.equal(Object.hasOwn(update, 'hsk_level'), false);
  assert.equal(Object.hasOwn(update, 'reviewed_by'), false);
  assert.equal(Object.hasOwn(update, 'transcript_source'), false);
  assert.equal(Object.hasOwn(update, 'discovery_query'), false);
});

test('metadata update maps YouTube fields correctly', () => {
  assert.equal(metadata.title, 'Learn Chinese — Greetings');
  assert.equal(metadata.channel_name, 'KIROSHI Learn');
  assert.equal(metadata.channel_id, 'UC1234567890abcdefghij');
  assert.equal(metadata.duration_seconds, 3723);
  assert.equal(metadata.thumbnail_url, 'https://i.ytimg.com/vi/x/high.jpg');
  assert.equal(metadata.caption_available, true);
  assert.equal(metadata.embeddable, true);
  assert.equal(metadata.published_at, '2026-01-02T03:04:05.000Z');
});

test('metadata update stamps refreshed and updated timestamps identically', () => {
  assert.equal(metadata.last_refreshed_at, '2026-03-01T00:00:00.000Z');
  assert.equal(metadata.updated_at, metadata.last_refreshed_at);
});

test('metadata update omits unavailable optional fields', () => {
  const update = buildMetadataUpdate(
    { snippet: { title: 'Sparse' }, contentDetails: {}, status: {} },
    new Date('2026-03-01T00:00:00Z'),
  );
  assert.deepEqual(Object.keys(update).sort(), [
    'last_refreshed_at',
    'title',
    'updated_at',
  ]);
});

test('metadata update rejects non-object input', () => {
  assert.throws(() => buildMetadataUpdate(null), TypeError);
  assert.throws(() => buildMetadataUpdate('item'), TypeError);
});

// ---------------------------------------------------------------------------
// 6. Freshness
// ---------------------------------------------------------------------------

test('freshness accepts a recent refresh', () => {
  const now = new Date('2026-03-31T00:00:00Z');
  assert.equal(isFresh30Days('2026-03-02T00:00:00Z', now), true);
});

test('freshness rejects exactly 30 days old', () => {
  const now = new Date('2026-03-31T00:00:00Z');
  const boundary = new Date(now.getTime() - FRESH_WINDOW_MS);
  assert.equal(isFresh30Days(boundary, now), false);
});

test('freshness accepts one millisecond inside the window', () => {
  const now = new Date('2026-03-31T00:00:00Z');
  const inside = new Date(now.getTime() - FRESH_WINDOW_MS + 1);
  assert.equal(isFresh30Days(inside, now), true);
});

test('freshness rejects invalid dates', () => {
  assert.equal(isFresh30Days('not-a-date', Date.now()), false);
  assert.equal(isFresh30Days(undefined, Date.now()), false);
});

// ---------------------------------------------------------------------------
// 7. Caption parsing (VTT / SRT)
// ---------------------------------------------------------------------------

const VTT_SAMPLE = '\uFEFFWEBVTT\r\nKind: captions\r\nLanguage: zh\r\n\r\n' +
  'NOTE generated captions\r\n\r\n' +
  'cue-1\r\n' +
  '00:00:00.000 --> 00:00:02.500 align:start position:0%\r\n' +
  '<v Speaker>你好</v>\r\n\r\n' +
  '00:00:02.500 --> 00:00:05.000\r\n' +
  '<c.yellow>世界</c> &amp; 朋友\r\n';

const SRT_SAMPLE = '1\n' +
  '00:00:01,000 --> 00:00:03,000\n' +
  '<font color="#ffffff">你好</font>\n\n' +
  '2\n' +
  '00:00:03,000 --> 00:00:04,500\n' +
  '世界\n';

const vttLines = parseCaption(VTT_SAMPLE);
const srtLines = parseCaption(SRT_SAMPLE);

test('VTT parsing handles BOM, CRLF and the WEBVTT header', () => {
  assert.equal(vttLines.length, 2);
  assert.equal(vttLines[0].zh, '你好');
  assert.equal(vttLines[1].zh.includes('世界'), true);
});

test('VTT parsing skips NOTE blocks and cue identifiers', () => {
  assert.equal(vttLines.some((line) => line.zh.includes('NOTE')), false);
  assert.equal(vttLines.some((line) => line.zh.includes('cue-1')), false);
});

test('VTT parsing converts dot timestamps to positive seconds', () => {
  assert.equal(vttLines[0].start_seconds, 0);
  assert.equal(vttLines[0].duration_seconds, 2.5);
  assert.equal(vttLines[1].start_seconds, 2.5);
  assert.equal(vttLines[1].duration_seconds, 2.5);
});

test('VTT parsing strips tags, decodes entities and leaves translations empty', () => {
  assert.equal(vttLines[0].zh, '你好');
  assert.equal(vttLines[1].zh, '世界 & 朋友');
  for (const line of vttLines) {
    assert.equal(line.pinyin, '');
    assert.equal(line.en, '');
  }
});

test('SRT parsing handles comma timestamps and cue numbers', () => {
  assert.equal(srtLines.length, 2);
  assert.equal(srtLines[0].zh, '你好');
  assert.equal(srtLines[0].start_seconds, 1);
  assert.equal(srtLines[0].duration_seconds, 2);
  assert.equal(srtLines[1].start_seconds, 3);
  assert.equal(srtLines[1].duration_seconds, 1.5);
});

test('parsed captions pass transcript validation', () => {
  const result = validateTranscript(vttLines);
  assert.equal(result.valid, true);
});

test('caption parsing drops non-positive cue durations', () => {
  const zero = 'WEBVTT\n\n00:00:05.000 --> 00:00:05.000\n你好\n';
  const backwards = 'WEBVTT\n\n00:00:09.000 --> 00:00:02.000\n你好\n';
  assert.deepEqual(parseCaption(zero), []);
  assert.deepEqual(parseCaption(backwards), []);
});

test('caption parsing returns an empty array for junk input', () => {
  assert.deepEqual(parseCaption(''), []);
  assert.deepEqual(parseCaption(null), []);
  assert.deepEqual(parseCaption('just prose, no cues'), []);
});

// ---------------------------------------------------------------------------
// 8. Discovery request
// ---------------------------------------------------------------------------

test('discovery request accepts valid levels and max', () => {
  const result = validateDiscoverRequest({ levels: [3, 1, 2], max: 10 });
  assert.equal(result.valid, true);
  assert.deepEqual(result.levels, [1, 2, 3]);
});

test('discovery request rejects out-of-range levels', () => {
  assert.equal(validateDiscoverRequest({ levels: [0], max: 5 }).reason, 'bad_level');
  assert.equal(validateDiscoverRequest({ levels: [7], max: 5 }).reason, 'bad_level');
  assert.equal(validateDiscoverRequest({ levels: [1.5], max: 5 }).reason, 'bad_level');
});

test('discovery request allows omitted/empty levels and rejects duplicates', () => {
  assert.deepEqual(validateDiscoverRequest({ max: 5 }).levels, []);
  assert.deepEqual(validateDiscoverRequest({ levels: [], max: 5 }).levels, []);
  assert.equal(validateDiscoverRequest({ levels: null, max: 5 }).reason, 'levels_required');
  assert.equal(validateDiscoverRequest({ levels: [2, 2], max: 5 }).reason, 'duplicate_level');
});

test('discovery request caps max at 10', () => {
  assert.equal(validateDiscoverRequest({ levels: [1], max: 11 }).reason, 'bad_max');
  assert.equal(validateDiscoverRequest({ levels: [1], max: 0 }).reason, 'bad_max');
});

// ---------------------------------------------------------------------------
// 9. Static migration contract
// ---------------------------------------------------------------------------

test('migration defines public.videos with deterministic id', () => {
  assert.match(SQL, /create table if not exists public\.videos \(/);
  assert.match(SQL, /check \(id = 'yt_' \|\| youtube_id\)/);
  assert.match(SQL, /check \(id ~ '\^yt_\[A-Za-z0-9_-\]\{11\}\$'\)/);
  assert.match(SQL, /youtube_id\s+text\s+not null unique/);
  assert.match(SQL, /check \(youtube_id ~ '\^\[A-Za-z0-9_-\]\{11\}\$'\)/);
});

test('migration bounds title, hsk_level and duration', () => {
  assert.match(SQL, /check \(btrim\(title\) <> '' and char_length\(title\) <= 300\)/);
  // 0007 ships hsk_level nullable; 0008 re-asserts the same named check so a
  // fresh apply and an upgrade converge on identical constraints.
  assert.match(SQL, /check \(hsk_level is null or hsk_level between 1 and 6\)/);
  assert.match(SQL, /check \(duration_seconds >= 0\)/);
});

test('0008 keeps review levels optional but publication levels required', () => {
  // Fresh-schema intent: the column is nullable so review candidates need no
  // guessed level.
  assert.match(SQL_0008, /alter column hsk_level drop not null;/);
  assert.match(
    SQL_0008,
    /check \(hsk_level is null or hsk_level between 1 and 6\)/,
  );
  // Publication still requires a reviewed 1..6 level. Isolate the published
  // CHECK body and prove the level predicate is unconditional there.
  const published = SQL_0008.slice(
    SQL_0008.indexOf('add constraint videos_published_valid'),
    SQL_0008.indexOf('comment on column public.videos.hsk_level'),
  );
  assert.match(published, /check \(/);
  assert.match(published, /hsk_level between 1 and 6/);
  // A null review level must NOT leak into the published branch: the only
  // place `hsk_level is null` is allowed is the standalone column check.
  assert.equal(
    /hsk_level is null or hsk_level between 1 and 6/.test(published),
    false,
    'published CHECK must not accept a null level',
  );
});

test('migration declares the required defaults', () => {
  assert.match(SQL, /transcript\s+jsonb\s+not null default '\[\]'::jsonb/);
  assert.match(SQL, /status\s+text\s+not null default 'review'/);
  assert.match(SQL, /last_refreshed_at\s+timestamptz not null default now\(\)/);
  assert.match(SQL, /check \(status in \('review', 'published', 'rejected'\)\)/);
});

test('published CHECK requires embeddable, source, reviewer and reviewed_at', () => {
  const block = slice('constraint videos_published_valid', ');');
  assert.match(block, /status <> 'published'/);
  assert.match(block, /embeddable/);
  assert.match(block, /public\.video_transcript_valid\(transcript\)/);
  assert.match(block, /transcript_source is not null/);
  assert.match(block, /reviewed_by is not null/);
  assert.match(block, /reviewed_at is not null/);
});

test('transcript validator is immutable, SQL and type-safe', () => {
  const fn = slice('create or replace function public.video_transcript_valid', 'comment on function');
  assert.match(fn, /language sql/);
  assert.match(fn, /immutable/);
  assert.match(fn, /jsonb_typeof\(p_transcript\) = 'array'/);
  assert.match(fn, /else '\[\]'::jsonb/);
});

test('transcript validator caps lines at 2000', () => {
  const fn = slice('create or replace function public.video_transcript_valid', 'comment on function');
  assert.match(fn, /between 1 and 2000/);
});

test('transcript validator enforces timing semantics', () => {
  const fn = slice('create or replace function public.video_transcript_valid', 'comment on function');
  assert.match(fn, /start_num >= 0/);
  assert.match(fn, /duration_num > 0/);
  assert.match(fn, /lag\(start_num\) over \(order by ord\)/);
  assert.match(fn, /bool_and\(st >= prev\)/);
});

test('transcript validator requires Han in non-empty zh', () => {
  const fn = slice('create or replace function public.video_transcript_valid', 'comment on function');
  // Explicit Unicode escapes keep the file ASCII and match HAN_RANGES exactly.
  assert.match(fn, /zh_text ~ U&'\[\\3400-\\4DBF\\4E00-\\9FFF\\F900-\\FAFF\]'/);
  assert.match(fn, /zh_text <> ''/);
});

test('SQL Han ranges mirror the JS HAN_RANGES contract', () => {
  const fn = slice('create or replace function public.video_transcript_valid', 'comment on function');
  const match = /U&'\[\\3400-\\4DBF\\4E00-\\9FFF\\F900-\\FAFF\]'/.exec(fn);
  assert.notEqual(match, null, 'expected the explicit-range Han regex');
  const expected = HAN_RANGES.map(
    ([lo, hi]) =>
      `\\${lo.toString(16).padStart(4, '0').toUpperCase()}-\\${hi
        .toString(16)
        .padStart(4, '0')
        .toUpperCase()}`,
  );
  assert.equal(match[0], `U&'[${expected.join('')}]'`);
});

test('RLS is enabled on public.videos', () => {
  assert.match(SQL, /alter table public\.videos enable row level security;/);
});

test('RLS select policy requires published, fresh, embeddable, valid transcript', () => {
  const policy = slice('drop policy if exists videos_select_published', '-- ---------------------------------------------------------------------------\n-- 4.');
  assert.match(policy, /for select/);
  assert.match(policy, /status = 'published'/);
  assert.match(policy, /last_refreshed_at > now\(\) - interval '30 days'/);
  assert.match(policy, /and embeddable/);
  assert.match(policy, /public\.video_transcript_valid\(transcript\)/);
});

test('migration defines no client write policy', () => {
  assert.equal(/create policy[^;]*for\s+(insert|update|delete|all)/i.test(SQL), false);
});

test('client roles get no table SELECT and service_role gets full access', () => {
  assert.match(SQL, /revoke all on table public\.videos from anon, authenticated;/);
  // No table-wide OR column-level SELECT reaches client roles; the read RPC is
  // the only path, and it never references provenance/lifecycle columns.
  assert.equal(/grant select\s*(\([^)]*\))?\s*on table public\.videos to (anon|authenticated)/i.test(SQL), false);
  assert.match(SQL, /grant all on table public\.videos to service_role;/);
  assert.equal(/grant\s+(insert|update|delete|all)[^;]*to\s+(anon|authenticated)/i.test(SQL), false);
});

test('get_published_videos is a definer read RPC with safe columns only', () => {
  const fn = slice('create or replace function public.get_published_videos');
  assert.match(fn, /language sql/);
  assert.match(fn, /stable/);
  assert.match(fn, /security definer/);
  assert.match(fn, /set search_path = public, pg_temp/);
  assert.match(fn, /limit least\(greatest\(coalesce\(p_limit, 50\), 1\), 100\)/);
  assert.match(fn, /order by v\.hsk_level, v\.published_at desc, v\.id/);
  assert.match(fn, /p_hsk is null/);
  assert.match(fn, /p_hsk between 1 and 6 and v\.hsk_level = p_hsk/);
  // Provenance and lifecycle columns are never projected.
  const projection = fn.slice(fn.indexOf('select'), fn.indexOf('from public.videos v'));
  for (const hidden of [
    'reviewed_by',
    'reviewed_at',
    'discovery_query',
    'status',
    'embeddable',
    'created_at',
    'updated_at',
  ]) {
    assert.equal(new RegExp(`v\\.${hidden}`).test(projection), false, hidden);
  }
});

test('get_published_videos reuses the public visibility predicates', () => {
  const fn = slice('create or replace function public.get_published_videos');
  assert.match(fn, /v\.status = 'published'/);
  assert.match(fn, /v\.last_refreshed_at > now\(\) - interval '30 days'/);
  assert.match(fn, /v\.embeddable/);
  assert.match(fn, /public\.video_transcript_valid\(v\.transcript\)/);
});

test('get_published_videos returns the documented contract columns', () => {
  const fn = slice('create or replace function public.get_published_videos');
  for (const column of [
    'id',
    'youtube_id',
    'title',
    'hsk_level',
    'channel_name',
    'channel_id',
    'duration_seconds',
    'published_at',
    'thumbnail_url',
    'transcript',
    'transcript_source',
    'caption_available',
    'last_refreshed_at',
  ]) {
    assert.match(fn, new RegExp(`\\b${column}\\b`), column);
  }
});

test('migration adds published and refresh indexes without a redundant youtube_id index', () => {
  assert.match(SQL, /create index if not exists videos_published_hsk_idx/);
  assert.match(SQL, /where status = 'published' and embeddable/);
  assert.match(SQL, /create index if not exists videos_refresh_idx\s+on public\.videos \(last_refreshed_at\)/);
  // youtube_id is UNIQUE, which already provides a btree index.
  assert.equal(/create index[^;]*videos_youtube_id_idx/.test(SQL), false);
});

test('migration defines the atomic import RPC service-role-only', () => {
  const fn = slice(
    'create or replace function public.import_video_review',
    'comment on function public.import_video_review',
  );
  assert.match(fn, /security invoker/);
  assert.match(fn, /pg_advisory_xact_lock\(/);
  assert.match(fn, /for update/);
  assert.match(fn, /if v_existing\.status = 'published' then/);
  assert.match(fn, /'already_published'/);
  assert.match(fn, /v_existing\.status = 'rejected' and not coalesce\(p_allow_rejected, false\)/);
  assert.match(fn, /'rejected_moderation'/);
  // Provenance and creation time are preserved on update.
  const updateBlock = fn
    .slice(fn.indexOf('update public.videos set'), fn.indexOf('where id = v_existing.id'))
    .replace(/--[^\n]*/g, '');
  for (const forbidden of ['discovery_query', 'created_at']) {
    assert.equal(updateBlock.includes(forbidden), false, forbidden);
  }
  assert.match(fn, /updated_at\s+= v_now/);
  // Never callable by client roles.
  assert.match(
    SQL,
    /revoke execute on function public\.import_video_review\([\s\S]*?from anon, authenticated;/,
  );
  assert.match(
    SQL,
    /grant execute on function public\.import_video_review\([\s\S]*?to service_role;/,
  );
});

test('migration reuses the shared touch_updated_at trigger', () => {
  assert.match(SQL, /create trigger videos_touch_updated_at/);
  assert.match(SQL, /execute function public\.touch_updated_at\(\)/);
});

// ---------------------------------------------------------------------------
// 10. Stable key normalization, import/refresh/reject requests
// ---------------------------------------------------------------------------

test('normalizeVideoKey accepts bare and stable ids', () => {
  assert.deepEqual(normalizeVideoKey('dQw4w9WgXcQ'), {
    youtubeId: 'dQw4w9WgXcQ',
    videoId: 'yt_dQw4w9WgXcQ',
  });
  assert.deepEqual(normalizeVideoKey('yt_dQw4w9WgXcQ'), {
    youtubeId: 'dQw4w9WgXcQ',
    videoId: 'yt_dQw4w9WgXcQ',
  });
  assert.equal(normalizeVideoKey('yt_short'), null);
  assert.equal(normalizeVideoKey('  '), null);
  assert.equal(normalizeVideoKey(42), null);
});

test('normalizeVideoKeys dedupes and caps at the refresh batch', () => {
  const ok = normalizeVideoKeys(['dQw4w9WgXcQ', 'yt_dQw4w9WgXcQ']);
  assert.equal(ok.valid, true);
  assert.equal(ok.keys.length, 1);
  assert.equal(normalizeVideoKeys(['bad']).reason, 'bad_video_id');
  const tooMany = Array.from({ length: MAX_REFRESH_BATCH + 1 }, (_, i) =>
    `yt_${String(i).padStart(11, '0')}`,
  );
  assert.equal(normalizeVideoKeys(tooMany).reason, 'too_many_ids');
});

test('import request validates id, HSK and transcript', () => {
  const base = {
    youtube_id: 'dQw4w9WgXcQ',
    hsk_level: 2,
    transcript: goodLines,
    transcript_source: 'manual-review',
    reviewed_by: 'imran',
    reviewed: true,
  };
  const ok = validateImportRequest(base);
  assert.equal(ok.valid, true);
  assert.equal(ok.videoId, 'yt_dQw4w9WgXcQ');
  assert.equal(ok.hskLevel, 2);
  assert.equal(ok.transcriptSource, 'manual-review');
  assert.equal(ok.reviewed, true);

  assert.equal(validateImportRequest({ ...base, youtube_id: 'nope' }).reason, 'bad_video_id');
  assert.equal(validateImportRequest({ ...base, hsk_level: 0 }).reason, 'bad_hsk');
  assert.equal(validateImportRequest({ ...base, hsk_level: 7 }).reason, 'bad_hsk');
  // An empty transcript means subtitles unavailable; it may carry no source.
  assert.equal(
    validateImportRequest({ ...base, transcript: [] }).reason,
    'transcript:source_without_lines',
  );
  assert.equal(validateImportRequest({ ...base, transcript_source: '  ' }).reason, 'bad_source');
  assert.equal(validateImportRequest({ ...base, reviewed_by: '' }).reason, 'bad_reviewer');
});

test('import request accepts an empty transcript when no source is given', () => {
  const ok = validateImportRequest({
    youtube_id: 'dQw4w9WgXcQ',
    hsk_level: 2,
    transcript: [],
  });
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.transcript, []);
  assert.equal(ok.transcriptSource, '');
  // An explicit null source is also absent and therefore allowed.
  assert.equal(
    validateImportRequest({
      youtube_id: 'dQw4w9WgXcQ',
      hsk_level: 2,
      transcript: [],
      transcript_source: null,
    }).valid,
    true,
  );
});

test('import request accepts a stable key spelling', () => {
  const ok = validateImportRequest({
    video_id: 'yt_dQw4w9WgXcQ',
    hsk_level: 1,
    transcript: goodLines,
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.youtubeId, 'dQw4w9WgXcQ');
  assert.equal(ok.reviewed, false);
});

test('import request gates rejected re-import behind allow_rejected', () => {
  const base = {
    youtube_id: 'dQw4w9WgXcQ',
    hsk_level: 2,
    transcript: goodLines,
  };
  const dflt = validateImportRequest(base);
  assert.equal(dflt.valid, true);
  assert.equal(dflt.allowRejected, false);

  const allowed = validateImportRequest({ ...base, allow_rejected: true });
  assert.equal(allowed.allowRejected, true);

  assert.equal(
    validateImportRequest({ ...base, allow_rejected: 'yes' }).reason,
    'bad_allow_rejected',
  );
  assert.equal(
    validateImportRequest({ ...base, allow_rejected: 1 }).reason,
    'bad_allow_rejected',
  );
});

test('refresh request defaults to a bounded stale sweep', () => {
  const ok = validateRefreshRequest({});
  assert.equal(ok.valid, true);
  assert.equal(ok.limit, MAX_REFRESH_BATCH);
  assert.equal(ok.stale, true);
  assert.equal(ok.keys.length, 0);
});

test('refresh request accepts scheduled due-soon sweep and rejects malformed flags', () => {
  const due = validateRefreshRequest({ due_soon: true, limit: 50 });
  assert.equal(due.valid, true);
  assert.equal(due.stale, true);
  assert.equal(due.keys.length, 0);
  assert.equal(validateRefreshRequest({ due_soon: 'yes' }).reason, 'bad_due_soon');
  assert.equal(validateRefreshRequest({ due_soon: 1 }).reason, 'bad_due_soon');
});

test('refresh request caps limit at 50 and rejects bad values', () => {
  assert.equal(validateRefreshRequest({ limit: 51 }).reason, 'bad_limit');
  assert.equal(validateRefreshRequest({ limit: 0 }).reason, 'bad_limit');
  assert.equal(validateRefreshRequest({ stale: 'yes' }).reason, 'bad_stale');
  assert.equal(validateRefreshRequest({ stale: false }).reason, 'empty_refresh');
  assert.equal(validateRefreshRequest({ ids: ['nope'] }).reason, 'bad_video_id');
});

test('reject request requires at least one id', () => {
  assert.equal(validateRejectRequest({ ids: ['yt_dQw4w9WgXcQ'] }).valid, true);
  assert.equal(validateRejectRequest({ id: 'dQw4w9WgXcQ' }).valid, true);
  assert.equal(validateRejectRequest({}).reason, 'ids_required');
  assert.equal(validateRejectRequest(null).reason, 'not_object');
});

test('discovery accepts optional queries and rejects malformed ones', () => {
  const ok = validateDiscoverRequest({ levels: [1], max: 5, queries: ['慢速中文', ' 慢速中文 '] });
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.queries, ['慢速中文']);
  assert.equal(validateDiscoverRequest({ levels: [1], max: 5, queries: '慢速' }).reason, 'bad_queries');
  assert.equal(validateDiscoverRequest({ levels: [1], max: 5, queries: [1] }).reason, 'bad_queries');
  const many = Array.from({ length: 11 }, (_, i) => `q${i}`);
  assert.equal(validateDiscoverRequest({ levels: [1], max: 5, queries: many }).reason, 'bad_queries');
});

test('discovery accepts explicit operator ids, deduped and bounded', () => {
  const ok = validateDiscoverRequest({
    max: 5,
    ids: ['cHKQDMi-Cz0', 'yt_oXsGIcz3LOA', 'cHKQDMi-Cz0'],
  });
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.ids, [
    { youtubeId: 'cHKQDMi-Cz0', videoId: 'yt_cHKQDMi-Cz0' },
    { youtubeId: 'oXsGIcz3LOA', videoId: 'yt_oXsGIcz3LOA' },
  ]);
  assert.equal(validateDiscoverRequest({ max: 5, ids: ['nope'] }).reason, 'bad_video_id');
  const tooMany = Array.from({ length: MAX_REFRESH_BATCH + 1 }, (_, i) => `id${i}aaaaaaa`);
  assert.equal(validateDiscoverRequest({ max: 5, ids: tooMany }).reason, 'too_many_ids');
  assert.deepEqual(validateDiscoverRequest({ max: 5 }).ids, []);
});

// ---------------------------------------------------------------------------
// 11. Candidate insert + public/embeddable gate
// ---------------------------------------------------------------------------

test('isPublicEmbeddable requires public status and embeddable true', () => {
  assert.equal(isPublicEmbeddable(GOOD_VIDEO_ITEM), true);
  assert.equal(
    isPublicEmbeddable({ ...GOOD_VIDEO_ITEM, status: { privacyStatus: 'private', embeddable: true } }),
    false,
  );
  assert.equal(
    isPublicEmbeddable({ ...GOOD_VIDEO_ITEM, status: { privacyStatus: 'public', embeddable: false } }),
    false,
  );
  assert.equal(isPublicEmbeddable(null), false);
});

// Content-first discovery gate: accept natural entertainment, reject lessons,
// shorts and anything non-public/nonembeddable.
const discoveryItem = (title, { channel = '生活日常', duration = 'PT12M30S', overrides = {} } = {}) => ({
  ...GOOD_VIDEO_ITEM,
  snippet: { ...GOOD_VIDEO_ITEM.snippet, title, channelTitle: channel },
  contentDetails: { ...GOOD_VIDEO_ITEM.contentDetails, duration },
  ...overrides,
});

test('isDiscoveryCandidate accepts natural vlog/drama/cartoon/review titles', () => {
  const accepted = [
    discoveryItem('我在台湾的一天｜台南小吃 vlog'),
    discoveryItem('华语电视剧 全集 第12集', { channel: '追剧频道' }),
    discoveryItem('国产动画 短片 合集', { channel: '动画小站' }),
    discoveryItem('中文 电影 影评｜年度最佳', { channel: '影迷说' }),
    discoveryItem('成都街头美食探店｜本地人推荐', { channel: '吃遍成都' }),
  ];
  for (const item of accepted) {
    assert.equal(isDiscoveryCandidate(item), true, item.snippet.title);
  }
});

test('isDiscoveryCandidate rejects HSK and lesson-like titles', () => {
  const rejected = [
    discoveryItem('HSK 3 语法课程 第1课｜学习中文', { channel: '中文学习频道' }),
    discoveryItem('HSK 5 listening practice', { channel: 'Mandarin Daily' }),
    discoveryItem('Chinese grammar lesson 7', { channel: 'Learn Chinese' }),
    discoveryItem('汉语教程 第一册', { channel: '汉语课堂' }),
    discoveryItem('中文 听力练习 初级', { channel: '学习中文' }),
  ];
  for (const item of rejected) {
    assert.equal(isDiscoveryCandidate(item), false, item.snippet.title);
  }
  // The lesson signal can come from the channel name alone.
  assert.equal(
    isDiscoveryCandidate(discoveryItem('周末去哪儿', { channel: '学习中文频道' })),
    false,
  );
});

test('isDiscoveryCandidate rejects shorts shorter than 180 seconds', () => {
  assert.equal(isDiscoveryCandidate(discoveryItem('vlog 片段', { duration: 'PT1M30S' })), false);
  assert.equal(isDiscoveryCandidate(discoveryItem('vlog 片段', { duration: 'PT2M59S' })), false);
  // Exactly 180s is the boundary and is accepted; longer content passes.
  assert.equal(isDiscoveryCandidate(discoveryItem('vlog 片段', { duration: 'PT3M0S' })), true);
  assert.equal(isDiscoveryCandidate(discoveryItem('vlog 片段', { duration: 'PT1H2M3S' })), true);
});

test('isDiscoveryCandidate rejects non-public/nonembeddable and malformed items', () => {
  assert.equal(
    isDiscoveryCandidate({
      ...discoveryItem('自然内容'),
      status: { privacyStatus: 'private', embeddable: true },
    }),
    false,
  );
  assert.equal(
    isDiscoveryCandidate({
      ...discoveryItem('自然内容'),
      status: { privacyStatus: 'public', embeddable: false },
    }),
    false,
  );
  assert.equal(isDiscoveryCandidate(null), false);
  assert.equal(isDiscoveryCandidate(discoveryItem('自然内容', { duration: 'PT' })), false);
});

test('discoverySkipReason reports each bounded reason and null for a valid candidate', () => {
  // unavailable: not an object, or not public+embeddable
  assert.equal(discoverySkipReason(null), 'unavailable');
  assert.equal(discoverySkipReason('nope'), 'unavailable');
  assert.equal(
    discoverySkipReason({
      ...discoveryItem('自然内容'),
      status: { privacyStatus: 'private', embeddable: true },
    }),
    'unavailable',
  );
  assert.equal(
    discoverySkipReason({
      ...discoveryItem('自然内容'),
      status: { privacyStatus: 'public', embeddable: false },
    }),
    'unavailable',
  );
  // no_duration: missing or unparseable contentDetails.duration
  assert.equal(discoverySkipReason(discoveryItem('自然内容', { duration: 'PT' })), 'no_duration');
  assert.equal(discoverySkipReason(discoveryItem('自然内容', { duration: '' })), 'no_duration');
  // too_short: under 180 seconds
  assert.equal(discoverySkipReason(discoveryItem('vlog 片段', { duration: 'PT1M30S' })), 'too_short');
  assert.equal(discoverySkipReason(discoveryItem('vlog 片段', { duration: 'PT2M59S' })), 'too_short');
  // lesson_like_title: HSK/lesson wording in title or channel
  assert.equal(discoverySkipReason(discoveryItem('HSK 3 语法课程 第1课')), 'lesson_like_title');
  assert.equal(
    discoverySkipReason(discoveryItem('周末去哪儿', { channel: '学习中文频道' })),
    'lesson_like_title',
  );
  // null: a clean 180s+ candidate
  assert.equal(discoverySkipReason(discoveryItem('我在台湾的一天｜台南小吃 vlog')), null);
  assert.equal(discoverySkipReason(discoveryItem('vlog 片段', { duration: 'PT3M0S' })), null);
});

test('isDiscoveryCandidate agrees with discoverySkipReason', () => {
  const good = discoveryItem('我在台湾的一天｜台南小吃 vlog');
  const bad = discoveryItem('vlog 片段', { duration: 'PT1M30S' });
  assert.equal(isDiscoveryCandidate(good), discoverySkipReason(good) === null);
  assert.equal(isDiscoveryCandidate(bad), discoverySkipReason(bad) === null);
});

const candidate = buildCandidateInsert(null, '中文 日常 vlog', GOOD_VIDEO_ITEM, new Date('2026-03-01T00:00:00Z'));

test('candidate insert targets the review queue only', () => {
  assert.equal(candidate.status, 'review');
  assert.equal(candidate.transcript_source, null);
  assert.equal(candidate.reviewed_by, null);
  assert.equal(candidate.reviewed_at, null);
  assert.deepEqual(candidate.transcript, []);
  assert.equal(candidate.id, 'yt_dQw4w9WgXcQ');
  // Content-first discovery candidates carry no guessed HSK level (0008).
  assert.equal(candidate.hsk_level, null);
  assert.equal(candidate.discovery_query, '中文 日常 vlog');
  assert.equal(candidate.embeddable, true);
});

test('candidate insert preserves an explicit review level when given', () => {
  const leveled = buildCandidateInsert(4, 'q', GOOD_VIDEO_ITEM, new Date('2026-03-01T00:00:00Z'));
  assert.equal(leveled.hsk_level, 4);
  assert.equal(leveled.status, 'review');
});

test('candidate insert rejects out-of-range levels but accepts null', () => {
  assert.equal(buildCandidateInsert(7, 'q', GOOD_VIDEO_ITEM), null);
  assert.equal(buildCandidateInsert(0, 'q', GOOD_VIDEO_ITEM), null);
  assert.notEqual(buildCandidateInsert(null, 'q', GOOD_VIDEO_ITEM), null);
});

test('candidate insert refuses non-public/nonembeddable items', () => {
  assert.equal(
    buildCandidateInsert(null, 'q', { ...GOOD_VIDEO_ITEM, status: { privacyStatus: 'private', embeddable: true } }),
    null,
  );
  assert.equal(
    buildCandidateInsert(null, 'q', { ...GOOD_VIDEO_ITEM, status: { privacyStatus: 'public', embeddable: false } }),
    null,
  );
  assert.equal(buildCandidateInsert(0, 'q', GOOD_VIDEO_ITEM), null);
  assert.equal(buildCandidateInsert(null, 'q', { ...GOOD_VIDEO_ITEM, id: 'short' }), null);
});

test('candidate insert stamps timestamps identically', () => {
  assert.equal(candidate.last_refreshed_at, candidate.created_at);
  assert.equal(candidate.updated_at, candidate.created_at);
});

test('unavailable reject update touches only lifecycle columns', () => {
  const update = buildUnavailableRejectUpdate(new Date('2026-03-01T00:00:00Z'));
  assert.deepEqual(Object.keys(update).sort(), [
    'last_refreshed_at',
    'status',
    'updated_at',
  ]);
  assert.equal(update.status, 'rejected');
  assert.equal(update.last_refreshed_at, '2026-03-01T00:00:00.000Z');
  assert.equal(update.updated_at, update.last_refreshed_at);
});

// ---------------------------------------------------------------------------
// 12. Auth: bearer parse + SHA-256 constant-time comparison
// ---------------------------------------------------------------------------

test('parseBearerToken accepts a single bearer token', () => {
  assert.equal(parseBearerToken('Bearer abc123'), 'abc123');
  assert.equal(parseBearerToken('bearer\txyz'), 'xyz');
  assert.equal(parseBearerToken('Bearer   spaced  '), 'spaced');
});

test('parseBearerToken rejects malformed headers', () => {
  assert.equal(parseBearerToken(null), null);
  assert.equal(parseBearerToken('abc123'), null);
  assert.equal(parseBearerToken('Bearer'), null);
  assert.equal(parseBearerToken('Bearer a b'), null);
  assert.equal(parseBearerToken('Basic abc'), null);
});

await testAsync('sha256Digest is a fixed 32-byte digest', async () => {
  const digest = await sha256Digest('hello');
  assert.equal(digest instanceof Uint8Array, true);
  assert.equal(digest.length, 32);
  assert.equal(await sha256Digest(''), null);
  assert.equal(await sha256Digest(null), null);
});

await testAsync('constantTimeEqualBytes compares fixed-length digests', async () => {
  const a = await sha256Digest('same');
  const b = await sha256Digest('same');
  const c = await sha256Digest('other');
  assert.equal(constantTimeEqualBytes(a, b), true);
  assert.equal(constantTimeEqualBytes(a, c), false);
  assert.equal(constantTimeEqualBytes(a, new Uint8Array(31)), false);
  assert.equal(constantTimeEqualBytes(a, 'same'), false);
});

await testAsync('verifyIngestKey accepts only the matching key', async () => {
  assert.equal(await verifyIngestKey('secret-key', 'secret-key'), true);
  assert.equal(await verifyIngestKey('secret-key', 'other-key'), false);
  assert.equal(await verifyIngestKey('', 'secret-key'), false);
  assert.equal(await verifyIngestKey('secret-key', ''), false);
  assert.equal(await verifyIngestKey(null, 'secret-key'), false);
});

await testAsync('verifyIngestKey is not a prefix/substring match', async () => {
  assert.equal(await verifyIngestKey('secret', 'secret-key'), false);
  assert.equal(await verifyIngestKey('secret-key-extra', 'secret-key'), false);
});

// ---------------------------------------------------------------------------
// 13. Static Edge Function contract
// ---------------------------------------------------------------------------

test('function imports the canonical contract via ./contract.mjs', () => {
  assert.match(FN, /from '\.\/contract\.mjs'/);
  assert.match(FN, /import\s*\{[\s\S]*\}\s*from '\.\/contract\.mjs'/);
});

test('config disables gateway JWT only for the two self-authenticating functions', () => {
  const sections = CONFIG.match(/^\[functions\.[^\]]+\]/gm) ?? [];
  assert.deepEqual(sections, ['[functions.video-ingest]', '[functions.ai-generate]']);
  for (const name of ['video-ingest', 'ai-generate']) {
    assert.match(
      CONFIG,
      new RegExp(`\\[functions\\.${name}\\]\\s*verify_jwt = false`),
      `${name} performs its own caller authentication`,
    );
  }
  // All other functions retain Supabase's secure gateway default.
  assert.equal(/verify_jwt\s*=\s*true/.test(CONFIG), false);
});

test('function is POST-only and returns 400 for other methods', () => {
  assert.match(FN, /request\.method !== 'POST'/);
  assert.match(FN, /fail\(400, 'method_not_allowed'\)/);
});

test('function reads only env secrets and never hard-codes keys', () => {
  for (const name of [
    'YOUTUBE_API_KEY',
    'SUPABASE_URL',
    'SUPABASE_SERVICE_ROLE_KEY',
    'KIROSHI_INGEST_KEY',
  ]) {
    assert.match(FN, new RegExp(`Deno\\.env\\.get\\('${name}'\\)`), name);
  }
  assert.equal(/AIza[0-9A-Za-z_-]{20,}/.test(FN), false);
  assert.equal(/eyJ[A-Za-z0-9_-]{20,}/.test(FN), false);
});

test('function verifies the bearer with the digest helper', () => {
  assert.match(FN, /parseBearerToken\(request\.headers\.get\('authorization'\)/);
  assert.match(FN, /verifyIngestKey\(token, env\.ingestKey\)/);
  assert.match(FN, /fail\(401, 'unauthorized'\)/);
});

test('function implements all four actions', () => {
  assert.match(FN, /ACTIONS\.includes\(action\)/);
  for (const action of ACTIONS) {
    assert.match(FN, new RegExp(`action: '${action}'`), action);
  }
});

test('function uses only official YouTube endpoints', () => {
  // Strip line comments first: the header documents the *prohibited* paths.
  const code = FN.replace(/^\s*\/\/.*$/gm, '');
  assert.match(code, /https:\/\/www\.googleapis\.com\/youtube\/v3/);
  assert.match(code, /'search'/);
  assert.match(code, /'videos'/);
  // Forbidden transcript acquisition paths never appear in executed code.
  for (const forbidden of ['timedtext', 'Innertube', 'innertube', 'captions/download', 'captions.download']) {
    assert.equal(code.includes(forbidden), false, forbidden);
  }
});

test('search.list uses strict safeSearch, zh relevance, caption and embeddable filters', () => {
  const block = FN.slice(FN.indexOf("await youtubeJson(env, 'search'"), FN.indexOf('async function fetchVideoItems'));
  assert.match(block, /type: 'video'/);
  assert.match(block, /safeSearch: 'strict'/);
  assert.match(block, /relevanceLanguage: 'zh'/);
  assert.match(block, /videoCaption: 'closedCaption'/);
  assert.match(block, /videoEmbeddable: 'true'/);
  assert.match(block, /maxResults: String\(max\)/);
});

test('function caps search results and refresh chunk at contract bounds', () => {
  assert.match(FN, /Math\.min\(request\.max, MAX_SEARCH_RESULTS\)/);
  assert.match(FN, /i \+= MAX_REFRESH_BATCH/);
  assert.match(CONTRACT_SRC, /MAX_SEARCH_RESULTS = 10/);
  assert.match(CONTRACT_SRC, /MAX_REFRESH_BATCH = 50/);
});

test('discover inserts review candidates and refreshes existing metadata only', () => {
  const block = FN.slice(FN.indexOf('async function actionDiscover'), FN.indexOf('async function actionImport'));
  assert.match(block, /discoverySkipReason\(item\)/);
  assert.match(block, /buildCandidateInsert\(null, meta\.query, item, now\)/);
  assert.match(block, /buildMetadataUpdate\(item, now\)/);
  assert.match(block, /existing\.get\(youtubeId\)/);
  // A published row that vanished from YouTube is retired, not PATCHed invalid.
  assert.match(block, /buildUnavailableRejectUpdate\(now\)/);
  // Insert races cannot downgrade: upsert keyed on youtube_id, ignore-duplicates.
  assert.match(block, /videos\?on_conflict=youtube_id/);
  assert.match(block, /resolution=ignore-duplicates/);
  // Writes are bounded-concurrency, never a 240-call serial chain.
  assert.match(block, /mapLimit\(updates, 6,/);
  assert.equal(/for \(const youtubeId of ids\)[\s\S]{0,900}await rest\(env, `videos\?id=eq\./.test(block), false);
});

test('discover defaults to content queries and includes full-length videos', () => {
  // Content-first defaults: entertainment/content searches, never HSK study.
  const categories = CONTRACT_SRC.slice(
    CONTRACT_SRC.indexOf('export const DISCOVERY_CATEGORIES'),
    CONTRACT_SRC.indexOf('// Backwards-compatible alias'),
  );
  const queries = [...categories.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(queries.length >= 10, `expected a real default set, got ${queries.length}`);
  for (const query of queries) {
    assert.equal(/hsk/i.test(query), false, query);
    assert.equal(/听力练习|语法课|词汇课|学习中文|学习汉语/.test(query), false, query);
  }
  const joined = queries.join(' ');
  for (const category of ['电视剧', 'vlog', '动画', '影评']) {
    assert.equal(joined.includes(category), true, `missing content category ${category}`);
  }
  // Discovery no longer searches HSK titles.
  assert.equal(/HSK/.test(categories), false);
  // Do not request "medium": YouTube excludes >20-minute full episodes.
  const search = FN.slice(FN.indexOf("await youtubeJson(env, 'search'"), FN.indexOf('async function fetchVideoItems'));
  assert.equal(/videoDuration/.test(search), false);
  assert.match(FN, /DISCOVERY_CATEGORIES\.map/);
});

test('import delegates to the atomic RPC and maps outcomes', () => {
  const block = FN.slice(FN.indexOf('async function actionImport'), FN.indexOf('async function actionRefresh'));
  assert.match(block, /rpc\/import_video_review/);
  assert.match(block, /p_allow_rejected: request\.allowRejected/);
  assert.match(block, /case 'already_published'/);
  assert.match(block, /HttpError\(400, 'already_published'\)/);
  assert.match(block, /case 'rejected_moderation'/);
  assert.match(block, /HttpError\(409, 'rejected_moderation'\)/);
  assert.match(block, /validatePublishGate\(/);
  assert.match(block, /p_status: publish \? 'published' : 'review'/);
  // Import must never fall back to a PostgREST PATCH on the table.
  assert.equal(/method: 'PATCH'/.test(block), false);
});

test('import requires public + embeddable official item', () => {
  const block = FN.slice(FN.indexOf('async function actionImport'), FN.indexOf('async function actionRefresh'));
  assert.match(block, /isPublicEmbeddable\(item\)/);
  assert.match(block, /HttpError\(404, 'video_unavailable'\)/);
});

test('refresh rejects inaccessible rows while preserving transcript/provenance', () => {
  const block = FN.slice(FN.indexOf('async function actionRefresh'), FN.indexOf('async function actionReject'));
  assert.match(block, /if \(!item \|\| !isPublicEmbeddable\(item\)\)/);
  assert.match(block, /buildUnavailableRejectUpdate\(now\)/);
  // The rejection payload is built from a helper that only touches lifecycle
  // columns, so transcript/curation fields can never be overwritten.
  const helper = CONTRACT_SRC.slice(
    CONTRACT_SRC.indexOf('export function buildUnavailableRejectUpdate'),
    CONTRACT_SRC.indexOf('export function buildCandidateInsert'),
  );
  for (const forbidden of ['transcript', 'transcript_source', 'reviewed_by', 'hsk_level']) {
    assert.equal(helper.includes(forbidden), false, forbidden);
  }
  assert.match(block, /buildMetadataUpdate\(item, now\)/);
});

test('every function write includes updated_at', () => {
  // buildMetadataUpdate/buildUnavailableRejectUpdate stamp updated_at; the
  // import RPC stamps it in SQL; actionReject stamps it directly.
  assert.match(CONTRACT_SRC, /updated_at: timestamp/);
  const rejectBlock = FN.slice(FN.indexOf('async function actionReject'), FN.indexOf('const ACTION_HANDLERS'));
  assert.match(rejectBlock, /updated_at: timestamp/);
  assert.match(SQL, /updated_at\s+= v_now/);
});

test('function maps failures to bounded status codes', () => {
  // Bounded codes are raised directly (400/401/500/502), through the HttpError
  // carrier (404/409) or by re-surfacing error.status.
  assert.match(FN, /fail\(400, /);
  assert.match(FN, /fail\(401, /);
  assert.match(FN, /HttpError\(404, /);
  assert.match(FN, /HttpError\(409, /);
  assert.match(FN, /fail\(500, 'server_misconfigured'\)/);
  assert.match(FN, /fail\(502, 'upstream_error'\)/);
  assert.match(FN, /fail\(error\.status, error\.code\)/);
  // No 4xx/5xx outside the documented set.
  const statuses = new Set(
    [...FN.matchAll(/(?:fail\(|HttpError\()(\d{3})/g)].map((m) => m[1]),
  );
  for (const status of statuses) {
    assert.equal(['400', '401', '404', '409', '500', '502'].includes(status), true, status);
  }
});

test('function never logs or returns secrets, upstream URLs or messages', () => {
  // Only fixed step labels are logged.
  assert.match(FN, /function logStep\(action, step\)/);
  assert.match(FN, /logStep\(action, error\.code\)/);
  assert.equal(/console\.(log|error|warn)\([^)]*env\./.test(FN), false);
  assert.equal(/console\.(log|error|warn)\([^)]*(youtubeKey|serviceRoleKey|ingestKey)/.test(FN), false);
  // Upstream bodies are drained, never forwarded into responses.
  assert.equal(/JSON\.stringify\([^)]*upstreamMessage/.test(FN), false);
  assert.match(FN, /response\.text\(\)\.catch\(\(\) => ''\)/);
});

test('contract module has no Node or Deno globals', () => {
  for (const forbidden of ['process.', 'require(', 'Buffer.', 'Deno.']) {
    assert.equal(CONTRACT_SRC.includes(forbidden), false, forbidden);
  }
});

test('shim re-exports the canonical contract surface', () => {
  const canonicalKeys = Object.keys(canonical).sort();
  const shimKeys = Object.keys(shim).sort();
  assert.deepEqual(shimKeys, canonicalKeys);
  for (const key of ['verifyIngestKey', 'parseBearerToken', 'buildCandidateInsert']) {
    assert.equal(typeof canonical[key], 'function', key);
  }
});

// ---------------------------------------------------------------------------
// 14. Static CLI contract
// ---------------------------------------------------------------------------

test('CLI targets the video-ingest Edge Function with env credentials', () => {
  assert.match(CLI, /\/functions\/v1\/video-ingest/);
  assert.match(CLI, /process\.env\.SUPABASE_URL/);
  assert.match(CLI, /process\.env\.KIROSHI_INGEST_KEY/);
  assert.match(CLI, /authorization: `Bearer \$\{key\}`/);
});

test('CLI supports the documented flags', () => {
  for (const flag of [
    '--caption',
    '--dry-run',
    '--publish',
    '--allow-incomplete',
    '--allow-rejected',
    '--help',
  ]) {
    assert.equal(CLI.includes(flag), true, flag);
  }
  assert.match(CLI, /parseCaption\(readCaption\(options\.caption\)\)/);
  assert.match(CLI, /request\.allow_rejected = true/);
});

test('CLI gates publish on review, reviewer and transcript/source pairing', () => {
  assert.match(CLI, /validatePublishGate\(request\)/);
  assert.match(CLI, /allLinesComplete\(gate\.transcript\)/);
  assert.match(CLI, /--allow-incomplete/);
  assert.match(CLI, /request\.reviewed = true/);
});

test('CLI publishes a no-subtitles video with a reviewer and no source', () => {
  const payload = JSON.stringify({
    action: 'import',
    youtube_id: 'dQw4w9WgXcQ',
    hsk_level: 2,
    transcript: [],
    reviewed_by: 'imran',
  });
  const allowed = spawnSync(process.execPath, [CLI_PATH, '-', '--publish', '--dry-run'], {
    input: payload,
    encoding: 'utf8',
  });
  assert.equal(allowed.status, 0, allowed.stderr);

  // Reviewer is still required even without subtitles.
  const blocked = spawnSync(process.execPath, [CLI_PATH, '-', '--publish', '--dry-run'], {
    input: JSON.stringify({
      action: 'import',
      youtube_id: 'dQw4w9WgXcQ',
      hsk_level: 2,
      transcript: [],
    }),
    encoding: 'utf8',
  });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /publish blocked/);
});

test('CLI sanitizes output and never echoes secrets or upstream bodies', () => {
  assert.match(CLI, /function sanitizeResult\(data\)/);
  assert.match(CLI, /const allowed = \[/);
  assert.equal(/console\.log\([^)]*ingestKey/.test(CLI), false);
  assert.equal(/console\.log\([^)]*supabaseUrl/.test(CLI), false);
});

test('CLI --dry-run performs no network call', () => {
  const dry = spawnSync(
    process.execPath,
    [CLI_PATH, '-', '--dry-run'],
    {
      input: JSON.stringify({
        action: 'import',
        youtube_id: 'dQw4w9WgXcQ',
        hsk_level: 2,
        transcript: goodLines,
      }),
      encoding: 'utf8',
    },
  );
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /dry-run: no request sent/);
});

test('CLI rejects non-JSON payloads', () => {
  const run = spawnSync(process.execPath, [CLI_PATH, '-', '--dry-run'], {
    input: 'not json',
    encoding: 'utf8',
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /payload is not valid JSON/);
});

test('CLI blocks publish without reviewer/source', () => {
  const run = spawnSync(process.execPath, [CLI_PATH, '-', '--publish', '--dry-run'], {
    input: JSON.stringify({
      action: 'import',
      youtube_id: 'dQw4w9WgXcQ',
      hsk_level: 2,
      transcript: goodLines,
    }),
    encoding: 'utf8',
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /publish blocked/);
});

test('CLI blocks incomplete publish unless --allow-incomplete', () => {
  const payload = JSON.stringify({
    action: 'import',
    youtube_id: 'dQw4w9WgXcQ',
    hsk_level: 2,
    transcript: [{ zh: '你好', start_seconds: 0, duration_seconds: 2 }],
    transcript_source: 'manual-review',
    reviewed_by: 'imran',
  });
  const blocked = spawnSync(process.execPath, [CLI_PATH, '-', '--publish', '--dry-run'], {
    input: payload,
    encoding: 'utf8',
  });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /pinyin and en/);

  const allowed = spawnSync(
    process.execPath,
    [CLI_PATH, '-', '--publish', '--allow-incomplete', '--dry-run'],
    { input: payload, encoding: 'utf8' },
  );
  assert.equal(allowed.status, 0, allowed.stderr);
});

test('CLI fails cleanly when env is missing (non-dry-run)', () => {
  const run = spawnSync(process.execPath, [CLI_PATH, '-'], {
    input: JSON.stringify({
      action: 'reject',
      ids: ['yt_dQw4w9WgXcQ'],
    }),
    encoding: 'utf8',
    env: { ...process.env, SUPABASE_URL: '', KIROSHI_INGEST_KEY: '' },
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /SUPABASE_URL and KIROSHI_INGEST_KEY are required/);
});

// ---------------------------------------------------------------------------

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;

console.log(`\n${passed}/${results.length} assertions passed`);

if (failed > 0) {
  console.error(`${failed} assertion(s) failed`);
  process.exit(1);
}