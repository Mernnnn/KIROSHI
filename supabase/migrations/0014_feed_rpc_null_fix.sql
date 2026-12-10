-- KIROSHI — NULL-element hardening for get_feed_videos (follow-up to 0013).
-- A NULL inside p_exclude_ids made `v.id = any(...)` yield NULL for every
-- row, blanking the whole feed. Strip NULLs before the comparison. The body
-- is identical to the fixed 0013 function; this migration is a no-op if
-- 0013 already ran with the fix.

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
    and (
      p_exclude_ids is null
      or cardinality(p_exclude_ids) = 0
      or not (v.id = any (array_remove(p_exclude_ids, null)))
    )
  order by v.published_at desc, v.id
  limit least(greatest(coalesce(p_limit, 12), 1), 24);
$$;

comment on function public.get_feed_videos(int, int, text[]) is
  'SECURITY DEFINER read RPC: newest-first published feed page with client-supplied seen-id exclusion. NULL array elements and non-matching shapes are ignored.';

revoke all on function public.get_feed_videos(int, int, text[]) from public;
grant execute on function public.get_feed_videos(int, int, text[])
  to anon, authenticated, service_role;

commit;
