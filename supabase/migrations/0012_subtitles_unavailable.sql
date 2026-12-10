-- KIROSHI — Phase 3: a video may be published without a transcript.
--
-- A published row now satisfies exactly ONE of two honest states:
--   * a valid, non-empty transcript with a non-empty transcript_source, or
--   * transcript = '[]'::jsonb and transcript_source IS NULL, which the site
--     renders as "subtitles unavailable" instead of invented lines.
--
-- public.video_transcript_valid is deliberately unchanged: it still rejects
-- empty arrays as a line validator. The OR branch above is the explicit
-- no-subtitles state; transcript content is never fabricated.
--
-- Idempotent: safe to re-run. Apply after 0001-0008.

begin;

-- ---------------------------------------------------------------------------
-- 1. Publication invariant
-- ---------------------------------------------------------------------------

alter table public.videos drop constraint if exists videos_published_valid;
alter table public.videos
  add constraint videos_published_valid
  check (
    status <> 'published'
    or (
      hsk_level is not null
      and hsk_level between 1 and 6
      and embeddable
      and (
        (
          public.video_transcript_valid(transcript)
          and transcript_source is not null
          and btrim(transcript_source) <> ''
        )
        or (transcript = '[]'::jsonb and transcript_source is null)
      )
      and reviewed_by is not null
      and btrim(reviewed_by) <> ''
      and reviewed_at is not null
    )
  );

-- ---------------------------------------------------------------------------
-- 2. RLS SELECT policy (defence-in-depth, same predicates as the read RPC)
-- ---------------------------------------------------------------------------

drop policy if exists videos_select_published on public.videos;
create policy videos_select_published
  on public.videos for select
  to anon, authenticated
  using (
    status = 'published'
    and last_refreshed_at > now() - interval '30 days'
    and embeddable
    and (
      public.video_transcript_valid(transcript)
      or transcript = '[]'::jsonb
    )
  );

-- ---------------------------------------------------------------------------
-- 3. get_published_videos(p_hsk, p_limit)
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
    and (
      public.video_transcript_valid(v.transcript)
      or v.transcript = '[]'::jsonb
    )
    and (
      p_hsk is null
      or (p_hsk between 1 and 6 and v.hsk_level = p_hsk)
    )
  order by v.hsk_level, v.published_at desc, v.id
  limit least(greatest(coalesce(p_limit, 50), 1), 100);
$$;

comment on function public.get_published_videos(int, int) is
  'SECURITY DEFINER read RPC: fresh published embeddable videos with a valid transcript or the explicit empty-transcript state, safe columns only (no provenance, no status/embeddable). p_hsk filters 1..6 (invalid level returns none), p_limit capped to 1..100.';

revoke all on function public.get_published_videos(int, int) from public;
grant execute on function public.get_published_videos(int, int)
  to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 4. import_video_review(...) — same RPC, no-subtitles source pairing
--
--    The transcript/source pair is normalized so an empty transcript can never
--    carry a source and a non-empty transcript can never lose one. The table
--    CHECK remains the authority; this guard fails fast with a bounded code.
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
  v_no_lines    boolean;
  v_has_source  boolean;
begin
  if p_status is null or p_status not in ('review', 'published') then
    raise exception 'invalid_status' using errcode = '22023';
  end if;

  v_no_lines   := coalesce(p_transcript, '[]'::jsonb) = '[]'::jsonb;
  v_has_source := btrim(coalesce(p_transcript_source, '')) <> '';

  -- Empty transcript = subtitles unavailable: no source. Non-empty transcript
  -- = sourced. Anything else cannot be published.
  if p_status = 'published' and v_no_lines = v_has_source then
    raise exception 'invalid_transcript_source' using errcode = '22023';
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
      transcript_source = case
        when p_status = 'published' and v_has_source then p_transcript_source
      end,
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
    case
      when p_status = 'published' and v_has_source then p_transcript_source
    end,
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
  'Atomic service-role import/publish keyed by youtube_id. Advisory-locked INSERT/UPDATE; never overwrites a published row; rejected rows need allow_rejected. An empty transcript publishes as subtitles-unavailable and must carry no source. Preserves discovery_query/created_at.';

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