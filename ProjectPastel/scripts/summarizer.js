// ─────────────────────────────────────────────────────────────────────────────
// summarizer.js — editor-only session summarizer (summarizer.html)
// Depends on: api-client.js, auth.js
//
// Flow per campaign (state lives in Supabase summary_jobs, so it survives
// refreshes, closed tabs and other devices):
//   draft   (batch running) -> clarify (editor answers questions)
//   final   (batch running) -> review  (copy / download / save to wiki,
//                                       review + publish wiki page changes,
//                                       review + save private notes update)
//   import  (batch running) -> review  (old reference doc -> wiki page changes
//                                       + cleaned private notes; transcript '')
//   done
// Claude reads the chosen wiki categories as text (scripts/wiki-text.js) and
// proposes line edits to the pages; nothing is published until the editor
// reviews it in "Wiki changes".
// Claude runs as a Message Batch through workers/summarizer; the API key never
// reaches the browser. This page parses results and logs usage.
// ─────────────────────────────────────────────────────────────────────────────

const SUMMARIZER_WORKER_URL = 'https://voidverse-summarizer.hazardousmadness.workers.dev';
const _POLL_MS = 15 * 1000;
const _CAMPAIGN_KEY = 'ppastel-summarizer-campaign';
const _MODEL_KEY = 'ppastel-summarizer-model';
const _IMPORT_PART_CHARS = 40000;
// Past this much page text, only pages mentioned in the session or import part are sent in full.
const _WIKI_FULL_CHARS = 300000;

