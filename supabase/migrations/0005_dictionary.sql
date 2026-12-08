-- KIROSHI — Phase 2: shared dictionary + HSK overlay.
--
-- Sources (see DATA_LICENSES.md):
--   * CC-CEDICT — CC BY-SA 4.0 — https://www.mdbg.net/chinese/dictionary?page=cc-cedict
--   * HSK 2.0 six-level vocabulary — MIT — https://github.com/clem109/hsk-vocabulary
--
-- Design notes
--   * The dictionary is read-only reference data for every client. Writes happen
--     only through the service role (scripts/import-dictionary.mjs); anon and
--     authenticated get SELECT + the two RPCs and nothing else.
--   * id is deterministic (derived from traditional + simplified + numbered
--     pinyin, plus an occurrence index for exact homograph duplicates) so
--     re-running the importer updates rows in place instead of duplicating them.
--   * legacy_id preserves the 24 word ids (w1..w24) baked into the Phase 1 HTML
--     deck, so saved_words.word_id rows and localStorage decks keep resolving.
--   * pinyin            — tone-marked, syllables space-separated  ("zhuō zi")
--     pinyin_spaced     — toneless ASCII, syllables space-separated ("zhuo zi")
--     pinyin_normalized — toneless ASCII, spaces removed         ("zhuozi")
--     The client's normalizePinyin() produces the unspaced form, so search
--     compares against pinyin_normalized.
--
-- Idempotent: safe to re-run. Apply after 0001-0004.

begin;

-- ---------------------------------------------------------------------------
-- 1. Extension + table
-- ---------------------------------------------------------------------------

create extension if not exists pg_trgm;

create table if not exists public.dictionary_entries (
  id                text        primary key,
  legacy_id         text        unique,
  simplified        text        not null,
  traditional       text        not null,
  pinyin            text        not null,
  pinyin_normalized text        not null,
  pinyin_spaced     text        not null,
  meanings          text[]      not null default '{}',
  meaning_search    text        not null default '',
  hsk               int         check (hsk between 1 and 6),
  source_release    text        not null,
  updated_at        timestamptz not null default now()
);

comment on table public.dictionary_entries is
  'Read-only CC-CEDICT entries with HSK 2.0 level overlay. Written only by scripts/import-dictionary.mjs (service role).';
comment on column public.dictionary_entries.id is
  'Deterministic id: "c" + sha1(traditional \x1f simplified \x1f canonical numbered pinyin [\x1f occurrence]) first 16 hex. Occurrence preserves duplicate senses.';
comment on column public.dictionary_entries.legacy_id is
  'Phase 1 deck id (w1..w24) for the 24 seed words; NULL for all other entries.';
comment on column public.dictionary_entries.pinyin is
  'Tone-marked pinyin, syllables separated by spaces (e.g. "zhuō zi").';
comment on column public.dictionary_entries.pinyin_spaced is
  'Toneless ASCII pinyin, syllables separated by spaces (e.g. "zhuo zi").';
comment on column public.dictionary_entries.pinyin_normalized is
  'Toneless ASCII pinyin with spaces removed (e.g. "zhuozi"); matches client normalizePinyin().';
comment on column public.dictionary_entries.meaning_search is
  'Lowercased glosses wrapped in "|" delimiters ("|table|desk|"); trigram-indexed. Delimiters let search rank a whole-gloss hit above a substring hit.';
comment on column public.dictionary_entries.source_release is
  'Provenance string for the import that produced the row (CC-CEDICT date + HSK revision).';

-- Search / ordering support.
--   * text_pattern_ops btrees serve the prefix arms (headword + toneless pinyin)
--     as bounded index ranges.
--   * GIN trigram indexes serve the substring arms (pinyin contains, gloss).
--   * the hsk composite btree supplies browse order, so an empty query can stop
--     after `limit` tuples instead of sorting the whole table.
create index if not exists dictionary_entries_pinyin_norm_idx
  on public.dictionary_entries (pinyin_normalized text_pattern_ops);
create index if not exists dictionary_entries_pinyin_norm_trgm_idx
  on public.dictionary_entries using gin (pinyin_normalized gin_trgm_ops);
create index if not exists dictionary_entries_simplified_pattern_idx
  on public.dictionary_entries (simplified text_pattern_ops);
create index if not exists dictionary_entries_traditional_pattern_idx
  on public.dictionary_entries (traditional text_pattern_ops);
create index if not exists dictionary_entries_hsk_idx
  on public.dictionary_entries (hsk) where hsk is not null;
create index if not exists dictionary_entries_browse_idx
  on public.dictionary_entries (hsk nulls first, char_length(simplified), simplified, id);
create index if not exists dictionary_entries_simplified_trgm_idx
  on public.dictionary_entries using gin (simplified gin_trgm_ops);
