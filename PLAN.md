# KIROSHI Backend, AI & Automation Plan

> Status: Phases 1–4 complete and verified. Phase 5 saved-work persistence is deployed and verified; private-beta launch preparation remains. Phase 4 includes click-triggered sentence batches, clickable local word translations, translation essay writing and grading, personalized reading passages, server/browser validation, content-hash caching, quota guardrails, safe fallbacks and live UI checks. Scheduled video refresh/discovery is deployed and its real pg_net response returned HTTP 200.
> Scale assumption: max ~150 users, closed cohort, zero-to-minimal running cost.

## 0. Architecture

- **Frontend:** single-file HTML app (`kiroshi_minimalist_web_dashboard.html`) with inline data and synchronization modules. UI stays optimistic/instant; the backend is the source of truth for account data.
- **Backend:** Supabase (managed Postgres + Auth + Row-Level Security + Edge Functions). No Node server, no Redis.
- **Background jobs:** pg_cron inside Postgres, calling Edge Functions where external APIs (YouTube, AI) are involved.
- **AI:** AP Sub endpoint (OpenAI-compatible, `https://sub-zl.ap-sub.top/v1`, DeepSeek V4.1 Flash) behind one thin Edge Function. Strict output validation, bounded task-specific timeouts and retries remain server-side. The key lives ONLY in Supabase secrets — never in the HTML or git.
- **YouTube:** Data API v3 for discovery and metadata. Transcripts require an authorized manual/channel-owner source; undocumented caption endpoints and scraping are prohibited.

## 1. User accounts & cross-session memory

**Auth:** Supabase Auth — email/password + Google OAuth. Every visitor must sign in or create an account before using the dashboard. Refresh session persists across reloads/devices; signing out restores the mandatory gate. Any pre-existing local state is claimed once by the first account that signs in (nobody loses their deck).

**Schema (Postgres):**
- `users` (managed by Supabase Auth)
- `saved_words(user_id, word_id, status learning|mastered, updated_at)`
- `custom_words(user_id, hanzi, pinyin, hsk, meaning, example, cloze, updated_at)`
- `read_stories(user_id, story_id, read_at)`
- `watched_videos(user_id, video_id, watched_at)`
- `streaks(user_id, current, longest, last_active_date)`
- `settings(user_id, hsk_level, pinyin_on, active_view)`
- `saved_ai_work(user_id, id, kind passage|essay, content jsonb, updated_at, deleted_at)`

All user tables protected by Row-Level Security: each user can only read/write rows where `user_id = auth.uid()`.

**Sync protocol:**
1. Client keeps localStorage state → UI never waits on the network.
2. Mutations apply locally first, then push (debounced ~500ms) with per-entity `updated_at`.
3. Server merges last-write-wins **per entity** (never whole-state overwrite) — two devices can't clobber each other's words.
4. On login/reconnect/app open: pull only deltas (`updated_at > last_sync`).
5. Offline: mutations queue in localStorage, flush on reconnect. Streaks client-computed for instant UI; `touch_streak()` Postgres function is final truth (local-date logic).

## 2. Core functions & HSK-matched YouTube

**Dictionary & study:**
- `dictionary` table with precomputed `pinyin_normalized` column (tone-insensitive matching, same behavior as today). Search via Postgres function / view.
- Deck = saved + custom words with status; feeds flashcards, essay writing, AI examples, audio quiz and personalized reading. Audio stays client-side Web Speech API (free).
- Reading/watch tracking: authenticated upserts that also call `touch_streak()`.

**Video pipeline (content-first, HSK at review):**
- `videos(youtube_id, title, hsk_level nullable until review, channel, duration, transcript jsonb, status published|review|rejected)`.
- Discovery searches Chinese entertainment (dramas, vlogs, animation, reviews, interviews), not HSK study material. New rows are **private** `review` candidates with `hsk_level = NULL`; a query never infers a level. As a queue filter, discovery drops lesson/HSK/tutorial-dominated title/channel text and videos under 180 seconds; this is not an enjoyment classifier.
- A level is assigned only during human review, and publication requires it, along with a valid transcript, provenance, and reviewer. Transcripts stored as caption lines `{zh, pinyin, en, start_seconds, duration_seconds}`; the client looks up each displayed Han token through the shared dictionary.
- Anonymous and authenticated clients call `get_published_videos` for safe, fresh published rows; they have no direct `videos` table access. The user's `settings.hsk_level` drives the default filter.

## 3. AI integration (examples, essays & reading texts)

