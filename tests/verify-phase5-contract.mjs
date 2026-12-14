// KIROSHI — Phase 5 saved-AI-work contract verification (static).
//
// Asserts the 0018 migration's invariants by reading it as text: table shape,
// strict content validators, owner-only RLS with anon denied, LWW reuse of
// 0003's trigger, tombstone column, and get_user_state's delta array. Also
// cross-checks the SQL bounds against the AI contract constants so a future
// contract widening cannot silently make generated items unstorable.
//
// No network, no database, no dependencies. The SQL validator bodies cannot be
// executed here (no Postgres in CI); ../supabase/migrations/0018 must be run by
// the operator and its behaviour verified live.
//
//   node tests/verify-phase5-contract.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  MAX_ESSAY_ANSWER_CHARS,
  MAX_ESSAY_EXCERPT_CHARS,
  MAX_ESSAY_FEEDBACK_CHARS,
  MAX_ESSAY_MISTAKE_CHARS,
  MAX_ESSAY_SOURCE_CHARS,
  MAX_SAVED_WORDS,
  MAX_WORD_ID_CHARS,
} from '../supabase/functions/ai-generate/contract.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..');
const SQL = readFileSync(
  join(ROOT, 'supabase', 'migrations', '0018_saved_ai_work.sql'),
  'utf8',
);
// 0001 is the original get_user_state; 0018 replaces it wholesale.
const SQL_0001 = readFileSync(join(ROOT, 'supabase', 'migrations', '0001_init.sql'), 'utf8');

const results = [];

function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`FAIL ${name}\n     ${error.message}`);
  }
}

function slice(from, to) {
  const start = SQL.indexOf(from);
  assert.notEqual(start, -1, `missing SQL anchor: ${from}`);
  if (to === undefined) return SQL.slice(start);
  const end = SQL.indexOf(to, start + from.length);
  assert.notEqual(end, -1, `missing SQL terminator: ${to}`);
  return SQL.slice(start, end);
}

// Function body text for a `create or replace function public.<name>(`.
function fnBody(name) {
  return slice(`function public.${name}(`, '$$;');
}

// All integers passed to public.saved_ai_work_str_ok(<field>, MIN, MAX) for a
// given field name, as [min, max] pairs.
function bounds(field) {
  const re = new RegExp(`->\\s*'${field}'\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)`, 'g');
  return [...SQL.matchAll(re)].map((m) => [Number(m[1]), Number(m[2])]);
}

function arrayBounds(field) {
  const re = new RegExp(
    `->\\s*'${field}'\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)`,
    'g',
  );
  return [...SQL.matchAll(re)].map((m) => [Number(m[1]), Number(m[2]), Number(m[3])]);
}

// ---------------------------------------------------------------------------
// 1. Table shape
// ---------------------------------------------------------------------------

const TABLE = slice('create table if not exists public.saved_ai_work (', ');');

test('saved_ai_work has one table with the expected columns', () => {
  assert.match(TABLE, /user_id\s+uuid\s+not null references auth\.users \(id\) on delete cascade/);
  assert.match(TABLE, /id\s+text\s+not null default gen_random_uuid\(\)::text/);
  assert.match(TABLE, /kind\s+text\s+not null check \(kind in \('passage', 'essay'\)\)/);
  assert.match(TABLE, /content\s+jsonb\s+not null/);
  assert.match(TABLE, /updated_at timestamptz not null default now\(\)/);
  assert.match(TABLE, /deleted_at timestamptz default null/);
  assert.match(TABLE, /primary key \(user_id, id\)/);
});

test('kind is limited to passage and essay only', () => {
  assert.equal((TABLE.match(/kind in \('passage', 'essay'\)/g) ?? []).length, 1);
  assert.doesNotMatch(TABLE, /'graded'|'sentence'/);
});

test('id is bounded text and the table is idempotent', () => {
  assert.match(TABLE, /saved_ai_work_id_bounded[\s\S]*char_length\(btrim\(id\)\) between 1 and 100/);
  assert.match(SQL, /create table if not exists public\.saved_ai_work/);
  assert.match(SQL, /create index if not exists saved_ai_work_user_updated_idx\s+on public\.saved_ai_work \(user_id, updated_at\)/);
});

