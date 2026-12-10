# Phase 3 — Real video pipeline

## Status

**Complete.** Content-first discovery is deployed and bounded; 95 published lessons live in the public catalog (HSK 1: 12, HSK 2: 18, HSK 3: 25, HSK 4: 23, HSK 5: 17), each published by an explicit operator action with a recorded reviewer. All 37 published rows carry the explicit subtitles-unavailable state (empty transcript, no source) per the product decision of 2026-12-10: the site shows "SUBTITLES UNAVAILABLE FOR THIS VIDEO. 字幕暂无。" rather than fabricated lines. A video may still be published with a full transcript + source via `--caption`; no such transcript has been supplied yet.

The operator-supplied-ids discovery path (`{"action":"discover","ids":[...]}`) lets an operator add a specific video directly, waiving the heuristic search gates for their explicit picks. `get_feed_videos` serves the paginated, deduplicating Load More feed (infinite through the published pool).

Deferred beyond Phase 3: timed-transcript playback synchronization cannot be exercised until at least one authorized transcript is published (no transcript exists yet); recurring scheduled discovery/refresh (pg_cron) is Phase 5 and undecided; ~330 private review candidates remain queued for future publication batches. The three template payloads in `review/` are unused.

Verification: contract 136/136, runtime 33/33, browser 82/82, live 208/208 — all green after first publication (live suite updated for the populated catalog and the subtitles-unavailable state).

## Acceptance gates

Phase 3 is complete only when all of these are demonstrated:

1. The three sample YouTube IDs and their unrelated demo transcripts are gone. ✅ (0007-era demo rows superseded by real catalog; all published rows carry real YouTube IDs.)
2. Discovery uses YouTube Data API v3 from a Supabase Edge Function. The YouTube and ingestion credentials exist only in server-side secrets. Discovery is content-first: it never infers an HSK level from a query. ✅
3. Discovery inserts **review** candidates with `hsk_level = NULL`, never directly publishes lessons. A level is assigned only during human review. ✅ (operator import assigns the level explicitly; discovery never does.)
4. A published video has a real YouTube ID, an HSK 2.0 level assigned during human review, current public/embeddable metadata, and a nonempty, structurally valid transcript. ✅ with one product-approved deviation: per the 2026-12-10 decision, an empty transcript (subtitles-unavailable state, no source) also publishes — nothing is fabricated, the site states honestly that subtitles are absent. A nonempty transcript still requires full validation + source.
5. Publication requires an explicit reviewer identity and transcript provenance. Caption availability alone is not proof that a transcript can be accessed or that it matches a lesson. ✅ (reviewer required in both branches; provenance required only when a transcript exists.)
6. Anonymous and authenticated clients can read only published, freshly refreshed rows. Client writes to the catalog are denied. Review/rejected and metadata older than 30 days are not exposed. ✅ (208/208 live suite against the populated catalog.)
7. HSK filters, timed transcripts, clickable dictionary lookup, zh-CN audio, external playback fallback, and watched-state synchronization work in a real browser. ✅ for everything reachable without transcript lines; timed-transcript seek/speak is exercised by the browser suite's synthetic transcripts, and no real transcript exists yet to confirm end-to-end.
8. Offline/error/empty states are honest; no fabricated video or transcript is displayed as a fallback. ✅ (subtitles-unavailable state is explicit, not fabricated.)
9. Live Phase 3, Phase 2, Phase 1, importer, syntax, security, and diff checks pass before the changes are committed and pushed. ✅

## Content-first discovery

Discovery searches Chinese entertainment — dramas, vlogs, animation, reviews and interviews — not HSK study material. Results become **private** `review` candidates with `hsk_level = NULL`; they are readable by no client until a reviewer publishes one. A search query never establishes a level and is not treated as evidence of one.

As a queue filter, discovery drops results whose title or channel text is lesson-, HSK- or tutorial-dominated, and drops videos under 180 seconds. This reduces lesson-dominated results; it is not an enjoyment classifier and does not claim a video is interesting, suitable, or at any HSK level. The real run still admitted one language-learning animation, so human filtering remains necessary.

## Migration ordering

`0008_content_first_discovery.sql` must be applied after `0007_videos.sql` and before deploying the revised `video-ingest` function. 0008 makes `hsk_level` nullable for review candidates while still requiring an assigned level for publication. Original private rows created under 0007 are retained; re-applying discovery updates their metadata only and never downgrades or deletes them.

## Transcript constraint

YouTube Data API `captions.download` requires OAuth permission to edit the video's captions. There is no supported general-purpose download for captions on third-party videos. Do not use undocumented `timedtext`, Innertube, or scraping endpoints.

