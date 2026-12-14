-- KIROSHI — Phase 5 persistence for generated readings and essays.
--
-- One user-owned table holds both kinds of saved AI work. `kind` selects which
-- strict content shape applies, so a single table, one RLS block, one LWW
-- trigger and one delta array cover both features:
--
--   passage content = {title, hanzi, pinyin_lines[], en, size, used_word_ids[]}
--   essay   content = {source, reference, direction, size, words[],
--                      answer, grade|null}
--
-- grade (only meaningful for essays) is the essay_grade output:
--   {score 0..100, mistakes[{excerpt, correction, explanation}], feedback}
-- or null while ungraded.
--
-- Ownership / sync semantics mirror 0001 + 0003 + 0004 exactly:
--   * owner-only RLS, anon has no table access at all
--   * client-supplied updated_at is preserved and guarded last-write-wins
--     (public.touch_updated_at() from 0003; rows are NOT NULL DEFAULT now())
--   * deleted_at is a tombstone (NULL = live). Tombstones stay in the table and
--     are returned by get_user_state(since) so every device converges.
--   * (user_id, id) primary key: id is a client-stable text id
--     (gen_random_uuid()::text by default, same convention as custom_words).
--
-- Content is validated in SQL (not only in the client) so a row can never be
-- free-form junk. The SQL bound for every field is >= the AI contract's bound
-- (supabase/functions/ai-generate/contract.mjs), so every generated item is
-- storable while hostile payloads are rejected.

begin;

-- ---------------------------------------------------------------------------
-- 1. Content validators (immutable, reused by the CHECK constraint)
-- ---------------------------------------------------------------------------

