-- KIROSHI — Phase 5: scheduled video refresh/discovery + job_runs monitoring.
-- Spec: PLAN.md background jobs (weekly discovery, refresh, job_runs log).
-- Refresh is daily (see section 5); discovery stays weekly.
--
-- PATTERN (decided): pg_cron schedules two SQL commands; each command calls
-- public.trigger_video_ingest(<job name>), which inserts a job_runs row and
-- fires the EXISTING video-ingest Edge Function over HTTPS with pg_net.
-- Only two allowlisted jobs exist, and the action + payload are derived from
-- the job name inside the function. Callers cannot pass an action or a body,
-- so a privileged RPC caller cannot turn this into arbitrary action dispatch;
-- anything not in the allowlist logs a failed run and makes no HTTP call.
--
--   * pg_net is async: http_post returns a request id, not the remote result.
--     SQL therefore cannot know whether the Edge Function succeeded. A run is
--     logged status='ok' with detail.stage='queued' meaning "trigger accepted";
--     the remote outcome is NOT claimed. Inspect net._http_response (kept ~6h)
--     for the HTTP status/content. `shortcut: no remote-outcome verification,
--     upgrade if Edge Function results must be asserted from SQL.`
--   * No synchronous HTTP exists in Supabase Postgres without pg_net, and
--     pg_cron cannot invoke an Edge Function any other way. This is the
--     simplest correct pattern.
--
-- KEY PROTECTION (decided): KIROSHI_INGEST_KEY is NOT in the migration, NOT in
-- the cron command string (commands are visible in cron.job to dashboard
-- admins). It lives in public.app_secrets, an RLS table with no policies,
-- readable only by postgres / service_role (BYPASSRLS). The cron wrapper reads
-- it at run time. A missing/blank key logs status='failed' and the endpoint is
-- never called. Operator inserts the key once (see SCHEDULING.md).
--
-- Idempotent: safe to re-run. Apply after 0001-0014.

begin;

-- ---------------------------------------------------------------------------
-- 1. job_runs — service-role-only run log
-- ---------------------------------------------------------------------------

create table if not exists public.job_runs (
  id          bigint      generated always as identity primary key,
  job_name    text        not null,
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  status      text        not null check (status in ('running', 'ok', 'failed')),
  detail      jsonb
);

create index if not exists job_runs_job_started_idx
  on public.job_runs (job_name, started_at desc);

alter table public.job_runs enable row level security;
-- No policies on purpose: only postgres / service_role (BYPASSRLS) can touch it.

revoke all on table public.job_runs from public, anon, authenticated;
grant all on table public.job_runs to service_role;

comment on table public.job_runs is
  'One row per scheduled/maintenance run. status=ok means the trigger was accepted (pg_net queued the HTTP request), not that the remote job succeeded.';
comment on column public.job_runs.detail is
  'Honest context for the run: action, payload, request_id (pg_net), or the error. Never contains secrets.';

-- ---------------------------------------------------------------------------
-- 2. app_secrets — operator-populated, unreadable by clients
-- ---------------------------------------------------------------------------

create table if not exists public.app_secrets (
  name  text primary key,
  value text not null
);

alter table public.app_secrets enable row level security;
-- No policies: clients can never read it. Writer is the operator (SQL/dashboard).

revoke all on table public.app_secrets from public, anon, authenticated;
grant all on table public.app_secrets to service_role;

comment on table public.app_secrets is
  'Operator-managed server secrets (RLS, no policies). Currently: kiroshi_ingest_key. Never expose via PostgREST or migrations.';

-- ---------------------------------------------------------------------------
-- 3. Extensions (pre-installed on hosted Supabase; no-ops there)
-- ---------------------------------------------------------------------------

-- pg_cron control declares `schema = pg_catalog`; hosted Supabase preinstalls
-- it and it always owns the `cron` schema.
create extension if not exists pg_cron with schema pg_catalog;
grant usage on schema cron to postgres;
grant all privileges on all tables in schema cron to postgres;

-- pg_net installs its objects in the `net` schema regardless of install schema.
create schema if not exists extensions;
create extension if not exists pg_net with schema extensions;

-- ---------------------------------------------------------------------------
-- 4. Trigger wrapper — logs a run, then queues the Edge Function call
-- ---------------------------------------------------------------------------

-- Defensive for re-runs: an earlier draft of this migration used a 3-arg
-- signature that took action + body. Drop it so no caller can reach it.
drop function if exists public.trigger_video_ingest(text, text, jsonb);

