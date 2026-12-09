-- KIROSHI — Phase 3: curated YouTube video catalog.
--
-- Design notes
--   * Rows are written only by the service role (discovery/refresh scripts and
--     the service-role-only import_video_review RPC). anon/authenticated get NO
--     table SELECT at all; they read the catalog through the
--     get_published_videos(...) read RPC, which returns only safe columns.
--   * youtube_id is the natural key: 11 chars from the YouTube id alphabet,
--     and the surrogate id is derived deterministically as 'yt_' || youtube_id.
--   * transcript is a JSON array of caption lines:
--       {zh, pinyin, en, start_seconds, duration_seconds}
--     validity is enforced by public.video_transcript_valid(jsonb), an
--     immutable SQL validator reused by the published CHECK, the RLS policy and
--     the read RPC, so those three can never disagree. Han acceptance is the
--     explicit range U+3400-4DBF / U+4E00-9FFF / U+F900-FAFF, mirrored by
--     HAN_RANGES in the Edge Function contract.
--   * Freshness is rolling: a published row is only visible while its
--     last_refreshed_at is inside the last 30 days.
--
-- Idempotent: safe to re-run. Apply after 0001-0006.

begin;

-- ---------------------------------------------------------------------------
-- 1. Transcript validator
--    True only for a JSON array of 1..2000 well-shaped lines.
--    Wrong JSON types (object, string, null, scalar elements) are rejected
--    without casting, so malformed input cannot raise a cast error.
-- ---------------------------------------------------------------------------

