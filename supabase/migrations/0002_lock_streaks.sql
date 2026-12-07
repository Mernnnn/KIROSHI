-- KIROSHI Phase 1 hardening: streaks are written ONLY by touch_streak().
-- Apply in the Supabase SQL Editor after 0001_init.sql.
begin;

-- Prevent authenticated clients from bypassing touch_streak() with direct writes.
revoke insert, update, delete on table public.streaks from anon, authenticated;
grant select on table public.streaks to authenticated;

drop policy if exists streaks_insert_own on public.streaks;
drop policy if exists streaks_update_own on public.streaks;
drop policy if exists streaks_delete_own on public.streaks;

commit;
