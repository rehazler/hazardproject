-- ─────────────────────────────────────────────────────────────────────────────
-- ProjectPastel — Migration v10: summarizer wrong-campaign check and undo
-- Paste into the Supabase SQL Editor and click Run. Safe to run twice.
-- Run this BEFORE deploying the matching site files: the summarizer refuses to
-- publish a page it could not snapshot first.
--
--   summary_page_snapshots       one row per page write of a run, saved just
--                                before the write. "Undo this run" in Run
--                                history uses it. before_blocks is null for
--                                pages the run created.
--   summary_jobs.campaign_check  Claude's verdict on whether the transcript
--                                belongs to the campaign:
--                                { verdict, likely_campaign, reason, confirmed }
-- Editor-only, like the other summarizer tables.
-- ─────────────────────────────────────────────────────────────────────────────

alter table summary_jobs add column if not exists campaign_check jsonb;

-- entry_id has no foreign key on purpose: the row must survive the page being deleted.
-- ponytail: snapshots are never pruned; add a cleanup if the table ever gets big.
create table if not exists summary_page_snapshots (
  id             bigint      generated always as identity primary key,
  job_id         uuid        not null references summary_jobs(id) on delete cascade,
  created_at     timestamptz not null default now(),
  kind           text        not null check (kind in ('edit', 'create')),
  card           integer,                    -- index in summary_jobs.page_edits; null = the session summary entry
  entry_id       uuid        not null,
  entry_name     text        not null,
  entry_subtitle text,
  before_blocks  jsonb,
  after_blocks   jsonb       not null,
  undone_at      timestamptz
);
create index if not exists summary_page_snapshots_job_idx on summary_page_snapshots (job_id, id);

alter table summary_page_snapshots enable row level security;
drop policy if exists "auth read page_snapshots"   on summary_page_snapshots;
drop policy if exists "auth insert page_snapshots" on summary_page_snapshots;
drop policy if exists "auth update page_snapshots" on summary_page_snapshots;
create policy "auth read page_snapshots"   on summary_page_snapshots for select using (auth.role() = 'authenticated');
create policy "auth insert page_snapshots" on summary_page_snapshots for insert with check (auth.role() = 'authenticated');
create policy "auth update page_snapshots" on summary_page_snapshots for update using (auth.role() = 'authenticated');