One Edge Function, provider-agnostic interface:
- **Prompt structure:** system = role + hard constraints (HSK vocabulary ceiling, length bands, language/direction, simplified characters only, strict JSON output); user payload = target word(s), HSK level, task type (sentence batch | essay generation | essay grading | reading passage), user's saved vocabulary.
- **Output contract:** task-specific strict JSON. Essays keep the reference translation hidden until grading; grading returns a 0–100 score and bounded concrete corrections.
- **Validation:** Hanzi-only regex; tone-marked pinyin present; non-empty English meaning; HSK vocabulary ceiling in the prompt; length and target-occurrence caps. Invalid → up to two bounded retries → static fallback. Exact HSK membership of arbitrary generated text is not independently verified; human correction remains necessary for published learning material.
- **Caching:** Postgres table keyed `(task, word_id, source-context digest, hsk_level)`; reading passages keyed `(hsk_level, topic)`. Identical source context returns the validated cache without a provider call or quota charge.
- **Saved work:** generated readings and essays persist per account, including answers, grades, corrections, read markers and deletion tombstones. Any pre-existing local work transfers on the one-time account claim. Strict client/SQL content validation and owner-only RLS protect every row.
- **Guardrails:** per-user daily cap (~30 generations) + global monthly cap, enforced in the function; on exhaustion serve cached/static content with a gentle UI flag.

## 4. Automation plan

| Job | Trigger | Cadence | Failure handling |
|---|---|---|---|
| Video discovery (YouTube search for Chinese entertainment) | pg_cron | Weekly | Retry w/ backoff; respect API quota; skip cycle if quota low; inserts private review candidates only |
| Video tagging (AI proposes HSK level from title+transcript) | Event: new candidate | On arrival | Proposes a level only; human review assigns the final `hsk_level` before publication |
| Transcript import + dictionary lookup | Event: authorized material supplied | On operator import | Requires provenance and human review; no unauthorized caption download or automatic AI transcription |
| Sentence/cloze pre-generation | Event: word first saved + nightly catch-up | Event + 03:00 daily | Retry, static fallback; logged in `job_runs` |
| Reading passage refresh | pg_cron | Nightly, per level | Serve last good cache on failure |
| Streak rollup + stats | pg_cron | 00:05 | Idempotent (recomputable from activity) |
| Error/usage monitor | job_runs table | Continuous | Admin-visible log; AI spend alerts at 50/80/100% of monthly cap |

All jobs idempotent and re-runnable.

## 5. Build order

1. ✅ **COMPLETE (2026-12-07):** Supabase schema + RLS + email auth + local-first sync, verified live
2. ✅ **COMPLETE (2026-12-08):** shared CC-CEDICT dictionary, offline deck hydration, search/index correctness, verified live (70/70 Phase 2)
3. ✅ **COMPLETE (2026-12-10):** Content-first video pipeline: 95 published lessons, subtitles-unavailable publication, operator review, infinite deduplicating feed, and 208/208 live assertions. Real transcript synchronization awaits an authorized transcript.
4. ✅ **COMPLETE (2026-12-13):** AI generator + content-hash cache + atomic guardrails + explicit study controls. Three-to-five-sentence examples with clickable local translations, bidirectional essay generation/grading, and Small/Average/Big saved-word readings verified live through the browser. Browser 157/157; AI contract 68/68 and runtime 45/45; all prior regressions green.
5. ✅ **SCHEDULED VIDEO JOBS LIVE:** daily due-soon refresh and weekly review-only discovery, private server key, job queue/HTTP monitoring (`SCHEDULING.md`). Sentence pre-generation, passage refresh and streak jobs remain unscheduled.
6. ✅ **PHASE 5 SAVED WORK (2026-12-14):** migration `0018_saved_ai_work.sql` deployed. Generated readings, essay answers/grades, read markers and deletion tombstones restore across devices with owner-only RLS and LWW sync. Anonymous work transfers on first account claim. Browser 183/183, schema 25/25, live Supabase 55/55; all prior regressions green.
7. **PRIVATE BETA REMAINING:** test Safari/mobile with beta users and monitor provider latency, quotas and spend. Provider key rotated and verified; Cloudflare hosting live. Every user must authenticate, and the AI function rejects anonymous requests.
8. **HOSTING:** Cloudflare Workers static assets (free). `wrangler.jsonc` serves only the generated `public/` directory (dashboard HTML, no tests/migrations/secrets). Build command copies the dashboard to `public/index.html`; deploy command is `npx wrangler deploy`. Root URL serves the app directly. Custom domain and Access gating are optional later steps.

## Security notes

- The AP Sub API key was rotated and live-verified before beta. It lives only in Supabase Edge Function secrets.
- YouTube Data API key: same rule — server-side only.
