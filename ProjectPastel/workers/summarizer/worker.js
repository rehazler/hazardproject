// ─────────────────────────────────────────────────────────────────────────────
// summarizer/worker.js — Cloudflare Worker for the editor-only session summarizer
//
// Thin pass-through to the Claude Message Batches API. It checks the caller is
// the editor and the monthly budget isn't spent, wraps the input with the
// ttrpg-summarizer skill (SKILL.md, bundled at deploy time), submits a batch,
// and relays batch status/results untouched. Batches run on Anthropic's side,
// so a run survives the editor closing or refreshing the page. The worker
// never parses Claude's output (CPU stays tiny); summarizer.js does that and
// logs usage to Supabase.
//
// Secrets / vars (wrangler secret put <NAME>, or [vars] in wrangler.toml):
//   ANTHROPIC_API_KEY   key from the Console org linked to the Max plan
//   SUPABASE_URL        e.g. https://lzvvdjnjgvhdwlimidge.supabase.co
//   SUPABASE_ANON_KEY   the public anon key (same one as api-client.js)
//   EDITOR_USER_ID      Supabase auth user id(s) allowed to use this worker; several editors = comma-separated (uid1,uid2)
//   BILLING_CYCLE_DAY   day of month the Max plan renews (credits refresh), e.g. 14
//
// Routes (all POST, all require the editor's Supabase Bearer token):
//             draft also takes campaign (name) and other_campaigns ([name]) for the campaign_match check
//   /usage    {}                                   -> { percent, resetsOn }
//   /submit   { stage: 'draft',  model, transcript, notes, wiki, categories, fallback? }
//             { stage: 'final',  model, transcript, notes, wiki, categories, draft, answers, fallback? }
//             { stage: 'import', model, doc, wiki, categories, fallback? }
//             { stage: 'import', model, parts: [{ text, wiki }], categories, fallback? }   (a long doc in parts, one batch request each)
//             wiki entries may carry omitted: true (listed by name only; their text isn't sent)
//             wiki: [{ key, name, subtitle, category, text, layout }] (text/layout = scripts/wiki-text.js toLines)
//             category_props: { categoryName: [property keys of the category's page layout] }
//             all_categories: every non-recap category name of the campaign (for placing new pages)
//             model: 'opus' | 'sonnet' (defaults to 'opus')
//                                                  -> Claude batch object (has .id)
//   /status   { batch_id }                         -> Claude batch object
//   /results  { batch_id }                         -> Claude results JSONL
//   /cancel   { batch_id }                         -> Claude batch object (cancel requested)
// ─────────────────────────────────────────────────────────────────────────────

import SKILL from './SKILL.md';
import { BUDGET_USD, cycleBounds } from './billing.js';

// The editor picks 'opus' or 'sonnet'. `fallback` is used only when the editor
// retries after Claude declines a transcript (Batches can't use the API's
// automatic `fallbacks`, so the page offers it as a button).
// Keep in sync with the price table in supabase-migration-v6.sql.
const MODELS = {
    opus:   { main: 'claude-opus-5-5',   fallback: 'claude-opus-5' },
    sonnet: { main: 'claude-sonnet-5-5', fallback: 'claude-sonnet-5' },
};
const CLAUDE = 'https://api.anthropic.com/v1/messages/batches';

// Output ceiling per request. Batches allow up to 300K output tokens with this beta on these
// models; thinking counts toward it. Anything else (e.g. the Sonnet 5 fallback) stays at 128K.
const OUTPUT_300K_BETA = 'output-300k-2026-03-24';
const OUTPUT_300K_MODELS = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);
const maxOutput = model => OUTPUT_300K_MODELS.has(model) ? 300000 : 128000;
const ALLOWED_ORIGINS = ['https://themadhazard.com', 'http://localhost:8000', 'http://127.0.0.1:8000'];

