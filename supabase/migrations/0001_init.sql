-- KIROSHI — Phase 1: user accounts, cross-session memory, streak truth.
-- Spec: PLAN.md section 1.
--
-- Idempotent by design: safe to re-run in the Supabase SQL Editor.
-- Requires the Supabase `auth` schema (auth.users) and roles anon /
-- authenticated / service_role, both of which exist in every Supabase project.

begin;

-- ---------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------

create table if not exists public.saved_words (
  user_id    uuid        not null references auth.users (id) on delete cascade,
  word_id    text        not null,
  status     text        not null default 'learning'
                         check (status in ('learning', 'mastered')),
  updated_at timestamptz not null default now(),
  primary key (user_id, word_id)
);

create table if not exists public.custom_words (
  user_id    uuid        not null references auth.users (id) on delete cascade,
  id         text        not null default gen_random_uuid()::text,
  hanzi      text        not null,
  pinyin     text        not null,
  hsk        int         not null default 1,
  meaning    text        not null,
  example    text        not null default '',
  cloze      text        not null default '',
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

create table if not exists public.read_stories (
  user_id    uuid        not null references auth.users (id) on delete cascade,
  story_id   text        not null,
  read_at    timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, story_id)
);

create table if not exists public.watched_videos (
  user_id    uuid        not null references auth.users (id) on delete cascade,
  video_id   text        not null,
  watched_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, video_id)
);

create table if not exists public.streaks (
  user_id          uuid        primary key references auth.users (id) on delete cascade,
  current          int         not null default 0,
  longest          int         not null default 0,
  last_active_date date,
  updated_at       timestamptz not null default now()
);

create table if not exists public.settings (
  user_id     uuid        primary key references auth.users (id) on delete cascade,
  hsk_level   int         not null default 1 check (hsk_level between 1 and 6),
  pinyin_on   boolean     not null default true,
  active_view text        not null default 'dashboard',
  updated_at  timestamptz not null default now()
);

-- Delta-pull helper indexes (cheap, PK already covers user_id prefix).
create index if not exists saved_words_user_updated_idx
  on public.saved_words (user_id, updated_at);
create index if not exists custom_words_user_updated_idx
  on public.custom_words (user_id, updated_at);
create index if not exists read_stories_user_updated_idx
  on public.read_stories (user_id, updated_at);
create index if not exists watched_videos_user_updated_idx
  on public.watched_videos (user_id, updated_at);

-- ---------------------------------------------------------------------------
-- 2. updated_at auto-touch trigger
-- ---------------------------------------------------------------------------

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

do $$
declare
  t text;
begin
  foreach t in array array['saved_words', 'custom_words', 'read_stories',
                           'watched_videos', 'streaks', 'settings']
  loop
    execute format('drop trigger if exists %I on public.%I', t || '_touch_updated_at', t);
    execute format(
      'create trigger %I before update on public.%I '
      'for each row execute function public.touch_updated_at()',
      t || '_touch_updated_at', t);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. Row-Level Security: owner-only for select / insert / update / delete
-- ---------------------------------------------------------------------------

do $$
declare
  t text;
begin
  foreach t in array array['saved_words', 'custom_words', 'read_stories',
                           'watched_videos', 'streaks', 'settings']
  loop
    execute format('alter table public.%I enable row level security', t);

    execute format('drop policy if exists %I on public.%I', t || '_select_own', t);
    execute format(
      'create policy %I on public.%I for select to authenticated '
      'using (user_id = (select auth.uid()))',
      t || '_select_own', t);

    execute format('drop policy if exists %I on public.%I', t || '_insert_own', t);
    execute format(
      'create policy %I on public.%I for insert to authenticated '
      'with check (user_id = (select auth.uid()))',
      t || '_insert_own', t);

    execute format('drop policy if exists %I on public.%I', t || '_update_own', t);
    execute format(
      'create policy %I on public.%I for update to authenticated '
      'using (user_id = (select auth.uid())) '
      'with check (user_id = (select auth.uid()))',
      t || '_update_own', t);

    -- needed to un-save words / un-watch videos
    execute format('drop policy if exists %I on public.%I', t || '_delete_own', t);
    execute format(
      'create policy %I on public.%I for delete to authenticated '
      'using (user_id = (select auth.uid()))',
      t || '_delete_own', t);

    -- Explicit grants: RLS is the gate, anon gets no table access at all.
    execute format('revoke all on table public.%I from anon', t);
    execute format(
      'grant select, insert, update, delete on table public.%I to authenticated', t);
    execute format('grant all on table public.%I to service_role', t);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. touch_streak() — server-side truth for the daily streak
