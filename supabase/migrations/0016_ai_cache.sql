-- KIROSHI — Phase 4 AI generation cache (PLAN.md §3).
--
-- One row per distinct (task, word_key, hsk_level). The cache is GLOBAL per
-- content: identical requests never re-bill, regardless of caller. RLS is
-- enabled with no policies, so only the service role (the ai-generate Edge
-- Function) can read or write it.
--
-- Cap semantics: cache rows are written only on a cache MISS (an actual
-- generation). The billing ledger for the caps is public.ai_generations, not
-- this table: ai_reserve_generation inserts a ledger row atomically before the
-- provider call and deletes it if generation fails, so failed calls are never
-- billed and concurrent requests cannot overshoot either cap. Cache hits read
-- this table only and are free.

create table if not exists public.ai_cache (
  task text not null check (task in ('sentence', 'cloze', 'passage')),
  -- Sentence/cloze: '<word_id>#<32-hex context digest>' (word_id <= 200).
  -- Passage: 'topic:<topic>' (topic <= 60). Max: 200 + 1 + 32 = 233.
  word_key text not null check (char_length(word_key) between 1 and 240),
  hsk_level int not null check (hsk_level between 1 and 6),
  content jsonb not null,
  created_at timestamptz not null default now(),
  primary key (task, word_key, hsk_level)
);

comment on table public.ai_cache is
  'Global AI content cache keyed by (task, word_key, hsk_level). Service-role only: RLS enabled with no policies. Cache hits are free; per-user daily and global monthly caps are counted over public.ai_generations, not this table.';
comment on column public.ai_cache.task is
  'sentence | cloze | passage. sentence/cloze content = {hanzi, pinyin, meaning, cloze, en}; passage content = {title, hanzi, pinyin_lines[], en}.';
comment on column public.ai_cache.word_key is
  'sentence/cloze: ''<word_id>#<32-hex SHA-256 of trimmed hanzi/pinyin/meaning>'', so corrected or differing source context maps to distinct content. passage: ''topic:<topic>''. Part of the cache primary key.';
comment on column public.ai_cache.hsk_level is
  'HSK 2.0 level 1..6. Bounds the sentence/cloze length band and the passage length band, and is part of the cache key.';
comment on column public.ai_cache.content is
  'Validated item JSON returned to the client verbatim. Never contains upstream text.';
comment on column public.ai_cache.created_at is
  'First generation timestamp (insert-only, never rewritten on conflict). Audit only; caps are counted over public.ai_generations.';

alter table public.ai_cache enable row level security;

-- No policies: RLS denies anon and authenticated. The service role bypasses RLS.
revoke all on public.ai_cache from anon, authenticated;
grant all on public.ai_cache to service_role;

-- ---------------------------------------------------------------------------
-- Generation ledger + atomic quota reservation
-- ---------------------------------------------------------------------------
--
-- Caps count GENERATIONS, not cache rows. A cache hit writes nothing here and
-- is free. A cache miss reserves one ledger row atomically before calling the
-- provider (so concurrent requests cannot overshoot the daily/monthly caps);
-- if generation fails the reservation is deleted, so failed provider calls are
-- never billed against the cap.

create table if not exists public.ai_generations (
  id bigint generated always as identity primary key,
  -- Verified auth user id, or 'anon'.
  user_key text not null check (char_length(user_key) between 1 and 100),
  created_at timestamptz not null default now()
);

create index if not exists ai_generations_user_created_idx
  on public.ai_generations (user_key, created_at desc);
create index if not exists ai_generations_created_idx
  on public.ai_generations (created_at desc);

comment on table public.ai_generations is
  'Per-generation ledger (service-role only). One row per billed generation, inserted atomically by ai_reserve_generation; deleted when the provider call fails so failed generations do not count. Cache hits never write here.';

-- Atomically reserve one generation for p_user_key.
--
-- Returns (status, reservation_id) where status is 'ok' | 'daily_cap' |
-- 'monthly_cap'. A single advisory lock serializes all reservations so
-- check-then-insert cannot race past either cap. Caps are per-user/day (UTC)
-- and global/month (UTC).
create or replace function public.ai_reserve_generation(
  p_user_key     text,
  p_daily_cap    int default 30,
  p_monthly_cap  int default 10000
)
returns table (status text, reservation_id bigint)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_today int;
  v_month int;
  v_id bigint;
begin
  if p_user_key is null or char_length(p_user_key) not between 1 and 100 then
    return query select 'bad_user'::text, null::bigint;
    return;
  end if;

  -- One lock for every reservation: caps are exact under concurrency.
  perform pg_advisory_xact_lock(918273645);

  select count(*) into v_today
    from public.ai_generations g
    where g.user_key = p_user_key
      and (g.created_at at time zone 'utc')::date =
          (now() at time zone 'utc')::date;
  if v_today >= greatest(coalesce(p_daily_cap, 0), 0) then
    return query select 'daily_cap'::text, null::bigint;
    return;
  end if;

  select count(*) into v_month
    from public.ai_generations g
    where date_trunc('month', (g.created_at at time zone 'utc')) =
          date_trunc('month', (now() at time zone 'utc'));
  if v_month >= greatest(coalesce(p_monthly_cap, 0), 0) then
    return query select 'monthly_cap'::text, null::bigint;
    return;
  end if;

  insert into public.ai_generations (user_key) values (p_user_key)
    returning ai_generations.id into v_id;
  return query select 'ok'::text, v_id;
end;
$$;

comment on function public.ai_reserve_generation(text, int, int) is
  'SECURITY DEFINER atomic quota reservation: advisory-locked daily/user and monthly/global counting over ai_generations. Returns ok + reservation_id, or a bounded cap status. Service-role only.';

revoke all on function public.ai_reserve_generation(text, int, int) from public, anon, authenticated;
grant execute on function public.ai_reserve_generation(text, int, int) to service_role;

alter table public.ai_generations enable row level security;
revoke all on public.ai_generations from anon, authenticated;
grant all on public.ai_generations to service_role;