const WEB_MODE = `
# Web mode (overrides file-system instructions above)

You are running inside a website tool, not a file system.
- The transcript, the campaign's wiki pages and its private notes are provided in the user message. There are no files to open, locate, or write; ignore every instruction about paths, folders and output files.
- The "campaign reference file" of this skill is split in two:
  1. <wiki_pages>: the campaign's public wiki pages for characters, NPCs, locations and similar. They are the name authority for spellings, and Step 6 updates them.
  2. <private_notes>: editor-only notes for things that do not belong on a public wiki: name pronunciations, misheard or misspelled names and aliases (e.g. "transcript says Kaylee = Cayleigh"), and table or meta notes. Use it as the alias table when reading the transcript. Keep it in exactly this layout:
     ## Pronunciations & Aliases
     - Name — note
     ## Table Notes
     - note
     Those "##" headings belong to the private notes only; wiki pages use "#".
- Step 6 (reference update) happens only when the message asks for it, and is returned as line edits (see the message) instead of writing a file.
- Follow every other rule (scope, accuracy, chronology, formatting, verification, continuity section) exactly.
- Whenever you are not confident about something — a misheard or inconsistent name, an unclear speaker, an ambiguous event, a garbled or missing stretch of the transcript, a contradiction with the wiki pages — do NOT guess silently. Write your best version in the summary and list the point as a clarification so the DM can correct it.`;

// Shared by the final pass and the import: how to write onto wiki pages.
const PAGE_RULES = `How to update wiki pages (page_edits):
- One page_edits item per page you change. "page" is the page key (e.g. "P3"); its edits use that page's own line numbers.
- Never rename or move an existing page: for existing pages leave new_name, new_category and new_subtitle empty.
- A new page has page "" and new_name, new_category (an existing category, or a new one when none fits) and new_subtitle (one short line, may be empty), and exactly one edit: insert_after line 0 with the whole page text. Only create a page for a significant NPC, character or location that has no page yet; check every page name and the private notes aliases first, so a misheard name never becomes a duplicate page.
- Page layout: unnumbered "▸ in ..." lines show where the following numbered lines sit (columns, toggles, property boxes). They are not part of the text and have no line number; never target them.
  - Prose (bullets, paragraphs) goes in the page's main text area: the main column, usually inside a toggle such as "Backstory" or "Description". Never put prose after a property line or into a narrow side column.
  - An empty toggle shows "(this toggle is empty: insert_after line N ...)": insert_after that heading line puts text inside it.
  - "Key: value" lines are a property box. Fill an empty value, or fix a wrong one, with replace on that line, keeping "Key: " (e.g. "Race: Siren"). Keep values short (a few words); details go in the main text.
- Write in the wiki's style: flat "- " bullets of clean sentences (no nested bullets). Headings use "#" (main section) or "##" (sub-section). When adding many facts to a page, group them under the same sections as new pages, inside the main text area.
  - Existing page with headings: put new lines under the heading that fits (insert_after that section's last line).
  - Existing page with no headings: insert bullets after its last line; do not add headings.
  - New page: use the sections "# Description", "# Relationships", "# History", "# Status" (leave out any that would be empty). If its category lists layout properties (see the categories line), start the page text with those property lines you know, one per line ("Race: Siren"); the page is built from the category's layout and they fill its property box.
- Prefer insert_after and append. Use replace only for a line that is now wrong (e.g. a status change), and delete only for a line that is false. Replacing a line drops any link or colour formatting on it.
- Pages are public: write in-world facts only, never notes about the transcript or the recording.
- Each edit's reason is shown to the DM: say what the session (or the doc) showed.`;

// Asked for in the draft, before any wiki change exists. The page holds the run on 'mismatch'.
const CAMPAIGN_MATCH = {
    type: 'object',
    properties: {
        verdict: { type: 'string', enum: ['match', 'unsure', 'mismatch'] },
        likely_campaign: { type: 'string', description: 'On a mismatch: the exact name from the other campaigns list if one clearly fits, else empty.' },
        reason: { type: 'string', description: 'One or two short sentences for the DM naming the evidence.' },
    },
    required: ['verdict', 'likely_campaign', 'reason'],
    additionalProperties: false,
};

const campaignCheck = body => `The editor filed this transcript under the campaign "${body.campaign}". `
    + `Their other campaigns: ${(Array.isArray(body.other_campaigns) ? body.other_campaigns : []).map(String).join('; ') || '(none)'}.\n`
    + 'Editors sometimes pick the wrong campaign, which would mix two campaigns\' wikis, so first fill in campaign_match by comparing the transcript with this campaign\'s wiki page names and private notes:\n'
    + '- "match": the player characters or several established names, places or plot threads appear (allow for misheard spellings).\n'
    + '- "mismatch": there is positive evidence of a different game, such as a different party, setting or system, or the name of another campaign, and the established names are absent.\n'
    + '- "unsure": too little to compare, e.g. the wiki has few or no pages yet. New NPCs or places alone are normal and never a mismatch.\n'
    + 'Write the summary and clarifications as usual whatever the verdict.';

