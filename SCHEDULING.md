# Scheduled video jobs (Phase 5)

Migration: `supabase/migrations/0015_scheduled_jobs.sql`.

## One-time operator setup

The ingest bearer key is never stored in the migration or in the cron command
(cron commands are readable in `cron.job` by dashboard admins). Run once in the
SQL Editor / `psql` as the project owner:

```sql
insert into public.app_secrets (name, value)
values ('kiroshi_ingest_key', '<KIROSHI_INGEST_KEY value>')
on conflict (name) do update set value = excluded.value;
```

Re-run that statement to rotate the key. `app_secrets` has RLS enabled with **no
policies**, so anon/authenticated can never read it; only `service_role` and the
postgres owner can.

## What runs

| Job            | Cron (UTC)     | Payload                                  |
| -------------- | -------------- | ---------------------------------------- |
| `video-refresh`  | **daily** 03:00 | `{"action":"refresh","due_soon":true,"limit":50}` |
| `video-discover` | Sun 03:30     | `{"action":"discover","max":5}`          |

Both call `public.trigger_video_ingest('video-refresh' | 'video-discover')`,
which derives the action and payload from the job name, logs a `job_runs` row,
reads the key from `app_secrets`, and queues
`https://pwezmenywetxfxzwhase.supabase.co/functions/v1/video-ingest` via
`net.http_post` (pg_net).

**Only those two job names exist.** The function takes just a name — no action,
no body — so a privileged caller cannot dispatch arbitrary Edge Function
actions through it. Any other name logs `status='failed'` with
`"unknown job name"` and makes no HTTP call.

Re-applying the migration upserts both jobs by their stable names.

### Why refresh is daily

The scheduled `due_soon` sweep touches published rows whose `last_refreshed_at`
is **28+ days old**, two days before the public 30-day freshness cutoff, and
refreshes at most the **50 oldest** per run. The original stale sweep remains
available for operators; neither sweep changes curation or publication.

Refreshing before expiry prevents videos disappearing while awaiting the next
run. If more than 50 videos become due on the same day, the backlog drains over
consecutive days; operators can manually refresh a specific large batch.

## Reading results

```sql
select * from public.job_runs_recent;   -- service_role only, last 200
select * from net._http_response order by id desc limit 10;
```

`status = 'ok'` means **the request was queued** (pg_net is async); it does not
prove the Edge Function succeeded. Remote outcome shows up in
`net._http_response` (pg_net keeps responses ~6 hours). `status = 'failed'`
means the trigger itself failed — an unknown job name, or a missing/blank
`app_secrets.kiroshi_ingest_key` — and in both cases no HTTP call was made.

Because refresh is bounded to 50 rows per run, expect the 50 oldest due-soon
rows to be queued each night. A large same-day backlog clears over consecutive
runs by design; monitor the queue rather than treating `queued` as completion.