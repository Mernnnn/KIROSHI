# video-ingest — Phase 3 Edge Function

The single write path for the curated YouTube catalog in `public.videos`.
It is a **POST-only, bearer-authenticated operator endpoint**. It never runs in
the browser and never exposes a secret.

## Endpoint

```
POST {SUPABASE_URL}/functions/v1/video-ingest
Authorization: Bearer {KIROSHI_INGEST_KEY}
Content-Type: application/json
```

Every request body carries an `action`:

| action | purpose |
| --- | --- |
| `discover` | Content-first YouTube `search.list` + `videos.list` for Chinese dramas, vlogs, animation, reviews and interviews. Inserts **new** public/embeddable/captioned candidates as `status='review'` with `hsk_level=NULL`; it filters lesson-dominated results and videos under three minutes. Existing rows get metadata-only updates; a published row that has become private/nonembeddable/missing is rejected while its transcript and provenance are preserved. Discovery never publishes. |
| `import` | Validates an official `videos.list` item (public + embeddable), HSK level and transcript, then calls the atomic `import_video_review` RPC. Publishes only a fully reviewed row; otherwise leaves it in `review`. Never overwrites a published row. Rejected rows need `allow_rejected`. |
| `refresh` | Metadata-only refresh of stale or explicitly requested published rows, capped at 50 per call. Inaccessible/private/nonembeddable rows are rejected while transcript and provenance are preserved. |
| `reject` | Flips one or more rows (stable `yt_…` key or bare YouTube id) to `rejected`. |

## Configuration

Secrets live only in the function environment (Supabase secrets):

| name | source |
| --- | --- |
| `YOUTUBE_API_KEY` | Google Cloud, restricted to YouTube Data API v3 |
| `SUPABASE_URL` | injected by Supabase |
| `SUPABASE_SERVICE_ROLE_KEY` | injected by Supabase |
| `KIROSHI_INGEST_KEY` | `openssl rand -hex 32`, stored as a Supabase secret |

`supabase/config.toml` sets `verify_jwt = false` for this function only, because
it authenticates with `KIROSHI_INGEST_KEY` rather than a Supabase JWT.

## Authentication

The `Authorization: Bearer` token is checked as follows:

1. Both the presented token and the configured key are hashed with **SHA-256**.
2. The two 32-byte digests are compared with a fixed-length **constant-time XOR**
   accumulator, so no timing signal leaks a matching prefix.

The raw secret is never compared, logged or returned.

## YouTube usage

Only the official Data API v3 endpoints are used:

- `search.list` with `type=video`, `safeSearch=strict`, `relevanceLanguage=zh`,
  `videoCaption=closedCaption`, `videoEmbeddable=true`, `maxResults<=10`.
  No `videoDuration` filter: it excludes full episodes. Discovery accepts
  substantial videos (>=180 seconds) and rejects lesson-dominated title/channel
  text; this is a queue filter, not an enjoyment classifier or HSK assignment.
- `videos.list` with `snippet,contentDetails,status`.

There is **no** `timedtext`, Innertube, `captions.download`, or scraping. An API
key can read public metadata and the `contentDetails.caption` flag; it cannot
fetch caption text. Transcripts are supplied by an authorised operator (manual
review or channel-owner export) and attached at import time.

## Actions

### discover

```json
{ "action": "discover", "max": 10, "queries": ["中文 日常 vlog"] }
```

- `levels`: optional legacy field; validated when supplied but never used to
  choose content or assign HSK levels. New requests should omit it.
- `max`: 1..10 (per-query result cap, hard-capped again server-side).
- `queries`: optional extra search strings, <= 10, each <= 120 chars.

New candidates are inserted as `review` via an upsert keyed on `youtube_id`
(`resolution=ignore-duplicates`), so a concurrent import can never be
overwritten or downgraded. Existing rows receive metadata-only updates,
applied with bounded concurrency (<= 6 in flight) rather than a long serial
chain. A published row whose video has become private, nonembeddable or missing
is moved to `rejected`, keeping its transcript, reviewer, source and
`discovery_query`. Discovery never publishes and never revives a rejected row.

### import

```json
{
  "action": "import",
  "youtube_id": "dQw4w9WgXcQ",
  "hsk_level": 2,
  "transcript": [
    { "zh": "你好", "pinyin": "nǐ hǎo", "en": "hello", "start_seconds": 0, "duration_seconds": 2.4 }
  ],
  "transcript_source": "manual-review-2026-12",
  "reviewed_by": "imran",
  "reviewed": true
}
```

