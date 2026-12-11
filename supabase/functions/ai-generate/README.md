# ai-generate Edge Function

Generates one graded Chinese item (example sentence, cloze or reading passage)
for a word or topic, caches it globally, and enforces spend guardrails.
Implements PLAN.md §3.

## Environment

| Secret | Purpose |
|---|---|
| `AI_PROVIDER_KEY` | Provider bearer key (server-side only). |
| `SUPABASE_URL` | Project URL (auto-injected). |
| `SUPABASE_SERVICE_ROLE_KEY` | Service role key for cache/auth DB access (auto-injected). |
| `SUPABASE_ANON_KEY` | Anon key for the auth user lookup (auto-injected). |
| `AI_MONTHLY_CAP` | Global monthly generation cap (default `10000`). |

Provider: OpenAI-compatible `/chat/completions` at
`https://sub-zl.ap-sub.top/v1`, model `glm-5.3-flash` (DeepSeek V4.1 Flash
spent its bounded token budget on hidden reasoning and returned empty content).

## Auth model

This function serves end users.

- `Authorization: Bearer <supabase access token>` — verified against
  `${SUPABASE_URL}/auth/v1/user`; the returned user id is the cap identity.
  An invalid token is rejected with `401 unauthorized`.
- No `Authorization` header — allowed as anonymous (`user_id = 'anon'`).
- The video-ingest operator key is **not** accepted here.

Deploy note: the Supabase gateway defaults to `verify_jwt = true`, which would
block the anonymous path at the gateway. To enable anonymous callers, add
`[functions.ai-generate]` with `verify_jwt = false` to `supabase/config.toml`
at deploy time; the function performs its own token verification.

## Request

POST JSON body, `<= 2KB`.

```json
{
  "task": "sentence",
  "hsk_level": 2,
  "word_id": "cedict-12345",
  "hanzi": "苹果",
  "pinyin": "píng guǒ",
  "meaning": "apple"
}
```

- `task`: `sentence` | `cloze` | `passage`.
- `hsk_level`: `1..6`.
- `word_id`: dictionary word id for `sentence`/`cloze` (`<= 200` chars).
- `topic`: for `passage`, a topic string (`<= 60` chars) replaces `word_id`.
- `hanzi`/`pinyin`/`meaning`: word context; `hanzi` is required and each value
  is bounded to 100 chars. Sentence/cloze output must contain the target exactly
  once.

Bounded error reasons: `method_not_allowed`, `server_misconfigured`, `bad_json`,
`body_too_large`, `bad_request`, `unauthorized`, `cap_reached`,
`generation_failed`, `database_error`, `upstream_error`.

Malformed request bodies always return `400 bad_request`; the specific
contract reason is logged (never returned).

## Responses

Cache hit (free, not counted against caps):

```json
{ "ok": true, "item": { "hanzi": "我吃苹果。", "pinyin": "wǒ chī píng guǒ.", "meaning": "I eat apples.", "cloze": "我吃苹果。", "en": "I eat apples." }, "cached": true }
```

Fresh generation:

```json
{ "ok": true, "item": { "...": "..." }, "cached": false }
```

Caps exhausted (client falls back to static content):

```json
{ "ok": false, "error": "cap_reached" }
```

Generation failed after two bounded retries (client falls back; no upstream text leaks):

```json
{ "ok": false, "error": "generation_failed" }
```

## Guardrails

Cap semantics — what counts and what is free:

- **Counts:** each cache MISS that produces and persists an item (one row in
  `public.ai_generations`, the sole billing ledger).
- **Free:** cache hits (no reservation, no provider call).
- **Refunded:** a failed provider/validation call, or a generation that could
  not be persisted to `ai_cache` (its reservation is released, so only
  persisted successful items consume quota).
- Per user: 30 generations/day (UTC). Global: `AI_MONTHLY_CAP` generations/month
  (UTC).
- `public.ai_reserve_generation` reserves atomically under a single advisory
  lock before the provider call, so concurrent requests cannot overshoot either
  cap. Documented limit: two concurrent misses for the *same new key* may both
  call the provider (each is a distinct key-insert attempt); that is not a quota
  bug, the reservation still bounds billable generations.

## Cache key

`sentence`/`cloze` key = `<word_id>#<32-hex SHA-256 of trimmed hanzi/pinyin/meaning>`,
so a corrected dictionary entry (or a different word reusing an id) yields
distinct cached content. `passage` key = `topic:<topic>` (deterministic). Cache
is global per content; identical source context never re-bills.

## CORS

`OPTIONS` returns `204` with `Access-Control-Allow-Origin` (echoing `Origin`,
else `*`), `Access-Control-Allow-Methods: POST, OPTIONS`, and
`Access-Control-Allow-Headers: authorization, apikey, content-type, x-client-info`.
Bearer-token auth (no cookies) makes an echoed/wildcard origin safe.

## curl (no real keys)

```sh
curl -sS -X POST "$SUPABASE_URL/functions/v1/ai-generate" \
  -H "Authorization: Bearer $USER_ACCESS_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"task":"sentence","hsk_level":2,"word_id":"example-1","hanzi":"苹果","pinyin":"píng guǒ","meaning":"apple"}'
```

## Tests

```sh
npm run test:ai-contract
npm run test:ai-runtime
```