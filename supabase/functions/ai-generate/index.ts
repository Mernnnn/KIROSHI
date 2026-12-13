// KIROSHI — Phase 4 AI generator Edge Function (Supabase / Deno).
//
// POST-only, end-user endpoint that generates one graded Chinese item
// (example sentence, cloze or reading passage) and caches it globally by
// content. Secrets are read from the Edge Function environment only:
//
//   AI_PROVIDER_KEY              provider bearer key (server-side only)
//   SUPABASE_URL                 project URL (auto-injected by Supabase)
//   SUPABASE_SERVICE_ROLE_KEY    service role key (auto-injected)
//   SUPABASE_ANON_KEY            anon key for auth lookups (auto-injected)
//   AI_MONTHLY_CAP               global monthly generation cap (default 10000)
//
// Auth model: END USERS call this function. A valid Supabase access token in
// `Authorization: Bearer <jwt>` is verified against `${SUPABASE_URL}/auth/v1/user`
// and its user id becomes the cap identity. No Authorization header is allowed
// as 'anon' (stricter caps would go here). The video-ingest key is never
// accepted.
//
// Guardrails (PLAN.md §3): 30 generations/user/day (UTC) and a configurable
// global monthly cap. Cache hits are free and never counted.
//
// Provider: OpenAI-compatible /chat/completions. Up to three bounded attempts
// absorb upstream 502/empty responses or invalid JSON, then generation_failed.
// Upstream text, URLs and keys are never logged or returned.

import {
  DAILY_USER_CAP,
  DEFAULT_MONTHLY_CAP,
  MAX_REQUEST_BYTES,
  buildPrompt,
  contextDigest,
  parseBearerToken,
  passageCacheKey,
  usedWordIds,
  validateAiOutput,
  validateGenerateRequest,
  validateSentenceBatch,
} from './contract.mjs';

const AI_BASE_URL = 'https://sub-zl.ap-sub.top/v1';
const AI_MODEL = 'glm-5.3-flash';
const AI_TIMEOUT_MS = 20_000;

// ---------------------------------------------------------------------------
// Configuration (env only — never hard-coded, never echoed)
// ---------------------------------------------------------------------------

function readEnv() {
  return {
    providerKey: Deno.env.get('AI_PROVIDER_KEY') ?? '',
    supabaseUrl: (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/+$/, ''),
    serviceRoleKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    // The auth lookup only needs any valid project key; prefer the anon key.
    anonKey: Deno.env.get('SUPABASE_ANON_KEY') ?? '',
    monthlyCap: Number.parseInt(Deno.env.get('AI_MONTHLY_CAP') ?? '', 10),
  };
}

class HttpError extends Error {
  status;
  code;
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function json(body, status = 200, request = null) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
  if (request) Object.assign(headers, corsHeaders(request));
  return new Response(JSON.stringify(body), { status, headers });
}

function fail(status, code, request = null) {
  return json({ ok: false, error: code }, status, request);
}

// Generic, secret-free logging. Only a fixed step label is emitted.
function logStep(step) {
  console.error(`ai-generate ${step}`);
}

// ---------------------------------------------------------------------------
// PostgREST helper (service role, server side only)
// ---------------------------------------------------------------------------

function restHeaders(env, extra = {}) {
  return {
    apikey: env.serviceRoleKey,
    authorization: `Bearer ${env.serviceRoleKey}`,
    'content-type': 'application/json',
    ...extra,
  };
}

async function rest(env, path, init = {}) {
  let response;
  try {
    response = await fetch(`${env.supabaseUrl}/rest/v1/${path}`, {
      ...init,
      headers: restHeaders(env, init.headers),
    });
  } catch {
    throw new HttpError(502, 'database_unavailable');
  }
  if (!response.ok) {
    await response.text().catch(() => '');
    throw new HttpError(502, 'database_error');
  }
  const text = await response.text();
  if (text.trim() === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(502, 'database_error');
  }
}

// Atomically reserve one generation (daily/user + monthly/global, exact under
// concurrency). Returns the RPC row {status, reservation_id}.
async function reserveGeneration(env, identity, monthlyCap) {
  const rows = await rest(env, 'rpc/ai_reserve_generation', {
    method: 'POST',
    body: JSON.stringify({
      p_user_key: identity,
      p_daily_cap: DAILY_USER_CAP,
      p_monthly_cap: monthlyCap,
    }),
  });
  const row = Array.isArray(rows) ? rows[0] : rows;
  return row && typeof row === 'object' ? row : null;
}

