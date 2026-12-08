-- KIROSHI — dictionary search correctness and bounded index lookups.
-- Forward-only companion to 0005. No dictionary rows are changed.
--
-- Fixes:
--   * Preserve case in Hanzi/mixed-script headwords (T恤, 卡拉OK).
--   * Treat %, _ and backslash as literal learner input, never LIKE wildcards.
--   * Use text_pattern_ops range bounds for generic as well as custom plans.
--   * Use a covering browse index instead of sorting the full dictionary.
--   * Resolve legacy and deterministic aliases to one row, in first-input order.

begin;

create index if not exists dictionary_entries_pinyin_norm_idx
  on public.dictionary_entries (pinyin_normalized text_pattern_ops);
create index if not exists dictionary_entries_pinyin_norm_trgm_idx
  on public.dictionary_entries using gin (pinyin_normalized gin_trgm_ops);
create index if not exists dictionary_entries_simplified_pattern_idx
  on public.dictionary_entries (simplified text_pattern_ops);
create index if not exists dictionary_entries_traditional_pattern_idx
  on public.dictionary_entries (traditional text_pattern_ops);
create index if not exists dictionary_entries_browse_idx
  on public.dictionary_entries
  (hsk nulls first, char_length(simplified), simplified, id);
analyze public.dictionary_entries;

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
  'Ranked literal headword, toneless pinyin and English gloss search. Case-preserving headwords; escaped wildcards; HSK 1..6 filter; p_limit capped to 1..100.';

revoke all on function public.search_dictionary(text, int, int) from public;
grant execute on function public.search_dictionary(text, int, int)
  to anon, authenticated, service_role;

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
  'Resolve up to 100 distinct deterministic/legacy ids; aliases deduplicate by row and first input occurrence determines order.';

revoke all on function public.get_dictionary_words(text[]) from public;
grant execute on function public.get_dictionary_words(text[])
  to anon, authenticated, service_role;

commit;
