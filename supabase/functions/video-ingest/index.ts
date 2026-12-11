// KIROSHI — Phase 3 video ingest Edge Function (Supabase / Deno).
//
// POST-only, bearer-authenticated operator endpoint that owns every write to
// public.videos. Secrets are read from the Edge Function environment only:
//
//   YOUTUBE_API_KEY            YouTube Data API v3 key (server-side only)
//   SUPABASE_URL               project URL (auto-injected by Supabase)
//   SUPABASE_SERVICE_ROLE_KEY  service role key (auto-injected by Supabase)
//   KIROSHI_INGEST_KEY         operator bearer token (set with `supabase secrets`)
//
// Actions:
//   discover  content-first search.list + videos.list for Chinese dramas,
//             vlogs, animation, reviews and interviews; inserts NEW public,
//             embeddable, captioned candidates as status='review' without a
//             guessed HSK level. Existing rows only receive metadata updates.
//             A published row that has become private/nonembeddable/missing is
//             rejected (transcript/provenance preserved). Discovery never publishes.
//   import    validates an official videos.list item (public + embeddable),
//             HSK level and transcript, then calls the atomic
//             public.import_video_review RPC. Published rows are immutable;
//             rejected rows need allow_rejected:true.
//   refresh   metadata-only refresh of stale/requested published rows, at most
//             50 per chunk. Inaccessible/private/nonembeddable rows are
//             rejected while transcript/provenance are preserved.
//   reject    flips one or more rows (stable id or YouTube id) to 'rejected'.
//
// Only the official YouTube Data API search.list and videos.list endpoints are
// used. No timedtext, Innertube, captions.download or scraping.
//
// Errors are generic and bounded (400/401/404/409/502, 500 for config). Secrets,
// upstream URLs and upstream messages are never logged or returned.

import {
  ACTIONS,
  MAX_REFRESH_BATCH,
  MAX_SEARCH_CALLS,
  MAX_SEARCH_RESULTS,
  buildCandidateInsert,
  buildMetadataUpdate,
  buildUnavailableRejectUpdate,
  DISCOVERY_CATEGORIES,
  discoverySkipReason,
  isPublicEmbeddable,
  parseBearerToken,
  stableVideoId,
  validateDiscoverRequest,
  validateImportRequest,
  validatePublishGate,
  validateRefreshRequest,
  validateRejectRequest,
  verifyIngestKey,
} from './contract.mjs';

// ---------------------------------------------------------------------------
// Configuration (env only — never hard-coded, never echoed)
// ---------------------------------------------------------------------------

function readEnv() {
  const env = {
    youtubeKey: Deno.env.get('YOUTUBE_API_KEY') ?? '',
    supabaseUrl: (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/+$/, ''),
    serviceRoleKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    ingestKey: Deno.env.get('KIROSHI_INGEST_KEY') ?? '',
  };
  return env;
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

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function fail(status, code) {
  return json({ ok: false, error: code }, status);
}

// Generic, secret-free logging. Only a fixed action/step label is emitted.
function logStep(action, step) {
  console.error(`video-ingest ${action} ${step}`);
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
    // Drain without echoing the upstream body: it may contain internals.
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

function encodeIn(values) {
  // YouTube ids are [A-Za-z0-9_-] only, so no quoting hazards.
  return `(${values.map((value) => `"${value}"`).join(',')})`;
}

// Run at most `limit` async jobs at a time, preserving input order and
// isolating each job to a single row. Used for metadata refreshes/rejections so
// discovery never issues hundreds of sequential writes while keeping every
// row's independent transition decision.
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await worker(items[index], index);
      }
    },
  );
  await Promise.all(runners);
  return results;
}

// ---------------------------------------------------------------------------
// YouTube Data API (official endpoints only)
// ---------------------------------------------------------------------------

const YOUTUBE_BASE = 'https://www.googleapis.com/youtube/v3';

async function youtubeJson(env, endpoint, params) {
  const search = new URLSearchParams({ ...params, key: env.youtubeKey });
  let response;
  try {
    response = await fetch(`${YOUTUBE_BASE}/${endpoint}?${search.toString()}`);
  } catch {
    throw new HttpError(502, 'youtube_unavailable');
  }
  if (!response.ok) {
    await response.text().catch(() => '');
    throw new HttpError(502, 'youtube_error');
  }
  try {
    return await response.json();
  } catch {
    throw new HttpError(502, 'youtube_error');
  }
}