(async function () {
    // None of this page's boxes hold logins: tell password managers (Bitwarden, 1Password,
    // LastPass) to skip them, including boxes added later by dialogs and cards. Without this
    // Bitwarden badges every field and flags the modal dialogs as "interfering".
    const FIELDS = 'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]), textarea, select';
    const noAutofill = root => {
        const els = root.matches?.(FIELDS) ? [root] : [];
        els.push(...(root.querySelectorAll?.(FIELDS) || []));
        for (const el of els) {
            if (el.hasAttribute('data-bwignore')) continue;
            el.setAttribute('data-bwignore', '');
            el.setAttribute('data-1p-ignore', '');
            el.setAttribute('data-lpignore', 'true');
            el.setAttribute('autocomplete', 'off');
        }
    };
    noAutofill(document);
    new MutationObserver(ms => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1) noAutofill(n); })
        .observe(document.body, { childList: true, subtree: true });

    await auth.init();
    if (!auth.isEditor()) { location.replace('login.html'); return; }
    document.getElementById('nav-editor-guide')?.style.removeProperty('display');
    document.getElementById('nav-summarizer')?.style.removeProperty('display');

    const $ = id => document.getElementById(id);
    const STEPS = ['input', 'wait', 'error', 'clarify', 'review'];
    const RECAP = /recap|summar|session/i;
    const isImport = j => !!j && j.transcript === '';

    let campaign = null;  // { id, name }
    let job = null;       // summary_jobs row
    let pollTimer = null;

    // ── Small helpers ─────────────────────────────────────────────────────────

    const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const time = d => new Date(d).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

    // Only the current step is visible; the stepper shows where the editor is.
    function show(step) {
        STEPS.forEach(s => { $('sum-step-' + s).hidden = s !== step; });
        const n = step === 'input' ? 1 : step === 'clarify' ? 2
            : step === 'review' ? (job?.final_md || isImport(job) ? 4 : 3)
            : (job?.stage === 'final' ? 2 : 1);   // waiting / error
        document.querySelectorAll('#sum-stepper li').forEach(li => {
            const i = Number(li.dataset.n);
            li.classList.toggle('is-current', i === n);
            li.classList.toggle('is-done', i < n);
            li.toggleAttribute('aria-current', i === n);
        });
    }

    // Tabs inside a step: a .sum-tabgroup holds .sum-tab buttons (data-pane) and .sum-pane panels.
    function selectTab(group, paneId) {
        group.querySelectorAll('.sum-tab').forEach(t => {
            const on = t.dataset.pane === paneId;
            t.classList.toggle('is-active', on);
            t.setAttribute('aria-selected', on);
        });
        group.querySelectorAll('.sum-pane').forEach(p => { p.hidden = p.id !== paneId; });
    }
    document.addEventListener('click', e => {
        const tab = e.target.closest('.sum-tab');
        if (tab?.dataset.pane) selectTab(tab.closest('.sum-tabgroup'), tab.dataset.pane);
    });
    const firstTab = group => selectTab(group, group.querySelector('.sum-tab').dataset.pane);

    function note(id, text, isError) {
        const el = $(id);
        el.textContent = text || '';
        el.hidden = !text;
        el.classList.toggle('login-error', !!isError);
    }

    // Tells the editor a batch finished even if this tab is in the background.
    const _baseTitle = document.title;
    function notifyDone(text) {
        if (!document.hidden) return;
        document.title = '✓ ' + text + ' — ' + _baseTitle;
        try { if (Notification.permission === 'granted') new Notification('Voidverse Summarizer', { body: text, icon: 'favicon.ico' }); }
        catch { /* not supported */ }
    }
    document.addEventListener('visibilitychange', () => { if (!document.hidden) document.title = _baseTitle; });
    function askNotify() {
        try { if (Notification.permission === 'default') Notification.requestPermission(); } catch { /* not supported */ }
    }

    // Click handler that keeps the button disabled while its work runs, so a double click
    // (or a click on a stale button) can never act twice.
    function guarded(btn, fn) {
        btn.addEventListener('click', async e => {
            if (btn.disabled) return;
            btn.disabled = true;
            try { await fn(e); } finally { btn.disabled = false; }
        });
    }

    function friendly(msg) {
        if (/credit balance is too low/i.test(msg)) return 'Monthly API credits are used up. They refresh with your next Max billing cycle.';
        if (/overloaded|rate.?limit/i.test(msg)) return 'Claude is busy right now. Try again in a minute.';
        return msg;
    }

    // ── Worker calls ──────────────────────────────────────────────────────────

    async function call(path, body) {
        const s = await API.getSession();
        if (!s) { location.replace('login.html'); throw new Error('Signed out'); }
        const res = await fetch(SUMMARIZER_WORKER_URL + path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.access_token },
            body: JSON.stringify(body || {}),
        });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            // Worker errors: { error: "..." }. Claude errors relayed: { error: { message } }.
            throw new Error(friendly(err.error?.message || err.error || `Request failed (${res.status})`));
        }
        return res;
    }

    function refreshUsage() {
        return call('/usage').then(r => r.json()).then(u => {
            $('sum-usage-bar').value = u.percent;
            $('sum-usage-text').textContent = `${Math.round(u.percent)}% of this month's credits used · resets ${u.resetsOn}`;
        }).catch(e => { $('sum-usage-text').textContent = 'Usage unavailable: ' + e.message; });
    }

    function boundPages(pages, haystack) {
        if (pages.reduce((n, p) => n + p.text.length, 0) <= _WIKI_FULL_CHARS) return pages;
        return pages.map(p => SummarizerEdits.mentioned(p.name, haystack) ? p : { ...p, omitted: true });
    }
    const toWire = pages => pages.map(({ key, name, subtitle, category, text, layout, omitted }) => omitted
        ? { key, name, subtitle, category, omitted: true, text: '', layout: [] }
        : { key, name, subtitle, category, text, layout });

    // Submits one stage as a batch. `from` is the state the job must still be in:
    // claiming it first means a second tab (or double click) can never submit
    // the same stage twice and double-bill.
    async function submit(stage, from, extra) {
        if (job.campaign_id !== campaign?.id) return;   // never mix one campaign's run with another's pages
        if (stage === 'final' && wrongCampaignHeld()) throw new Error('Confirm the campaign first (see the warning above).');
        const claimed = await API.claimSummaryJob(job.id, from, { stage, status: 'submitting', error: null });
        if (!claimed) { job = await API.getSummaryJob(job.id); render(); return; }
        job = claimed;
        try {
            const imp = stage === 'import';
            const [ref, ctx] = await Promise.all([API.getCampaignReference(campaign.id), wikiContext()]);
            // Pages keep their real text in wiki_base even when omitted from the request (stale check).
            const pages = stage === 'final' ? boundPages(ctx.pages, job.transcript + '\n' + (extra?.draft || job.draft || '')) : ctx.pages;
            const docParts = imp ? SummarizerEdits.splitDoc(job.reference_base, _IMPORT_PART_CHARS) : null;
            const batch = await (await call('/submit', {
                stage, transcript: job.transcript, notes: ref.content,
                campaign: campaign.name, other_campaigns: camps.filter(c => c.id !== campaign.id).map(c => c.name),
                ...(imp ? { parts: docParts.map(text => ({ text, wiki: toWire(boundPages(ctx.pages, text)) })) } : { wiki: toWire(pages) }),
                categories: ctx.categories, category_props: ctx.category_props, all_categories: ctx.all_categories, model: job.model_choice, fallback: job.use_fallback, ...extra,
            })).json();
            // reference_base / wiki_base = the exact text the final (or import) pass numbered; its line edits refer to it.
            API.logRunEvent(job.id, 'submit', {
                stage, model: job.model_choice, fallback: !!job.use_fallback, batch_id: batch.id,
                parts: imp ? docParts.length : 1, pages_total: ctx.pages.length,
                pages_names_only: imp ? Math.max(0, ...docParts.map(t => boundPages(ctx.pages, t).filter(x => x.omitted).length)) : pages.filter(x => x.omitted).length,
                input_chars: imp ? (job.reference_base || '').length : (job.transcript || '').length,
            });
            job = await API.updateSummaryJob(job.id, {
                status: 'running', batch_id: batch.id,
                reference_base: imp ? job.reference_base : ref.content.trim(),
                ...(stage === 'draft' ? {} : { wiki_base: pages }),
            });
        } catch (e) {
            API.logRunEvent(job.id, 'error', { stage, message: e.message });
            job = await API.updateSummaryJob(job.id, { status: 'error', error: e.message });
        }
        render();
    }

    // ── Batch polling ─────────────────────────────────────────────────────────

    function schedulePoll(delay = _POLL_MS) {
        clearTimeout(pollTimer);
        if (job?.status === 'running') pollTimer = setTimeout(poll, delay);
        else if (['new', 'submitting', 'processing'].includes(job?.status)) {
            // Another tab (or this one) is mid-step: re-read the job shortly.
            const id = job.id;
            pollTimer = setTimeout(async () => {
                if (job?.id !== id) return;
                job = await API.getSummaryJob(id).catch(() => job);
                render();
            }, 10 * 1000);
        }
    }

    let polling = false;
    async function poll() {
        const j = job;
        if (!j || j.status !== 'running' || polling) return;
        polling = true;
        try {
            const batch = await (await call('/status', { batch_id: j.batch_id })).json();
            $('sum-wait-status').textContent = `Submitted ${time(batch.created_at)} · last checked ${time(Date.now())}`;
            if (etaTimer && batch.created_at) etaStart = new Date(batch.created_at).getTime();
            if (batch.processing_status !== 'ended') { schedulePoll(); return; }

            // Claim the finished batch so only one tab processes it.
            const claimed = await API.claimSummaryJob(j.id, { status: 'running', batch_id: j.batch_id }, { status: 'processing' });
            if (!claimed) { job = await API.getSummaryJob(j.id); render(); return; }
            const secs = ((batch.ended_at ? new Date(batch.ended_at) : Date.now()) - new Date(batch.created_at)) / 1000;
            if (secs > 0) saveTiming({ stage: j.stage, model: j.model_choice, ratio: secs / baseEstimate(j.stage, j.model_choice, jobChars(j)) });
            const [out] = await Promise.all([processBatch(claimed), completeEta()]);
            if (job?.id === j.id) {
                job = out;
                render();
                notifyDone(out.status === 'error' ? 'Summary run failed'
                    : out.status === 'running' ? 'Draft done, writing final summary'
                    : out.stage === 'clarify' ? 'Draft ready, questions waiting' : 'Final summary ready');
            }
        } catch (e) {
            // Network hiccup: keep polling, just show it.
            $('sum-wait-status').textContent = `Check failed (${e.message}) — retrying.`;
            schedulePoll();
        } finally { polling = false; }
    }

    // Every result line, in part order (import-0, import-1, ...).
    async function fetchResults(batchId) {
        const num = o => +(/-(\d+)$/.exec(o.custom_id || '')?.[1] || 0);
        return (await (await call('/results', { batch_id: batchId })).text()).split('\n').filter(l => l.trim())
            .map(l => JSON.parse(l)).sort((a, b) => num(a) - num(b)).map(o => ({ ...o.result, custom_id: o.custom_id }));
    }

    // Logs usage for a succeeded result. message_id makes repeats a no-op.
    async function logResult(stage, result, jobId, customId) {
        if (result.type !== 'succeeded') return;
        await API.logAiUsage(stage, result.message, { job_id: jobId, custom_id: customId })
            .catch(e => console.warn('[summarizer] usage log failed', e));
        refreshUsage();
    }

    async function processBatch(j) {
        try { return await handleResult(j, await fetchResults(j.batch_id)); }
        catch (e) {
            // Couldn't read results: release the claim so the next check retries.
            await API.updateSummaryJob(j.id, { status: 'running' });
            throw e;
        }
    }

    // One card per existing page: Claude may return several items for the same page.
    // Their line numbers all refer to the same snapshot, so the edit lists just concatenate.
    function mergePages(list) {
        const out = [], seen = new Map();
        for (const p of list || []) {
            if (p.page && seen.has(p.page)) seen.get(p.page).edits.push(...p.edits);
            else { const c = { ...p, edits: [...(p.edits || [])] }; out.push(c); if (p.page) seen.set(p.page, c); }
        }
        return out;
    }

    // Turns a batch result into the job's next state.
    async function handleResult(j, results) {
        const fail = error => { API.logRunEvent(j.id, 'error', { stage: j.stage, message: error }); return API.updateSummaryJob(j.id, { status: 'error', error }); };
        API.logRunEvent(j.id, 'result', { stage: j.stage, parts: results.map(r => ({
            custom_id: r.custom_id, type: r.type, stop_reason: r.message?.stop_reason || null,
            output_tokens: r.message?.usage?.output_tokens || 0,
            error: r.type === 'errored' ? (r.error?.error?.message || r.error?.message || '') : undefined })) });
        if (j.stage === 'import') return handleImport(j, results, fail);
        const result = results[0];
        if (result.type !== 'succeeded') {
            return fail(result.type === 'errored'
                ? friendly(result.error?.error?.message || result.error?.message || 'Claude returned an error.')
                : `The request ${result.type} before Claude finished. Try again.`);
        }
        const msg = result.message;
        await logResult(j.stage, result, j.id, result.custom_id);

        if (msg.stop_reason === 'refusal') {
            if (j.use_fallback) return fail('Both the main and the fallback model declined this transcript.');
            // Remember it: "Try again" (and every later step of this run) uses the fallback model.
            API.logRunEvent(j.id, 'error', { stage: j.stage, message: 'refusal: retrying on fallback model' });
            return API.updateSummaryJob(j.id, {
                status: 'error', use_fallback: true,
                error: 'Claude declined to process this transcript. "Try again" will retry on a different Claude model.',
            });
        }
        if (msg.stop_reason === 'max_tokens') return fail('Output hit the length limit before finishing. Try splitting the transcript into parts.');

        let data;
        try { data = JSON.parse(msg.content.filter(b => b.type === 'text').map(b => b.text).join('')); }
        catch { return fail('Claude returned an unreadable result. Try again.'); }

        if (j.stage === 'draft') {
            const clar = data.clarifications || [];
            const next = await API.updateSummaryJob(j.id, {
                stage: 'clarify', status: 'ready', draft: data.summary_markdown,
                clarifications: clar, answers: clar.map(() => ''),
                ...(data.campaign_match ? { campaign_check: data.campaign_match } : {}),
            });
            // Nothing to ask: go straight to the final pass, but only while this campaign is
            // still the one on screen (submit reads the shown campaign's notes and pages), and
            // never when Claude thinks this is another campaign's session.
            if (!clar.length && campaign?.id === j.campaign_id && data.campaign_match?.verdict !== 'mismatch') {
                job = next;
                await submit('final', { stage: 'clarify', status: 'ready' }, { draft: next.draft, answers: [] });
                return job;
            }
            return next;
        }
        return API.updateSummaryJob(j.id, {
            stage: 'review', status: 'ready',
            // reference_edits: a final batch submitted by the previous worker version, still running at deploy.
            summary_edits: data.summary_edits || [], reference_edits: data.notes_edits || data.reference_edits || [],
            page_edits: mergePages(data.page_edits), wiki_applied: {},
            final_md: null, reference_proposed: null,
        });
    }

    // An import is one request per doc part; all parts are merged into one review.
    async function handleImport(j, results, fail) {
        for (const r of results) await logResult(j.stage, r, j.id, r.custom_id);
        const n = results.length, label = k => n > 1 ? ` (part ${k + 1} of ${n})` : '';
        for (const [k, r] of results.entries()) {
            if (r.type !== 'succeeded') {
                return fail((r.type === 'errored'
                    ? friendly(r.error?.error?.message || r.error?.message || 'Claude returned an error.')
                    : `The request ${r.type} before Claude finished. Try again.`) + label(k));
            }
        }
        if (results.some(r => r.message.stop_reason === 'refusal')) {
            if (j.use_fallback) return fail('Both the main and the fallback model declined this transcript.');
            API.logRunEvent(j.id, 'error', { stage: j.stage, message: 'refusal: retrying on fallback model' });
            return API.updateSummaryJob(j.id, {
                status: 'error', use_fallback: true,
                error: 'Claude declined to process this transcript. "Try again" will retry on a different Claude model.',
            });
        }
        const big = results.findIndex(r => r.message.stop_reason === 'max_tokens');
        if (big >= 0) return fail(`${n > 1 ? `Part ${big + 1} of ${n} of the doc` : 'The doc'} was still too long for one run. `
            + 'Split that part of the doc into smaller pieces (blank lines between entries help), then import again.');
        const datas = [];
        for (const [k, r] of results.entries()) {
            try { datas.push(JSON.parse(r.message.content.filter(b => b.type === 'text').map(b => b.text).join(''))); }
            catch { return fail('Claude returned an unreadable result. Try again.' + label(k)); }
        }
        const page_edits = SummarizerEdits.mergePageEdits(datas.map(d => d.page_edits || []));
        const notes = SummarizerEdits.mergeSections(datas.map(d => d.notes_text || '')).trim();
        // The cleaned notes become one change that replaces the whole old doc, so the
        // usual private notes review (tick / edit / save / skip) handles them.
        const base = j.reference_base || '';
        const reason = 'Cleaned private notes from the import (replaces the old doc)';
        const lines = base ? base.split('\n').length : 0;
        return API.updateSummaryJob(j.id, {
            stage: 'review', status: 'ready', page_edits, wiki_applied: {},
            reference_edits: !notes || notes === base ? []
                : [lines ? { op: 'replace', line: 1, end_line: lines, text: notes, reason } : { op: 'insert_after', line: 0, end_line: 0, text: notes, reason }],
            reference_proposed: null,
        });
    }

    // ── Markdown -> wiki blocks / HTML (shared with the page editing, scripts/wiki-text.js) ──

    const mdToBlocks = WikiText.mdToBlocks;
    const renderMd = md => WikiText.blocksToHtml(mdToBlocks(md || ''));
    const titleOf  = md => (/^#\s+(.+)$/m.exec(md || '')?.[1] || '').replace(/[*`_]/g, '').trim();

    // ── Render current job ────────────────────────────────────────────────────

    function render() {
        clearTimeout(pollTimer);
        stopWave();
        stopEta();
        if (!job) { show('input'); return; }
        const stale = Date.now() - new Date(job.updated_at) > 2 * 60 * 1000;
        if (job.status === 'processing' && stale) {
            // A tab died mid-processing: hand it back to polling (usage logging is deduped).
            API.claimSummaryJob(job.id, { status: 'processing', updated_at: job.updated_at }, { status: 'running' })
                .then(async r => { job = r || await API.getSummaryJob(job.id); render(); })
                .catch(() => schedulePoll());
            return;
        }
        if ((job.status === 'submitting' || job.status === 'new') && stale) {
            // ponytail: a tab died mid-submit; the batch may or may not exist. Retrying
            // can double-bill that one request. Fix by tagging custom_id with job.id and
            // listing batches, if it ever happens in practice.
            job.status = 'error';
            job.error = 'The submission was interrupted. Check the Console usage page, then try again if needed.';
        }
        if (job.status === 'error') {
            $('sum-error-text').textContent = job.error || 'Unknown error.';
            show('error');
        } else if (['running', 'submitting', 'processing', 'new'].includes(job.status)) {
            const parts = job.stage === 'import' ? SummarizerEdits.splitDoc(job.reference_base || '', _IMPORT_PART_CHARS).length : 0;
            $('sum-wait-title').textContent = job.stage === 'import' ? (parts > 1 ? `Importing the reference doc (${parts} parts, run together)…` : 'Importing the reference doc…')
                : job.stage === 'draft' ? 'Summarization in progress…' : 'Applying your answers…';
            $('sum-wait-status').textContent = 'Checking…';
            show('wait');
            startWave();
            startEta();
            schedulePoll(0);
        } else if (job.stage === 'clarify') {
            renderClarify();
        } else if (job.stage === 'review') {
            renderReview();
        } else {
            show('input');
        }
    }

    // ── Progress estimate while a batch runs ──────────────────────────────────
    // Fills over the estimated time but never reaches 100% on its own; it only completes
    // when the batch has really finished. The estimate learns from this browser's past runs.

    const _TIMING_KEY = 'ppastel-summarizer-timing';
    let etaTimer = null, etaStart = Date.now(), etaEst = 180;

    function readTimings() { try { return JSON.parse(localStorage.getItem(_TIMING_KEY)) || []; } catch { return []; } }
    function saveTiming(rec) {
        try { localStorage.setItem(_TIMING_KEY, JSON.stringify([...readTimings(), rec].slice(-20))); } catch { /* private mode */ }
    }

    // Rough seconds for a batch of this size, before any learning (about 4 min for a 140 KB transcript).
    function baseEstimate(stage, model, chars) {
        const k = chars / 1000, fast = model === 'sonnet' ? 0.7 : 1;
        return (stage === 'draft' ? 90 + k * 1.1 : 70 + k * 0.7) * fast;
    }
    const jobChars = j => (j.transcript || '').length + (j.reference_base || '').length
        + (j.stage === 'final' ? (j.draft || '').length : 0);

    function estimateSeconds(j) {
        const base = baseEstimate(j.stage, j.model_choice, jobChars(j));
        const r = readTimings().filter(t => t.stage === j.stage && t.model === j.model_choice).map(t => t.ratio).sort((a, b) => a - b);
        const ratio = r.length ? Math.min(4, Math.max(0.3, r[Math.floor(r.length / 2)])) : 1;
        return Math.max(45, base * ratio);
    }

    const fmtClock = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
    const fmtMin = s => s < 90 ? 'a minute' : `${Math.round(s / 60)} minutes`;

    function tickEta() {
        const e = (Date.now() - etaStart) / 1000;
        const p = Math.min(0.98, 0.98 * (1 - Math.exp(-2.6 * e / etaEst)));
        $('sum-eta-fill').style.width = (p * 100).toFixed(1) + '%';
        $('sum-eta-text').textContent = e > etaEst * 1.2
            ? `Taking a little longer than usual · ${fmtClock(e)} so far`
            : `Usually about ${fmtMin(etaEst)} · ${fmtClock(e)} so far`;
    }
    function startEta() {
        etaEst = estimateSeconds(job);
        etaStart = new Date(job.updated_at).getTime() || Date.now();   // refined from the batch's own start time on first check
        $('sum-eta-fill').style.transition = 'none';
        $('sum-eta-fill').style.width = '0%';
        void $('sum-eta-fill').offsetWidth;
        $('sum-eta-fill').style.transition = '';
        tickEta();
        etaTimer = setInterval(tickEta, 500);
    }
    function stopEta() { clearInterval(etaTimer); etaTimer = null; }

    // The batch really finished: fill the rest, give it a moment to show, then move on.
    function completeEta() {
        stopEta();
        $('sum-eta-fill').style.width = '100%';
        $('sum-eta-text').textContent = 'Done!';
        return new Promise(r => setTimeout(r, 1100));
    }

    // ── Waiting indicator: rotating silly phrases in a letter wave ────────────

    const WAVE_PHRASES = [
        'Rolling for Insight',
        'Reading the transcript (again)',
        'Looking up how to spell that town',
        'Fact-checking the bard',
        'Consulting the campaign archives',
        'Jacking into the transcript',
        'Untangling crosstalk',
        'Spell-checking NPC names',
        'Bribing the scribe',
        'Asking the dice nicely',
        'Sharpening quills',
        'Separating table talk from lore',
        'Following the plot threads',
        'Arguing with the timeline',
        'Checking who stabbed whom',
        'Inking the chronicle',
        'Rereading the cliffhanger',
        'Herding the party into order',
        'Making a Perception check',
        'Brewing a potion of Clarity',
        'Writing it all down, carefully',
        'Skipping the snack break',
        'Ignoring the pizza order',
        'Figuring out who said "wait, what?"',
        'Rerolling a natural 1',
        'Counting the loot twice',
        'Remembering every NPC the party adopted',
        'Filing the rules debate under "later"',
        'Waiting for the GM to stop laughing',
        'Taking notes the players forgot to',
        'Translating "I attack the darkness"',
        'Pretending that plan was always the plan',
        'Untying the knot of side quests',
        'Resolving the inter-party argument (on paper)',
        'Counting the bard\'s spell slots',
        'Mapping the dungeon from memory',
        'Checking for mimics',
        'Calculating attacks of opportunity',
        'Identifying the cursed item',
        'Pathfinding through Golarion',
        'Tallying the action economy',
        'Sorting the bag of holding',
        'Reading the fine print on the wish',
        'Interrogating the tavern keeper',
        'Asking the owlbear to hold still',
        'Escaping the Shadowfell paperwork',
        'Restocking the healing potions',
        'Navigating the Camarilla politics',
        'Tracking the Masquerade breaches',
        'Measuring everyone\'s Hunger',
        'Keeping the Prince informed',
        'Counting who owes whom a boon',
        'Checking for frenzy',
        'Ignoring the Nosferatu in the vents',
        'Avoiding sunrise',
        'Consulting the Primogen',
        'Calming the Garou\'s Rage',
        'Bending reality, Mage-style (gently)',
        'Remembering the Changeling\'s true name',
        'Hunting the hunters',
        'Rolling Sanity (and failing)',
        'Not reading the Necronomicon aloud',
        'Investigating the strange library',
        'Researching suspicious cults',
        'Steadying the Investigator\'s hands',
        'Pulling one more block from the tower',
        'Lighting the last of ten candles',
        'Counting the Delta Green redactions',
        'Hiding from the Unnatural',
        'Checking the Mothership oxygen gauge',
        'Panicking calmly, Mothership-style',
        'Reading the Kult fine print',
        'Searching the folklore of the Vaesen',
        'Paying the Shadowrun fixer',
        'Checking the Cyberpunk RED street cred',
        'Plotting a Traveller jump route',
        'Refueling at the starport',
        'Running from the Xenomorph',
        'Recalibrating the Lancer mech',
        'Charting a course through the Expanse',
        'Rolling Star Wars destiny points',
        'Plotting a Starfinder drift jump',
        'Filing a Paranoia report (Friend Computer is watching)',
        'Denying all treason, citizen',
        'Engaging the Blades in the Dark heist',
        'Adding a flashback',
        'Clocking the faction tick',
        'Hunting the Monster of the Week',
        'Marking experience',
        'Rolling plus Weird',
        'Labeling the teen heroes of Masks',
        'Shuffling the Fiasco dice',
        'Drawing from the Deck of Fate',
        'Invoking an Aspect',
        'Counting GURPS skill points',
        'Shuffling the Savage Worlds initiative cards',
        'Exploding the dice (Savage Worlds style)',
        'Biking through Kids on Bikes town',
        'Pulling a Honey Heist',
        'Wandering through Wanderhome',
        'Navigating the Woodland of Root',
        'Questing for Pendragon glory',
        'Honoring the Legend of the Five Rings',
        'Stunting, Exalted-style',
        'Burning a Burning Wheel Belief',
        'Surviving a Warhammer Fantasy critical hit',
        'Defacing the Mörk Borg zine',
        'Picking a 13th Age icon',
        'Taking a Dungeon World move',
        'Adding an Alien RPG stress die',
    ];
    let waveTimer = null;

    function setWave(text) {
        const el = $('sum-wave');
        // Spaces stay plain text so long phrases can wrap on phones.
        el.innerHTML = [...text + '…'].map((ch, i) => ch === ' ' ? ' '
            : `<span style="animation-delay:${(i * 0.06).toFixed(2)}s">${esc(ch)}</span>`).join('');
    }

    function startWave() {
        if (waveTimer) return;
        let last = -1;
        const next = () => {
            let i;
            do { i = Math.floor(Math.random() * WAVE_PHRASES.length); } while (i === last);
            last = i;
            setWave(WAVE_PHRASES[i]);
        };
        next();
        waveTimer = setInterval(next, 9000);
    }

    function stopWave() { clearInterval(waveTimer); waveTimer = null; }

    // ── Campaign + reference doc ──────────────────────────────────────────────

    let refSaved = '';   // text as last saved, to detect unsaved edits in the dialog

    async function loadReference() {
        const ref = await API.getCampaignReference(campaign.id);
        refSaved = ref.content;
        $('sum-ref-text').value = ref.content;
        $('sum-ref-title').textContent = `Private notes — ${campaign.name}`;
        $('sum-ref-status').textContent = ref.content
            ? `· ${(ref.content.length / 1024).toFixed(1)} KB`
            : '· none yet';
        const versions = await API.getCampaignReferenceVersions(campaign.id);
        $('sum-ref-versions').innerHTML = versions.length
            ? versions.map(v => `<option value="${v.id}">${new Date(v.created_at).toLocaleString()}</option>`).join('')
            : '<option value="">No earlier versions</option>';
        $('sum-ref-versions').dataset.versions = JSON.stringify(versions);
    }

    // The page stays behind the spinner (wiki-pending) until the campaign's notes,
    // categories and open run are all loaded, so it appears in one piece.
    // hold: leave it hidden for the caller to reveal (startup also waits for usage).
    const pageEl = document.querySelector('.sum-page');
    async function selectCampaign(id, hold = false) {
        pageEl.classList.add('wiki-pending');
        try { await loadCampaign(id); }
        finally { if (!hold) pageEl.classList.remove('wiki-pending'); }
    }
    const runLabel = () => `Summarize for ${campaign.name}`;
    async function loadCampaign(id) {
        const camps = await API.getCampaigns();
        const c = camps.find(x => x.id === id) || camps[0];
        if (!c) { note('sum-input-err', 'Create a campaign in the wiki first.', true); return; }
        campaign = { id: c.id, name: c.name };
        $('sum-campaign').value = c.id;
        try { localStorage.setItem(_CAMPAIGN_KEY, c.id); } catch { /* private mode */ }
        const url = new URL(location.href);
        url.searchParams.set('campaign', c.id);
        history.replaceState(null, '', url);

        note('sum-ref-msg', '');
        $('sum-camp-warn').hidden = true;
        $('sum-run').textContent = runLabel();
        $('sum-pages-title').textContent = `Wiki changes — ${c.name}`;
        $('sum-pages-publish').textContent = `Publish all ticked to ${c.name}`;
        const [, , open] = await Promise.all([loadReference(), loadWikiCats(), API.getOpenSummaryJob(c.id)]);
        if (campaign.id !== c.id) return;   // another campaign was picked while this one loaded
        job = open;
        render();
    }

    // ── Wiki categories the summarizer reads and edits ────────────────────────
    // Chosen per campaign; recap categories are never offered.

    let campCats = [];   // this campaign's categories, recaps left out
    let catIds = [];     // the chosen ones

    async function loadWikiCats() {
        const ref = await API.getCampaignReference(campaign.id);
        campCats = (await API.getCategories(campaign.id)).filter(c => !RECAP.test(c.name));
        catIds = ref.category_ids
            ? ref.category_ids.filter(id => campCats.some(c => c.id === id))
            : campCats.filter(c => /character|npc|location|place|faction|people|creature/i.test(c.name)).map(c => c.id);   // first-time guess
        renderWikiCats();
    }

    function renderWikiCats() {
        $('sum-cats-list').innerHTML = campCats.length
            ? campCats.map(c => `<label class="sum-cat"><input type="checkbox" value="${c.id}"${catIds.includes(c.id) ? ' checked' : ''}> ${esc(c.name)}</label>`).join('')
            : '<p class="sum-hint">This campaign has no wiki categories yet.</p>';
        $('sum-cats-count').textContent = `${catIds.length} of ${campCats.length}`;
    }

    async function saveWikiCats(ids) {
        catIds = ids;
        renderWikiCats();
        note('sum-cats-msg', '');
        try { await API.saveCampaignCategories(campaign.id, ids); }
        catch (e) { note('sum-cats-msg', 'Not saved: ' + e.message, true); }
    }
    // Id of the named category, creating (and ticking) it if it doesn't exist yet.
    async function ensureCategory(name) {
        name = (name || '').trim();
        if (!name) throw new Error('Give the category a name.');
        const have = campCats.find(c => c.name.toLowerCase() === name.toLowerCase());
        if (have) return have.id;
        if (RECAP.test(name)) throw new Error('Recap categories can\'t hold pages here. Pick another name.');
        const sort_order = (await API.getCategories(campaign.id)).reduce((m, c) => Math.max(m, c.sort_order ?? -1), -1) + 1;
        const row = await API.createCategory(campaign.id, { name, sort_order });
        campCats.push(row);
        await saveWikiCats([...catIds, row.id]);
        return row.id;
    }
    guarded($('sum-cats-add'), async () => {
        try { await ensureCategory($('sum-cats-new').value); $('sum-cats-new').value = ''; note('sum-cats-msg', ''); }
        catch (e) { note('sum-cats-msg', e.message, true); }
    });
    $('sum-cats-new').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('sum-cats-add').click(); } });
    $('sum-cats-list').addEventListener('change', () =>
        saveWikiCats([...$('sum-cats-list').querySelectorAll('input:checked')].map(cb => cb.value)));
    $('sum-cats-all').addEventListener('click', () => saveWikiCats(campCats.map(c => c.id)));
    $('sum-cats-none').addEventListener('click', () => saveWikiCats([]));

    // The chosen categories' pages as text: [{ key, id, name, subtitle, category, text, rich }].
    // rich = line numbers whose HTML has formatting a rewrite would lose (links, colour...).
    async function wikiContext() {
        const cats = campCats.filter(c => catIds.includes(c.id));
        const names = new Map(cats.map(c => [c.id, c.name]));
        const pages = await API.getWikiPages(cats.map(c => c.id));
        // Property keys of each category's page layout (new pages copy it), from its first page that has one.
        const category_props = {};
        for (const p of pages) {
            const name = names.get(p.category_id);
            if (!(name in category_props) && WikiText.hasLayout(p.blocks)) category_props[name] = WikiText.layoutKeys(p.blocks);
        }
        return {
            categories: cats.map(c => c.name), category_props, all_categories: campCats.map(c => c.name),
            pages: pages.map((p, i) => {
                const L = WikiText.toLines(p.blocks);
                return {
                    key: 'P' + (i + 1), id: p.id, name: p.name, subtitle: p.subtitle || '', category: names.get(p.category_id),
                    text: L.text, layout: L.layout, rich: L.units.flatMap((u, j) => u.rich ? [j + 1] : []),
                };
            }),
        };
    }

    const camps = await API.getCampaigns();
    $('sum-campaign').innerHTML = camps.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
    $('sum-campaign').addEventListener('change', e => selectCampaign(e.target.value));

    // ── Reference doc dialog ──────────────────────────────────────────────────

    const refDialog = $('sum-ref-dialog');
    const refDirty = () => !$('sum-ref-view-text').hidden && $('sum-ref-text').value.trim() !== refSaved.trim();

    // Claude's proposed reference changes are "pending" until the editor saves or skips them.
    // reference_proposed is null while pending; once handled it holds the text that was saved.
    const refPending = () => !!job && job.stage === 'review' && (!!job.final_md || isImport(job))
        && (job.reference_edits || []).length > 0 && job.reference_proposed == null;

    function refView(view) {
        $('sum-ref-view-changes').hidden = view !== 'changes';
        $('sum-ref-view-text').hidden = view !== 'text';
        $('sum-ref-tab-changes').classList.toggle('is-active', view === 'changes');
        $('sum-ref-tab-text').classList.toggle('is-active', view === 'text');
    }
    $('sum-ref-views').addEventListener('click', e => {
        const v = e.target.closest('[data-view]')?.dataset.view;
        if (!v || (v === 'changes' && $('sum-ref-view-changes').hidden === false)) return;
        if (v === 'changes' && refDirty() && !confirm('You have unsaved changes in the full text.\n\nSwitch without saving them?')) return;
        refView(v);
    });

    // view: 'changes' | 'text'; default = the proposed changes when there are any waiting.
    async function openRef(view) {
        if (!campaign || refDialog.open) return;
        note('sum-ref-msg', ''); note('sum-ref-apply-msg', '');
        const showChanges = refPending();
        $('sum-ref-tab-changes').hidden = !showChanges;
        if (showChanges) {
            renderEditList('sum-diff-reference', 'sum-ref-changes-count', job.reference_base || '', job.reference_edits, 'reference');
        }
        refView(showChanges && view !== 'text' ? 'changes' : 'text');
        refDialog.showModal();
        history.replaceState(null, '', location.pathname + location.search + '#reference');
    }

    // Esc, ✕ and any other close route go through here so unsaved edits aren't lost by accident.
    function closeRef() {
        if (refDirty() && !confirm('You have unsaved changes to the private notes.\n\nClose without saving them?')) return;
        $('sum-ref-text').value = refSaved;
        refDialog.close();
    }

    $('sum-ref-open').addEventListener('click', () => openRef());
    $('sum-ref-review-open').addEventListener('click', () => openRef('changes'));
    $('sum-ref-close').addEventListener('click', closeRef);
    refDialog.addEventListener('cancel', e => { e.preventDefault(); closeRef(); });
    refDialog.addEventListener('close', () => { history.replaceState(null, '', location.pathname + location.search); updateRefOut(); });

    // Step 4 → "Reference doc" tab: what is waiting, what is done.
    function updateRefOut() {
        if (!job || (!job.final_md && !isImport(job))) return;
        const n = (job.reference_edits || []).length;
        const tab = $('sum-tab-ref-out');
        if (!n) {
            tab.textContent = 'Private notes';
            $('sum-ref-out-status').textContent = 'Claude proposed no changes to the private notes this time.';
            $('sum-ref-review-open').hidden = true;
        } else if (job.reference_proposed == null) {
            tab.textContent = `Private notes (${n} to review)`;
            $('sum-ref-out-status').textContent = `${n} proposed change${n === 1 ? '' : 's'} waiting for your review.`;
            $('sum-ref-review-open').hidden = false;
        } else {
            tab.textContent = 'Private notes ✓';
            $('sum-ref-out-status').textContent = 'Private notes changes are done. You can still edit the full text from the Private notes button at the top.';
            $('sum-ref-review-open').hidden = true;
        }
    }

    // Save the ticked changes (applied to the version Claude saw), or skip them.
    async function finishRefChanges(skip) {
        const msg = 'sum-ref-apply-msg';
        $('sum-ref-apply').disabled = $('sum-ref-skip').disabled = true;
        try {
            if (skip) {
                if (!confirm('Skip all of Claude\'s proposed private notes changes?\n\nThe private notes stay as they are.')) return;
                job = await API.updateSummaryJob(job.id, { reference_proposed: refSaved });
            } else {
                const picked = [...document.querySelectorAll('#sum-diff-reference input[data-kind="reference"]:checked')]
                    .map(cb => job.reference_edits[cb.dataset.i]);
                if (!picked.length) { note(msg, 'No changes are ticked. Tick some, or use "Skip these changes".', true); return; }
                const text = SummarizerEdits.apply(job.reference_base || '', picked).text.trim();
                // Line edits were made against reference_base; warn if the doc was edited since.
                const current = (await API.getCampaignReference(campaign.id)).content.trim();
                if (current !== (job.reference_base || '') && !confirm('The private notes differ from the text this run started from.\n\n'
                    + 'Saving replaces it with the original plus your ticked changes, so those later edits would be lost '
                    + '(the old version is still kept in history). Save anyway?')) return;
                await API.saveCampaignReference(campaign.id, text);
                job = await API.updateSummaryJob(job.id, { reference_proposed: text });
                await loadReference();
            }
            API.logRunEvent(job.id, 'notes', { action: skip ? 'skipped' : 'saved', ticked: skip ? 0 : document.querySelectorAll('#sum-diff-reference input[data-kind="reference"]:checked').length, of: job.reference_edits.length });
            refDialog.close();
        } catch (e) { note(msg, e.message, true); }
        finally { $('sum-ref-apply').disabled = $('sum-ref-skip').disabled = false; }
    }
    $('sum-ref-apply').addEventListener('click', () => finishRefChanges(false));
    $('sum-ref-skip').addEventListener('click', () => finishRefChanges(true));
    const tickAll = on => document.querySelectorAll('#sum-diff-reference input:not(:disabled)').forEach(cb => { cb.checked = on; });
    $('sum-ref-all').addEventListener('click', () => tickAll(true));
    $('sum-ref-none').addEventListener('click', () => tickAll(false));

    $('sum-ref-file').addEventListener('change', async e => {
        const f = e.target.files[0];
        if (f) $('sum-ref-text').value = await f.text();
    });

    async function saveReference(text, msgId) {
        await API.saveCampaignReference(campaign.id, text);
        await loadReference();
        note(msgId, `Saved ${time(Date.now())}. The previous version was kept.`);
    }

    guarded($('sum-ref-save'), () =>
        saveReference($('sum-ref-text').value.trim(), 'sum-ref-msg').catch(e => note('sum-ref-msg', e.message, true)));

    $('sum-ref-restore').addEventListener('click', () => {
        const versions = JSON.parse($('sum-ref-versions').dataset.versions || '[]');
        const v = versions.find(x => x.id === $('sum-ref-versions').value);
        if (!v) return;
        $('sum-ref-text').value = v.content;
        note('sum-ref-msg', 'Version loaded into the editor. Click "Save private notes" to make it current.');
    });

    // One-time import: an old reference doc becomes wiki page changes plus cleaned private notes.
    guarded($('sum-ref-import'), async () => {
        const doc = $('sum-ref-text').value.trim();
        if (!doc) { note('sum-ref-msg', 'Paste, upload or load the reference doc to import first.', true); return; }
        if (campCats.length && !catIds.length && !confirm('No wiki categories are chosen, so Claude won\'t see the existing wiki pages and may create duplicates.\n\n'
            + 'You can choose some under "Wiki categories" at the top of the page.\n\nImport anyway?')) return;
        if (job || await API.getOpenSummaryJob(campaign.id)) {
            note('sum-ref-msg', 'Finish or discard the current run first.', true); return;
        }
        const wrong = await findWrongCampaign(doc);
        if (wrong && !confirm(`${wrongText(wrong)}\n\nImport into "${campaign.name}" anyway?`)) return;
        if (!confirm(`Send this text to Claude to sort into wiki pages and private notes for "${campaign.name}"?\n\n`
            + 'Nothing changes on the wiki or in the private notes until you review and publish. Uses some of the monthly credits.')) return;
        const model_choice = document.querySelector('input[name="sum-model"]:checked')?.value || 'opus';
        $('sum-ref-text').value = refSaved;   // the import has its own copy; leave the editor clean
        refDialog.close();
        askNotify();
        try {
            job = await API.createSummaryJob({ campaign_id: campaign.id, transcript: '', reference_base: doc, model_choice, stage: 'import', status: 'new' });
            await submit('import', { status: 'new' });
        } catch (e) { note('sum-input-err', e.message, true); }
    });

    // ── Step 1: input ─────────────────────────────────────────────────────────

    $('sum-transcript-file').addEventListener('change', async e => {
        const f = e.target.files[0];
        if (f) $('sum-transcript').value = await f.text();
    });

    $('sum-clean').addEventListener('click', () => {
        const r = TranscriptClean.clean($('sum-transcript').value);
        if (!r.converted) { note('sum-clean-msg', 'No YouTube-style timestamps found.'); return; }
        $('sum-transcript').value = r.text;
        note('sum-clean-msg', `Cleaned ${r.converted} timestamps.` + (r.flags.length ? ` Check ${r.flags.length}: ${r.flags.slice(0, 5).join('; ')}${r.flags.length > 5 ? '; …' : ''}` : ''), r.flags.length > 0);
    });

    // Wrong-campaign check, before anything is sent: does the text name another campaign's
    // pages more than this one's? Returns { id, name, score, current } or null. A failed
    // lookup never blocks a run (Claude checks again in the draft).
    async function findWrongCampaign(text) {
        try {
            const names = (await API.getAllEntryNames()).filter(e => !RECAP.test(e.category));
            const r = SummarizerEdits.wrongCampaign(text, names, campaign.id);
            const c = r && camps.find(x => x.id === r.best);
            return c ? { id: c.id, name: c.name, score: r.score, current: r.current } : null;
        } catch (e) { console.warn('[summarizer] campaign check failed', e); return null; }
    }
    const wrongText = w => `This looks like a "${w.name}" session, not "${campaign.name}". `
        + `It mentions ${w.score} names from the ${w.name} wiki and ${w.current} from ${campaign.name}.`;

    $('sum-camp-switch').addEventListener('click', e => selectCampaign(e.target.dataset.id));   // the transcript stays in the box
    $('sum-camp-keep').addEventListener('click', () => startRun(true));
    $('sum-transcript').addEventListener('input', () => { $('sum-camp-warn').hidden = true; });
    $('sum-run').addEventListener('click', () => startRun(false));

    async function startRun(confirmed) {
        const transcript = $('sum-transcript').value.trim();
        if (!transcript) { note('sum-input-err', 'Paste or upload a transcript first.', true); return; }
        if ($('sum-run').disabled) return;
        note('sum-input-err', '');
        $('sum-camp-warn').hidden = true;
        $('sum-run').disabled = $('sum-campaign').disabled = true;   // the campaign can't change under a run being submitted
        $('sum-run').textContent = confirmed ? 'Submitting…' : 'Checking…';
        try {
            const wrong = confirmed ? null : await findWrongCampaign(transcript);
            if (wrong) {
                $('sum-camp-warn-text').textContent = wrongText(wrong);
                $('sum-camp-switch').textContent = `Switch to ${wrong.name}`;
                $('sum-camp-switch').dataset.id = wrong.id;
                $('sum-camp-keep').textContent = `It really is ${campaign.name}, summarize`;
                $('sum-camp-warn').hidden = false;
                return;
            }
            $('sum-run').textContent = 'Submitting…';
            askNotify();
            // Another tab may already have started a run for this campaign.
            const open = await API.getOpenSummaryJob(campaign.id);
            if (open) { job = open; render(); return; }
            const model_choice = document.querySelector('input[name="sum-model"]:checked')?.value || 'opus';
            try { localStorage.setItem(_MODEL_KEY, model_choice); } catch { /* private mode */ }
            job = await API.createSummaryJob({ campaign_id: campaign.id, transcript, model_choice, stage: 'draft', status: 'new' });
            await submit('draft', { status: 'new' });
            $('sum-transcript').value = '';
        } catch (e) {
            note('sum-input-err', e.message, true);
        } finally {
            $('sum-run').disabled = $('sum-campaign').disabled = false;
            $('sum-run').textContent = runLabel();
        }
    }

    // ── Waiting / error ───────────────────────────────────────────────────────

    $('sum-wait-check').addEventListener('click', () => schedulePoll(0));

    $('sum-retry').addEventListener('click', async () => {
        $('sum-retry').disabled = true;
        try {
            // updated_at changes on every write, so it acts as a version check.
            const from = { updated_at: job.updated_at };
            if (isImport(job)) await submit('import', from);
            else if (job.draft && job.stage !== 'draft') await submit('final', from, { draft: job.draft, answers: answersPayload() });
            else await submit('draft', from);
        } catch (e) { $('sum-error-text').textContent = e.message; }
        finally { $('sum-retry').disabled = false; }
    });

    // Discarding a running batch cancels it on Anthropic's side; whatever Claude
    // already finished is still billed, and sweepCanceled() logs that usage.
    document.querySelectorAll('.sum-discard').forEach(btn => guarded(btn, async () => {
        if (!job) return;
        const live = job.batch_id && ['running', 'processing'].includes(job.status);
        const msg = live
            ? 'Cancel this summary run?\n\nClaude stops working on it and the run is deleted. Any part Claude already finished is still billed. This cannot be undone.'
            : 'Discard this run?\n\nThe draft, your answers and the transcript for this run are cleared from the page. This cannot be undone.';
        if (!confirm(msg)) return;
        if (live) await call('/cancel', { batch_id: job.batch_id }).catch(e => console.warn('[summarizer] cancel failed', e));
        API.logRunEvent(job.id, 'finish', { discarded: true, canceled: !!live });
        await API.updateSummaryJob(job.id, { stage: 'done', status: live ? 'canceled' : 'closed' });
        job = null;
        render();
    }));

    // Canceled batches can still finish (cancel isn't instant): once they end,
    // log any usage they incurred so the meter stays accurate.
    async function sweepCanceled() {
        for (const j of await API.getCanceledSummaryJobs()) {
            const batch = await (await call('/status', { batch_id: j.batch_id })).json();
            if (batch.processing_status !== 'ended') continue;
            for (const r of await fetchResults(j.batch_id)) await logResult(j.stage, r, j.id, r.custom_id);
            await API.updateSummaryJob(j.id, { status: 'closed' });
        }
    }

    // ── Step 2: clarifications ────────────────────────────────────────────────

    const answersPayload = () => (job.clarifications || []).map((c, i) => ({ ...c, answer: job.answers?.[i] || '' }));

    // Claude's own check, returned with the draft. A mismatch holds the final pass (and so every
    // wiki change) until the editor confirms the campaign.
    const wrongCampaignHeld = () => job?.campaign_check?.verdict === 'mismatch' && !job.campaign_check.confirmed;
    const likelyCampaign = () => camps.find(c => c.id !== campaign.id
        && c.name.trim().toLowerCase() === (job.campaign_check?.likely_campaign || '').trim().toLowerCase());

    function renderCampaignCheck() {
        const c = job.campaign_check, bad = c?.verdict === 'mismatch', other = bad && likelyCampaign();
        $('sum-check').hidden = !c || c.verdict === 'match';
        if ($('sum-check').hidden) { $('sum-finalize').disabled = false; return; }
        $('sum-check-text').textContent = (bad
            ? `Claude thinks this session is not from "${campaign.name}"${other ? ` but from "${other.name}"` : ''}. `
            : `Claude could not tell whether this session is from "${campaign.name}". `) + (c.reason || '');
        $('sum-check-ack-row').hidden = !bad;
        $('sum-check-ack').checked = !!c.confirmed;
        $('sum-check-ack-text').textContent = `This transcript really is from ${campaign.name}.`;
        $('sum-check-move').hidden = !other;
        if (other) $('sum-check-move').textContent = `Start over in ${other.name}`;
        $('sum-finalize').disabled = wrongCampaignHeld();
    }
    $('sum-check-ack').addEventListener('change', async e => {
        const confirmed = e.target.checked;
        try { job = await API.updateSummaryJob(job.id, { answers: job.answers, campaign_check: { ...job.campaign_check, confirmed } }); }
        catch (err) { note('sum-clarify-err', err.message, true); }
        renderCampaignCheck();
    });
    // Discards this run and puts its transcript in the right campaign's box, ready to run.
    guarded($('sum-check-move'), async () => {
        const to = likelyCampaign(), transcript = job.transcript;
        if (!to) return;
        if (await API.getOpenSummaryJob(to.id)) {
            note('sum-clarify-err', `${to.name} already has an unfinished run. Finish or discard that one first.`, true); return;
        }
        if (!confirm(`Discard this run and start over in "${to.name}"?\n\nThe transcript is kept; this draft and your answers are dropped.`)) return;
        clearTimeout(saveAnswersTimer);
        API.logRunEvent(job.id, 'finish', { discarded: true, moved_to: to.name });
        await API.updateSummaryJob(job.id, { stage: 'done', status: 'closed' });
        await selectCampaign(to.id);
        $('sum-transcript').value = transcript;
    });

    function renderClarify() {
        renderCampaignCheck();
        $('sum-draft').innerHTML = renderMd(job.draft);
        $('sum-clarify-count').textContent = job.clarifications.length;
        $('sum-questions').innerHTML = job.clarifications.map((c, i) => `
            <div class="sum-question">
                <p class="sum-q-loc">${esc(c.location)}</p>
                ${c.excerpt ? `<blockquote>${esc(c.excerpt)}</blockquote>` : ''}
                <label for="sum-a-${i}">${esc(c.question)}</label>
                <textarea id="sum-a-${i}" rows="2" data-i="${i}"
                    placeholder="Your clarification (leave blank to keep Claude's best guess)">${esc(job.answers?.[i] || '')}</textarea>
            </div>`).join('');
        note('sum-clarify-err', '');
        show('clarify');
    }

    let saveAnswersTimer = null;
    $('sum-questions').addEventListener('input', e => {
        const i = e.target.dataset.i;
        if (i === undefined) return;
        job.answers[i] = e.target.value;
        clearTimeout(saveAnswersTimer);
        const id = job.id, answers = [...job.answers];
        saveAnswersTimer = setTimeout(() => API.updateSummaryJob(id, { answers })
            .catch(err => note('sum-clarify-err', 'Answers not saved: ' + err.message, true)), 800);
    });

    $('sum-finalize').addEventListener('click', async () => {
        clearTimeout(saveAnswersTimer);
        $('sum-finalize').disabled = true;
        $('sum-finalize').textContent = 'Submitting…';
        try {
            await API.updateSummaryJob(job.id, { answers: job.answers });
            await submit('final', { stage: 'clarify', status: 'ready' }, { draft: job.draft, answers: answersPayload() });
        } catch (e) { note('sum-clarify-err', e.message, true); }
        finally { $('sum-finalize').disabled = wrongCampaignHeld(); $('sum-finalize').textContent = 'Create final summary'; }
    });

    // ── Step 3: review ────────────────────────────────────────────────────────

    const NEW_CAT = '__new__';

    async function loadCategories() {
        const cats = await API.getCategories(campaign.id);
        const recap = cats.find(c => /recap|summar|session/i.test(c.name));
        $('sum-category').innerHTML = cats.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('')
            + `<option value="${NEW_CAT}">+ New category…</option>`;
        $('sum-category').value = recap ? recap.id : NEW_CAT;
        $('sum-new-cat-field').hidden = $('sum-category').value !== NEW_CAT;
    }

    // ── Step 3a: review Claude's line edits ───────────────────────────────────

    const OP_LABEL = { replace: 'Change', delete: 'Remove', append: 'Add to end of line', insert_after: 'Add new line(s)' };

    function lineRange(text, a, b) { return text.split('\n').slice(a - 1, b).join('\n'); }

    // rich: line numbers whose formatting (links, colour...) a replace would lose.
    function renderEditList(listId, countId, base, edits, kind, rich = [], check = null) {
        // Edits that can't apply even when all are selected (bad line numbers / overlaps) are flagged.
        const conflicts = check ? check.conflicts : SummarizerEdits.apply(base, edits).conflicts;
        const nLines = base ? base.split('\n').length : 0;
        if (countId) $(countId).textContent = edits.length;
        $(listId).innerHTML = edits.length ? edits.map((e, i) => {
            const bad = conflicts.includes(i);
            const last = Math.max(e.end_line || e.line, e.line);
            const lossy = e.op === 'replace' && rich.some(n => n >= e.line && n <= last);
            const where = e.op === 'insert_after'
                ? (kind.startsWith('page-')
                    ? `after line <input type="number" class="sum-edit-line" data-kind="${kind}" data-i="${i}" min="0" max="${nLines}" value="${e.line}">`
                    : e.line === 0 ? 'at the top' : `after line ${e.line}`)
                : e.line === last ? `line ${e.line}` : `lines ${e.line}–${last}`;
            let old = '', ctx = '';
            if (e.op === 'replace' || e.op === 'delete') old = lineRange(base, e.line, last);
            else if (e.op === 'append') ctx = '…' + lineRange(base, e.line, e.line).slice(-160);
            else if (e.line > 0) ctx = lineRange(base, e.line, e.line).slice(0, 160) + '…';
            return `<label class="sum-diff-item${bad ? ' is-conflict' : ''}">
                <input type="checkbox" data-kind="${kind}" data-i="${i}" ${bad ? 'disabled' : 'checked'}>
                <span class="sum-diff-body">
                    <span class="sum-diff-meta">#${i + 1} · ${OP_LABEL[e.op] || esc(e.op)} · ${where}${bad ? (check ? ` · can't place: ${esc(check.reasons[i])} — untick it, or change its line number` : ' · can\'t apply (overlaps another change or bad line number) — fix by hand after applying') : ''}${check?.moved?.[i] ? ` · will go after line ${check.moved[i]} (end of the main text), not after a property line` : ''}${lossy ? ' · links or formatting on this line will be lost' : ''}</span>
                    <span class="sum-diff-reason">${esc(e.reason)}</span>
                    ${ctx ? `<pre class="sum-diff-ctx">${esc(ctx)}</pre>` : ''}
                    ${old ? `<pre class="sum-diff-old">${esc(old)}</pre>` : ''}
                    ${e.op !== 'delete' ? `<textarea class="sum-diff-edit" data-kind="${kind}" data-i="${i}" rows="${Math.min(12, (e.text || '').split('\n').length + 1)}" aria-label="Proposed text (editable)">${esc(e.text)}</textarea>` : ''}
                </span>
            </label>`;
        }).join('') : '<p class="sum-hint">No changes.</p>';
    }

    // Edits to a proposed change are kept on the job, so they survive a refresh and are what gets applied.
    // kind: 'summary' | 'reference' | 'page-<index into page_edits>'
    const editsKey = kind => kind.startsWith('page-') ? 'page_edits' : kind + '_edits';
    const editsOf = kind => kind.startsWith('page-') ? job.page_edits[Number(kind.slice(5))].edits : job[kind + '_edits'];
    const editTimers = {};
    function saveLater(key) {
        clearTimeout(editTimers[key]);
        const id = job.id, arr = job[key];
        editTimers[key] = setTimeout(() => API.updateSummaryJob(id, { [key]: arr })
            .catch(err => console.warn('[summarizer] could not save edit', err)), 800);
    }
    document.addEventListener('input', e => {
        const np = e.target.closest?.('[data-np]');   // new-page name / subtitle fields
        if (np && job) {
            job.page_edits[Number(np.dataset.i)][np.dataset.np] = np.value;
            const card = np.closest('[data-card]');
            if (np.dataset.np === 'new_name' && card) {
                const dup = campEntries.find(x => x.name.trim().toLowerCase() === np.value.trim().toLowerCase());
                card.querySelector('.sum-np-merge').value = dup ? dup.id : '';
                card.querySelector('.sum-np-dup').hidden = !dup;
            }
            saveLater('page_edits');
            return;
        }
        const ta = e.target.closest?.('textarea.sum-diff-edit');
        if (!ta || !job) return;
        const key = editsKey(ta.dataset.kind);
        editsOf(ta.dataset.kind)[Number(ta.dataset.i)].text = ta.value;
        saveLater(key);
    });

    // Clicking the line-number box must not tick/untick the checkbox in the same label.
    document.addEventListener('click', e => { if (e.target.closest?.('.sum-edit-line')) e.preventDefault(); });
    document.addEventListener('change', e => {
        const inp = e.target.closest?.('.sum-edit-line');
        if (!inp || !job) return;
        const i = Number(inp.dataset.kind.slice(5)), n = Number(inp.dataset.i);
        const p = job.page_edits[i], b = baseOf(p);
        const max = b && b.text ? b.text.split('\n').length : 0;
        const v = Math.min(max, Math.max(0, Math.round(Number(inp.value)) || 0));
        if (p.edits[n]._orig_line === undefined) p.edits[n]._orig_line = p.edits[n].line;
        p.edits[n].line = p.edits[n].end_line = v;
        saveLater('page_edits');
        const list = $(`sum-page-edits-${i}`);
        const off = [...list.querySelectorAll('input[type="checkbox"]:not(:checked)')].map(cb => cb.dataset.i);
        renderPageEdits(i);
        off.forEach(k => { const cb = list.querySelector(`input[type="checkbox"][data-i="${k}"]:not(:disabled)`); if (cb) cb.checked = false; });
    });

    function renderDiff() {
        renderEditList('sum-diff-summary', null, job.draft, job.summary_edits, 'summary');
        $('sum-diff').hidden = false;
        $('sum-output').hidden = true;
        show('review');
    }

    $('sum-diff-apply').addEventListener('click', async () => {
        const picked = [...document.querySelectorAll('#sum-diff-summary input[data-kind="summary"]:checked')]
            .map(cb => job.summary_edits[cb.dataset.i]);
        const summary = SummarizerEdits.apply(job.draft, picked);
        $('sum-diff-apply').disabled = true;
        try {
            job = await API.updateSummaryJob(job.id, { final_md: summary.text.trim() });
            renderReview();
        } catch (e) { alert('Could not save: ' + e.message); }
        finally { $('sum-diff-apply').disabled = false; }
    });

    guarded($('sum-diff-back'), async () => {
        if (!confirm('Go back to the change list?\n\nThe summary returns to the draft plus the changes list. Anything you saved to the wiki or the reference doc stays saved.')) return;
        job = await API.updateSummaryJob(job.id, { final_md: null });
        renderDiff();
    });

    // ── Step 3b: final output ─────────────────────────────────────────────────

    function renderReview() {
        const imp = isImport(job);
        if (!job.final_md && !imp) { renderDiff(); return; }
        $('sum-diff').hidden = true;
        $('sum-output').hidden = false;
        // An import has no summary: only its wiki and private notes changes.
        ['sum-tab-summary', 'sum-tab-wiki', 'sum-diff-back'].forEach(id => { $(id).hidden = imp; });
        $('sum-output-title').textContent = imp ? 'Import · review and publish' : '4 · Save your summary';
        updatePagesOut();
        if (imp) {
            selectTab($('sum-output'), 'sum-out-pane-pages');
            updateRefOut();
            show('review');
            return;
        }
        firstTab($('sum-output'));
        summaryExported = false;
        showFinalView();
        updateRefOut();
        $('sum-final').innerHTML = renderMd(job.final_md);
        const title = titleOf(job.final_md);
        const num = sessionNumber();
        $('sum-entry-name').value = title || (num ? `Session ${num} Recap` : 'Session Recap');
        $('sum-entry-subtitle').value = num ? `Session ${num} recap · ${new Date().toLocaleDateString(undefined, { dateStyle: 'long' })}` : '';
        showSaved();
        note('sum-save-msg', '');
        show('review');
        loadCategories().catch(e => note('sum-save-msg', e.message, true));
    }

    $('sum-category').addEventListener('change', () => {
        $('sum-new-cat-field').hidden = $('sum-category').value !== NEW_CAT;
    });

    let summaryExported = false;   // copied or downloaded during this page visit

    $('sum-copy').addEventListener('click', async () => {
        await navigator.clipboard.writeText(job.final_md);
        summaryExported = true;
        $('sum-copy').textContent = 'Copied!';
        setTimeout(() => { $('sum-copy').textContent = 'Copy Markdown'; }, 1500);
    });

    $('sum-download').addEventListener('click', () => {
        const n = /session\s*(\d+)/i.exec(titleOf(job.final_md))?.[1];
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([job.final_md], { type: 'text/markdown' }));
        a.download = n ? `session-${n}-summary.md` : 'session-summary.md';
        a.click();
        URL.revokeObjectURL(a.href);
        summaryExported = true;
        if (finishDialog.open) renderFinish();
    });

    // Edit the final summary as Markdown. Saves to the job, so copy/download/wiki use the edited text.
    function showFinalView() {
        $('sum-final').innerHTML = renderMd(job.final_md);
        $('sum-final').hidden = false;
        $('sum-final-edit-wrap').hidden = true;
        $('sum-edit-final').hidden = false;
        note('sum-final-edit-msg', '');
    }
    $('sum-edit-final').addEventListener('click', () => {
        $('sum-final-edit').value = job.final_md;
        $('sum-final').hidden = true;
        $('sum-final-edit-wrap').hidden = false;
        $('sum-edit-final').hidden = true;
        $('sum-final-edit').focus();
    });
    $('sum-final-edit-cancel').addEventListener('click', showFinalView);
    guarded($('sum-final-edit-save'), async () => {
        const text = $('sum-final-edit').value.trim();
        if (!text) { alert('The summary can\'t be empty.'); return; }
        if (text !== job.final_md) {
            job = await API.updateSummaryJob(job.id, { final_md: text });
            summaryExported = false;   // anything copied or downloaded earlier is now out of date
        }
        showFinalView();
        if (job.wiki_entry_url) {
            note('sum-final-edit-msg', 'Edits saved here. The wiki entry you created earlier still has the old text. Edit it in the wiki, or use Save to wiki to create a new copy.');
        }
    });

    // Session number from the summary title or the transcript header ("Chapter_10", "Session 31").
    function sessionNumber() {
        const hay = titleOf(job.final_md) + '\n' + (job.transcript || '').slice(0, 400);
        return /(?:session|chapter|episode|ep)[\s_#-]*(\d+)/i.exec(hay)?.[1] || '';
    }

    function showSaved() {
        if (!job.wiki_entry_url) { note('sum-save-msg', ''); $('sum-save').textContent = `Create entry in ${campaign.name}`; return; }
        $('sum-save-msg').hidden = false;
        $('sum-save-msg').classList.remove('login-error');
        $('sum-save-msg').innerHTML = `Saved. <a href="${esc(job.wiki_entry_url)}">Open it in the wiki →</a>`;
        $('sum-save').textContent = `Save another copy to ${campaign.name}`;
    }

    $('sum-save').addEventListener('click', async () => {
        const name = $('sum-entry-name').value.trim();
        if (!name) { note('sum-save-msg', 'Give the entry a name.', true); return; }
        if (job.wiki_entry_url && !confirm('This summary is already saved to the wiki.\n\nCreate a second, separate copy?')) return;
        $('sum-save').disabled = true;
        try {
            let categoryId = $('sum-category').value;
            let catName = $('sum-category').selectedOptions[0].textContent;
            let existing = [];
            if (categoryId === NEW_CAT) {
                catName = $('sum-new-cat').value.trim() || 'Session Recaps';
                categoryId = (await API.createCategory(campaign.id, { name: catName })).id;
            } else {
                existing = await API.getEntries(categoryId);
                if (existing.some(e => e.name.trim().toLowerCase() === name.toLowerCase())
                    && !confirm(`"${catName}" already has an entry named "${name}".\n\nCreate another one with the same name?`)) return;
            }

            // The entry name is already the page title, so drop a matching top heading from the body.
            const blocks = mdToBlocks(job.final_md);
            if (blocks[0]?.type === 'heading_2' && titleOf(job.final_md)) blocks.shift();
            const id = crypto.randomUUID(), subtitle = $('sum-entry-subtitle').value.trim() || null;
            await snapshot({ kind: 'create', card: null, entry_id: id, entry_name: name, entry_subtitle: subtitle, after_blocks: blocks });
            // Same fields as "+ New Entry" in the wiki editor, placed after the existing entries.
            const entry = await API.createEntry(categoryId, {
                id, name, subtitle,
                extra_props: {},
                sort_order: existing.reduce((m, e) => Math.max(m, e.sort_order ?? 0), -1) + 1,
            });
            await API.saveBlocks(entry.id, blocks);

            const url = `wiki.html?campaign=${encodeURIComponent(campaign.name)}&category=${encodeURIComponent(catName)}&entry=${entry.id}`;
            job = await API.updateSummaryJob(job.id, { wiki_entry_url: url });
            showSaved();
            await loadCategories();
            $('sum-category').value = categoryId;
        } catch (e) { note('sum-save-msg', e.message, true); }
        finally { $('sum-save').disabled = false; }
    });

    // ── Wiki changes: Claude's page edits, reviewed before anything is published ─
    // job.page_edits[i] = { page: 'P3' | '', new_name, new_category, new_subtitle, edits }
    // job.wiki_base     = the pages exactly as the final/import pass saw them
    // job.wiki_applied  = { i: { status: 'published' | 'skipped', at } }, written after each page

    const pagesDialog = $('sum-pages-dialog');
    let campEntries = [];   // every entry in the campaign: duplicate check + "merge into"

    const baseOf = p => (job.wiki_base || []).find(b => b.key === p.page);
    const pageLive = {};   // i -> { rows, stale }: live block rows of the page, fetched when the dialog opens
    const pageDone = i => job.wiki_applied?.[i];
    const pagesPending = () => !!job && job.stage === 'review' && (job.page_edits || []).some((_, i) => !pageDone(i));

    function updatePagesOut() {
        const list = job.page_edits || [];
        const left = list.filter((_, i) => !pageDone(i)).length;
        $('sum-tab-pages-out').textContent = !list.length ? 'Wiki changes' : left ? `Wiki changes (${left} to review)` : 'Wiki changes ✓';
        $('sum-pages-out-status').textContent = !list.length ? 'Claude proposed no wiki changes this time.'
            : left ? `${left} of ${list.length} page${list.length === 1 ? '' : 's'} with proposed changes waiting for your review.`
            : 'All wiki changes are published or skipped.';
        $('sum-pages-open').hidden = !list.length;
    }

    function pageCard(p, i) {
        const done = pageDone(i);
        const b = p.page ? baseOf(p) : null;
        const title = b ? `${esc(b.name)} <span class="sum-hint">· ${esc(b.category)}</span>`
            : p.page ? `Unknown page ${esc(p.page)}` : `New page <span class="sum-hint">· ${esc(p.new_name)}</span>`;
        if (done) return `<div class="sum-question"><h3>${title}</h3><p>${{ published: '✓ Published', undone: 'Published, then undone' }[done.status] || 'Skipped'}</p></div>`;
        if (p.page && !b) {
            return `<div class="sum-question" data-card="${i}"><h3>${title}</h3><p class="login-error">Claude referred to a page that wasn't sent. Skip it.</p>
                <div class="sum-actions"><button type="button" class="sum-secondary" data-act="skip">Skip</button></div></div>`;
        }
        let fields = '';
        if (!b) {
            const dup = campEntries.find(e => e.name.trim().toLowerCase() === p.new_name.trim().toLowerCase());
            const nc = (p.new_category || '').trim();
            const cat = p.created_category ? campCats.find(c => c.id === p.created_category) : campCats.find(c => c.name.toLowerCase() === nc.toLowerCase());
            fields = `
                <div class="login-field"><label>Page name</label><input type="text" data-np="new_name" data-i="${i}" value="${esc(p.new_name)}"></div>
                <div class="login-field"><label>Category</label><select class="sum-np-cat">${campCats.map(c =>
                    `<option value="${c.id}"${cat?.id === c.id ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}${nc && !cat
                    ? `<option value="new:${esc(nc)}" selected>+ New category: ${esc(nc)}</option>` : ''}<option value="__new__">+ New category…</option></select>
                    <input type="text" class="sum-np-newcat" placeholder="New category name" hidden></div>
                <div class="login-field"><label>Subtitle (optional)</label><input type="text" data-np="new_subtitle" data-i="${i}" value="${esc(p.new_subtitle)}"></div>
                <div class="login-field"><label>Or add this text to the end of an existing page</label><select class="sum-np-merge">
                    <option value="">No, create a new page</option>${campEntries.map(e =>
                    `<option value="${e.id}"${dup?.id === e.id ? ' selected' : ''}>${esc(e.name)}</option>`).join('')}</select></div>
                <p class="login-error sum-np-dup"${dup ? '' : ' hidden'}>A page with this name already exists, so merging into it is selected. Pick "No" to create a separate page anyway.</p>`;
        }
        const stale = pageLive[i]?.stale;
        const lines = b ? (b.text ? b.text.split('\n').length : 0) : null;
        return `<div class="sum-question" data-card="${i}">
            <h3>${title}</h3>${stale ? '<p class="login-error">This page was edited in the wiki after the run, so these line numbers no longer match. Make the changes by hand in the wiki (the text is below), then skip this page.</p>' : ''}${fields}
            <div id="sum-page-edits-${i}" class="sum-diff-list"></div>
            ${b ? `<div class="sum-actions">
                <label class="sum-hint">Add a line after line <input type="number" class="sum-add-at" min="0" max="${lines}" value="${lines}"></label>
                <button type="button" class="sum-secondary" data-act="add">Add a line</button></div>` : ''}
            <div class="sum-actions">
                <button type="button" data-act="publish">Publish this page to ${esc(campaign.name)}</button>
                <button type="button" class="sum-secondary" data-act="skip">Skip this page</button>
            </div>
            <p class="sum-hint sum-page-msg" hidden></p>
        </div>`;
    }

    function renderPageEdits(i) {
        const p = job.page_edits[i], b = baseOf(p);
        renderEditList(`sum-page-edits-${i}`, null, b ? b.text : '', p.edits, `page-${i}`, b?.rich || [],
            pageLive[i] && !pageLive[i].stale ? WikiText.applyEdits(pageLive[i].rows, p.edits) : null);
    }

    function renderPages() {
        const list = job.page_edits || [];
        $('sum-pages-list').innerHTML = list.length ? list.map(pageCard).join('') : '<p class="sum-hint">No wiki changes proposed.</p>';
        list.forEach((_, i) => { if ($(`sum-page-edits-${i}`)) renderPageEdits(i); });
    }

    async function openPages() {
        if (pagesDialog.open) return;
        note('sum-pages-msg', '');
        $('sum-pages-list').innerHTML = '<div class="wiki-loading" style="padding:1.5rem 0"><div class="wiki-spinner"></div></div>';
        pagesDialog.showModal();
        campEntries = await API.getCampaignEntryNames(campaign.id).catch(() => []);
        await Promise.all((job.page_edits || []).map(async (p, i) => {
            const b = !pageDone(i) && baseOf(p);
            delete pageLive[i];
            if (!b) return;
            try {
                const rows = await API.getEntryBlockRows(b.id);
                pageLive[i] = { rows, stale: WikiText.toLines(rows).text !== b.text };
            } catch { /* no live data: plain-text check */ }
        }));
        const checks = [];
        (job.page_edits || []).forEach((p, i) => {
            if (pageDone(i) || !pageLive[i]) return;
            const r = WikiText.applyEdits(pageLive[i].rows, p.edits);
            const conflicts = r.conflicts.map(c => ({ edit: c + 1, reason: r.reasons[c] }));
            const moved = Object.entries(r.moved).map(([k, to]) => ({ edit: Number(k) + 1, to }));
            if (pageLive[i].stale || conflicts.length || moved.length)
                checks.push({ card: i, page: p.page || ('new: ' + p.new_name), stale: pageLive[i].stale, conflicts, moved });
        });
        if (checks.length) API.logRunEvent(job.id, 'check', { pages: checks });
        renderPages();
    }
    $('sum-pages-open').addEventListener('click', openPages);
    $('sum-pages-close').addEventListener('click', () => pagesDialog.close());
    pagesDialog.addEventListener('close', updatePagesOut);

    // Saves page_edits and wiki_base too, so text typed in other cards (still waiting on its
    // 800 ms save) is kept. Re-reads wiki_applied first so another tab's publishes aren't undone.
    async function markPage(i, status) {
        clearTimeout(editTimers.page_edits);
        const fresh = await API.getSummaryJob(job.id);
        job = await API.updateSummaryJob(job.id, {
            page_edits: job.page_edits, wiki_base: job.wiki_base,
            wiki_applied: { ...(fresh.wiki_applied || {}), ...(job.wiki_applied || {}), [i]: { status, at: new Date().toISOString() } },
        });
    }

    // The category a new page goes in (fixed once the entry exists).
    async function catFor(p, card) {
        if (p.created_category) return p.created_category;
        const v = card.querySelector('.sum-np-cat').value;
        if (v.startsWith('new:')) return ensureCategory(v.slice(4));
        if (v === '__new__') return ensureCategory(card.querySelector('.sum-np-newcat').value);
        return v;
    }
    $('sum-pages-list').addEventListener('change', e => {
        if (e.target.classList.contains('sum-np-cat')) e.target.closest('.login-field').querySelector('.sum-np-newcat').hidden = e.target.value !== '__new__';
    });

    // Every wiki write of a run goes through here first: no undo copy, no write.
    async function snapshot(fields) {
        if (job.campaign_id !== campaign?.id) throw new Error('This run belongs to another campaign. Reload the page.');
        await API.addPageSnapshot({ job_id: job.id, ...fields });
    }

    // Publishes the ticked changes of one page. Returns false if the editor backed out.
    // p.written_to / p.created_id make a retry after a failure part way safe: the page is
    // never written twice and a new page is never created twice.
    async function publishPage(i) {
        const p = job.page_edits[i];
        const card = $('sum-pages-list').querySelector(`[data-card="${i}"]`);
        if (p.written_to) { await markPage(i, 'published'); return true; }
        const idxs = [...card.querySelectorAll(`#sum-page-edits-${i} input[type="checkbox"]:checked`)].map(cb => Number(cb.dataset.i));
        const picked = idxs.map(n => p.edits[n]);
        if (!picked.length) throw new Error('No changes are ticked on this page. Tick some, or skip the page.');
        const b = baseOf(p);
        if (b) {
            const rows = await API.getEntryBlockRows(b.id);
            pageLive[i] = { rows, stale: false };
            if (WikiText.toLines(rows).text !== b.text) {
                pageLive[i].stale = true;
                throw new Error('This page was edited in the wiki after the run started, so the line numbers no longer match. '
                    + 'Make these changes by hand in the wiki, then skip this page.');
            }
            const r = WikiText.applyEdits(rows, picked);
            if (r.conflicts.length) {
                throw new Error('Not published. Fix or untick these changes first: '
                    + r.conflicts.map(c => `change ${idxs[c] + 1}: ${r.reasons[c]}`).join('; '));
            }
            await snapshot({ kind: 'edit', card: i, entry_id: b.id, entry_name: b.name, before_blocks: rows, after_blocks: r.blocks });
            await API.saveBlocksSafe(b.id, r.blocks);
            p.written_to = b.id;
        } else {
            const text = SummarizerEdits.apply('', picked).text.trim();
            if (!text) throw new Error('The page text is empty.');
            const mergeId = p.created_id ? '' : card.querySelector('.sum-np-merge').value;
            if (mergeId) {
                const rows = await API.getEntryBlockRows(mergeId);
                const blocks = [...rows, ...mdToBlocks(text)];
                await snapshot({ kind: 'edit', card: i, entry_id: mergeId, entry_name: campEntries.find(e => e.id === mergeId)?.name || p.new_name,
                    before_blocks: rows, after_blocks: blocks });
                await API.saveBlocksSafe(mergeId, blocks);
                p.written_to = mergeId;
                // Appending at the end shifts no line numbers, so that page's own card stays publishable.
                const mb = (job.wiki_base || []).find(x => x.id === mergeId);
                if (mb && mb.text === WikiText.toLines(rows).text) mb.text = WikiText.toLines(blocks).text;
            } else {
                let entryId = p.created_id;
                let catId = p.created_category;
                const name = p.new_name.trim(), subtitle = p.new_subtitle.trim() || null;
                if (!entryId) {
                    if (!name) throw new Error('Give the new page a name.');
                    if (campEntries.some(e => e.name.trim().toLowerCase() === name.toLowerCase())
                        && !confirm(`A page named "${name}" already exists.\n\nCreate another one with the same name?`)) return false;
                    const catId0 = await catFor(p, card);
                    const cat = campCats.find(c => c.id === catId0);
                    if (!cat) throw new Error('Pick a category for the new page.');
                    catId = cat.id;
                }
                // Copy the layout of the category's first page that has one (e.g. a professor template).
                const donor = (await API.getWikiPages([catId])).find(x => x.id !== entryId && WikiText.hasLayout(x.blocks));
                const blocks = donor ? WikiText.fromTemplate(donor.blocks, text) : mdToBlocks(text);
                const id = entryId || crypto.randomUUID();
                await snapshot({ kind: 'create', card: i, entry_id: id, entry_name: name, entry_subtitle: subtitle, after_blocks: blocks });
                if (!entryId) {
                    const existing = await API.getEntries(catId);
                    await API.createEntry(catId, {
                        id, name, subtitle, extra_props: {},
                        sort_order: existing.reduce((m, e) => Math.max(m, e.sort_order ?? 0), -1) + 1,
                    });
                    entryId = p.created_id = id;
                    p.created_category = catId;
                    campEntries.push({ id, name, category_id: catId });
                }
                await API.saveBlocks(entryId, blocks);   // brand-new page: nothing to lose
                p.written_to = entryId;
            }
        }
        await markPage(i, 'published');
        API.logRunEvent(job.id, 'publish', {
            card: i, page: b ? b.name : p.new_name, new_page: !b, merged_into: !b && p.written_to !== p.created_id ? p.written_to : null,
            ticked: idxs.length, of: p.edits.length,
            line_edits: p.edits.filter(e => e._orig_line !== undefined && e._orig_line !== e.line).length,
        });
        return true;
    }

    const logBlocked = (i, err) => {
        const p = job.page_edits[i];
        API.logRunEvent(job.id, 'publish_blocked', { card: i, page: p.page ? (baseOf(p)?.name || p.page) : p.new_name, message: err.message });
    };

    $('sum-pages-list').addEventListener('click', async e => {
        const btn = e.target.closest('[data-act]');
        if (!btn || btn.disabled) return;
        const card = btn.closest('[data-card]');
        const i = Number(card.dataset.card);
        const msg = card.querySelector('.sum-page-msg');
        const say = (t, bad) => { if (msg) { msg.textContent = t; msg.hidden = !t; msg.classList.toggle('login-error', !!bad); } };
        btn.disabled = true;
        try {
            if (btn.dataset.act === 'add') {
                const p = job.page_edits[i], max = baseOf(p).text ? baseOf(p).text.split('\n').length : 0;
                const at = Number(card.querySelector('.sum-add-at').value);
                if (!Number.isInteger(at) || at < 0 || at > max) { say(`Pick a line between 0 and ${max}.`, true); return; }
                const off = [...card.querySelectorAll(`#sum-page-edits-${i} input[type="checkbox"]:not(:checked)`)].map(cb => cb.dataset.i);
                p.edits.push({ op: 'insert_after', line: at, end_line: at, text: '- ', reason: 'Added by you' });
                job = await API.updateSummaryJob(job.id, { page_edits: job.page_edits });
                renderPageEdits(i);
                off.forEach(n => { const cb = card.querySelector(`#sum-page-edits-${i} input[data-i="${n}"]`); if (cb) cb.checked = false; });
                card.querySelector(`#sum-page-edits-${i} textarea[data-i="${p.edits.length - 1}"]`)?.focus();
                return;
            }
            if (btn.dataset.act === 'skip') {
                if (!confirm('Skip this page?\n\nNothing on it changes.')) return;
                await markPage(i, 'skipped');
                const sp = job.page_edits[i];
                API.logRunEvent(job.id, 'skip', { card: i, page: sp.page ? (baseOf(sp)?.name || sp.page) : sp.new_name });
            } else if (!await publishPage(i)) return;
            card.outerHTML = pageCard(job.page_edits[i], i);
        } catch (err) {
            say(err.message, true);
            if (btn.dataset.act === 'publish') logBlocked(i, err);
        }
        finally { btn.disabled = false; }
    });

    const tickPages = on => $('sum-pages-list').querySelectorAll('input[type="checkbox"]:not(:disabled)').forEach(cb => { cb.checked = on; });
    $('sum-pages-all').addEventListener('click', () => tickPages(true));
    $('sum-pages-none').addEventListener('click', () => tickPages(false));

    guarded($('sum-pages-publish'), async () => {
        const todo = (job.page_edits || []).map((_, i) => i).filter(i => !pageDone(i)
            && $('sum-pages-list').querySelector(`#sum-page-edits-${i} input[type="checkbox"]:checked`));
        if (!todo.length) { note('sum-pages-msg', 'Nothing ticked is waiting to be published.', true); return; }
        if (!confirm(`Publish the ticked changes on ${todo.length} page${todo.length === 1 ? '' : 's'} to the public "${campaign.name}" wiki?`)) return;
        let ok = 0, failed = 0;
        for (const i of todo) {
            const card = $('sum-pages-list').querySelector(`[data-card="${i}"]`);
            try {
                if (await publishPage(i)) { ok++; card.outerHTML = pageCard(job.page_edits[i], i); }
            } catch (err) {
                failed++;
                logBlocked(i, err);
                const msg = card.querySelector('.sum-page-msg');
                msg.textContent = err.message; msg.hidden = false; msg.classList.add('login-error');
            }
        }
        note('sum-pages-msg', `Published ${ok} page${ok === 1 ? '' : 's'}.` + (failed ? ` ${failed} need attention (see the red notes).` : ''), failed > 0);
    });

    // ── Run history ───────────────────────────────────────────────────────────

    const historyDialog = $('sum-history-dialog');
    const money = n => '$' + n.toFixed(2);
    const runStatus = r => r.stage === 'done' ? 'Finished' : r.status === 'error' ? 'Error'
        : r.status === 'ready' && r.stage === 'review' ? 'In review' : r.status === 'ready' ? 'Waiting for answers' : 'Running';
    const runCost = u => u.length ? money(u.reduce((n, x) => n + Number(x.cost_usd || 0), 0)) : '—';
    let historyRuns = [], historyUsage = [];

    async function openHistory() {
        if (!campaign) return;
        $('sum-history-list').innerHTML = '<div class="wiki-loading" style="padding:1.5rem 0"><div class="wiki-spinner"></div></div>';
        historyDialog.showModal();
        try {
            historyRuns = await API.getSummaryRuns(campaign.id, 30);
            historyUsage = historyRuns.length ? await API.getRunUsage(historyRuns.map(r => r.id)) : [];
        } catch (e) { $('sum-history-list').innerHTML = `<p class="login-error">${esc(e.message)}</p>`; return; }
        $('sum-history-list').innerHTML = historyRuns.length ? historyRuns.map(r => {
            const u = historyUsage.filter(x => x.job_id === r.id);
            return `<details class="sum-question" data-run="${esc(r.id)}"><summary>${esc(new Date(r.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }))}
                · ${r.kind === 'import' || r.stage === 'import' ? 'Import' : 'Summary'}
                · ${esc(r.model_choice === 'sonnet' ? 'Sonnet' : 'Opus')}${r.use_fallback ? ' → fallback' : ''}
                · ${esc(runStatus(r))} · ${esc(runCost(u))}</summary><div class="sum-history-log"><div class="wiki-loading" style="padding:1.5rem 0"><div class="wiki-spinner"></div></div></div></details>`;
        }).join('') : '<p class="sum-hint">No runs yet.</p>';
    }

    const runReport = (r, usage, log, full) => {
        const edits = r.page_edits || [], applied = r.wiki_applied || {};
        const rep = {
            run: { id: r.id, created_at: r.created_at, kind: r.kind, stage: r.stage, status: r.status, error: r.error, model_choice: r.model_choice, use_fallback: r.use_fallback },
            usage, log,
            wiki: {
                cards: edits.length,
                published: edits.filter((_, i) => applied[i]?.status === 'published').length,
                skipped: edits.filter((_, i) => applied[i]?.status === 'skipped').length,
                pending: edits.filter((_, i) => !applied[i]).length,
                pages: edits.map((p, i) => ({
                    card: i, page: p.page || null,
                    new_name: p.page ? undefined : p.new_name, new_category: p.page ? undefined : p.new_category,
                    edits: p.edits.length,
                    ops: p.edits.reduce((o, e) => (o[e.op] = (o[e.op] || 0) + 1, o), {}),
                    status: applied[i]?.status || 'pending',
                })),
            },
            notes: { proposed: (r.reference_edits || []).length, handled: r.reference_proposed != null },
        };
        if (full) rep.page_edits_full = edits;
        return rep;
    };

    // 'toggle' doesn't bubble, so listen in the capture phase.
    $('sum-history-list').addEventListener('toggle', async e => {
        const d = e.target;
        if (!d.open || d.dataset.loaded || !d.dataset.run) return;
        d.dataset.loaded = '1';
        const r = historyRuns.find(x => x.id === d.dataset.run), box = d.querySelector('.sum-history-log');
        const usage = historyUsage.filter(x => x.job_id === r.id);
        let log, snaps;
        try { [log, snaps] = await Promise.all([API.getRunLog(r.id), API.getPageSnapshots(r.id)]); } catch (err) { box.innerHTML = `<p class="login-error">${esc(err.message)}</p>`; d.dataset.loaded = ''; return; }
        const edits = r.page_edits || [], applied = r.wiki_applied || {};
        const n = s => edits.filter((_, i) => s === 'pending' ? !applied[i] : applied[i]?.status === s).length;
        box.innerHTML = `${r.error ? `<p class="login-error">${esc(r.error)}</p>` : ''}
            <p>Wiki: ${edits.length} card${edits.length === 1 ? '' : 's'} · ${n('published')} published · ${n('skipped')} skipped · ${n('pending')} not reviewed</p>
            <p>Private notes: ${(r.reference_edits || []).length} proposed · ${r.reference_proposed != null ? 'handled' : 'not handled'}</p>
            ${usage.length ? `<pre>${esc(usage.map(u => `${u.custom_id || u.kind} ${u.model} ${u.stop_reason || ''} in ${u.input_tokens} out ${u.output_tokens} ${money(Number(u.cost_usd || 0))}`).join('\n'))}</pre>` : ''}
            <pre>${esc(log.map(l => `${new Date(l.created_at).toLocaleTimeString()} ${l.event} ${JSON.stringify(l.data).slice(0, 300)}`).join('\n') || 'No events logged.')}</pre>
            <div class="sum-actions"><button type="button" class="sum-secondary" data-act="copy">Copy report for Claude</button>
            <label class="sum-hint"><input type="checkbox" class="sum-history-full"> Include page edits text</label></div>
            ${snaps.length ? `<div class="sum-actions"><button type="button" class="sum-danger" data-act="undo">Undo this run (${new Set(snaps.map(s => s.entry_id)).size} wiki pages)</button></div>` : ''}
            <p class="sum-hint sum-undo-msg" hidden></p>`;
        d._report = full => JSON.stringify(runReport(r, usage, log, full), null, 2);
    }, true);

    $('sum-history-list').addEventListener('click', async e => {
        const btn = e.target.closest('[data-act="copy"]');
        if (!btn) return;
        const d = btn.closest('details');
        try {
            await navigator.clipboard.writeText(d._report(d.querySelector('.sum-history-full').checked));
            btn.textContent = 'Copied!';
        } catch (err) { btn.textContent = 'Copy failed: ' + err.message; }
        setTimeout(() => { btn.textContent = 'Copy report for Claude'; }, 1500);
    });

    // Undo: newest write first, so a page written twice goes back step by step. Pages edited
    // since the run are left alone and listed.
    async function undoRun(r, say) {
        const snaps = await API.getPageSnapshots(r.id);
        const list = kind => [...new Set(snaps.filter(s => s.kind === kind).map(s => s.entry_name))].map(n => '  ' + n).join('\n');
        const made = list('create'), edited = list('edit');
        if (!confirm(`Undo this run on the public "${campaign.name}" wiki?`
            + (made ? `\n\nPages it created are deleted:\n${made}` : '') + (edited ? `\n\nPages it edited go back to how they were:\n${edited}` : '')
            + '\n\nPages edited since the run are left alone. Close any open wiki editor tabs first.')) return false;
        const undone = new Set(), kept = new Set(), failed = [];
        let recapGone = null;
        for (const s of snaps) {
            say(`Undoing ${s.entry_name}…`);
            try {
                const action = kept.has(s.entry_id) ? 'changed' : SummarizerEdits.undoAction(s, await API.getLiveEntry(s.entry_id));
                if (action === 'changed') { kept.add(s.entry_id); failed.push(`${s.entry_name}: edited or deleted since`); continue; }
                if (action === 'delete') await API.deleteEntry(s.entry_id);
                if (action === 'restore') await API.saveBlocksSafe(s.entry_id, s.before_blocks);
                await API.markSnapshotUndone(s.id);
                if (s.card === null) recapGone = s.entry_id; else undone.add(s.card);
            } catch (e) { kept.add(s.entry_id); failed.push(`${s.entry_name}: ${e.message}`); }
        }
        const fresh = await API.getSummaryJob(r.id);
        const applied = { ...(fresh.wiki_applied || {}) };
        for (const i of undone) if (applied[i]) applied[i] = { status: 'undone', at: new Date().toISOString() };
        const saved = await API.updateSummaryJob(r.id, {
            wiki_applied: applied, ...(recapGone && fresh.wiki_entry_url?.includes(recapGone) ? { wiki_entry_url: null } : {}),
        });
        Object.assign(r, { wiki_applied: saved.wiki_applied, wiki_entry_url: saved.wiki_entry_url });
        if (job?.id === r.id) { job = saved; render(); }
        API.logRunEvent(r.id, 'undo', { writes: snaps.length, failed });
        say((failed.length ? `Undone, except: ${[...new Set(failed)].join('; ')}. Fix these by hand in the wiki.` : 'Undone.')
            + ' If you saved private notes from this run, restore them with "Load this version" in Private notes. Categories the run added stay.', failed.length > 0);
        return true;
    }

    $('sum-history-list').addEventListener('click', async e => {
        const btn = e.target.closest('[data-act="undo"]');
        if (!btn) return;
        const d = btn.closest('details'), msg = d.querySelector('.sum-undo-msg');
        const say = (t, bad) => { msg.textContent = t; msg.hidden = !t; msg.classList.toggle('login-error', !!bad); };
        btn.disabled = true;
        try { if (await undoRun(historyRuns.find(x => x.id === d.dataset.run), say)) btn.hidden = true; }
        catch (err) { say(err.message, true); }
        finally { btn.disabled = false; }
    });

    guarded($('sum-history-open'), openHistory);

    // ── Hidden tool: Import into wiki ─────────────────────────────────────────
    // Hidden by default. Ctrl+Alt+Shift+O on this page shows or hides it, and the
    // choice is remembered in this browser only. ponytail: hides the button only; the
    // worker still accepts imports from any editor (lock it there if that ever matters).
    const _TOOLS_KEY = 'ppastel-summarizer-tools';
    const toolsOn = () => { try { return localStorage.getItem(_TOOLS_KEY) === '1'; } catch { return false; } };
    const applyTools = () => { const on = toolsOn(); $('sum-ref-import').hidden = !on; };
    document.addEventListener('keydown', e => {
        if (!(e.ctrlKey && e.altKey && e.shiftKey && e.code === 'KeyO')) return;
        e.preventDefault();
        try { localStorage.setItem(_TOOLS_KEY, toolsOn() ? '0' : '1'); } catch { /* private mode */ }
        applyTools();
    });
    applyTools();
    $('sum-history-close').addEventListener('click', () => historyDialog.close());

    // ── Finish dialog: nothing is lost by accident ────────────────────────────

    const finishDialog = $('sum-finish-dialog');

    function renderFinish() {
        const wikiSaved = !!job.wiki_entry_url;
        const pending = refPending();
        const pagesLeft = (job.page_edits || []).filter((_, i) => !pageDone(i)).length;
        const rows = isImport(job) ? [] : [
            { ok: wikiSaved,
              text: wikiSaved ? `Saved to the wiki. <a href="${esc(job.wiki_entry_url)}" target="_blank" rel="noopener">Open it</a>` : 'Not saved to the wiki yet.',
              btn: wikiSaved ? '' : '<button type="button" data-do="wiki">Save to wiki</button>' },
            { ok: summaryExported,
              text: summaryExported ? 'Downloaded or copied.' : 'Not downloaded as a .md file.',
              btn: summaryExported ? '' : '<button type="button" class="sum-secondary" data-do="download">Download .md</button>' },
        ];
        rows.push(
            { ok: !pagesLeft,
              text: !pagesLeft ? 'Wiki changes are published or skipped.' : `${pagesLeft} page${pagesLeft === 1 ? '' : 's'} of wiki changes not reviewed.`,
              btn: pagesLeft ? '<button type="button" data-do="pages">Review wiki changes</button>' : '' },
            { ok: !pending,
              text: !pending ? 'Private notes are up to date.' : `${job.reference_edits.length} proposed private notes change${job.reference_edits.length === 1 ? '' : 's'} not reviewed.`,
              btn: pending ? '<button type="button" data-do="ref">Review changes</button>' : '' },
        );
        const wasTicked = $('sum-finish-ack').checked;   // keep the box through a re-render
        $('sum-checks').innerHTML = rows.map(r => `<li class="${r.ok ? 'is-ok' : 'is-todo'}">
            <span class="sum-check-text">${r.ok ? '✓' : '✗'} ${r.text}</span>${r.btn}</li>`).join('');
        $('sum-finish-ack').checked = wasTicked;
        updateFinishBtn();
    }

    // Everything saved: Finish is enabled. Something unsaved: it stays disabled until the box is
    // ticked, which means the editor is deliberately discarding that item. The box outranks the rest.
    function updateFinishBtn() {
        const missing = [];
        if (!isImport(job) && !(job.wiki_entry_url || summaryExported)) missing.push('the summary is not saved to the wiki or downloaded');
        if (pagesPending()) missing.push('the wiki changes are not reviewed');
        if (refPending()) missing.push('the private notes changes are not reviewed');
        const unsaved = missing.length > 0;
        $('sum-finish-ack-row').hidden = !unsaved;
        if (!unsaved) $('sum-finish-ack').checked = false;
        $('sum-finish-go').disabled = unsaved && !$('sum-finish-ack').checked;
        $('sum-finish-go').textContent = unsaved ? 'Discard and start over' : 'Finish and start over';
        $('sum-finish-hint').textContent = unsaved
            ? `Not done yet: ${missing.join('; ')}. Fix ${missing.length > 1 ? 'them' : 'it'} above, or tick the box to discard anyway.` : '';
    }
    $('sum-finish-ack').addEventListener('change', updateFinishBtn);

    $('sum-checks').addEventListener('click', e => {
        const what = e.target.closest('[data-do]')?.dataset.do;
        if (!what) return;
        if (what === 'download') { $('sum-download').click(); return; }
        finishDialog.close();
        if (what === 'wiki') {
            selectTab($('sum-output'), 'sum-out-pane-wiki');
            $('sum-entry-name').focus();
        } else if (what === 'ref') openRef('changes');
        else if (what === 'pages') openPages();
    });

    $('sum-finish').addEventListener('click', () => { $('sum-finish-ack').checked = false; renderFinish(); finishDialog.showModal(); });
    $('sum-finish-keep').addEventListener('click', () => finishDialog.close());
    $('sum-finish-x').addEventListener('click', () => finishDialog.close());
    $('sum-finish-go').addEventListener('click', async () => {
        if ($('sum-finish-go').disabled) return;
        $('sum-finish-go').disabled = true;
        try {
            API.logRunEvent(job.id, 'finish', { discarded: !$('sum-finish-ack-row').hidden });
            await API.updateSummaryJob(job.id, { stage: 'done', status: 'closed' });
            finishDialog.close();
            job = null;
            render();
        } catch (e) { alert('Could not finish: ' + e.message); updateFinishBtn(); }
    });

    // ── Start ─────────────────────────────────────────────────────────────────

    const usageReady = refreshUsage();
    sweepCanceled().catch(e => console.warn('[summarizer] cancel sweep failed', e));
    let startId = new URLSearchParams(location.search).get('campaign');
    try { startId ||= localStorage.getItem(_CAMPAIGN_KEY); } catch { /* private mode */ }
    try {
        const m = localStorage.getItem(_MODEL_KEY);
        const radio = m && document.querySelector(`input[name="sum-model"][value="${m}"]`);
        if (radio) radio.checked = true;
    } catch { /* private mode */ }
    await Promise.all([selectCampaign(startId, true), usageReady]);
    pageEl.classList.remove('wiki-pending');
    if (location.hash === '#reference') openRef();
})().catch(e => {
    // Never fail silently: show why the page could not start.
    console.error('[summarizer]', e);
    document.querySelector('.sum-page')?.classList.remove('wiki-pending');   // never hide the error
    const el = document.getElementById('sum-fatal');
    if (el) { el.hidden = false; el.textContent = 'The summarizer could not start: ' + (e.message || e); }
    const u = document.getElementById('sum-usage-text');
    if (u) u.textContent = 'Usage unavailable.';
});
