-- ─────────────────────────────────────────────────────────────────────────────
-- ProjectPastel — Migration v7: summarizer reads and edits wiki pages
-- Paste into the Supabase SQL Editor and click Run. Safe to run twice.
--
-- The reference doc (campaign_references.content) is now the editor-only
-- "Private notes": pronunciations, misheard names, aliases, table notes.
-- Characters, NPCs and locations live on the wiki pages themselves.
-- ─────────────────────────────────────────────────────────────────────────────

-- Wiki categories the summarizer reads and edits for this campaign (null = not chosen yet).
alter table campaign_references add column if not exists category_ids uuid[];

alter table summary_jobs
  add column if not exists wiki_base    jsonb,                     -- pages exactly as sent to the final/import pass (text only)
  add column if not exists page_edits   jsonb not null default '[]', -- Claude's per-page line edits and new pages
  add column if not exists wiki_applied jsonb;                     -- { "<page_edits index>": { status, at } } once published/skipped

-- Import jobs (a reference doc turned into wiki edits) have no transcript.
-- transcript stays "not null"; imports store ''.
