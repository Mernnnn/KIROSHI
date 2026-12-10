#!/usr/bin/env node
// KIROSHI — Phase 3 video import CLI.
//
// A thin, sanitized operator client for the video-ingest Edge Function. It
// never talks to YouTube or the database directly: it validates the payload
// against the shared contract, then POSTs it to
//
//   ${SUPABASE_URL}/functions/v1/video-ingest
//
// authenticated with the KIROSHI_INGEST_KEY bearer token. Nothing secret is
// printed, and every failure path emits a bounded, generic message.
//
// Usage:
//   node scripts/import-video.mjs <payload.json|-> [options]
//   node scripts/import-video.mjs - --caption lesson.vtt --publish
//   cat payload.json | node scripts/import-video.mjs -
//
// Options:
//   --caption <file>     Parse a WebVTT/SRT caption file into the transcript.
//   --dry-run            Validate + build the request, print a summary, send
//                        nothing.
//   --publish            Mark the import reviewed. Requires reviewed_by. A
//                        non-empty transcript also requires transcript_source;
//                        an empty transcript publishes as subtitles-unavailable
//                        and must carry no source.
//   --allow-incomplete   Permit publishing lines without pinyin and English.
//   --allow-rejected     Allow re-import/review/publish of a row currently in
//                        status 'rejected'. Without it the server refuses with
//                        'rejected_moderation'.
//   --help               Show this help.
//
// Environment:
//   SUPABASE_URL          Project URL (required unless --dry-run).
//   KIROSHI_INGEST_KEY    Operator bearer token (required unless --dry-run).
//
// Payload (JSON object). For `action: "import"` (the default):
//   {
//     "action": "import",
//     "youtube_id": "dQw4w9WgXcQ",     // or "yt_dQw4w9WgXcQ" / "video_id"
//     "hsk_level": 2,
//     "transcript": [ { "zh": "你好", "pinyin": "nǐ hǎo", "en": "hello",
//                       "start_seconds": 0, "duration_seconds": 2.4 } ],
//     "transcript_source": "manual-review-2026-12",
//     "reviewed_by": "imran"
//   }
// Other actions pass through unchanged: "discover", "refresh", "reject".

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  parseCaption,
  validateImportRequest,
  validatePublishGate,
  validateTranscript,
} from '../supabase/functions/video-ingest/contract.mjs';

const FUNCTION_PATH = '/functions/v1/video-ingest';

function usage() {
  return readFileSync(fileURLToPath(import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('//') || line.trim() === '')
    .map((line) => line.replace(/^\/\/ ?/, ''))
    .join('\n')
    .trim();
}

function die(message, code = 1) {
  console.error(`error: ${message}`);
  process.exit(code);
}

function parseArgs(argv) {
  const options = {
    input: null,
    caption: null,
    dryRun: false,
    publish: false,
    allowIncomplete: false,
    allowRejected: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--publish') {
      options.publish = true;
    } else if (arg === '--allow-incomplete') {
      options.allowIncomplete = true;
    } else if (arg === '--allow-rejected') {
      options.allowRejected = true;
    } else if (arg === '--caption') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) die('--caption requires a file path');
      options.caption = value;
      i += 1;
    } else if (arg.startsWith('--caption=')) {
      options.caption = arg.slice('--caption='.length);
    } else if (arg.startsWith('-') && arg !== '-') {
      die(`unknown option: ${arg}`);
    } else if (options.input === null) {
      options.input = arg;
    } else {
      die('only one input payload is accepted');
    }
  }
  return options;
}

function readInput(input) {
  try {
    if (input === '-' || input === null || input === undefined) {
      return readFileSync(0, 'utf8');
    }
    return readFileSync(input, 'utf8');
  } catch {
    die('could not read the input payload');
  }
  return '';
}

function readCaption(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    die('could not read the caption file');
  }
  return '';
}

