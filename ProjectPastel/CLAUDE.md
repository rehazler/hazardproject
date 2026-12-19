# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**ProjectPastel** is a static website for "Voidverse" — a personal site for a tabletop RPG streamer/Dungeon Master ("VoidDoll"). It has no build system; all files are plain HTML, CSS, and vanilla JavaScript.

## Running Locally

Serve from the project root with any HTTP server (required for the dynamic navbar fetch to work):

```bash
python -m http.server 8000
```

Then open `http://localhost:8000` in a browser. Opening HTML files directly via `file://` will cause navbar loading to fail due to CORS restrictions.

## Architecture

### Pages
- `index.html` — Home/landing page
- `about.html` — Streamer bio and social links
- `livestreams.html` — Twitch embed + YouTube playlists from the Supabase `playlists` table (`scripts/playlists.js`, `supabase-migration-v9.sql`); logged-in editors reorder (arrows or drag-and-drop via the shared `scripts/drag-sort.js`, also used by the wiki editor), add, remove and change covers. The static list in the HTML is the fallback if Supabase fails. Cloudinary upload lives in `API.uploadMedia` (`scripts/api-client.js`), shared with the wiki editor.
- `wiki.html` — Campaign wiki backed by Supabase (`scripts/supabase-fetch.js`, `scripts/wiki-editor.js`; editing requires login via `login.html`)
- `wiki-supabase.html` — Redirect stub to `wiki.html` so old links keep working
- `wiki-sheets.html` — Archived Google Sheets wiki (`scripts/voidiverse-fetch.js`)
- `wiki-notion.html` — Archived Notion wiki
- `forms.html` — Player signup forms (links to Google Forms)
- `editor-guide.html` — Editor documentation for managing the Notion wiki
- `summarizer.html` — Editor-only session summarizer (`scripts/summarizer.js`). Pick campaign first, plus which wiki categories (per campaign, never recaps) Claude reads. Characters/NPCs/locations come from those ordinary wiki pages: `scripts/wiki-text.js` projects each page's text blocks to numbered lines (`toLines`) and maps Claude's line edits back onto the real blocks (`applyEdits`), leaving images/layout and untouched lines as they were. Claude proposes page edits and new pages; the editor reviews and publishes them per page in "Wiki changes" (`API.saveBlocksSafe`, never delete-all). `campaign_references` is now the editor-only "Private notes" (pronunciations, aliases, table notes; auto-versioned). "Import into wiki" in the Private notes dialog turns an old reference doc into wiki changes plus cleaned notes. Runs are Claude Message Batches submitted through `workers/summarizer` (Cloudflare Worker pass-through, `npm run deploy` there); job state lives in `summary_jobs` so runs resume after refresh. The final pass returns line edits (not rewrites); `scripts/summarizer-edits.js` and `scripts/wiki-text.js` apply the ones the editor accepts (tests: `npm test` in `workers/summarizer`). Wrong-campaign protection: `SummarizerEdits.wrongCampaign` compares page names of every campaign before submitting, and Claude's draft returns `campaign_match` (a mismatch holds the final pass until the editor confirms). Every wiki write of a run must go through `snapshot()` first (`summary_page_snapshots`); "Undo this run" in Run history restores from it. Tables: `supabase-migration-v6.sql`, `-v7`, `-v8`, `-v10`.
- Weekly backup: `.github/workflows/projectpastel-supabase-backup.yml` runs `.github/scripts/projectpastel_backup.py` (repo root) into `backups/<date>/`. It fails if any table is incomplete. Add new public tables to `TABLES` there. Editor-only tables are never backed up here because the repo is public.

### Scripts
- `scripts/navbar.js` — Builds and injects the nav into `#navbar-placeholder` on every page (navbar is hardcoded here, not in a separate HTML file)
- `scripts/voidiverse-fetch.js` — All archived wiki logic: fetches campaign list, fetches campaign data, processes and renders it (used by the archived `wiki-sheets.html`)
- `voidiverse-fetch.js` (root) — Duplicate/earlier version of the script above; `wiki-sheets.html` uses the one in `scripts/`

### Archived Sheets Wiki Data Flow

The archived sheets wiki pulled data from a Google Sheets proxy API:

```
wiki-sheets.html loads → voidiverse-fetch.js runs → fetchSheetNames() → renders campaign list
                                            → user clicks campaign → fetchSheetData(name)
                                            → processWikiData() → renderWikiData()
```

API endpoints (proxy at `https://minip-xc9e.onrender.com`):
- `GET /api/get-sheet-names` — returns array of campaign name strings
- `GET /api/get-sheet-data?sheetName=<name>` — returns `{ values: [[col1, col2, ...], ...] }` (row 0 is headers, skipped)

The Google Sheet column order that `processWikiData` expects:
```
[name, category, profilePicture, profileSection, profileDescriptor, profileDescription,
 pageSection, pageDescriptor, pageDescription, artworkSection, artworkDescriptor, artworkLink, artworkDescription]
```

Parsed data is cached in the global `campaigns` object. Navigation uses `?campaign=<name>` query params with `history.pushState` for back-button support.

### Styling

Single stylesheet: `styles.css`. Theme:
- Background gradient: `#1a0b1e` → `#292448`
- Accent colors: mint `#98e6d6`, pink `#f3b0c3`, lavender `#d3b3e7`
- Container backgrounds: `#2e1d32`, `#2b1b2e`
- Fonts (Google Fonts): Cormorant Garamond (body), Cinzel (headings), Permanent Marker (accents)

### Navbar Pattern

Every page must include:
```html
<div id="navbar-placeholder"></div>
<script src="scripts/navbar.js"></script>
```

`navbar.js` detects the base path dynamically so it works regardless of subdirectory depth.