A row becomes `published` only when `reviewed === true`, `reviewed_by` and
`transcript_source` are non-empty, and the transcript is valid. Otherwise it is
stored as `review`.

Import is implemented by the service-role-only `public.import_video_review`
RPC. It takes a per-`youtube_id` advisory lock, then does a guarded
`INSERT … ON CONFLICT` / `UPDATE` so that concurrent imports are serialized:

- an already-published row is **immutable** — the call returns
  `400 already_published` and nothing changes;
- a `rejected` row is terminal unless the request sets `"allow_rejected": true`,
  otherwise the call returns `409 rejected_moderation`;
- `discovery_query` and `created_at` are preserved across re-imports.

`allow_rejected` is optional; when present it must be a boolean.

### refresh

```json
{ "action": "refresh" }
{ "action": "refresh", "ids": ["dQw4w9WgXcQ"], "limit": 25 }
```

Refreshes only YouTube-owned columns (`title`, channel, duration, published_at,
thumbnail, `embeddable`, `caption_available`, `last_refreshed_at`, `updated_at`).
Transcript, `status`, `hsk_level`, reviewer, source and discovery provenance are
never touched by a metadata refresh.

### reject

```json
{ "action": "reject", "ids": ["yt_dQw4w9WgXcQ"] }
```

## Responses

Success: `200` with `{ "ok": true, "action": ..., "inserted": n, ... }`.

Failures are bounded and generic — no secret, upstream URL or upstream message
is ever returned:

| status | meaning |
| --- | --- |
| `400` | method not allowed, bad JSON, bad action, invalid request or import of a published row (`already_published`) |
| `401` | missing or wrong bearer token |
| `404` | video not found / unavailable / not public-embeddable |
| `409` | import of a `rejected` row without `allow_rejected` (`rejected_moderation`) |
| `500` | server misconfigured (missing env) |
| `502` | upstream (YouTube or database) failure |

Every write includes `updated_at`, so the shared `touch_updated_at` LWW trigger
keeps server writes ordered.

## Reading the catalog

`public.videos` is not directly queryable by client roles: table-wide and
column-level `SELECT` are both revoked from `anon`/`authenticated`. That keeps
operator provenance (`reviewed_by`, `reviewed_at`, `discovery_query`), the
lifecycle columns (`status`, `embeddable`), and the review queue entirely
private.

The documented read path is the `get_published_videos(p_hsk, p_limit)` RPC
(SECURITY DEFINER, read-only). It applies the visibility predicates (published,
fresh within 30 days, embeddable, valid transcript) and returns only the
public-safe columns:

```
id, youtube_id, title, hsk_level, channel_name, channel_id,
duration_seconds, published_at, thumbnail_url, transcript,
transcript_source, caption_available, last_refreshed_at
```

A column-grant + `SECURITY INVOKER` design cannot work here: PostgreSQL
evaluates RLS `USING` expressions and `WHERE` clauses with the caller's
privileges, so hiding `status`/`embeddable` would make every client read fail.
The definer RPC also runs the predicates once, so the RLS policy is retained
purely as defence-in-depth. All writes are service-role only.

## Operator CLI

`scripts/import-video.mjs` is the sanitized client. See its header for full
usage; the common cases are:

```bash
# Validate locally without sending anything.
node scripts/import-video.mjs payload.json --dry-run

# Import and leave the row in review.
node scripts/import-video.mjs payload.json

# Parse a VTT/SRT caption file and publish after review.
node scripts/import-video.mjs payload.json --caption lesson.vtt --publish

# Pipe a payload over stdin.
cat payload.json | node scripts/import-video.mjs -
```

`--publish` requires `reviewed_by` and `transcript_source`, and by default a
transcript whose lines all carry `pinyin` and `en`. Use `--allow-incomplete`
only when you have deliberately accepted partial translations. Use
`--allow-rejected` to deliberately re-import/review/publish a row currently in
`rejected` (sets `allow_rejected: true` on the request).

Never commit real keys. Use placeholders in examples:

```bash
export SUPABASE_URL="https://<project-ref>.supabase.co"
export KIROSHI_INGEST_KEY="<operator-token>"
```

## Verification

```bash
node tests/verify-video-contract.mjs   # contract + static SQL/function/CLI
node tests/verify-video-runtime.mjs    # executes the real handler (Deno stubbed)
```

The runtime harness imports the real `index.ts` (rewriting only the
`./contract.mjs` import and the trailing `Deno.serve`) and drives
`handleRequest` against an in-memory PostgREST + YouTube replica. The SQL RPC
itself is verified statically here and must be exercised against a live database
by the deploying operator.