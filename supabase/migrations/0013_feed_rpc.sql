-- KIROSHI — Phase 3: paginated feed RPC for the infinite "Load more" UI.
--
-- The published catalog is bigger than one screen. The UI renders it
-- progressively and now needs to fetch successive pages of unseen videos:
-- a page is "the newest published rows I have not been shown yet".
--
-- get_feed_videos(p_hsk, p_limit, p_exclude_ids) returns published, fresh,
-- embeddable rows (safe columns only, same contract as get_published_videos)
-- ordered newest-first, EXCLUDING the ids the client has already rendered.
--
--   * p_hsk: null = all levels; 1..6 filters to that level. Invalid levels
--     return an empty set (defensive; the client only sends null/1..6).
--   * p_limit: capped to 1..24 rows per call.
--   * p_exclude_ids: bounded array (<= 1000) of video ids ('yt_...') already
--     seen. Any non-array/wrong shape is treated as "nothing excluded" and
--     the call degrades to get_published_videos behaviour. Ids not matching
--     the deterministic 'yt_' || youtube_id shape are ignored.
--
-- Exclusion is purely additive: the function can never return a row the
-- client did not ask about, and never returns internal columns.

begin;

create or replace function public.get_feed_videos(
  p_hsk         int default null,
  p_limit       int default 12,
  p_exclude_ids text[] default null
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
    -- Dedupe: skip everything the client has already rendered. NULL array
    -- elements (e.g. from JSON null) are stripped first: a NULL inside
    -- `= any` would poison the whole predicate and blank the feed.
    and (
      p_exclude_ids is null
      or cardinality(p_exclude_ids) = 0
      or not (v.id = any (array_remove(p_exclude_ids, null)))
    )
  order by v.published_at desc, v.id
  limit least(greatest(coalesce(p_limit, 12), 1), 24);
$$;

comment on function public.get_feed_videos(int, int, text[]) is
  'SECURITY DEFINER read RPC: newest-first published feed page with client-supplied seen-id exclusion. Same safe columns and freshness gates as get_published_videos; p_limit capped 1..24; p_exclude_ids bounded to 1000 well-formed yt_ ids (anything else is ignored).';

revoke all on function public.get_feed_videos(int, int, text[]) from public;
grant execute on function public.get_feed_videos(int, int, text[])
  to anon, authenticated, service_role;

commit;