const DRAFT_SCHEMA = {
    type: 'object',
    properties: {
        summary_markdown: { type: 'string', description: 'The full session summary in Markdown.' },
        clarifications: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    location: { type: 'string', description: 'Timestamp or scene where the issue occurs.' },
                    excerpt:  { type: 'string', description: 'Short quote of the unclear transcript text.' },
                    question: { type: 'string', description: 'What the DM needs to clarify.' },
                },
                required: ['location', 'excerpt', 'question'],
                additionalProperties: false,
            },
        },
    },
    required: ['summary_markdown', 'clarifications'],
    additionalProperties: false,
};

// Final pass returns line edits, not full rewrites: output tokens (the
// expensive part) scale with the number of changes, not the document size.
// Applied in the browser by scripts/summarizer-edits.js and scripts/wiki-text.js.
const EDIT_LIST = {
    type: 'array',
    items: {
        type: 'object',
        properties: {
            op:       { type: 'string', enum: ['replace', 'delete', 'append', 'insert_after'] },
            line:     { type: 'integer', description: 'First line number it applies to (insert_after may use 0 for the very top).' },
            end_line: { type: 'integer', description: 'Last line number for replace/delete; same as line otherwise.' },
            text:     { type: 'string', description: 'New text (may contain newlines). Empty for delete.' },
            reason:   { type: 'string', description: 'Short reason shown to the DM, e.g. "Clarification 3: Sarah said this, not John".' },
        },
        required: ['op', 'line', 'end_line', 'text', 'reason'],
        additionalProperties: false,
    },
};

// new_category: an existing category, a new category name, or '' for existing pages.
const pageEditList = () => ({
    type: 'array',
    items: {
        type: 'object',
        properties: {
            page:         { type: 'string', description: 'Page key such as "P3", or "" for a new page.' },
            new_name:     { type: 'string' },
            new_category: { type: 'string', description: 'Existing category name, or a short new one (created when published). Empty for existing pages.' },
            new_subtitle: { type: 'string' },
            edits:        EDIT_LIST,
        },
        required: ['page', 'new_name', 'new_category', 'new_subtitle', 'edits'],
        additionalProperties: false,
    },
});

const finalSchema = () => ({
    type: 'object',
    properties: {
        summary_edits: EDIT_LIST,
        notes_edits:   EDIT_LIST,
        page_edits:    pageEditList(),
    },
    required: ['summary_edits', 'notes_edits', 'page_edits'],
    additionalProperties: false,
});

const importSchema = () => ({
    type: 'object',
    properties: {
        page_edits: pageEditList(),
        notes_text: { type: 'string', description: 'The cleaned private notes, complete, in the fixed two-section layout.' },
    },
    required: ['page_edits', 'notes_text'],
    additionalProperties: false,
});

const numbered = text => text.split('\n').map((l, i) => `${i + 1}| ${l}`).join('\n');

// Numbered page lines with the page's layout notes between them (unnumbered "   ▸ ..." lines),
// so Claude can see columns, toggles and property boxes. layout: [[afterLine, note]] from wiki-text.js.
function withLayout(text, layout) {
    const notes = new Map();
    for (const [after, note] of Array.isArray(layout) ? layout : []) notes.set(after, [...(notes.get(after) || []), note]);
    const mark = n => (notes.get(n) || []).map(t => `   ▸ ${t}`);
    return [...mark(0), ...text.split('\n').flatMap((l, i) => [`${i + 1}| ${l}`, ...mark(i + 1)])].join('\n');
}