create index if not exists dictionary_entries_traditional_trgm_idx
  on public.dictionary_entries using gin (traditional gin_trgm_ops);
create index if not exists dictionary_entries_meaning_trgm_idx
  on public.dictionary_entries using gin (meaning_search gin_trgm_ops);

-- ---------------------------------------------------------------------------
-- 2. RLS: world-readable, service-role-writable
-- ---------------------------------------------------------------------------

alter table public.dictionary_entries enable row level security;

drop policy if exists dictionary_entries_select_all on public.dictionary_entries;
create policy dictionary_entries_select_all
  on public.dictionary_entries for select
  to anon, authenticated
  using (true);

-- Reference data is never client-writable. RLS already blocks writes (no
-- INSERT/UPDATE/DELETE policy), and the grants below remove the privileges
-- outright so a future policy mistake cannot open a write path.
revoke all on table public.dictionary_entries from anon, authenticated;
grant select on table public.dictionary_entries to anon, authenticated;
grant all on table public.dictionary_entries to service_role;

-- ---------------------------------------------------------------------------
-- 3. search_dictionary(q, p_hsk, p_limit)
--    One ranked query for headword / pinyin / English search.
--    Empty q returns the first entries of the requested HSK band (browse mode).
--
--    Matching rules
--      * headwords are matched case-sensitively, so typed "T恤" and "卡拉OK"
--        resolve exactly; lowercase pinyin is handled by the separate pinyin arms.
--      * pinyin and gloss columns are stored lowercase, so those arms compare
--        against the lowercased / tone-folded query.
--      * every user-supplied "%", "_" and "\" is escaped into the LIKE patterns
--        built in `pat`, so input is always literal.
--      * gloss matching needs ≥ 3 characters: shorter English strings match too
--        much of the reference table to be worth scanning.
--
--    Each arm is a separate union branch with its own gate, so the planner can
--    skip an inapplicable branch at run time instead of scanning the table.
--    Prefixes use text_pattern_ops range comparisons rather than parameterised
--    LIKE patterns: a reused (generic) plan turns a parameterised LIKE prefix
--    into a full index scan, while a btree range with parameter bounds stays
--    bounded.
-- ---------------------------------------------------------------------------