async function searchVideoIds(env, query, max) {
  const body = await youtubeJson(env, 'search', {
    part: 'snippet',
    type: 'video',
    q: query,
    maxResults: String(max),
    safeSearch: 'strict',
    relevanceLanguage: 'zh',
    regionCode: 'CN',
    videoCaption: 'closedCaption',
    videoEmbeddable: 'true',
    fields: 'items(id/videoId)',
  });
  const ids = [];
  for (const item of body?.items ?? []) {
    const id = item?.id?.videoId;
    if (typeof id === 'string' && stableVideoId(id)) ids.push(id);
  }
  return ids;
}

async function fetchVideoItems(env, youtubeIds) {
  const out = [];
  for (let i = 0; i < youtubeIds.length; i += MAX_REFRESH_BATCH) {
    const chunk = youtubeIds.slice(i, i + MAX_REFRESH_BATCH);
    const body = await youtubeJson(env, 'videos', {
      part: 'snippet,contentDetails,status',
      id: chunk.join(','),
      maxResults: String(MAX_REFRESH_BATCH),
      fields:
        'items(id,snippet(title,channelTitle,channelId,publishedAt,thumbnails),contentDetails(duration,caption),status(privacyStatus,embeddable))',
    });
    for (const item of body?.items ?? []) out.push(item);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function actionDiscover(env, body) {
  const request = validateDiscoverRequest(body ?? {});
  if (!request.valid) throw new HttpError(400, 'bad_request');

  const max = Math.min(request.max, MAX_SEARCH_RESULTS);
  const found = new Map(); // youtubeId -> { query }
  const operatorIds = new Set(); // explicit operator picks: heuristic gates waived

  // Operator-supplied ids bypass search entirely and flow through the same
  // videos.list fetch + review-queue logic as search results.
  for (const key of request.ids) {
    found.set(key.youtubeId, { query: null });
    operatorIds.add(key.youtubeId);
  }

  // Content-first discovery: do not search HSK titles or pretend a query can
  // establish a learner level. All new rows get the same provisional label;
  // only the authorized import/review workflow assigns a final HSK level.
  // Explicit operator ids skip the default category searches entirely (an
  // "add this video" request); explicit queries alongside ids still run.
  const plan = [];
  if (request.ids.length === 0) {
    plan.push(...DISCOVERY_CATEGORIES.map((query) => ({ query })));
  }
  for (const query of request.queries) plan.push({ query });
  let searchCalls = 0;
  for (const { query } of plan) {
    if (searchCalls >= MAX_SEARCH_CALLS) break;
    searchCalls += 1;
    const searchIds = await searchVideoIds(env, query, max);
    for (const youtubeId of searchIds) {
      if (!found.has(youtubeId)) found.set(youtubeId, { query });
    }
  }

  const ids = [...found.keys()];
  if (ids.length === 0) {
    return { ok: true, action: 'discover', inserted: 0, refreshed: 0, rejected: 0, skipped: 0, skips: [] };
  }

  const items = await fetchVideoItems(env, ids);
  const itemsById = new Map(items.map((item) => [item.id, item]));

  // Existing rows: metadata-only refresh, never curation fields.
  const existingRows = await rest(
    env,
    `videos?select=id,youtube_id,status&youtube_id=in.${encodeURIComponent(encodeIn(ids))}`,
  );
  const existing = new Map(
    (existingRows ?? []).map((row) => [row.youtube_id, row]),
  );

  const now = new Date();
  let refreshed = 0;
  let rejected = 0;
  let skipped = 0;
  const skips = [];
  const inserts = [];
  const updates = []; // { id, body } metadata or reject payloads

  for (const youtubeId of ids) {
    const item = itemsById.get(youtubeId);
    const row = existing.get(youtubeId);

    // Missing / private / nonembeddable item.
    if (!item || !isPublicEmbeddable(item)) {
      if (row && row.status === 'published') {
        // Reject without touching transcript, reviewer or provenance, so a
        // valid published row never fails the published CHECK.
        updates.push({ id: row.id, body: buildUnavailableRejectUpdate(now) });
        rejected += 1;
      } else {
        // Nonpublished rows stay exactly as they are (no invalid transition).
        skipped += 1;
        skips.push({ youtube_id: youtubeId, reason: 'unavailable' });
      }
      continue;
    }

    if (row) {
      // Rejected rows are terminal for discovery: only an explicit operator
      // import with allow_rejected can revive them.
      if (row.status === 'rejected') {
        skipped += 1;
        skips.push({ youtube_id: youtubeId, reason: 'rejected' });
        continue;
      }
      // Metadata-only update. buildMetadataUpdate cannot publish, touch
      // transcript/status/HSK/reviewer/source or provenance.
      updates.push({ id: row.id, body: buildMetadataUpdate(item, now) });
      refreshed += 1;
      continue;
    }

    const meta = found.get(youtubeId);
    // Operator picks waive the heuristic search gates (duration floor, lesson
    // title filter): the operator chose this video deliberately, and human
    // review still gates publication. Public+embeddable was checked above.
    const heuristic = operatorIds.has(youtubeId)
      ? null
      : discoverySkipReason(item);
    const candidate = heuristic === null
      ? buildCandidateInsert(null, meta.query, item, now)
      : null;
    if (!candidate) {
      skipped += 1;
      // A null candidate after a clean gate means the row could not satisfy the
      // table contract; report it under the same bounded enum.
      skips.push({ youtube_id: youtubeId, reason: heuristic ?? 'unavailable' });
      continue;
    }
    inserts.push(candidate);
  }

  // Bounded-concurrency writes: correctness per row, no 240-call serial chain.
  await mapLimit(updates, 6, (entry) =>
    rest(env, `videos?id=eq.${encodeURIComponent(entry.id)}`, {
      method: 'PATCH',
      headers: { prefer: 'return=minimal' },
      body: JSON.stringify(entry.body),
    }),
  );

  let inserted = 0;
  if (inserts.length > 0) {
    // Conflict on the natural key; ignore-duplicates guarantees a concurrent
    // discovery/import can never be overwritten or downgraded by this insert.
    // return=representation yields *only* the rows actually inserted, so the
    // reported count stays truthful when a race skipped some candidates.
    const written = await rest(env, 'videos?on_conflict=youtube_id', {
      method: 'POST',
      headers: { prefer: 'return=representation,resolution=ignore-duplicates' },
      body: JSON.stringify(inserts),
    });
    inserted = Array.isArray(written) ? written.length : 0;
  }

  return {
    ok: true,
    action: 'discover',
    inserted,
    refreshed,
    rejected,
    skipped,
    skips,
  };
}

async function actionImport(env, body) {
  const request = validateImportRequest(body ?? {});
  if (!request.valid) throw new HttpError(400, 'bad_request');

  const items = await fetchVideoItems(env, [request.youtubeId]);
  const item = items.find((candidate) => candidate.id === request.youtubeId);
  if (!item) throw new HttpError(404, 'video_not_found');
  if (!isPublicEmbeddable(item)) throw new HttpError(404, 'video_unavailable');

  const gate = validatePublishGate({
    reviewed: request.reviewed,
    reviewed_by: request.reviewedBy,
    transcript_source: request.transcriptSource,
    transcript: request.transcript,
  });
  const publish = gate.ok;

  const now = new Date();
  const timestamp = now.toISOString();
  const base = buildCandidateInsert(request.hskLevel, null, item, now);
  if (!base) throw new HttpError(400, 'bad_video');

  // Atomic, serialized write. The RPC refuses to overwrite a published row and
  // gates rejected rows behind allow_rejected, distinguishing outcomes.
  const outcome = await rest(env, 'rpc/import_video_review', {
    method: 'POST',
    body: JSON.stringify({
      p_youtube_id: request.youtubeId,
      p_title: base.title,
      p_hsk_level: request.hskLevel,
      p_channel_name: base.channel_name,
      p_channel_id: base.channel_id,
      p_duration_seconds: base.duration_seconds,
      p_published_at: base.published_at,
      p_thumbnail_url: base.thumbnail_url,
      p_transcript: request.transcript,
      p_transcript_source: publish ? request.transcriptSource : null,
      p_reviewed_by: publish ? request.reviewedBy : null,
      p_reviewed_at: publish ? timestamp : null,
      p_status: publish ? 'published' : 'review',
      p_caption_available: base.caption_available,
      p_embeddable: true,
      p_allow_rejected: request.allowRejected,
    }),
  });

  const result = outcome && typeof outcome === 'object' ? outcome : {};
  switch (result.outcome) {
    case 'published':
    case 'review':
      return {
        ok: true,
        action: 'import',
        status: result.status,
        created: result.created === true,
      };
    case 'already_published':
      throw new HttpError(400, 'already_published');
    case 'rejected_moderation':
      throw new HttpError(409, 'rejected_moderation');
    default:
      throw new HttpError(502, 'database_error');
  }
}

async function actionRefresh(env, body) {
  const request = validateRefreshRequest(body ?? {});
  if (!request.valid) throw new HttpError(400, 'bad_request');

  let targets = [];
  if (request.keys.length > 0) {
    const youtubeIds = request.keys.map((key) => key.youtubeId);
    const rows = await rest(
      env,
      `videos?select=id,youtube_id,status&youtube_id=in.${encodeURIComponent(
        encodeIn(youtubeIds),
      )}`,
    );
    targets = rows ?? [];
    if (targets.length === 0) throw new HttpError(404, 'video_not_found');
  } else if (body?.due_soon === true) {
    // Daily maintenance refreshes published rows two days before the public
    // 30-day freshness cutoff, oldest first. This prevents videos disappearing
    // while they wait for the next scheduled run. The bound remains 50.
    const cutoff = new Date(Date.now() - 28 * 24 * 60 * 60 * 1000).toISOString();
    targets = (await rest(
      env,
      `videos?select=id,youtube_id,status&status=eq.published` +
        `&last_refreshed_at=lte.${encodeURIComponent(cutoff)}` +
        `&order=last_refreshed_at.asc&limit=${request.limit}`,
    )) ?? [];
  } else {
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    targets = (await rest(
      env,
      `videos?select=id,youtube_id,status&status=eq.published` +
        `&last_refreshed_at=lte.${encodeURIComponent(cutoff)}` +
        `&order=last_refreshed_at.asc&limit=${request.limit}`,
    )) ?? [];
  }

  targets = targets.slice(0, request.limit);
  const now = new Date();
  let refreshed = 0;
  let rejected = 0;

  for (let i = 0; i < targets.length; i += MAX_REFRESH_BATCH) {
    const chunk = targets.slice(i, i + MAX_REFRESH_BATCH);
    const items = await fetchVideoItems(
      env,
      chunk.map((row) => row.youtube_id),
    );
    const itemsById = new Map(items.map((item) => [item.id, item]));

    const updates = [];
    for (const row of chunk) {
      const item = itemsById.get(row.youtube_id);
      if (!item || !isPublicEmbeddable(item)) {
        updates.push({ id: row.id, body: buildUnavailableRejectUpdate(now) });
        rejected += 1;
        continue;
      }
      updates.push({ id: row.id, body: buildMetadataUpdate(item, now) });
      refreshed += 1;
    }

    await mapLimit(updates, 6, (entry) =>
      rest(env, `videos?id=eq.${encodeURIComponent(entry.id)}`, {
        method: 'PATCH',
        headers: { prefer: 'return=minimal' },
        body: JSON.stringify(entry.body),
      }),
    );
  }

  return { ok: true, action: 'refresh', refreshed, rejected };
}

async function actionReject(env, body) {
  const request = validateRejectRequest(body ?? {});
  if (!request.valid) throw new HttpError(400, 'bad_request');

  const ids = request.keys.map((key) => key.videoId);
  const rows = await rest(
    env,
    `videos?select=id&id=in.${encodeURIComponent(encodeIn(ids))}`,
  );
  if (!rows || rows.length === 0) throw new HttpError(404, 'video_not_found');

  const timestamp = new Date().toISOString();
  await rest(env, `videos?id=in.${encodeURIComponent(encodeIn(ids))}`, {
    method: 'PATCH',
    headers: { prefer: 'return=minimal' },
    body: JSON.stringify({ status: 'rejected', updated_at: timestamp }),
  });

  return { ok: true, action: 'reject', rejected: rows.length };
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

const ACTION_HANDLERS = {
  discover: actionDiscover,
  import: actionImport,
  refresh: actionRefresh,
  reject: actionReject,
};

export async function handleRequest(request) {
  if (request.method !== 'POST') {
    return fail(400, 'method_not_allowed');
  }

  const env = readEnv();
  if (!env.youtubeKey || !env.supabaseUrl || !env.serviceRoleKey || !env.ingestKey) {
    logStep('config', 'missing_env');
    return fail(500, 'server_misconfigured');
  }

  const token = parseBearerToken(request.headers.get('authorization') ?? '');
  if (!token || !(await verifyIngestKey(token, env.ingestKey))) {
    return fail(401, 'unauthorized');
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return fail(400, 'bad_json');
  }

  const action = body?.action;
  if (typeof action !== 'string' || !ACTIONS.includes(action)) {
    return fail(400, 'bad_action');
  }

  try {
    const handler = ACTION_HANDLERS[action];
    const result = await handler(env, body);
    return json(result, 200);
  } catch (error) {
    if (error instanceof HttpError) {
      logStep(action, error.code);
      return fail(error.status, error.code);
    }
    logStep(action, 'unexpected');
    return fail(502, 'upstream_error');
  }
}

// Supabase Edge Runtime entrypoint.
Deno.serve(handleRequest);