// Best-effort release of a reservation for a generation that never happened,
// so a failed provider call is not billed against the cap.
async function releaseGeneration(env, reservationId) {
  if (reservationId == null) return;
  try {
    await rest(env, `ai_generations?id=eq.${encodeURIComponent(String(reservationId))}`, {
      method: 'DELETE',
      headers: { prefer: 'return=minimal' },
    });
  } catch {
    // Losing the release only over-counts one generation; never fail the user.
  }
}

// Bearer-token auth, no cookies: a wildcard/echoed origin is safe and lets the
// static frontend (e.g. localhost:8000) POST in.
function corsHeaders(request) {
  const origin = request.headers.get('origin');
  return {
    'access-control-allow-origin': origin || '*',
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'authorization, apikey, content-type, x-client-info',
    'access-control-max-age': '86400',
    'vary': 'origin',
  };
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

async function resolveUserId(env, request) {
  const token = parseBearerToken(request.headers.get('authorization') ?? '');
  if (token === null) return 'anon';
  let response;
  try {
    response = await fetch(`${env.supabaseUrl}/auth/v1/user`, {
      headers: {
        apikey: env.anonKey || env.serviceRoleKey,
        authorization: `Bearer ${token}`,
      },
    });
  } catch {
    throw new HttpError(502, 'auth_unavailable');
  }
  if (!response.ok) {
    await response.text().catch(() => '');
    throw new HttpError(401, 'unauthorized');
  }
  let user;
  try {
    user = await response.json();
  } catch {
    throw new HttpError(401, 'unauthorized');
  }
  const id = typeof user?.id === 'string' ? user.id.trim() : '';
  if (id === '' || id.length > 100) throw new HttpError(401, 'unauthorized');
  return id;
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

// One provider call. Returns the parsed JSON object or null (never throws).
async function callProvider(env, prompt) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
  try {
    const response = await fetch(`${AI_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.providerKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: AI_MODEL,
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.7,
        max_tokens: prompt.system.includes(' sentences and ') &&
          !prompt.system.includes('5 sentences and ') ? 6000 : 4000,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.text().catch(() => '');
      logStep(`provider:http_${response.status}`);
      return null;
    }
    const body = await response.json();
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || content.trim() === '') {
      logStep('provider:empty_content');
      return null;
    }
    // Models sometimes wrap JSON in a fenced block; strip the fence only.
    const cleaned = content
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '');
    try {
      return JSON.parse(cleaned);
    } catch {
      logStep('provider:invalid_json');
      return null;
    }
  } catch (error) {
    logStep(error?.name === 'AbortError' ? 'provider:timeout' : 'provider:network');
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Three bounded attempts absorb intermittent upstream 502/empty responses.
// Every candidate passes the same strict output validator before persistence.
// Returns an array of validated items, or null. A batch is validated
// all-or-nothing (exact count, distinct sentences, each target exactly once).
async function generate(env, request) {
  const prompt = buildPrompt(request, request.context);
  // Both word tasks must anchor on the target exactly once (sentence and cloze
  // alike); a passage has no single target.
  const targetHanzi = request.task === 'passage' ? null : request.context.hanzi;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parsed = await callProvider(env, prompt);
    if (parsed === null) continue;
    if (request.task === 'sentence' && request.count > 1) {
      const result = validateSentenceBatch(request.count, request.hskLevel, parsed, targetHanzi);
      if (result.valid) return result.items;
      logStep(`validation:${result.reason}`);
      continue;
    }
    const result = validateAiOutput(
      request.task,
      request.hskLevel,
      parsed,
      targetHanzi,
      request.task === 'passage' ? request.context.size : 'small',
    );
    if (result.valid) return [result.item];
    // Bounded contract reason only: never log the provider's content.
    logStep(`validation:${result.reason}`);
  }
  return null;
}

// One success shape for both single and batch. Cached content is either the
// new {items:[...]} JSONB or a legacy single-item object; the default client
// gets one unwrapped item, a batch client gets the items array.
function success(content, cached, count, request) {
  const items = Array.isArray(content?.items) ? content.items : [content];
  if (count > 1) {
    return json({ ok: true, items, cached }, 200, request);
  }
  return json({ ok: true, item: items[0], cached }, 200, request);
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function handleRequest(request) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }
  if (request.method !== 'POST') {
    return fail(400, 'method_not_allowed', request);
  }

  const env = readEnv();
  if (!env.providerKey || !env.supabaseUrl || !env.serviceRoleKey) {
    logStep('config:missing_env');
    return fail(500, 'server_misconfigured', request);
  }
  const monthlyCap = Number.isInteger(env.monthlyCap) && env.monthlyCap > 0
    ? env.monthlyCap
    : DEFAULT_MONTHLY_CAP;

  let raw;
  try {
    raw = await request.text();
  } catch {
    return fail(400, 'bad_json', request);
  }
  if (new TextEncoder().encode(raw).length > MAX_REQUEST_BYTES) {
    return fail(400, 'body_too_large', request);
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return fail(400, 'bad_json', request);
  }

  const request_ = validateGenerateRequest(body);
  if (!request_.valid) {
    logStep(`bad_request:${request_.reason}`);
    return fail(400, 'bad_request', request);
  }

  try {
    // The verified caller identity is authoritative; a body user_id is only a
    // hint and cannot raise another user's cap.
    const identity = await resolveUserId(env, request);

    // Cache key includes a digest of the word context so corrected source data
    // maps to distinct content. Passage keys (topic:) are already deterministic.
    let wordKey = request_.wordKey;
    if (request_.task !== 'passage') {
      const digest = await contextDigest(request_.context);
      if (digest) wordKey = `${request_.wordKey}#${digest}`;
      // Batch size is part of the key so 3 and 5 never collide; the default
      // single-item key is unchanged for existing caches/clients.
      if (request_.count > 1) wordKey = `${wordKey}#n${request_.count}`;
    } else {
      // Passage keys hash the full identity (topic+size+words) to a fixed
      // length so they can never exceed the DB bound; the default keeps the
      // legacy 'topic:<topic>' key for existing caches/clients.
      const passageKey = await passageCacheKey(request_.context);
      wordKey = passageKey ?? `${request_.wordKey}#${request_.context.size}`;
    }

    const cacheKey =
      `ai_cache?task=eq.${encodeURIComponent(request_.task)}` +
      `&word_key=eq.${encodeURIComponent(wordKey)}` +
      `&hsk_level=eq.${request_.hskLevel}&select=content&limit=1`;
    const cached = await rest(env, cacheKey);
    if (Array.isArray(cached) && cached.length > 0) {
      return success(cached[0].content, true, request_.count, request);
    }

    // Cache miss = a billed generation. Reserve atomically so concurrent
    // requests (and repeated failures) cannot overshoot the caps.
    const reservation = await reserveGeneration(env, identity, monthlyCap);
    if (!reservation || reservation.status !== 'ok') {
      const cap = reservation?.status === 'monthly_cap' ? 'monthly' : 'daily';
      logStep(`cap:${cap}`);
      return fail(429, 'cap_reached', request);
    }

    const items = await generate(env, request_);
    if (items === null) {
      // Provider/validation failed: release the reservation, not billed.
      await releaseGeneration(env, reservation.reservation_id);
      logStep('generate:failed');
      return fail(502, 'generation_failed', request);
    }

    // Content is always stored as {items:[...]}. Passage results additionally
    // carry used_word_ids derived from the text, never the provider's claim.
    const content =
      request_.task === 'passage'
        ? { ...items[0], used_word_ids: usedWordIds(items[0].hanzi, request_.context.words) }
        : { items };

    // Global content cache. Concurrent misses keep the first validated item;
    // the generation timestamp and billing ledger are never overwritten.
    try {
      await rest(
        env,
        'ai_cache?on_conflict=task,word_key,hsk_level',
        {
          method: 'POST',
          headers: { prefer: 'resolution=ignore-duplicates,return=minimal' },
          body: JSON.stringify([
            {
              task: request_.task,
              word_key: wordKey,
              hsk_level: request_.hskLevel,
              content,
            },
          ]),
        },
      );
    } catch (error) {
      // Not persisted → the next identical request regenerates. Refund the
      // reservation so only persisted successful items consume quota.
      await releaseGeneration(env, reservation.reservation_id);
      throw error;
    }

    return success(content, false, request_.count, request);
  } catch (error) {
    if (error instanceof HttpError) {
      logStep(error.code);
      return fail(error.status, error.code, request);
    }
    logStep('unexpected');
    return fail(502, 'upstream_error', request);
  }
}

// Supabase Edge Runtime entrypoint.
Deno.serve(handleRequest);