create or replace function public.video_transcript_valid(p_transcript jsonb)
returns boolean
language sql
immutable
security invoker
set search_path = public, pg_temp
as $$
  with src as (
    select
      case
        when jsonb_typeof(p_transcript) = 'array' then p_transcript
        else '[]'::jsonb
      end as lines,
      coalesce(jsonb_typeof(p_transcript) = 'array', false) as is_array
  ),
  parsed as (
    select
      t.ord,
      t.line,
      jsonb_typeof(t.line) = 'object' as is_object,
      -- Guard every field access on is_object so a scalar/array element can
      -- never reach an operator or cast that could raise.
      case when jsonb_typeof(t.line) = 'object'
        then t.line -> 'zh' end               as zh,
      case when jsonb_typeof(t.line) = 'object'
        then t.line -> 'pinyin' end           as pinyin,
      case when jsonb_typeof(t.line) = 'object'
        then t.line -> 'en' end               as en,
      case when jsonb_typeof(t.line) = 'object'
        then t.line -> 'start_seconds' end    as start_seconds,
      case when jsonb_typeof(t.line) = 'object'
        then t.line -> 'duration_seconds' end as duration_seconds
    from src s
    cross join lateral jsonb_array_elements(s.lines) with ordinality as t(line, ord)
  ),
  shaped as (
    select
      p.*,
      case
        when p.is_object and jsonb_typeof(p.zh) = 'string'
          then btrim(p.zh #>> '{}')
      end as zh_text,
      case
        when p.is_object and jsonb_typeof(p.pinyin) = 'string'
          then btrim(p.pinyin #>> '{}')
      end as pinyin_text,
      case
        when p.is_object and jsonb_typeof(p.en) = 'string'
          then btrim(p.en #>> '{}')
      end as en_text,
      case
        when p.is_object and jsonb_typeof(p.start_seconds) = 'number'
          then (p.start_seconds #>> '{}')::numeric
      end as start_num,
      case
        when p.is_object and jsonb_typeof(p.duration_seconds) = 'number'
          then (p.duration_seconds #>> '{}')::numeric
      end as duration_num
    from parsed p
  ),
  checked as (
    select
      s.*,
      (
        s.is_object
        and s.zh_text is not null
        and s.zh_text <> ''
        -- Accepted Han ranges, spelled as explicit Unicode escapes so the file
        -- stays ASCII-only and matches HAN_RANGES in contract.mjs exactly:
        --   U+3400-U+4DBF  CJK Ext-A
        --   U+4E00-U+9FFF  CJK Unified Ideographs
        --   U+F900-U+FAFF  CJK Compatibility Ideographs
        and s.zh_text ~ U&'[\3400-\4DBF\4E00-\9FFF\F900-\FAFF]'
        and char_length(s.zh_text) <= 500
        and s.start_num is not null
        and s.start_num >= 0
        and s.duration_num is not null
        and s.duration_num > 0
        and (s.pinyin is null or jsonb_typeof(s.pinyin) = 'string')
        and (s.en is null or jsonb_typeof(s.en) = 'string')
        and (s.pinyin_text is null or char_length(s.pinyin_text) <= 1000)
        and (s.en_text is null or char_length(s.en_text) <= 1000)
      ) as line_ok
    from shaped s
  )
  select
    (select is_array from src)
    -- line count: at least one, at most 2000
    and (select count(*) from parsed) between 1 and 2000
    -- every line structurally valid
    and coalesce((select bool_and(line_ok) from checked), false)
    -- starts are non-decreasing in caption order
    and coalesce((
      select bool_and(st >= prev)
      from (
        select
          start_num as st,
          lag(start_num) over (order by ord) as prev
        from checked
      ) ordered
      where prev is not null
    ), true)
    -- total payload caps
    and coalesce((select sum(char_length(zh_text)) from checked), 0) <= 200000
    and coalesce((select sum(char_length(pinyin_text)) from checked), 0) <= 400000
    and coalesce((select sum(char_length(en_text)) from checked), 0) <= 400000
    -- hard size guard (4 MiB)
    and coalesce(pg_column_size(p_transcript) <= 4194304, false);
$$;

comment on function public.video_transcript_valid(jsonb) is
  'Immutable validator for videos.transcript: JSON array <= 2000 lines, zh non-empty with Han, start_seconds >= 0, duration_seconds > 0, non-decreasing starts, bounded pinyin/en, total caps. Wrong JSON types return false, never raise.';

revoke all on function public.video_transcript_valid(jsonb) from public;
grant execute on function public.video_transcript_valid(jsonb)
  to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. Table
-- ---------------------------------------------------------------------------

create table if not exists public.videos (
  id                text        primary key
    check (id ~ '^yt_[A-Za-z0-9_-]{11}$'),
  youtube_id        text        not null unique
    check (youtube_id ~ '^[A-Za-z0-9_-]{11}$'),
  title             text        not null
    check (btrim(title) <> '' and char_length(title) <= 300),
  hsk_level         int
    check (hsk_level is null or hsk_level between 1 and 6),
  channel_name      text        not null
    check (btrim(channel_name) <> '' and char_length(channel_name) <= 200),
  channel_id        text        not null
    check (btrim(channel_id) <> '' and char_length(channel_id) <= 200),
  duration_seconds  int         not null
    check (duration_seconds >= 0),
  published_at      timestamptz not null,
  thumbnail_url     text        not null
    check (btrim(thumbnail_url) <> '' and char_length(thumbnail_url) <= 2000),
  transcript        jsonb       not null default '[]'::jsonb
    check (jsonb_typeof(transcript) = 'array'),
  transcript_source text,
  reviewed_by       text,
  reviewed_at       timestamptz,
  status            text        not null default 'review'
    check (status in ('review', 'published', 'rejected')),
  caption_available boolean     not null default false,
  embeddable        boolean     not null default false,
  discovery_query   text,
  last_refreshed_at timestamptz not null default now(),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),

  -- id is exactly 'yt_' || youtube_id; no aliases or prefix drift.
  constraint videos_id_matches_youtube
    check (id = 'yt_' || youtube_id),

  -- A published row must be playable, sourced, reviewed and carry a valid,
  -- non-empty transcript. Review/rejected rows may be incomplete.
  constraint videos_published_valid
    check (
      status <> 'published'
      or (
        hsk_level is not null
        and hsk_level between 1 and 6
        and embeddable
        and public.video_transcript_valid(transcript)
        and transcript_source is not null
        and btrim(transcript_source) <> ''
        and reviewed_by is not null
        and btrim(reviewed_by) <> ''
        and reviewed_at is not null
      )
    )
);

comment on table public.videos is
  'Curated YouTube catalog. Service-role writes only; clients can SELECT fresh published embeddable rows with a valid transcript.';
comment on column public.videos.id is
  'Deterministic surrogate key: ''yt_'' || youtube_id.';
comment on column public.videos.transcript is
  'Caption lines: [{zh, pinyin, en, start_seconds, duration_seconds}]. Validated by public.video_transcript_valid(jsonb).';
comment on column public.videos.last_refreshed_at is
  'Last successful YouTube metadata refresh. Rows older than 30 days disappear from the public catalog.';

-- Published catalog browse + ordering.
create index if not exists videos_published_hsk_idx
  on public.videos (hsk_level, published_at desc, id)
  where status = 'published' and embeddable;

-- Refresh sweeper: oldest published rows first.
create index if not exists videos_refresh_idx
  on public.videos (last_refreshed_at)
  where status = 'published';

-- No separate youtube_id index: the UNIQUE constraint above already creates a
-- btree index that supports every lookup and the upsert conflict target.

-- Reuse the shared updated_at trigger from 0001/0003.
drop trigger if exists videos_touch_updated_at on public.videos;
create trigger videos_touch_updated_at
  before update on public.videos
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- 3. RLS: public read of fresh published catalog only
-- ---------------------------------------------------------------------------

-- No INSERT/UPDATE/DELETE policies exist: clients cannot write even if a
-- grant is accidentally added. Grants below remove the privileges outright.
--
-- Table-wide SELECT is revoked and NO column-level SELECT is granted to client
-- roles. reviewed_by/reviewed_at/discovery_query (operator provenance) and the
-- lifecycle columns status/embeddable are therefore never readable, and no
-- review-queue rows leak. The documented read path is the
-- get_published_videos(...) RPC, which returns only the public-safe columns.
--
-- Why not column grants + an invoker-rights read function? PostgreSQL runs RLS
-- USING expressions (and any WHERE clause) with the caller's privileges, and
-- this table's policy references status/embeddable. Excluding those columns
-- would make every client read fail with "permission denied". A SECURITY
-- DEFINER read function is the only way to keep status/embeddable private while
-- still serving the catalog; it is read-only and projects safe columns only.
revoke all on table public.videos from anon, authenticated;
revoke insert, update, delete, truncate, references, trigger
  on table public.videos from anon, authenticated;
grant all on table public.videos to service_role;

alter table public.videos enable row level security;

-- Defence-in-depth: only takes effect if a table/column SELECT privilege is
-- ever granted to a client role by mistake. The read RPC below runs as the
-- owner (bypassing RLS/column privileges) and applies the same predicates.
drop policy if exists videos_select_published on public.videos;
create policy videos_select_published
  on public.videos for select
  to anon, authenticated
  using (
    status = 'published'
    and last_refreshed_at > now() - interval '30 days'
    and embeddable
    and public.video_transcript_valid(transcript)
  );

-- ---------------------------------------------------------------------------
-- 4. get_published_videos(p_hsk, p_limit)
--    SECURITY DEFINER read RPC: the sole client read path. It evaluates the
--    visibility predicates as the table owner (whose rights bypass RLS and
--    column privileges) and projects ONLY the documented public-safe columns.
--    No provenance (reviewed_by, reviewed_at, discovery_query), no status or
--    embeddable, and no created_at/updated_at are ever returned.
-- ---------------------------------------------------------------------------

create or replace function public.get_published_videos(
  p_hsk   int default null,
  p_limit int default 50
)
returns table (
  id                text,
  youtube_id        text,
  title             text,
  hsk_level         int,
  channel_name      text,
  channel_id        text,
  duration_seconds  int,
  published_at      timestamptz,
  thumbnail_url     text,
  transcript        jsonb,
  transcript_source text,
  caption_available boolean,
  last_refreshed_at timestamptz
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select
    v.id,
    v.youtube_id,
    v.title,
    v.hsk_level,
    v.channel_name,
    v.channel_id,
    v.duration_seconds,
    v.published_at,
    v.thumbnail_url,
    v.transcript,
    v.transcript_source,
    v.caption_available,
    v.last_refreshed_at
  from public.videos v
  where v.status = 'published'
    and v.last_refreshed_at > now() - interval '30 days'
    and v.embeddable
    and public.video_transcript_valid(v.transcript)
    and (
      p_hsk is null
      or (p_hsk between 1 and 6 and v.hsk_level = p_hsk)
    )
  order by v.hsk_level, v.published_at desc, v.id
  limit least(greatest(coalesce(p_limit, 50), 1), 100);
$$;

comment on function public.get_published_videos(int, int) is
  'SECURITY DEFINER read RPC: fresh published embeddable videos with a valid transcript, safe columns only (no provenance, no status/embeddable). p_hsk filters 1..6 (invalid level returns none), p_limit capped to 1..100.';

revoke all on function public.get_published_videos(int, int) from public;
grant execute on function public.get_published_videos(int, int)
  to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 5. import_video_review(...) — atomic service-role-only import/publish
--
--    Import is the only path that can publish, and it must never overwrite or
--    downgrade an already-published row, even under concurrent imports. This
--    RPC serializes per-youtube_id with a transaction-scoped advisory lock,
--    then does INSERT / UPDATE under a row lock. Outcomes:
--      * published / review      — row created or updated
--      * already_published       — no-op; published rows are immutable
--      * rejected_moderation     — no-op; rejected rows need allow_rejected
--
--    discovery_query and created_at are never rewritten on update, so
--    provenance survives re-imports. All arguments are validated again by the
--    table constraints (id format, CHECKs, published validity).
--    Service role only: anon/authenticated have no EXECUTE and no table write.
-- ---------------------------------------------------------------------------

create or replace function public.import_video_review(
  p_youtube_id      text,
  p_title           text,
  p_hsk_level       int,
  p_channel_name    text,
  p_channel_id      text,
  p_duration_seconds int,
  p_published_at    timestamptz,
  p_thumbnail_url   text,
  p_transcript      jsonb,
  p_transcript_source text,
  p_reviewed_by     text,
  p_reviewed_at     timestamptz,
  p_status          text,
  p_caption_available boolean,
  p_embeddable      boolean,
  p_allow_rejected  boolean default false
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_existing    public.videos%rowtype;
  v_now         timestamptz := now();
  v_reviewed_at timestamptz;
begin
  if p_status is null or p_status not in ('review', 'published') then
    raise exception 'invalid_status' using errcode = '22023';
  end if;

  v_reviewed_at := case when p_status = 'published'
    then coalesce(p_reviewed_at, v_now)
    else null
  end;

  -- One writer per youtube_id at a time; released automatically at commit.
  perform pg_advisory_xact_lock(
    hashtextextended('kiroshi.videos:' || p_youtube_id, 0)
  );

  select * into v_existing
  from public.videos
  where youtube_id = p_youtube_id
  for update;

  if found then
    -- Published rows are immutable through import. Never PATCH/downgrade.
    if v_existing.status = 'published' then
      return jsonb_build_object(
        'outcome', 'already_published',
        'created', false,
        'status', 'published'
      );
    end if;

    -- Rejected rows require a deliberate allow_rejected override.
    if v_existing.status = 'rejected' and not coalesce(p_allow_rejected, false) then
      return jsonb_build_object(
        'outcome', 'rejected_moderation',
        'created', false,
        'status', 'rejected'
      );
    end if;

    update public.videos set
      title             = p_title,
      hsk_level         = p_hsk_level,
      channel_name      = p_channel_name,
      channel_id        = p_channel_id,
      duration_seconds  = p_duration_seconds,
      published_at      = p_published_at,
      thumbnail_url     = p_thumbnail_url,
      transcript        = p_transcript,
      transcript_source = case when p_status = 'published' then p_transcript_source end,
      reviewed_by       = case when p_status = 'published' then p_reviewed_by end,
      reviewed_at       = v_reviewed_at,
      status            = p_status,
      caption_available = p_caption_available,
      embeddable        = p_embeddable,
      last_refreshed_at = v_now,
      updated_at        = v_now
      -- discovery_query and created_at intentionally preserved.
    where id = v_existing.id;

    return jsonb_build_object(
      'outcome', p_status,
      'created', false,
      'status', p_status
    );
  end if;

  insert into public.videos (
    id, youtube_id, title, hsk_level, channel_name, channel_id,
    duration_seconds, published_at, thumbnail_url, transcript,
    transcript_source, reviewed_by, reviewed_at, status, caption_available,
    embeddable, discovery_query, last_refreshed_at, created_at, updated_at
  ) values (
    'yt_' || p_youtube_id, p_youtube_id, p_title, p_hsk_level, p_channel_name,
    p_channel_id, p_duration_seconds, p_published_at, p_thumbnail_url,
    p_transcript,
    case when p_status = 'published' then p_transcript_source end,
    case when p_status = 'published' then p_reviewed_by end,
    v_reviewed_at, p_status, p_caption_available, p_embeddable,
    null, v_now, v_now, v_now
  );

  return jsonb_build_object(
    'outcome', p_status,
    'created', true,
    'status', p_status
  );
end;
$$;

comment on function public.import_video_review(
  text, text, int, text, text, int, timestamptz, text, jsonb, text, text,
  timestamptz, text, boolean, boolean, boolean
) is
  'Atomic service-role import/publish keyed by youtube_id. Advisory-locked INSERT/UPDATE; never overwrites a published row; rejected rows need allow_rejected. Preserves discovery_query/created_at.';

revoke all on function public.import_video_review(
  text, text, int, text, text, int, timestamptz, text, jsonb, text, text,
  timestamptz, text, boolean, boolean, boolean
) from public;
revoke execute on function public.import_video_review(
  text, text, int, text, text, int, timestamptz, text, jsonb, text, text,
  timestamptz, text, boolean, boolean, boolean
) from anon, authenticated;
grant execute on function public.import_video_review(
  text, text, int, text, text, int, timestamptz, text, jsonb, text, text,
  timestamptz, text, boolean, boolean, boolean
) to service_role;

commit;