// Draft: names only (enough for spellings, cheap). Final/import: full text, numbered per page.
// ponytail: every page in the chosen categories is sent, ~100-200 tokens each; a campaign with
// hundreds of pages costs 30-60k input tokens per final pass. Add a relevance filter if that bites.
// Pages marked omitted (not mentioned in this session / import part, on a big wiki) are listed
// by name only, so Claude still knows they exist and never creates duplicates of them.
function wikiBlock(wiki, full) {
    if (!wiki.length) return '<wiki_pages>(no pages yet)</wiki_pages>';
    const head = p => `${p.key} · ${p.name} (${p.category})${p.subtitle ? ' — ' + p.subtitle : ''}`;
    if (!full) return `<wiki_pages>\n${wiki.map(p => '- ' + head(p)).join('\n')}\n</wiki_pages>`;
    const shown = wiki.filter(p => !p.omitted), named = wiki.filter(p => p.omitted);
    let body = shown.map(p => `=== ${head(p)}\n${p.text ? withLayout(p.text, p.layout) : '(page has no text yet)'}`).join('\n\n');
    if (named.length) {
        body += `\n\n=== Other existing pages (not mentioned here, so their text is not included; do not edit them, but never create a duplicate of one):\n`
            + named.map(p => '- ' + head(p)).join('\n');
    }
    return `<wiki_pages>\n${body}\n</wiki_pages>`;
}

const EDIT_RULES = `How to return changes — line edits only, never the whole document:
- Line numbers refer to the numbered text exactly as given (the <draft>, the <private_notes>, and each wiki page separately). Never renumber; every edit refers to the original numbers, and no two edits may touch the same line (one replace may cover a range).
- "replace": lines line..end_line become text. Use it only for lines that are actually wrong or need rewording.
- "delete": remove lines line..end_line. On wiki pages and private notes delete only what is false; mark departed or dead characters in their status instead.
- "append": add text to the end of an existing line.
- "insert_after": add new line(s) after line (0 = top). Use for new entries, bullets or sections.
- Do not include the "12| " numbering prefix in text. Match the surrounding format.
- Every edit has a short reason; cite the clarification number when it comes from a DM answer.
- If nothing needs to change in a document, return an empty list for it.`;

const IMPORT_PROMPT = `You are importing a TTRPG campaign's old reference document into the campaign's wiki.

The <reference_doc> lists characters, NPCs, locations and other campaign facts. It may be in any format: free text, nested bullets, mixed sections, or the stacked output of several earlier automated runs, so it may repeat or contradict itself. The <wiki_pages> are the campaign's existing public wiki pages, numbered per page.

Sort every fact in the doc into one of two places:
1. Wiki material — descriptions, relationships, history, status, locations and other in-world facts. Put each on the matching existing page (match names carefully, including misspellings and nicknames), or on a new page in the right category when no page exists. Merge duplicates and drop facts the page already states.
   - If two facts can both be true at different times (e.g. "alive", then later "dead"), keep both, in order.
   - Only for a true contradiction use the one that appears later in the doc, and quote both versions in the edit's reason so the DM sees what was dropped.
2. Private notes — name pronunciations, misheard or misspelled names and aliases, table or meta notes, and anything that is not a fact about the game world. Return them as notes_text: the complete cleaned private notes in exactly this layout (keep a heading even if it is empty):
## Pronunciations & Aliases
- Name — note
## Table Notes
- note

Nothing in the doc may be lost: every fact goes to a page or to notes_text.`;

// ── Helpers ──────────────────────────────────────────────────────────────────

function json(data, status, cors) {
    return new Response(JSON.stringify(data), {
        status, headers: { 'Content-Type': 'application/json', ...cors },
    });
}

// Returns the access token if the caller is the editor, else a Response.
async function verifyEditor(request, env, cors) {
    const authHeader = request.headers.get('Authorization') || '';
    if (!authHeader.startsWith('Bearer ')) return json({ error: 'Unauthorized' }, 401, cors);
    const token = authHeader.slice(7);
    const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: { Authorization: `Bearer ${token}`, apikey: env.SUPABASE_ANON_KEY },
    });
    if (!res.ok) return json({ error: 'Unauthorized' }, 401, cors);
    const user = await res.json();
    const editors = (env.EDITOR_USER_ID || '').split(',').map(x => x.trim()).filter(Boolean);
    if (!editors.includes(user.id)) return json({ error: 'Forbidden' }, 403, cors);
    return token;
}

