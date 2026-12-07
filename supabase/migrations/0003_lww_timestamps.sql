-- KIROSHI — Phase 1 correctness: last-write-wins on client-supplied updated_at.
--
-- Problem: 0001's touch_updated_at() unconditionally did `new.updated_at := now()`
-- on every BEFORE UPDATE. Clients push per-entity updated_at (device clock) and
-- merge last-write-wins locally, so the server was overwriting the client
-- timestamp and letting an older device clobber newer cloud state. Delta pulls
-- (`get_user_state(since)`) also lost the client's ordering information.
--
-- Fix: keep the server clock only where it is authoritative (streaks), and on
-- the five client-owned tables preserve the timestamp the client supplied while
-- refusing to apply a write that is not newer than the stored row.
--
-- Contract for any future server-side writer (service_role / SQL):
--   on saved_words, custom_words, read_stories, watched_videos, settings you MUST
--   send an updated_at that is newer than the stored one, or set it to now().
--   Rows are NOT NULL DEFAULT now(), so an INSERT that omits updated_at is fine;
--   an UPDATE that leaves updated_at unchanged is treated as a stale/no-op write
--   and is skipped by the guard below (that is the price of not being able to see
--   the SET column list from a row trigger).
--
-- Clock skew caveat (accepted): LWW compares device clocks with no server-side
-- clamp. A device that is ahead in time wins until real time catches up; a device
-- that is behind loses. That is the documented, agreed trade-off for a closed
-- ~150-user cohort. Do not add a server clamp without revisiting the client sync.
--
-- Apply in the Supabase SQL Editor after 0001_init.sql and 0002_lock_streaks.sql.
-- Idempotent: re-running only replaces the function body.
begin;

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  -- streaks are server truth: touch_streak() owns them and client writes are
  -- revoked in 0002. Always stamp the server clock and never run the stale guard
  -- (touch_streak's ON CONFLICT DO UPDATE does not set updated_at itself).
  if tg_table_name = 'streaks' then
    new.updated_at := now();
    return new;
  end if;

  -- No client timestamp (NULL/missing): fall back to the server clock. The
  -- columns are NOT NULL DEFAULT now(), so this is defensive only.
  if new.updated_at is null then
    new.updated_at := now();
    return new;
  end if;

  -- LWW guard: only apply a write that advances the entity timestamp. On a
  -- PostgREST upsert the incoming row is NEW; returning OLD skips this row's
  -- update entirely (no error, row simply stays as-is). Nested so OLD is only
  -- touched on UPDATE (it is unassigned on INSERT).
  if tg_op = 'UPDATE' then
    if old.updated_at >= new.updated_at then
      return old;
    end if;
  end if;

  -- Newer (or first insert): preserve the client-supplied timestamp verbatim.
  return new;
end;
$$;

-- Triggers themselves are unchanged (all six already call this function).
-- Keeping the updated_at indexes and the get_user_state(since) delta contract
-- untouched so client cursors stay valid.

commit;