--    Pragmatic simplification (per spec): "today" is the UTC date.
--    - last_active_date = today          -> no-op
--    - last_active_date = today - 1      -> current + 1
--    - anything older / null             -> reset to 1
--    longest is always max(longest, current).
-- ---------------------------------------------------------------------------

create or replace function public.touch_streak()
returns table (
  current          int,
  longest          int,
  last_active_date date
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  uid    uuid := auth.uid();
  today  date := (now() at time zone 'utc')::date;
begin
  if uid is null then
    raise exception 'touch_streak: not authenticated'
      using errcode = '28000';
  end if;

  -- Insert first streak, or advance / reset an existing one.
  -- The WHERE clause makes an already-recorded day a true no-op.
  insert into public.streaks as s (user_id, current, longest, last_active_date)
  values (uid, 1, 1, today)
  on conflict (user_id) do update
    set current = case
          when s.last_active_date = today              then s.current
          when s.last_active_date = today - 1          then s.current + 1
          else 1
        end,
        longest = greatest(
          s.longest,
          case
            when s.last_active_date = today              then s.current
            when s.last_active_date = today - 1          then s.current + 1
            else 1
          end
        ),
        last_active_date = today
  where s.last_active_date is distinct from today;

  return query
    select st.current, st.longest, st.last_active_date
    from public.streaks st
    where st.user_id = uid;
end;
$$;

revoke all on function public.touch_streak() from public;
revoke all on function public.touch_streak() from anon;
grant execute on function public.touch_streak() to authenticated;

-- ---------------------------------------------------------------------------
-- 5. get_user_state(since) — delta pull for the client sync protocol.
--    Returns one jsonb document: arrays per entity + singleton objects.
--    RLS still applies (security invoker) and user_id is filtered explicitly.
-- ---------------------------------------------------------------------------

create or replace function public.get_user_state(since timestamptz default null)
returns jsonb
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  with me as (
    select auth.uid() as uid
  )
  select jsonb_build_object(
    'user_id',       (select uid from me),
    'server_time',   now(),
    'since',         since,
    'saved_words',   coalesce((
      select jsonb_agg(to_jsonb(w) order by w.updated_at)
      from public.saved_words w, me
      where w.user_id = me.uid
        and (since is null or w.updated_at > since)
    ), '[]'::jsonb),
    'custom_words',  coalesce((
      select jsonb_agg(to_jsonb(w) order by w.updated_at)
      from public.custom_words w, me
      where w.user_id = me.uid
        and (since is null or w.updated_at > since)
    ), '[]'::jsonb),
    'read_stories',  coalesce((
      select jsonb_agg(to_jsonb(r) order by r.read_at)
      from public.read_stories r, me
      where r.user_id = me.uid
        and (since is null or r.updated_at > since)
    ), '[]'::jsonb),
    'watched_videos', coalesce((
      select jsonb_agg(to_jsonb(v) order by v.watched_at)
      from public.watched_videos v, me
      where v.user_id = me.uid
        and (since is null or v.updated_at > since)
    ), '[]'::jsonb),
    'streaks', (
      select to_jsonb(s)
      from public.streaks s, me
      where s.user_id = me.uid
        and (since is null or s.updated_at > since)
    ),
    'settings', (
      select to_jsonb(st)
      from public.settings st, me
      where st.user_id = me.uid
        and (since is null or st.updated_at > since)
    )
  );
$$;

revoke all on function public.get_user_state(timestamptz) from public;
revoke all on function public.get_user_state(timestamptz) from anon;
grant execute on function public.get_user_state(timestamptz) to authenticated;

commit;