create or replace function public.trigger_video_ingest(
  p_job_name text
)
returns bigint
language plpgsql
security definer
set search_path = '', pg_temp
as $$
declare
  v_key    text;
  v_run    bigint;
  v_req    bigint;
  v_action text;
  v_body   jsonb;
begin
  -- Exactly two allowed jobs; everything else is rejected below.
  case p_job_name
    when 'video-refresh'  then v_action := 'refresh';
                               v_body := '{"action":"refresh","due_soon":true,"limit":50}'::jsonb;
    when 'video-discover' then v_action := 'discover';
                               v_body := '{"action":"discover","max":5}'::jsonb;
  end case;

  insert into public.job_runs (job_name, status, detail)
  values (coalesce(p_job_name, '(null)'), 'running',
          jsonb_build_object('action', v_action, 'payload', v_body))
  returning id into v_run;

  if v_action is null then
    update public.job_runs
       set finished_at = now(),
           status = 'failed',
           detail = detail || jsonb_build_object(
             'error', 'unknown job name; allowed: video-refresh, video-discover')
     where id = v_run;
    return v_run;
  end if;

  select value into v_key
    from public.app_secrets
   where name = 'kiroshi_ingest_key';

  if v_key is null or btrim(v_key) = '' then
    update public.job_runs
       set finished_at = now(),
           status = 'failed',
           detail = detail || jsonb_build_object(
             'error', 'app_secrets.kiroshi_ingest_key missing; endpoint not called')
     where id = v_run;
    return v_run;
  end if;

  -- Runs as the function owner (postgres), which owns the pg_net queue tables.
  -- Autocommit under pg_cron, so the request is really sent.
  v_req := net.http_post(
    url  := 'https://pwezmenywetxfxzwhase.supabase.co/functions/v1/video-ingest',
    body := v_body,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || v_key
    ),
    timeout_milliseconds := 30000
  );

  update public.job_runs
     set finished_at = now(),
         status = 'ok',
         detail = detail || jsonb_build_object(
           'stage', 'queued',
           'request_id', v_req,
           'note', 'queued via pg_net; remote result is not observable from SQL')
   where id = v_run;

  return v_run;
exception when others then
  -- Never fail the cron command; the failure is recorded, not raised.
  update public.job_runs
     set finished_at = now(),
         status = 'failed',
         detail = coalesce(detail, '{}'::jsonb)
                  || jsonb_build_object('error', sqlerrm)
   where id = v_run;
  return v_run;
end;
$$;

comment on function public.trigger_video_ingest(text) is
  'Scheduled job wrapper for exactly two allowlisted jobs (video-refresh, video-discover). Derives action+payload from the job name, logs job_runs, reads kiroshi_ingest_key from app_secrets, queues the video-ingest Edge Function via pg_net. Unknown job => failed run, no HTTP. Missing key => failed run, no HTTP.';

revoke all on function public.trigger_video_ingest(text)
  from public, anon, authenticated;
grant execute on function public.trigger_video_ingest(text)
  to service_role;

-- ---------------------------------------------------------------------------
-- 5. Schedules (UTC, owned by postgres)
-- ---------------------------------------------------------------------------

-- cron.schedule upserts by (jobname, username): stable names update the
-- existing schedule/command without unsupported direct DELETEs on cron.job.

-- Refresh runs DAILY, two days BEFORE expiry. The Edge Function's due_soon
-- sweep selects published rows whose last_refreshed_at is >= 28 days old,
-- oldest first, up to 50 per run. Its ordinary stale sweep still uses 30 days;
-- the public visibility cutoff remains unchanged. Refreshing before expiry
-- prevents published videos from disappearing while awaiting the next run.
-- Discovery still inserts review candidates only and never publishes.
select cron.schedule(
  'video-refresh',
  '0 3 * * *', -- daily 03:00 UTC
  $cron$select public.trigger_video_ingest('video-refresh')$cron$
);

select cron.schedule(
  'video-discover',
  '30 3 * * 0', -- Sunday 03:30 UTC
  $cron$select public.trigger_video_ingest('video-discover')$cron$
);

-- ---------------------------------------------------------------------------
-- 6. Recent runs view — service_role only
-- ---------------------------------------------------------------------------

-- security_invoker so the view cannot bypass job_runs RLS through its owner.
create or replace view public.job_runs_recent
with (security_invoker = true)
as
select id, job_name, started_at, finished_at, status, detail
  from public.job_runs
 order by started_at desc, id desc
 limit 200;

revoke all on public.job_runs_recent from public, anon, authenticated;
grant select on public.job_runs_recent to service_role;

commit;