create or replace function public.search_dictionary(
  q       text,
  p_hsk   int  default null,
  p_limit int  default 30
)
returns table (
  id                text,
  legacy_id         text,
  simplified        text,
  traditional       text,
  pinyin            text,
  pinyin_normalized text,
  pinyin_spaced     text,
  meanings          text[],
  hsk               int
)
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  with k as (
    select
      btrim(coalesce(q, ''))        as raw_q,
      lower(btrim(coalesce(q, ''))) as lower_q,
      least(greatest(coalesce(p_limit, 30), 1), 100) as lim,
      case when p_hsk between 1 and 6 then p_hsk else null end as hsk_filter,
      regexp_replace(
        translate(lower(coalesce(q, '')),
          'āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜü',
          'aaaaeeeeiiiioooouuuuvvvvv'),
        '\s+', '', 'g')             as norm_q
  ),
  pat as (
    select k.*,
      replace(replace(replace(k.norm_q, '\', '\\'), '%', '\%'), '_', '\_') as norm_lit,
      replace(replace(replace(lower(k.raw_q), '\', '\\'), '%', '\%'), '_', '\_') as gloss_lit
    from k
  ),
  bounds as (
    select p.*,
      -- Compare raw text to raw range bounds. LIKE escaping belongs only in
      -- substring patterns; a literal % must not become an unbounded prefix.
      p.raw_q  || chr(1114111) as head_hi,
      p.norm_q || chr(1114111) as norm_hi,
      '%' || p.norm_lit || '%' as norm_any_pat
    from pat p
  ),
  browse as (
    select e.id, e.hsk, e.simplified, 9 as rank
    from bounds p
    cross join lateral (
      select d.id, d.hsk, d.simplified
      from public.dictionary_entries d
      where p.hsk_filter is null or d.hsk = p.hsk_filter
      order by d.hsk nulls first, char_length(d.simplified), d.simplified, d.id
      limit p.lim
    ) e
    where p.raw_q = ''
  ),
  head_simplified as (
    select e.id, e.hsk, e.simplified,
           case when e.simplified = p.raw_q then 0 else 2 end as rank
    from public.dictionary_entries e, bounds p
    where p.raw_q <> '' and (p.hsk_filter is null or e.hsk = p.hsk_filter)
      and e.simplified ~>=~ p.raw_q and e.simplified ~<=~ p.head_hi
  ),
  head_traditional as (
    select e.id, e.hsk, e.simplified,
           case when e.traditional = p.raw_q then 0 else 2 end as rank
    from public.dictionary_entries e, bounds p
    where p.raw_q <> '' and (p.hsk_filter is null or e.hsk = p.hsk_filter)
      and e.traditional ~>=~ p.raw_q and e.traditional ~<=~ p.head_hi
  ),
  pinyin_hit as (
    select e.id, e.hsk, e.simplified,
           case when e.pinyin_normalized = p.norm_q then 1 else 3 end as rank
    from public.dictionary_entries e, bounds p
    where p.norm_q <> '' and (p.hsk_filter is null or e.hsk = p.hsk_filter)
      and e.pinyin_normalized ~>=~ p.norm_q
      and e.pinyin_normalized ~<=~ p.norm_hi
  ),
  pinyin_any as (
    select e.id, e.hsk, e.simplified, 4 as rank
    from public.dictionary_entries e, bounds p
    where length(p.norm_q) >= 3 and (p.hsk_filter is null or e.hsk = p.hsk_filter)
      and e.pinyin_normalized like p.norm_any_pat escape '\'
  ),
  gloss as (
    select e.id, e.hsk, e.simplified,
           case
             when e.meaning_search like '%|' || p.gloss_lit || '|%' escape '\' then 5
             when e.meaning_search like '%|' || p.gloss_lit || '%' escape '\'
               or e.meaning_search like '% ' || p.gloss_lit || '|%' escape '\' then 6
             else 7
           end as rank
    from public.dictionary_entries e, bounds p
    where length(p.lower_q) >= 3 and (p.hsk_filter is null or e.hsk = p.hsk_filter)
      and e.meaning_search like '%' || p.gloss_lit || '%' escape '\'
  ),
  merged as (
    select * from browse
    union all select * from head_simplified
    union all select * from head_traditional
    union all select * from pinyin_hit
    union all select * from pinyin_any
    union all select * from gloss
  ),
  ranked as (
    select distinct on (id) id, hsk, simplified, rank
    from merged
    order by id, rank
  )
  select e.id, e.legacy_id, e.simplified, e.traditional, e.pinyin,
         e.pinyin_normalized, e.pinyin_spaced, e.meanings, e.hsk
  from (
    select r.id, r.rank
    from ranked r
    order by r.rank, r.hsk nulls last, char_length(r.simplified), r.simplified, r.id
    limit (select lim from bounds)
  ) top
  join public.dictionary_entries e using (id)
  order by top.rank, e.hsk nulls last, char_length(e.simplified), e.simplified, e.id;
$$;
comment on function public.search_dictionary(text, int, int) is
  'Ranked dictionary search over headword, toneless pinyin and English glosses. p_limit capped to 1..100.';

revoke all on function public.search_dictionary(text, int, int) from public;
grant execute on function public.search_dictionary(text, int, int)
  to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 4. get_dictionary_words(ids)
--    Resolve a deck: accepts deterministic ids and/or legacy w1..w24 ids,
--    preserves input order, caps at 100 ids.
-- ---------------------------------------------------------------------------

create or replace function public.get_dictionary_words(ids text[])
returns table (
  id                text,
  legacy_id         text,
  simplified        text,
  traditional       text,
  pinyin            text,
  pinyin_normalized text,
  pinyin_spaced     text,
  meanings          text[],
  hsk               int
)
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  with input as (
    select distinct on (v) v, ord
    from unnest(coalesce(ids, '{}'::text[])) with ordinality as t(v, ord)
    where v is not null and v <> ''
    order by v, ord
  ),
  limited as (
    select v, min(ord) as ord
    from input
    group by v
    order by min(ord)
    limit 100
  ),
  resolved as (
    select l.ord, e.id, e.legacy_id, e.simplified, e.traditional, e.pinyin,
           e.pinyin_normalized, e.pinyin_spaced, e.meanings, e.hsk
    from limited l
    join public.dictionary_entries e on e.id = l.v or e.legacy_id = l.v
  )
  -- A legacy id and its deterministic id resolve to one deck entry, not two.
  select id, legacy_id, simplified, traditional, pinyin,
         pinyin_normalized, pinyin_spaced, meanings, hsk
  from (
    select distinct on (id) id, legacy_id, simplified, traditional, pinyin,
           pinyin_normalized, pinyin_spaced, meanings, hsk, ord
    from resolved
    order by id, ord
  ) unique_words
  order by ord;
$$;

comment on function public.get_dictionary_words(text[]) is
  'Resolve dictionary rows by deterministic id or legacy w1..w24 id, input order preserved, max 100 ids.';

revoke all on function public.get_dictionary_words(text[]) from public;
grant execute on function public.get_dictionary_words(text[])
  to anon, authenticated, service_role;

commit;