test('content CHECK delegates to the SQL validator, not to a client', () => {
  assert.match(TABLE, /saved_ai_work_content_valid\s+check \(public\.saved_ai_work_content_valid\(kind, content\)\)/);
  // No client-side / free-form escape hatch.
  assert.doesNotMatch(SQL, /jsonb_typeof\(content\) = 'object'\s*\)/);
});

// ---------------------------------------------------------------------------
// 2. Content validators
// ---------------------------------------------------------------------------

test('validators are immutable, search-path pinned and non-raising', () => {
  for (const name of [
    'saved_ai_work_str_ok',
    'saved_ai_work_str_array_ok',
    'saved_ai_work_grade_ok',
    'saved_ai_work_content_valid',
  ]) {
    const body = fnBody(name);
    assert.match(body, /immutable/i, name);
    assert.match(body, /set search_path = public, pg_temp/, name);
    assert.match(body, /language sql/, name);
    // Every helper is type-guarded before touching/casting the value.
    assert.match(body, /jsonb_typeof/, name);
  }
});

test('string helper rejects non-strings and bounds trimmed length', () => {
  const body = fnBody('saved_ai_work_str_ok');
  assert.match(body, /jsonb_typeof\(p_value\) is distinct from 'string' then false/);
  assert.match(body, /char_length\(btrim\(p_value #>> '\{\}'\)\) between/);
});

test('array helper bounds element count and each element length', () => {
  const body = fnBody('saved_ai_work_str_array_ok');
  assert.match(body, /jsonb_typeof\(p_value\) is distinct from 'array' then false/);
  assert.match(body, /jsonb_array_length\(p_value\) not between p_min_len and p_max_len then false/);
  assert.match(body, /jsonb_array_elements\(p_value\)/);
  assert.match(body, /public\.saved_ai_work_str_ok\(e, 1, p_max_chars\)/);
});

test('passage content requires exactly the six reading fields', () => {
  const body = fnBody('saved_ai_work_content_valid');
  assert.match(
    body,
    /p_kind = 'passage' then[\s\S]*?count\(\*\) from jsonb_object_keys\(p_content\)\) = 6/,
  );
  for (const field of ['title', 'hanzi', 'pinyin_lines', 'en', 'size', 'used_word_ids']) {
    assert.match(body, new RegExp(`p_content \\?& array\\[[^\\]]*'${field}'`), field);
  }
  assert.match(body, /p_content ->> 'size' in \('small', 'average', 'big'\)/);
});

test('essay content requires exactly the seven essay fields', () => {
  const body = fnBody('saved_ai_work_content_valid');
  assert.match(
    body,
    /p_kind = 'essay' then[\s\S]*?count\(\*\) from jsonb_object_keys\(p_content\)\) = 7/,
  );
  for (const field of ['source', 'reference', 'direction', 'size', 'words', 'answer', 'grade']) {
    assert.match(body, new RegExp(`p_content \\?& array\\[[^\\]]*'${field}'`), field);
  }
  assert.match(body, /p_content ->> 'direction' in \('en-zh', 'zh-en'\)/);
});

test('unknown kind rejects (no default-true branch)', () => {
  const body = fnBody('saved_ai_work_content_valid');
  assert.match(body, /else false/);
  assert.match(body, /select coalesce\(/);
});

test('essay grade shape is validated when present and null when absent', () => {
  const body = fnBody('saved_ai_work_grade_ok');
  assert.match(body, /p_grade is null or jsonb_typeof\(p_grade\) = 'null' then true/);
  assert.match(body, /jsonb_typeof\(p_grade\) is distinct from 'object' then false/);
  assert.match(body, /array\['score', 'mistakes', 'feedback'\]/);
  assert.match(body, /array\['excerpt', 'correction', 'explanation'\]/);
  assert.match(body, /trunc\(\(p_grade ->> 'score'\)::numeric\)/, 'score is an integer');
  assert.match(body, /> 100 then false/);
});

// ---------------------------------------------------------------------------
// 3. SQL bounds are at least as wide as the AI contract
// ---------------------------------------------------------------------------

test('SQL string bounds cover every AI-contract payload', () => {
  const cases = [
    ['title', 300],
    ['hanzi', 500], // big passage: 500 Han + punctuation
    ['en', 200],
    ['source', MAX_ESSAY_SOURCE_CHARS],
    ['reference', MAX_ESSAY_SOURCE_CHARS],
    ['answer', MAX_ESSAY_ANSWER_CHARS],
    ['excerpt', MAX_ESSAY_EXCERPT_CHARS],
    ['correction', MAX_ESSAY_EXCERPT_CHARS],
    ['explanation', MAX_ESSAY_MISTAKE_CHARS],
    ['feedback', MAX_ESSAY_FEEDBACK_CHARS],
  ];
  for (const [field, needed] of cases) {
    const found = bounds(field);
    assert.ok(found.length > 0, `no bound for ${field}`);
    for (const [, max] of found) {
      assert.ok(max >= needed, `${field} max ${max} < contract ${needed}`);
    }
  }
});

test('array bounds cover the contract caps', () => {
  const pinyin = arrayBounds('pinyin_lines');
  assert.ok(pinyin.length === 1, 'pinyin_lines bounded once');
  assert.ok(pinyin[0][1] >= 12, 'big passage has 12 pinyin lines');
  assert.ok(pinyin[0][2] >= 800);

  const used = arrayBounds('used_word_ids');
  assert.ok(used.length === 1);
  assert.deepEqual([used[0][0], used[0][1]], [0, MAX_SAVED_WORDS]);
  assert.ok(used[0][2] >= MAX_WORD_ID_CHARS);

  const words = arrayBounds('words');
  assert.ok(words.length === 1);
  assert.equal(words[0][1], MAX_SAVED_WORDS);
  // The contract requires at least ESSAY_WORDS_MIN (2) words.
  assert.equal(words[0][0], 2);
});

test('grade mistake cap matches the contract', () => {
  assert.match(fnBody('saved_ai_work_grade_ok'), /jsonb_array_length\(p_grade -> 'mistakes'\) > 20/);
});

// ---------------------------------------------------------------------------
// 4. LWW + tombstones, consistent with 0003 / 0004
// ---------------------------------------------------------------------------

test('updated_at reuses 0003 touch_updated_at (no second LWW implementation)', () => {
  assert.doesNotMatch(SQL, /create or replace function public\.touch_updated_at/);
  assert.match(
    SQL,
    /drop trigger if exists saved_ai_work_touch_updated_at on public\.saved_ai_work;\s*create trigger saved_ai_work_touch_updated_at\s+before update on public\.saved_ai_work\s+for each row execute function public\.touch_updated_at\(\);/,
  );
});

test('deleted_at is a nullable tombstone, not a boolean', () => {
  assert.match(TABLE, /deleted_at timestamptz default null/);
  assert.doesNotMatch(TABLE, /deleted\s+boolean/);
  assert.match(SQL, /NULL = live row\. Non-null = tombstone/);
});

// ---------------------------------------------------------------------------
// 5. RLS / grants
// ---------------------------------------------------------------------------

const POLICY = (name) => slice(`create policy ${name}`, ';');

test('RLS is enabled on saved_ai_work', () => {
  assert.match(SQL, /alter table public\.saved_ai_work enable row level security/);
});

test('four owner-only policies target authenticated and compare user_id to auth.uid()', () => {
  for (const [suffix, cmd] of [
    ['select_own', 'for select'],
    ['insert_own', 'for insert'],
    ['update_own', 'for update'],
    ['delete_own', 'for delete'],
  ]) {
    const policy = POLICY(`saved_ai_work_${suffix}`);
    assert.match(policy, new RegExp(`${cmd} to authenticated`), suffix);
    assert.match(policy, /\(select auth\.uid\(\)\)/, suffix);
    assert.doesNotMatch(policy, /to anon|to public/, suffix);
  }
  // update needs both sides of the check
  const update = POLICY('saved_ai_work_update_own');
  assert.match(update, /using \(user_id = \(select auth\.uid\(\)\)\)/);
  assert.match(update, /with check \(user_id = \(select auth\.uid\(\)\)\)/);
});

test('anon is explicitly denied and authenticated gets CRUD', () => {
  assert.match(SQL, /revoke all on table public\.saved_ai_work from anon;/);
  assert.match(
    SQL,
    /grant select, insert, update, delete on table public\.saved_ai_work to authenticated;/,
  );
  assert.match(SQL, /grant all on table public\.saved_ai_work to service_role/);
});

test('validator functions are revoked from public and granted only to signed-in roles', () => {
  for (const signature of [
    'public\\.saved_ai_work_str_ok\\(jsonb, int, int\\)',
    'public\\.saved_ai_work_str_array_ok\\(jsonb, int, int, int\\)',
    'public\\.saved_ai_work_grade_ok\\(jsonb\\)',
    'public\\.saved_ai_work_content_valid\\(text, jsonb\\)',
  ]) {
    assert.match(SQL, new RegExp(`revoke all on function ${signature} from public;`), signature);
    assert.match(
      SQL,
      new RegExp(`grant execute on function ${signature}\\s+to authenticated, service_role;`),
      signature,
    );
  }
});

// ---------------------------------------------------------------------------
// 6. get_user_state delta support
// ---------------------------------------------------------------------------

const STATE = slice('create or replace function public.get_user_state(', '$$;');
const ARRAYS = [
  'saved_words',
  'custom_words',
  'read_stories',
  'watched_videos',
  'saved_ai_work',
  'streaks',
  'settings',
];

test('get_user_state returns every prior key plus saved_ai_work', () => {
  for (const key of ARRAYS) {
    assert.match(STATE, new RegExp(`'${key}'`), key);
  }
  for (const key of ['user_id', 'server_time', 'since']) {
    assert.match(STATE, new RegExp(`'${key}'`), key);
  }
});

test('saved_ai_work is aggregated as a jsonb array with the delta filter', () => {
  const block = slice(`'saved_ai_work',`, '), \'[]\'::jsonb)');
  assert.match(block, /select jsonb_agg\(to_jsonb\(a\) order by a\.updated_at\)/);
  assert.match(block, /from public\.saved_ai_work a, me/);
  assert.match(block, /where a\.user_id = me\.uid/);
  assert.match(block, /\(since is null or a\.updated_at > since\)/);
});

test('get_user_state remains stable, security invoker, authenticated-only', () => {
  const header = slice('create or replace function public.get_user_state(', 'as $$');
  assert.match(header, /stable/);
  assert.match(header, /security invoker/);
  assert.match(header, /set search_path = public, pg_temp/);
  assert.match(SQL, /revoke all on function public\.get_user_state\(timestamptz\) from anon;/);
  assert.match(SQL, /grant execute on function public\.get_user_state\(timestamptz\) to authenticated;/);
});

test('the replacement keeps 0001 semantics for the existing entities', () => {
  // Same aggregate/order/filter shape as the original definition.
  for (const table of ['saved_words', 'custom_words', 'read_stories', 'watched_videos']) {
    assert.match(
      STATE,
      new RegExp(`from public\\.${table} \\w+, me\\s+where \\w+\\.user_id = me\\.uid\\s+and \\(since is null or \\w+\\.updated_at > since\\)`),
      table,
    );
    assert.match(SQL_0001, new RegExp(`from public\\.${table} \\w+, me`), table);
  }
});

test('no other migration is edited by this phase', () => {
  assert.doesNotMatch(SQL, /alter table public\.(saved_words|read_stories|settings|videos)/);
  assert.doesNotMatch(SQL, /create or replace function public\.touch_streak/);
});

// ---------------------------------------------------------------------------

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;

console.log(`\n${passed}/${results.length} contract assertions passed`);

if (failed > 0) {
  console.error(`${failed} assertion(s) failed`);
  process.exit(1);
}