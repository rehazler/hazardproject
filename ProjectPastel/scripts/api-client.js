// ─────────────────────────────────────────────────────────────────────────────
// api-client.js — Supabase abstraction layer for ProjectPastel wiki
//
// SETUP REQUIRED — replace the two placeholder values below.
// See SUPABASE_SETUP.md for step-by-step instructions.
//
// Future migration note: to swap to a self-hosted server, replace the
// _sb.from(...) / _sb.auth calls with fetch() calls against your own API.
// All call sites (supabase-fetch.js, wiki-editor.js) remain unchanged.
// ─────────────────────────────────────────────────────────────────────────────

const SUPABASE_URL      = 'https://lzvvdjnjgvhdwlimidge.supabase.co';       // e.g. https://lzvvdjnjgvhdwlimidge.supabase.co
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imx6dnZkam5qZ3ZoZHdsaW1pZGdlIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzM4NzA5MTcsImV4cCI6MjA4OTQ0NjkxN30._dGX6vNtk_8JgLy4lIoolTCVryMRIeIUGEvDZsnWOUY';  // starts with eyJ...

// Supabase JS client — loaded via CDN in wiki.html and login.html
const _sb = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// ── Cache ─────────────────────────────────────────────────────────────────────

const _NS  = 'ppastel-sb-v1';
const _TTL = 5 * 60 * 1000; // 5 min

function _cacheGet(key) {
    try {
        const raw = localStorage.getItem(_NS + ':' + key);
        if (!raw) return null;
        const { data, exp } = JSON.parse(raw);
        if (Date.now() > exp) { localStorage.removeItem(_NS + ':' + key); return null; }
        return data;
    } catch { return null; }
}

function _cacheSet(key, data, ttl = _TTL) {
    try {
        localStorage.setItem(_NS + ':' + key, JSON.stringify({ data, exp: Date.now() + ttl }));
    } catch { /* storage full or private browsing — silently ignore */ }
}

function _cacheDel(key) {
    try { localStorage.removeItem(_NS + ':' + key); } catch { /* ignore */ }
}

// Signs Cloudinary uploads after checking the caller's Supabase session.
const _SIGN_WORKER_URL = 'voidverse-upload-sign.hazardousmadness.workers.dev';

// ── API ───────────────────────────────────────────────────────────────────────

