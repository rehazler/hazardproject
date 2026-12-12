-- ─────────────────────────────────────────────────────────────────────────────
-- ProjectPastel — Migration v8: summarizer run history
-- Paste into the Supabase SQL Editor and click Run. Safe to run twice.
--
--   summary_run_log    append-only events of a run (submits, results per part,
--                      review checks, publishes, errors). A separate table, so
--                      logging never touches summary_jobs.updated_at, which the
--                      summarizer uses as a version check.
--   summary_jobs.kind  'import' or 'summary' (computed, so lists stay light)
--   ai_usage.job_id / custom_id / stop_reason  tie each Claude call to its run
-- Editor-only, like the other summarizer tables.
-- ─────────────────────────────────────────────────────────────────────────────

create table if not exists summary_run_log (
  id         bigint      generated always as identity primary key,
  job_id     uuid        not null references summary_jobs(id) on delete cascade,
  created_at timestamptz not null default now(),
  event      text        not null,          -- submit | result | error | check | publish | skip | notes | finish
  data       jsonb       not null default '{}'
);
create index if not exists summary_run_log_job_idx on summary_run_log (job_id, id);

alter table summary_jobs
  add column if not exists kind text generated always as (case when transcript = '' then 'import' else 'summary' end) stored;

alter table ai_usage
  add column if not exists job_id      uuid references summary_jobs(id) on delete set null,
  add column if not exists custom_id   text,
  add column if not exists stop_reason text;
create index if not exists ai_usage_job_idx on ai_usage (job_id);

alter table summary_run_log enable row level security;
drop policy if exists "auth read run_log" on summary_run_log;
drop policy if exists "auth insert run_log" on summary_run_log;
create policy "auth read run_log"   on summary_run_log for select using (auth.role() = 'authenticated');
create policy "auth insert run_log" on summary_run_log for insert with check (auth.role() = 'authenticated');