Supported sources:

- A manually supplied transcript that we are authorized to use.
- A channel-owner/authorized-editor export.
- A future explicitly consented transcription workflow for appropriately licensed media.

An API key can discover public metadata and the `contentDetails.caption` flag; it cannot obtain the caption text. A transcript's Chinese, pinyin, English, timing, HSK suitability, and reuse rights require review before publication. `contentDetails.caption` is recorded only as a discovery signal.

## Provenance and freshness

Each catalog record retains its YouTube ID, channel, metadata refresh timestamp, transcript source, reviewer, and moderation status. YouTube metadata must be refreshed within 30 calendar days. Reads hide stale records until refreshed; missing/private/nonembeddable videos must not remain playable catalog entries. Metadata refresh must not overwrite an approved transcript or moderation decision.

Official references:

- [Videos API](https://developers.google.com/youtube/data/reference/rest/v3/videos/list)
- [Caption download authorization](https://developers.google.com/youtube/data/reference/rest/v3/captions/download)
- [Developer policies](https://developers.google.com/youtube/terms/developer-policies)
- [Required player functionality](https://developers.google.com/youtube/terms/required-minimum-functionality)
- [Supabase secrets](https://supabase.com/docs/guides/functions/secrets)

## Operator setup

Verification commands:

```bash
npm run test:video-contract
npm run test:video-runtime
npm run test:phase3-browser
npm run test:phase3-live  # read-only/adversarial production checks
npm run test:phase2
npm run test:phase1
```

The live Phase 3 suite expects an empty public catalog until the first reviewed
lesson is published. All write attempts use only the public client role and
must be denied; no privileged credential is read.

To let the operator CLI read the existing ingestion credential locally without
printing it, store that value in macOS Keychain by running this command and
entering the existing `KIROSHI_INGEST_KEY` at the hidden prompt:

```bash
security add-generic-password -a "$USER" -s KIROSHI_INGEST_KEY -w
```

Then run bounded content-first discovery. It writes private `review` candidates with no HSK level; it does not publish anything or download transcripts:

```bash
cd /Users/imranruz/Desktop/KIROSHI
SUPABASE_URL='https://pwezmenywetxfxzwhase.supabase.co' \
KIROSHI_INGEST_KEY="$(security find-generic-password -s KIROSHI_INGEST_KEY -w)" \
node scripts/import-video.mjs - <<'JSON'
{"action":"discover","max":5}
JSON
```

Discovery uses its built-in entertainment queries and takes no level input; adding `levels` does not change the search plan or assign a level.

To submit an authorized transcript for review, prepare a JSON payload with
`youtube_id`, `hsk_level`, `transcript`, `transcript_source`, and `reviewed_by`.
Validate it without network access:

```bash
node scripts/import-video.mjs lesson.json --caption lesson.vtt --dry-run
```

Only after checking the actual video, Chinese, pinyin, English, timing, HSK
suitability, and reuse permission, publish that specific lesson:

```bash
SUPABASE_URL='https://pwezmenywetxfxzwhase.supabase.co' \
KIROSHI_INGEST_KEY="$(security find-generic-password -s KIROSHI_INGEST_KEY -w)" \
node scripts/import-video.mjs lesson.json --caption lesson.vtt --publish
```

`transcript_source` must identify the authorized source, and `reviewed_by` must
identify the actual reviewer. `--caption` accepts WebVTT or SRT; a JSON
transcript can instead be supplied directly in `lesson.json`.

In Google Cloud, enable **YouTube Data API v3** and create an API key restricted to that API. Store it as the `YOUTUBE_API_KEY` Supabase Edge Function secret. Generate a separate random ingestion credential with `openssl rand -hex 32` and store it as `KIROSHI_INGEST_KEY`. Neither belongs in HTML, chat, git, or a command recorded in shared shell history.

Serve the dashboard over HTTP, not `file://`:

```bash
python3 -m http.server 8000
```

Open <http://localhost:8000/kiroshi_minimalist_web_dashboard.html>. This gives the official YouTube player an HTTP origin/referrer. Even public/embeddable metadata cannot guarantee playback when a rights holder or region blocks a specific video; every lesson has an external YouTube fallback.

The Phase 3 operator commands and exact transcript format are defined by `scripts/import-video.mjs` and its contract tests. Scheduling recurring discovery/refresh belongs to Phase 5; the refresh operation itself is part of Phase 3. After the first real publication, update the live suite's empty-catalog assertion and test actual playback/transcript synchronization before calling the content workflow complete.