const API = {

    // ── Read ──────────────────────────────────────────────────────────────────

    async getCampaigns() {
        const hit = _cacheGet('campaigns');
        if (hit) return hit;
        const { data, error } = await _sb.from('campaigns').select('*').order('sort_order').order('created_at');
        if (error) throw new Error(error.message);
        _cacheSet('campaigns', data);
        return data;
    },

    async getCategories(campaignId) {
        const key = 'cats:' + campaignId;
        const hit = _cacheGet(key);
        if (hit) return hit;
        const { data, error } = await _sb
            .from('categories').select('*').eq('campaign_id', campaignId).order('sort_order').order('created_at');
        if (error) throw new Error(error.message);
        _cacheSet(key, data);
        return data;
    },

    async getEntries(categoryId) {
        const key = 'ents:' + categoryId;
        const hit = _cacheGet(key);
        if (hit) return hit;
        const { data, error } = await _sb
            .from('entries').select('*').eq('category_id', categoryId).order('sort_order').order('created_at');
        if (error) throw new Error(error.message);
        _cacheSet(key, data);
        return data;
    },

    async getEntry(entryId) {
        const key = 'entry:' + entryId;
        const hit = _cacheGet(key);
        if (hit) return hit;
        const [entRes, blkRes] = await Promise.all([
            _sb.from('entries').select('*').eq('id', entryId).single(),
            _sb.from('blocks').select('*').eq('entry_id', entryId).order('sort_order'),
        ]);
        if (entRes.error) throw new Error(entRes.error.message);
        if (blkRes.error) throw new Error(blkRes.error.message);
        const result = { ...entRes.data, blocks: blkRes.data };
        _cacheSet(key, result);
        return result;
    },

    // ── Write ─────────────────────────────────────────────────────────────────

    // New campaigns, categories and entries go at the end of their list unless a
    // sort_order is given (without one they all got 0 and landed among other 0s).
    async _nextSortOrder(table, col, val) {
        let q = _sb.from(table).select('sort_order').order('sort_order', { ascending: false }).limit(1);
        if (col) q = q.eq(col, val);
        const { data, error } = await q;
        if (error) throw new Error(error.message);
        return data.length ? (data[0].sort_order ?? 0) + 1 : 0;
    },

    async createCampaign(fields) {
        if (fields.sort_order == null) fields = { ...fields, sort_order: await this._nextSortOrder('campaigns') };
        const { data, error } = await _sb.from('campaigns').insert(fields).select().single();
        if (error) throw new Error(error.message);
        _cacheDel('campaigns');
        return data;
    },

    async updateCampaign(id, fields) {
        const { error } = await _sb.from('campaigns').update(fields).eq('id', id);
        if (error) throw new Error(error.message);
        _cacheDel('campaigns');
    },

    async deleteCampaign(id) {
        const { error } = await _sb.from('campaigns').delete().eq('id', id);
        if (error) throw new Error(error.message);
        _cacheDel('campaigns');
    },

    async createCategory(campaignId, fields) {
        if (fields.sort_order == null) fields = { ...fields, sort_order: await this._nextSortOrder('categories', 'campaign_id', campaignId) };
        const { data, error } = await _sb
            .from('categories').insert({ ...fields, campaign_id: campaignId }).select().single();
        if (error) throw new Error(error.message);
        _cacheDel('cats:' + campaignId);
        return data;
    },

    async updateCategory(id, fields) {
        const { data: row } = await _sb.from('categories').select('campaign_id').eq('id', id).single();
        const { error } = await _sb.from('categories').update(fields).eq('id', id);
        if (error) throw new Error(error.message);
        if (row) _cacheDel('cats:' + row.campaign_id);
    },

    async deleteCategory(id) {
        const { data: row } = await _sb.from('categories').select('campaign_id').eq('id', id).single();
        const { error } = await _sb.from('categories').delete().eq('id', id);
        if (error) throw new Error(error.message);
        if (row) _cacheDel('cats:' + row.campaign_id);
    },

    async createEntry(categoryId, fields) {
        if (fields.sort_order == null) fields = { ...fields, sort_order: await this._nextSortOrder('entries', 'category_id', categoryId) };
        const { data, error } = await _sb
            .from('entries').insert({ ...fields, category_id: categoryId }).select().single();
        if (error) throw new Error(error.message);
        _cacheDel('ents:' + categoryId);
        return data;
    },

    async updateEntry(id, fields) {
        const { data: row } = await _sb.from('entries').select('category_id').eq('id', id).single();
        const { error } = await _sb.from('entries').update(fields).eq('id', id);
        if (error) throw new Error(error.message);
        _cacheDel('entry:' + id);
        if (row) _cacheDel('ents:' + row.category_id);
        // When moving to a different category, also clear the destination cache
        if (fields.category_id && fields.category_id !== row?.category_id) {
            _cacheDel('ents:' + fields.category_id);
        }
    },

    async deleteEntry(id) {
        const { data: row } = await _sb.from('entries').select('category_id').eq('id', id).single();
        const { error } = await _sb.from('entries').delete().eq('id', id);
        if (error) throw new Error(error.message);
        _cacheDel('entry:' + id);
        if (row) _cacheDel('ents:' + row.category_id);
    },

    // Delete all blocks for an entry then insert the new set.
    // Not a true DB transaction but safe for single-editor use.
    async saveBlocks(entryId, blocks) {
        const { error: delErr } = await _sb.from('blocks').delete().eq('entry_id', entryId);
        if (delErr) throw new Error(delErr.message);
        if (blocks.length > 0) {
            const rows = blocks.map((b, i) => ({
                entry_id:   entryId,
                type:       b.type,
                content:    b.content,
                sort_order: i,
            }));
            const { error: insErr } = await _sb.from('blocks').insert(rows);
            if (insErr) throw new Error(insErr.message);
        }
        _cacheDel('entry:' + entryId);
    },

    // ── Search ────────────────────────────────────────────────────────────────

    async getEntryCount(categoryId) {
        const { count, error } = await _sb
            .from('entries')
            .select('*', { count: 'exact', head: true })
            .eq('category_id', categoryId);
        if (error) throw new Error(error.message);
        return count ?? 0;
    },

    async getCampaignEntryCount(campaignId) {
        const { data: cats } = await _sb.from('categories').select('id').eq('campaign_id', campaignId);
        if (!cats?.length) return 0;
        const { count, error } = await _sb
            .from('entries')
            .select('*', { count: 'exact', head: true })
            .in('category_id', cats.map(c => c.id));
        if (error) return 0;
        return count ?? 0;
    },

    // One paged query instead of one request per campaign. Returns { campaign_id: count }.
    async getEntryCountsByCampaign() {
        const out = {};
        for (let from = 0; ; from += 1000) {
            const { data, error } = await _sb.from('entries')
                .select('id, categories!inner(campaign_id)')
                .order('id').range(from, from + 999);
            if (error) throw error;
            for (const r of data) { const k = r.categories.campaign_id; out[k] = (out[k] || 0) + 1; }
            if (data.length < 1000) return out;
        }
    },

    // Returns { category_id: count } for one campaign.
    async getEntryCountsByCategory(campaignId) {
        const out = {};
        for (let from = 0; ; from += 1000) {
            const { data, error } = await _sb.from('entries')
                .select('id, category_id, categories!inner(campaign_id)')
                .eq('categories.campaign_id', campaignId)
                .order('id').range(from, from + 999);
            if (error) throw error;
            for (const r of data) out[r.category_id] = (out[r.category_id] || 0) + 1;
            if (data.length < 1000) return out;
        }
    },

    async searchEntries(query) {
        const { data, error } = await _sb
            .from('entries')
            .select('id, name, profile_image, category_id, categories(id, name, campaigns(id, name))')
            .ilike('name', `%${query}%`)
            .order('name')
            .limit(30);
        if (error) throw new Error(error.message);
        return data;
    },

    async searchEntriesInCategories(categoryIds, query) {
        if (!categoryIds.length) return [];
        const { data, error } = await _sb
            .from('entries')
            .select('id, name, profile_image, category_id, categories(id, name)')
            .in('category_id', categoryIds)
            .ilike('name', `%${query}%`)
            .order('name')
            .limit(30);
        if (error) throw new Error(error.message);
        return data;
    },

    // ── Templates ─────────────────────────────────────────────────────────────

    async getTemplates() {
        const hit = _cacheGet('templates');
        if (hit) return hit;
        const { data, error } = await _sb.from('templates').select('*').order('name');
        if (error) throw new Error(error.message);
        _cacheSet('templates', data);
        return data;
    },

    async createTemplate(fields) {
        const { data, error } = await _sb.from('templates').insert(fields).select().single();
        if (error) throw new Error(error.message);
        _cacheDel('templates');
        return data;
    },

    async updateTemplate(id, fields) {
        const { error } = await _sb.from('templates').update(fields).eq('id', id);
        if (error) throw new Error(error.message);
        _cacheDel('templates');
    },

    async deleteTemplate(id) {
        const { error } = await _sb.from('templates').delete().eq('id', id);
        if (error) throw new Error(error.message);
        _cacheDel('templates');
    },

    // ── Media assets ──────────────────────────────────────────────────────────

    async createMediaAsset({ url, public_id, filename, resource_type, format, bytes, width, height, folder }) {
        const { data, error } = await _sb
            .from('media_assets')
            .insert({ url, public_id, filename: filename || '', resource_type: resource_type || 'image', format, bytes, width, height, folder: folder || 'Uncategorized' })
            .select()
            .single();
        if (error) throw new Error(error.message);
        return data;
    },

    async getMediaAssets() {
        const { data, error } = await _sb
            .from('media_assets')
            .select('*')
            .order('created_at', { ascending: false });
        if (error) throw new Error(error.message);
        return data;
    },

    async updateMediaAsset(id, fields) {
        const { error } = await _sb.from('media_assets').update(fields).eq('id', id);
        if (error) throw new Error(error.message);
    },

    async deleteMediaAsset(id) {
        const { error } = await _sb.from('media_assets').delete().eq('id', id);
        if (error) throw new Error(error.message);
    },

    // ── Auth ──────────────────────────────────────────────────────────────────

    async signIn(email, password) {
        const { data, error } = await _sb.auth.signInWithPassword({ email, password });
        if (error) throw new Error(error.message);
        return data;
    },

    async signOut() {
        const { error } = await _sb.auth.signOut();
        if (error) throw new Error(error.message);
    },

    // ── AI summarizer (editor-only tables, never cached) ──────────────────────

    // One row per Claude message; message_id makes repeat calls a no-op.
    // cost_usd is computed by the DB.
    // extra: { job_id, custom_id } ties the call to its run (needs migration v8).
    async logAiUsage(kind, message, extra = {}) {
        const u = message.usage;
        const { error } = await _sb.from('ai_usage').upsert({
            message_id:         message.id,
            kind,
            ...extra,
            stop_reason:        message.stop_reason || null,
            batch:              true,
            model:              message.model,
            input_tokens:       u.input_tokens || 0,
            output_tokens:      u.output_tokens || 0,
            cache_write_tokens: u.cache_creation_input_tokens || 0,
            cache_read_tokens:  u.cache_read_input_tokens || 0,
        }, { onConflict: 'message_id', ignoreDuplicates: true });
        if (error) throw new Error(error.message);
    },

    // ── Run history (summary_run_log, migration v8) ──────────────────────────

    // Never throws: a missing log line must not break a run.
    async logRunEvent(jobId, event, data = {}) {
        try {
            const { error } = await _sb.from('summary_run_log').insert({ job_id: jobId, event, data });
            if (error) console.warn('[run log]', error.message);
        } catch (e) { console.warn('[run log]', e); }
    },

    // Runs of a campaign, newest first, without the heavy text columns.
    async getSummaryRuns(campaignId, limit = 30) {
        const { data, error } = await _sb.from('summary_jobs')
            .select('id, created_at, updated_at, kind, stage, status, error, model_choice, use_fallback, batch_id, wiki_entry_url, page_edits, wiki_applied, reference_edits, reference_proposed')
            .eq('campaign_id', campaignId).order('created_at', { ascending: false }).limit(limit);
        if (error) throw new Error(error.message);
        return data;
    },

    // ── Undo data of a run (summary_page_snapshots, migration v10) ────────────

    // Throws on failure: a page that can't be snapshotted must not be written.
    async addPageSnapshot(fields) {
        const { error } = await _sb.from('summary_page_snapshots').insert(fields);
        if (error) throw new Error('Not published: the undo copy could not be saved (' + error.message + ').');
    },

    // Writes of a run that are not undone yet, newest first (the order to undo them in).
    async getPageSnapshots(jobId) {
        const { data, error } = await _sb.from('summary_page_snapshots').select('*')
            .eq('job_id', jobId).is('undone_at', null).order('id', { ascending: false });
        if (error) throw new Error(error.message);
        return data;
    },

    async markSnapshotUndone(id) {
        const { error } = await _sb.from('summary_page_snapshots').update({ undone_at: new Date().toISOString() }).eq('id', id);
        if (error) throw new Error(error.message);
    },

    // The page as it is now, uncached, or null if it was deleted.
    async getLiveEntry(id) {
        const { data, error } = await _sb.from('entries')
            .select('id, name, subtitle, profile_image, banner_image, extra_props').eq('id', id).maybeSingle();
        if (error) throw new Error(error.message);
        return data && { ...data, blocks: await this.getEntryBlockRows(id) };
    },

    async getRunLog(jobId) {
        const { data, error } = await _sb.from('summary_run_log').select('created_at, event, data').eq('job_id', jobId).order('id');
        if (error) throw new Error(error.message);
        return data;
    },

    async getRunUsage(jobIds) {
        if (!jobIds.length) return [];
        const { data, error } = await _sb.from('ai_usage')
            .select('job_id, kind, custom_id, model, stop_reason, input_tokens, output_tokens, cache_read_tokens, cost_usd, created_at')
            .in('job_id', jobIds).order('created_at');
        if (error) throw new Error(error.message);
        return data;
    },

    async getCampaignReference(campaignId) {
        const { data, error } = await _sb
            .from('campaign_references').select('content, updated_at, category_ids').eq('campaign_id', campaignId).maybeSingle();
        if (error) throw new Error(error.message);
        return data || { content: '', updated_at: null, category_ids: null };
    },

    // Which wiki categories the summarizer reads and edits. Leaves content alone,
    // so the version trigger keeps no history row for it.
    async saveCampaignCategories(campaignId, categoryIds) {
        const { error } = await _sb
            .from('campaign_references').upsert({ campaign_id: campaignId, category_ids: categoryIds }, { onConflict: 'campaign_id' });
        if (error) throw new Error(error.message);
    },

    // Every entry in the chosen categories with all its blocks, uncached (the
    // summarizer must see the live pages). Blocks are paged: Supabase returns
    // at most 1000 rows per request.
    // ponytail: entries are not paged (1000-row cap); page them like blocks if a campaign ever has 1000+ pages.
    async getWikiPages(categoryIds) {
        if (!categoryIds.length) return [];
        const { data: entries, error } = await _sb
            .from('entries').select('id, name, subtitle, category_id, sort_order').in('category_id', categoryIds).order('sort_order').order('created_at');
        if (error) throw new Error(error.message);
        const blocks = [];
        for (let from = 0; ; from += 1000) {
            const { data, error: e } = await _sb
                .from('blocks').select('id, entry_id, type, content, sort_order, entries!inner(category_id)')
                .in('entries.category_id', categoryIds)
                .order('entry_id').order('sort_order').order('id')
                .range(from, from + 999);
            if (e) throw new Error(e.message);
            blocks.push(...data);
            if (data.length < 1000) break;
        }
        const byEntry = new Map(entries.map(en => [en.id, { ...en, blocks: [] }]));
        for (const { entries: _, ...b } of blocks) byEntry.get(b.entry_id)?.blocks.push(b);
        return [...byEntry.values()];
    },

    // Names of every entry in a campaign (duplicate check and "merge into" list).
    async getCampaignEntryNames(campaignId) {
        const { data, error } = await _sb
            .from('entries').select('id, name, category_id, categories!inner(campaign_id)')
            .eq('categories.campaign_id', campaignId).order('name');
        if (error) throw new Error(error.message);
        return data.map(({ categories: _, ...e }) => e);
    },

    // Every wiki page name of every campaign: [{ campaign_id, category, name }] (wrong-campaign check).
    async getAllEntryNames() {
        const out = [];
        for (let from = 0; ; from += 1000) {
            const { data, error } = await _sb
                .from('entries').select('name, categories!inner(name, campaign_id)').order('id').range(from, from + 999);
            if (error) throw new Error(error.message);
            out.push(...data.map(e => ({ campaign_id: e.categories.campaign_id, category: e.categories.name, name: e.name })));
            if (data.length < 1000) return out;
        }
    },

    async getEntryBlockRows(entryId) {
        const { data, error } = await _sb
            .from('blocks').select('id, type, content, sort_order').eq('entry_id', entryId).order('sort_order');
        if (error) throw new Error(error.message);
        return data;
    },

    // Saves a page without the delete-all of saveBlocks: rows keep their ids,
    // new ones get ids here (a bulk upsert can't mix rows with and without id),
    // and only then are rows that are no longer used deleted. A failure part
    // way leaves extra blocks, never lost ones.
    async saveBlocksSafe(entryId, newBlocks) {
        const rows = newBlocks.map((b, i) => ({
            id: b.id || crypto.randomUUID(), entry_id: entryId, type: b.type, content: b.content, sort_order: i,
        }));
        const { error } = await _sb.from('blocks').upsert(rows, { onConflict: 'id' });
        if (error) throw new Error(error.message);
        // Any other row of this page goes, including rows a concurrent editor save created.
        const { error: e } = await _sb.from('blocks').delete().eq('entry_id', entryId)
            .not('id', 'in', `(${rows.map(r => r.id).join(',') || '00000000-0000-0000-0000-000000000000'})`);
        if (e) throw new Error(e.message);
        _cacheDel('entry:' + entryId);
    },

    // Previous text is kept automatically by a DB trigger.
    async saveCampaignReference(campaignId, content) {
        const { error } = await _sb
            .from('campaign_references').upsert({ campaign_id: campaignId, content }, { onConflict: 'campaign_id' });
        if (error) throw new Error(error.message);
    },

    async getCampaignReferenceVersions(campaignId) {
        const { data, error } = await _sb
            .from('campaign_reference_versions').select('id, content, created_at')
            .eq('campaign_id', campaignId).order('created_at', { ascending: false }).limit(20);
        if (error) throw new Error(error.message);
        return data;
    },

    // Latest unfinished summarizer job for a campaign, or null.
    async getOpenSummaryJob(campaignId) {
        const { data, error } = await _sb
            .from('summary_jobs').select('*').eq('campaign_id', campaignId).neq('stage', 'done')
            .order('created_at', { ascending: false }).limit(1).maybeSingle();
        if (error) throw new Error(error.message);
        return data;
    },

    async createSummaryJob(fields) {
        const { data, error } = await _sb.from('summary_jobs').insert(fields).select().single();
        if (error) throw new Error(error.message);
        return data;
    },

    // Atomic compare-and-set: applies `fields` only if the row still matches
    // `match`. Returns the updated row, or null if another tab got there first.
    async claimSummaryJob(id, match, fields) {
        let q = _sb.from('summary_jobs').update(fields).eq('id', id);
        for (const [k, v] of Object.entries(match)) q = q.eq(k, v);
        const { data, error } = await q.select();
        if (error) throw new Error(error.message);
        return data[0] || null;
    },

    async getSummaryJob(id) {
        const { data, error } = await _sb.from('summary_jobs').select('*').eq('id', id).single();
        if (error) throw new Error(error.message);
        return data;
    },

    async getCanceledSummaryJobs() {
        const { data, error } = await _sb.from('summary_jobs').select('id, stage, batch_id').eq('status', 'canceled');
        if (error) throw new Error(error.message);
        return data;
    },

    async updateSummaryJob(id, fields) {
        const { data, error } = await _sb.from('summary_jobs').update(fields).eq('id', id).select().single();
        if (error) throw new Error(error.message);
        return data;
    },

    // ── Cloudinary signed upload ──────────────────────────────────────────────
    // Credentials never appear here — the Worker signs the request after
    // verifying the caller holds a valid Supabase editor session.

    // ── Playlists (livestreams.html) — uncached so edits show at once ──────────

    async getPlaylists() {
        const { data, error } = await _sb.from('playlists').select('*').order('sort_order').order('created_at');
        if (error) throw new Error(error.message);
        return data;
    },

    async createPlaylist(fields) {
        if (fields.sort_order == null) fields = { ...fields, sort_order: await this._nextSortOrder('playlists') };
        const { data, error } = await _sb.from('playlists').insert(fields).select().single();
        if (error) throw new Error(error.message);
        return data;
    },

    async updatePlaylist(id, fields) {
        const { error } = await _sb.from('playlists').update(fields).eq('id', id);
        if (error) throw new Error(error.message);
    },

    async deletePlaylist(id) {
        const { error } = await _sb.from('playlists').delete().eq('id', id);
        if (error) throw new Error(error.message);
    },

    async uploadMedia(file, folder = 'Uncategorized') {
        // 1. Get the current Supabase session token
        const session = await this.getSession();
        if (!session?.access_token) throw new Error('Not logged in');

        // 2. Ask the Worker to sign an upload (verifies editor auth server-side)
        const sigRes = await fetch(`https://${_SIGN_WORKER_URL}`, {
            method:  'POST',
            headers: { 'Authorization': `Bearer ${session.access_token}` },
        });
        if (!sigRes.ok) throw new Error('Could not get upload token (' + sigRes.status + ')');
        const { cloud_name, api_key, signature, timestamp, folder: cloudFolder } = await sigRes.json();

        // 3. Upload directly to Cloudinary using the signed parameters
        const fd = new FormData();
        fd.append('file',      file);
        fd.append('api_key',   api_key);
        fd.append('timestamp', timestamp);
        fd.append('signature', signature);
        fd.append('folder',    cloudFolder);
        const upRes = await fetch(
            `https://api.cloudinary.com/v1_1/${cloud_name}/auto/upload`,
            { method: 'POST', body: fd }
        );
        if (!upRes.ok) throw new Error('Upload failed (' + upRes.status + ')');
        const json = await upRes.json();
        if (json.error) throw new Error(json.error.message);

        // 4. Save metadata to Supabase media library (await so callers see it immediately; swallow failures)
        try {
            await this.createMediaAsset({
                url:           json.secure_url,
                public_id:     json.public_id,
                filename:      file.name || json.original_filename || '',
                resource_type: json.resource_type || 'image',
                format:        json.format,
                bytes:         json.bytes,
                width:         json.width,
                height:        json.height,
                folder,
            });
        } catch {}

        return json.secure_url;
    },

    async getSession() {
        const { data } = await _sb.auth.getSession();
        return data.session;
    },

    onAuthChange(cb) {
        _sb.auth.onAuthStateChange((_event, session) => cb(session));
    },
};