-- True when p_value is a JSON string whose trimmed length is in [p_min, p_max].
create or replace function public.saved_ai_work_str_ok(
  p_value jsonb,
  p_min   int,
  p_max   int
)
returns boolean
language sql
immutable
security invoker
set search_path = public, pg_temp
as $$
  select case
    when jsonb_typeof(p_value) is distinct from 'string' then false
    else char_length(btrim(p_value #>> '{}')) between greatest(p_min, 0) and p_max
  end;
$$;

-- True when p_value is a JSON array of p_min_len..p_max_len non-empty strings,
-- each at most p_max_chars. Wrong JSON types return false, never raise.
create or replace function public.saved_ai_work_str_array_ok(
  p_value   jsonb,
  p_min_len int,
  p_max_len int,
  p_max_chars int
)
returns boolean
language sql
immutable
security invoker
set search_path = public, pg_temp
as $$
  select case
    when jsonb_typeof(p_value) is distinct from 'array' then false
    when jsonb_array_length(p_value) not between p_min_len and p_max_len then false
    else not exists (
      select 1
      from jsonb_array_elements(p_value) as e
      where not public.saved_ai_work_str_ok(e, 1, p_max_chars)
    )
  end;
$$;

-- True when p_grade is null (ungraded) or a well-shaped essay grade.
create or replace function public.saved_ai_work_grade_ok(p_grade jsonb)
returns boolean
language sql
immutable
security invoker
set search_path = public, pg_temp
as $$
  select case
    when p_grade is null or jsonb_typeof(p_grade) = 'null' then true
    when jsonb_typeof(p_grade) is distinct from 'object' then false
    when (select count(*) from jsonb_object_keys(p_grade)) <> 3 then false
    when not (p_grade ?& array['score', 'mistakes', 'feedback']) then false
    when jsonb_typeof(p_grade -> 'score') is distinct from 'number' then false
    when (p_grade ->> 'score')::numeric < 0
      or (p_grade ->> 'score')::numeric > 100 then false
    when (p_grade ->> 'score')::numeric
      <> trunc((p_grade ->> 'score')::numeric) then false
    when jsonb_typeof(p_grade -> 'mistakes') is distinct from 'array' then false
    when jsonb_array_length(p_grade -> 'mistakes') > 20 then false
    when not public.saved_ai_work_str_ok(p_grade -> 'feedback', 1, 1000) then false
    -- Every element must be an object before the key/field checks touch it.
    when exists (
      select 1 from jsonb_array_elements(p_grade -> 'mistakes') as m
      where jsonb_typeof(m) is distinct from 'object'
    ) then false
    when exists (
      select 1 from jsonb_array_elements(p_grade -> 'mistakes') as m
      where not (m ?& array['excerpt', 'correction', 'explanation'])
        or not public.saved_ai_work_str_ok(m -> 'excerpt', 1, 200)
        or not public.saved_ai_work_str_ok(m -> 'correction', 1, 200)
        or not public.saved_ai_work_str_ok(m -> 'explanation', 1, 300)
    ) then false
    else true
  end;
$$;

-- True when p_content matches the strict shape for p_kind. Exact top-level key
-- set: unknown keys are rejected, so the column cannot become a free-form bag.
-- coalesce guards against a NULL result being accepted by a CHECK constraint.
create or replace function public.saved_ai_work_content_valid(
  p_kind    text,
  p_content jsonb
)
returns boolean
language sql
immutable
security invoker
set search_path = public, pg_temp
as $$
  select coalesce(
    case
      when jsonb_typeof(p_content) is distinct from 'object' then false

      when p_kind = 'passage' then
        (select count(*) from jsonb_object_keys(p_content)) = 6
        and p_content ?& array['title', 'hanzi', 'pinyin_lines', 'en',
                               'size', 'used_word_ids']
        and public.saved_ai_work_str_ok(p_content -> 'title', 1, 300)
        and public.saved_ai_work_str_ok(p_content -> 'hanzi', 1, 2000)
        and public.saved_ai_work_str_array_ok(
              p_content -> 'pinyin_lines', 1, 24, 800)
        and public.saved_ai_work_str_ok(p_content -> 'en', 1, 2000)
        and public.saved_ai_work_str_array_ok(
              p_content -> 'used_word_ids', 0, 20, 200)
        and p_content ->> 'size' in ('small', 'average', 'big')

      when p_kind = 'essay' then
        (select count(*) from jsonb_object_keys(p_content)) = 7
        and p_content ?& array['source', 'reference', 'direction', 'size',
                               'words', 'answer', 'grade']
        and public.saved_ai_work_str_ok(p_content -> 'source', 1, 1600)
        and public.saved_ai_work_str_ok(p_content -> 'reference', 1, 1600)
        and p_content ->> 'direction' in ('en-zh', 'zh-en')
        and p_content ->> 'size' in ('small', 'average', 'big')
        and public.saved_ai_work_str_array_ok(p_content -> 'words', 2, 20, 200)
        -- answer is empty until the learner writes one
        and public.saved_ai_work_str_ok(p_content -> 'answer', 0, 1600)
        and public.saved_ai_work_grade_ok(p_content -> 'grade')

      else false
    end,
    false
  );
$$;

comment on function public.saved_ai_work_content_valid(text, jsonb) is
  'Immutable validator for saved_ai_work.content: exact key set per kind, typed and bounded fields, bounded arrays, essay grade shape. Wrong JSON types return false, never raise.';

revoke all on function public.saved_ai_work_str_ok(jsonb, int, int) from public;
revoke all on function public.saved_ai_work_str_array_ok(jsonb, int, int, int) from public;
revoke all on function public.saved_ai_work_grade_ok(jsonb) from public;
revoke all on function public.saved_ai_work_content_valid(text, jsonb) from public;
grant execute on function public.saved_ai_work_str_ok(jsonb, int, int)
  to authenticated, service_role;
grant execute on function public.saved_ai_work_str_array_ok(jsonb, int, int, int)
  to authenticated, service_role;
grant execute on function public.saved_ai_work_grade_ok(jsonb)
  to authenticated, service_role;
grant execute on function public.saved_ai_work_content_valid(text, jsonb)
  to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. Table
-- ---------------------------------------------------------------------------

create table if not exists public.saved_ai_work (
  user_id    uuid        not null references auth.users (id) on delete cascade,
  id         text        not null default gen_random_uuid()::text,
  kind       text        not null check (kind in ('passage', 'essay')),
  content    jsonb       not null,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz default null,
  primary key (user_id, id),
  constraint saved_ai_work_id_bounded
    check (char_length(btrim(id)) between 1 and 100),
  constraint saved_ai_work_content_valid
    check (public.saved_ai_work_content_valid(kind, content))
);

comment on table public.saved_ai_work is
  'User-owned saved generated readings and essays. Owner-only RLS; anon has no access. deleted_at is a tombstone returned by get_user_state(since) for cross-device convergence.';
comment on column public.saved_ai_work.id is
  'Client-stable text id (default gen_random_uuid()::text), scoped to user_id.';
comment on column public.saved_ai_work.kind is
  'passage | essay. Selects the content shape validated by public.saved_ai_work_content_valid.';
comment on column public.saved_ai_work.content is
  'passage: {title, hanzi, pinyin_lines[], en, size, used_word_ids[]}. essay: {source, reference, direction, size, words[], answer, grade|null}. source/reference hold the ai-generate source_text/reference_translation; words[] holds word_id strings. Validated in SQL, exact key set.';
comment on column public.saved_ai_work.updated_at is
  'Client sync timestamp. Preserved verbatim by 0003 touch_updated_at(); a write that does not advance it is skipped.';
comment on column public.saved_ai_work.deleted_at is
  'NULL = live row. Non-null = tombstone (client delete time). Delta pulls return tombstones; clients apply them under updated_at LWW.';

-- Delta-pull index (same shape as the Phase 1 activity tables).
create index if not exists saved_ai_work_user_updated_idx
  on public.saved_ai_work (user_id, updated_at);

-- Reuse 0003's LWW-aware trigger: preserves the client timestamp and skips a
-- stale UPDATE (OLD >= NEW), so an offline device cannot resurrect/overwrite.
drop trigger if exists saved_ai_work_touch_updated_at on public.saved_ai_work;
create trigger saved_ai_work_touch_updated_at
  before update on public.saved_ai_work
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- 3. RLS: owner-only select / insert / update / delete
-- ---------------------------------------------------------------------------

alter table public.saved_ai_work enable row level security;

drop policy if exists saved_ai_work_select_own on public.saved_ai_work;
create policy saved_ai_work_select_own on public.saved_ai_work
  for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists saved_ai_work_insert_own on public.saved_ai_work;
create policy saved_ai_work_insert_own on public.saved_ai_work
  for insert to authenticated
  with check (user_id = (select auth.uid()));

drop policy if exists saved_ai_work_update_own on public.saved_ai_work;
create policy saved_ai_work_update_own on public.saved_ai_work
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists saved_ai_work_delete_own on public.saved_ai_work;
create policy saved_ai_work_delete_own on public.saved_ai_work
  for delete to authenticated
  using (user_id = (select auth.uid()));

-- Explicit grants: RLS is the gate, anon gets no table access at all.
revoke all on table public.saved_ai_work from anon;
grant select, insert, update, delete on table public.saved_ai_work to authenticated;
grant all on table public.saved_ai_work to service_role;

-- ---------------------------------------------------------------------------
-- 4. get_user_state(since) — full replacement adding the saved_ai_work array.
--
-- Every other key/expression is byte-identical to 0001; this definition becomes
-- the canonical copy, so any future change must edit this migration's version.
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
    'saved_ai_work', coalesce((
      select jsonb_agg(to_jsonb(a) order by a.updated_at)
      from public.saved_ai_work a, me
      where a.user_id = me.uid
        and (since is null or a.updated_at > since)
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