function allLinesComplete(lines) {
  return lines.every(
    (line) =>
      typeof line.pinyin === 'string' &&
      line.pinyin.trim() !== '' &&
      typeof line.en === 'string' &&
      line.en.trim() !== '',
  );
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }

  const raw = readInput(options.input);
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    die('payload is not valid JSON');
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    die('payload must be a JSON object');
  }

  const action = typeof payload.action === 'string' ? payload.action : 'import';
  const request = { ...payload, action };

  // --caption replaces the transcript with parsed cue lines. Existing pinyin/en
  // are preserved by index when the payload already carries them.
  if (options.caption) {
    const parsed = parseCaption(readCaption(options.caption));
    if (parsed.length === 0) die('caption file produced no cues');
    const existing = Array.isArray(payload.transcript) ? payload.transcript : [];
    request.transcript = parsed.map((line, index) => {
      const prior = existing[index];
      return {
        ...line,
        pinyin: prior && typeof prior.pinyin === 'string' ? prior.pinyin : '',
        en: prior && typeof prior.en === 'string' ? prior.en : '',
      };
    });
  }

  if (options.publish) {
    request.reviewed = true;
  }
  if (options.allowRejected) {
    request.allow_rejected = true;
  }

  // Local validation that mirrors the server before any network call.
  if (action === 'import') {
    const checked = validateImportRequest(request);
    if (!checked.valid) die(`invalid import: ${checked.reason}`);

    if (options.publish) {
      const gate = validatePublishGate(request);
      if (!gate.ok) die(`publish blocked: ${gate.reason}`);
      // Empty transcript = subtitles unavailable: no completeness check.
      if (gate.transcript.length > 0 && !options.allowIncomplete && !allLinesComplete(gate.transcript)) {
        die('publish blocked: transcript lines need pinyin and en (use --allow-incomplete)');
      }
    }
  }

  const summary = summarize(request);
  console.log(`action: ${summary.action}`);
  for (const [key, value] of Object.entries(summary.fields)) {
    console.log(`${key}: ${value}`);
  }

  if (options.dryRun) {
    console.log('dry-run: no request sent');
    return;
  }

  const supabaseUrl = (process.env.SUPABASE_URL ?? '').replace(/\/+$/, '');
  const ingestKey = process.env.KIROSHI_INGEST_KEY ?? '';
  if (!supabaseUrl || !ingestKey) {
    die('SUPABASE_URL and KIROSHI_INGEST_KEY are required (or use --dry-run)');
  }

  post(supabaseUrl + FUNCTION_PATH, ingestKey, request)
    .then((result) => {
      console.log(`result: ${JSON.stringify(result)}`);
      if (result.ok === false) process.exit(1);
    })
    .catch((error) => {
      die(error.message);
    });
}

function summarize(request) {
  const fields = {};
  if (typeof request.youtube_id === 'string') fields.youtube_id = request.youtube_id;
  else if (typeof request.video_id === 'string') fields.video_id = request.video_id;
  if (request.hsk_level != null) fields.hsk_level = String(request.hsk_level);
  if (Array.isArray(request.transcript)) {
    const check = validateTranscript(request.transcript);
    fields.transcript_lines = String(request.transcript.length);
    fields.transcript_valid = request.transcript.length === 0
      ? 'n/a (subtitles unavailable)'
      : check.valid ? 'yes' : `no (${check.reason})`;
  }
  if (request.reviewed != null) fields.reviewed = String(request.reviewed === true);
  if (typeof request.reviewed_by === 'string') fields.reviewed_by = request.reviewed_by;
  if (typeof request.transcript_source === 'string') {
    fields.transcript_source = request.transcript_source;
  }
  return { action: request.action, fields };
}

async function post(url, key, body) {
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error('request failed: network error');
  }

  let data = null;
  const text = await response.text().catch(() => '');
  if (text.trim() !== '') {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    // Never echo upstream bodies: only the bounded error code if present.
    const code = data && typeof data.error === 'string' ? data.error : 'request_failed';
    throw new Error(`ingest failed (${response.status}): ${code}`);
  }
  return sanitizeResult(data);
}

function sanitizeResult(data) {
  if (typeof data !== 'object' || data === null) return { ok: false };
  const allowed = ['ok', 'action', 'status', 'created', 'inserted', 'refreshed', 'rejected', 'skipped', 'skips'];
  const out = {};
  for (const key of allowed) {
    if (Object.hasOwn(data, key)) out[key] = data[key];
  }
  return out;
}

main();