-- KIROSHI — Phase 1 cross-device deletion semantics (server tombstones).
--
-- Problem: deletion used a physical DELETE. An offline device that still held
-- the row could re-upsert it on reconnect and resurrect a row another device
-- had deleted. DELETE leaves no trace for delta pulls, so the two devices
-- could never converge.
--
-- Fix: deletions become UPDATEs that set deleted_at = the client delete time
-- (same value as updated_at). The row stays in the table, so
-- get_user_state(since) delivers it like any other change and every device
-- applies the tombstone under the existing per-entity last-write-wins rules.
-- A stale re-upsert is rejected by 0003's updated_at guard (OLD >= NEW), so
-- it can no longer resurrect the row.
--
-- Scope: only the four user-owned activity tables. settings / streaks are
-- singletons and are never deleted. Streaks stay server-owned (0002).
--
-- No explicit-column changes are needed in get_user_state(): it aggregates
-- to_jsonb(row), which picks up the new column automatically. The existing
-- (user_id, updated_at) indexes still cover the delta filter.
--
-- Apply in the Supabase SQL Editor after 0001-0003. Idempotent: re-running
-- only re-adds the columns/comments.
begin;

alter table public.saved_words   add column if not exists deleted_at timestamptz default null;
alter table public.custom_words  add column if not exists deleted_at timestamptz default null;
alter table public.read_stories  add column if not exists deleted_at timestamptz default null;
alter table public.watched_videos add column if not exists deleted_at timestamptz default null;

-- NULL means live, NOT NULL means tombstoned. Kept as a nullable column (not a
-- boolean) so the tombstone carries the deletion time for LWW merge.
comment on column public.saved_words.deleted_at is
  'NULL = live row. Non-null = tombstone (client delete time). Delta pulls return tombstones; clients apply them under updated_at LWW.';
comment on column public.custom_words.deleted_at is
  'NULL = live row. Non-null = tombstone (client delete time). Delta pulls return tombstones; clients apply them under updated_at LWW.';
comment on column public.read_stories.deleted_at is
  'NULL = live row. Non-null = tombstone (client delete time). Delta pulls return tombstones; clients apply them under updated_at LWW.';
comment on column public.watched_videos.deleted_at is
  'NULL = live row. Non-null = tombstone (client delete time). Delta pulls return tombstones; clients apply them under updated_at LWW.';

commit;