async function usageStatus(env, token) {
    const { start, end } = cycleBounds(env);
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/ai_usage?select=cost_usd&created_at=gte.${start.toISOString()}`, {
        headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error('Usage lookup failed: ' + (await res.text()));
    const spent = (await res.json()).reduce((s, r) => s + Number(r.cost_usd), 0);
    return { percent: Math.min(100, (spent / BUDGET_USD) * 100), resetsOn: end.toISOString().slice(0, 10) };
}

// Builds the Messages request for one stage. No prompt caching: the draft and
// final stages are usually far more than an hour apart (the DM answers
// questions in between), so a cache write would cost more than it saves.
//   body.wiki: [{ key, name, subtitle, category, text }]   body.categories: [name]
//   body.notes: private notes text (draft/final)           body.doc: reference doc (import)
function messageParams(body) {
    const wiki = Array.isArray(body.wiki) ? body.wiki : [];
    const categories = (Array.isArray(body.categories) ? body.categories : []).map(String);
    const props = body.category_props && typeof body.category_props === 'object' ? body.category_props : {};
    const all = (Array.isArray(body.all_categories) ? body.all_categories : categories).map(String);
    const catLine = `Existing wiki categories: ${all.length
        ? all.map(c => Array.isArray(props[c]) && props[c].length ? `${c} (layout properties: ${props[c].join(', ')})` : c).join('; ')
        : '(none yet)'}\n`
        + 'A new page goes in the existing category that fits it. If none fits, set new_category to a short, plural new category name '
        + '(e.g. "Factions", "Locations", "NPCs") — use the same new name for every page that belongs in it. It is created when the DM publishes.';
    const model = (MODELS[body.model] || MODELS.opus)[body.fallback ? 'fallback' : 'main'];
    const common = { model, max_tokens: maxOutput(model), thinking: { type: 'adaptive' } };

    if (body.stage === 'import') {
        // A long doc arrives in parts (one request each, all in one batch). part = { text, index, count, wiki }.
        const part = body.part || { text: body.doc, index: 0, count: 1, wiki };
        const partNote = part.count > 1
            ? `This is part ${part.index + 1} of ${part.count} of the reference doc. The other parts are imported in parallel and their results are merged with yours, `
              + 'so handle only the facts in this part (it is fine if another part covers the same page), and put only this part\'s private-notes material in notes_text.\n\n'
            : '';
        return {
            ...common,
            output_config: { effort: 'high', format: { type: 'json_schema', schema: importSchema() } },
            system: [{ type: 'text', text: IMPORT_PROMPT }],
            messages: [{ role: 'user', content: [
                { type: 'text', text: `<reference_doc>\n${String(part.text).trim()}\n</reference_doc>` },
                { type: 'text', text: wikiBlock(Array.isArray(part.wiki) ? part.wiki : wiki, true) },
                { type: 'text', text: `${catLine}\n\n${partNote}Import the reference doc: return page_edits for the wiki and the cleaned notes_text.\n\n${PAGE_RULES}\n\n${EDIT_RULES}` },
            ] }],
        };
    }

    const notes = (body.notes || '').trim();
    const content = [{ type: 'text', text: `<transcript>\n${body.transcript.trim()}\n</transcript>` }];
    let schema;
    if (body.stage === 'draft') {
        // An older cached page sends no campaign name and ignores the check.
        schema = body.campaign ? {
            ...DRAFT_SCHEMA,
            properties: { campaign_match: CAMPAIGN_MATCH, ...DRAFT_SCHEMA.properties },
            required: ['campaign_match', ...DRAFT_SCHEMA.required],
        } : DRAFT_SCHEMA;
        content.push(
            { type: 'text', text: notes ? `<private_notes>\n${notes}\n</private_notes>` : '<private_notes>(none yet)</private_notes>' },
            { type: 'text', text: wikiBlock(wiki, false) },
            ...(body.campaign ? [{ type: 'text', text: campaignCheck(body) }] : []),
            { type: 'text', text: 'Summarize this session following the skill (skip Step 6). Use the wiki page names and the private notes as the name authority. Return the summary and every clarification you need from the DM.' },
        );
    } else {
        schema = finalSchema();
        const answers = Array.isArray(body.answers) ? body.answers : [];
        const qa = answers.length
            ? answers.map((a, i) => `${i + 1}. [${a.location || ''}] ${a.question}\n   DM answer: ${a.answer?.trim() || '(no answer — keep your best judgment)'}`).join('\n')
            : '(no clarifications were needed)';
        content.push(
            { type: 'text', text: notes ? `<private_notes>\n${numbered(notes)}\n</private_notes>` : '<private_notes>(none yet)</private_notes>' },
            { type: 'text', text: wikiBlock(wiki, true) },
            { type: 'text', text: `${catLine}\n\n`
                + `Here is your draft summary of this session, with line numbers:\n<draft>\n${numbered(body.draft || '')}\n</draft>\n\n`
                + `The DM answered your clarification questions:\n<answers>\n${qa}\n</answers>\n\n`
                + '1. summary_edits: edit the draft so every answer is applied, and fix anything else that re-verifying against the transcript shows is wrong. '
                + 'Answers may affect several places (e.g. a corrected speaker or name); fix each one.\n'
                + '2. page_edits: perform Step 6 on the wiki pages — add this session\'s new facts to existing pages, fix lines the session proved wrong, and create pages for significant new NPCs, characters or locations.\n'
                + '3. notes_edits: add any new pronunciation, misheard name or alias to the private notes (if the notes are empty, one insert_after 0 with the full two-section layout). Nothing that belongs on the wiki goes here.\n'
                + "Treat the DM's answers as authoritative for names and facts.\n\n" + PAGE_RULES + '\n\n' + EDIT_RULES },
        );
    }

    return {
        ...common,
        output_config: { effort: 'high', format: { type: 'json_schema', schema } },
        system: [
            { type: 'text', text: SKILL },
            { type: 'text', text: WEB_MODE },
        ],
        messages: [{ role: 'user', content }],
    };
}

// Relays a Claude API response to the browser without reading it.
function relay(upstream, cors) {
    return new Response(upstream.body, {
        status: upstream.status,
        headers: { 'Content-Type': upstream.headers.get('Content-Type') || 'application/json', ...cors },
    });
}

// ── Entry point ──────────────────────────────────────────────────────────────

export default {
    async fetch(request, env) {
        const origin = request.headers.get('Origin') || '';
        const cors = {
            'Access-Control-Allow-Origin':  ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
            Vary: 'Origin',
        };
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
        if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, cors);

        const token = await verifyEditor(request, env, cors);
        if (token instanceof Response) return token;

        const path = new URL(request.url).pathname;
        const body = await request.json().catch(() => ({}));
        const claudeHeaders = {
            'Content-Type': 'application/json',
            'x-api-key': env.ANTHROPIC_API_KEY,
            'anthropic-version': '2026-10-21',
        };

        if (path === '/usage') {
            try { return json(await usageStatus(env, token), 200, cors); }
            catch (err) { return json({ error: err.message }, 500, cors); }
        }

        if (path === '/status' || path === '/results' || path === '/cancel') {
            if (!/^msgbatch_[A-Za-z0-9]+$/.test(body.batch_id || '')) return json({ error: 'Bad batch_id' }, 400, cors);
            const url = `${CLAUDE}/${body.batch_id}` + (path === '/status' ? '' : path);
            return relay(await fetch(url, { method: path === '/cancel' ? 'POST' : 'GET', headers: claudeHeaders }), cors);
        }

        if (path === '/submit') {
            if (!['draft', 'final', 'import'].includes(body.stage)) return json({ error: 'Bad stage' }, 400, cors);
            const parts = body.stage === 'import' && Array.isArray(body.parts) ? body.parts.filter(p => String(p?.text || '').trim()) : null;
            if (body.stage === 'import' ? !(parts?.length || (body.doc || '').trim()) : !(body.transcript || '').trim()) {
                return json({ error: body.stage === 'import' ? 'The reference doc is empty.' : 'Transcript is empty.' }, 400, cors);
            }

            let usage;
            try { usage = await usageStatus(env, token); }
            catch (err) { return json({ error: err.message }, 500, cors); }
            if (usage.percent >= 100) return json({ error: `Monthly budget used up. Resets ${usage.resetsOn}.` }, 402, cors);

            // One request per import part (custom_id import-0, import-1, ...), else one request.
            const requests = parts?.length
                ? parts.map((part, index) => ({ custom_id: `import-${index}`, params: messageParams({ ...body, part: { ...part, index, count: parts.length } }) }))
                : [{ custom_id: body.stage, params: messageParams(body) }];
            const big = requests.some(r => r.params.max_tokens > 128000);
            const upstream = await fetch(CLAUDE, {
                method: 'POST',
                headers: big ? { ...claudeHeaders, 'anthropic-beta': OUTPUT_300K_BETA } : claudeHeaders,
                body: JSON.stringify({ requests }),
            });
            return relay(upstream, cors);
        }

        return json({ error: 'Not found' }, 404, cors);
    },
};
