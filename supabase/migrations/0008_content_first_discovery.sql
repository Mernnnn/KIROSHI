-- KIROSHI — content-first discovery: review candidates need no guessed HSK level.
-- Apply after 0007_videos.sql. Public rows still require an assigned HSK 2.0 level.

begin;

alter table public.videos alter column hsk_level drop not null;

alter table public.videos drop constraint if exists videos_hsk_level_check;
alter table public.videos
  add constraint videos_hsk_level_check
  check (hsk_level is null or hsk_level between 1 and 6);

alter table public.videos drop constraint if exists videos_published_valid;
alter table public.videos
  add constraint videos_published_valid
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
  );

comment on column public.videos.hsk_level is
  'Legacy HSK 2.0 level 1–6 assigned during human review. NULL for unreviewed discovery candidates; required for publication.';

commit;
