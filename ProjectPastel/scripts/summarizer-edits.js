// ─────────────────────────────────────────────────────────────────────────────
// summarizer-edits.js — applies Claude's line edits to a text (summary draft or
// campaign reference doc). Loaded before summarizer.js; also run by
// workers/summarizer/test.mjs.
//
// Line numbers are 1-based and always refer to the ORIGINAL text Claude saw,
// so edits can be accepted or skipped in any combination.
//   { op: 'replace',      line, end_line, text }  lines line..end_line -> text
//   { op: 'delete',       line, end_line }        remove lines line..end_line
//   { op: 'append',       line, text }            add text to the end of a line
//   { op: 'insert_after', line, text }            new line(s) after a line (0 = top)
// `text` may contain newlines.
// ─────────────────────────────────────────────────────────────────────────────

const SummarizerEdits = (() => {

    // Line-numbered copy of a text, as sent to Claude ("12| text").
    function number(text) {
        return text.split('\n').map((l, i) => `${i + 1}| ${l}`).join('\n');
    }

    // Returns { text, conflicts: [index, ...] }. An edit is a conflict (and is
    // skipped) if its line numbers are out of range or it touches lines that an
    // earlier accepted edit already replaced or deleted.
    function apply(text, edits) {
        const lines = text === '' ? [] : text.split('\n');
        const n = lines.length;
        const owner   = new Array(n + 1).fill(-1);  // line -> index of replace/delete edit
        const start   = new Map();                  // first line -> replacement text
        const appends = new Map();                  // line -> [text]
        const inserts = new Map();                  // line -> [text]
        const conflicts = [];

        edits.forEach((e, idx) => {
            const a = e.line, b = Math.max(e.end_line || e.line, e.line);
            const inRange = x => Number.isInteger(x) && x >= 1 && x <= n;

            if (e.op === 'replace' || e.op === 'delete') {
                if (!inRange(a) || !inRange(b)) return conflicts.push(idx);
                for (let i = a; i <= b; i++) if (owner[i] !== -1 || appends.has(i)) return conflicts.push(idx);
                for (let i = a; i <= b; i++) owner[i] = idx;
                if (e.op === 'replace') start.set(a, e.text ?? '');
            } else if (e.op === 'append') {
                if (!inRange(a) || owner[a] !== -1) return conflicts.push(idx);
                appends.set(a, [...(appends.get(a) || []), e.text ?? '']);
            } else if (e.op === 'insert_after') {
                if (!(a === 0 || inRange(a))) return conflicts.push(idx);
                inserts.set(a, [...(inserts.get(a) || []), e.text ?? '']);
            } else {
                conflicts.push(idx);
            }
        });

        const out = [...(inserts.get(0) || [])];
        for (let i = 1; i <= n; i++) {
            if (owner[i] === -1) out.push(lines[i - 1] + (appends.get(i) || []).map(t => (/^\s/.test(t) ? '' : ' ') + t).join(''));
            else if (start.has(i)) out.push(start.get(i));
            out.push(...(inserts.get(i) || []));
        }
        return { text: out.join('\n'), conflicts };
    }

    // ── Big inputs: split, merge, and keep the wiki context bounded ───────────

    // Splits a long doc into parts of at most ~maxChars, only at blank lines (or, for a
    // single huge paragraph, at line breaks), so an entry is rarely cut in half.
    function splitDoc(text, maxChars) {
        const paras = String(text || '').split(/\n\s*\n/);
        const parts = [];
        let cur = '';
        const push = () => { if (cur.trim()) parts.push(cur.trim()); cur = ''; };
        for (const p of paras) {
            const pieces = p.length <= maxChars ? [p] : p.split('\n').reduce((acc, line) => {
                const last = acc[acc.length - 1];
                if (last !== undefined && last.length + line.length + 1 <= maxChars) acc[acc.length - 1] = last + '\n' + line;
                else acc.push(line);
                return acc;
            }, []);
            for (const piece of pieces) {
                if (cur && cur.length + piece.length + 2 > maxChars) push();
                cur = cur ? cur + '\n\n' + piece : piece;
            }
        }
        push();
        return parts.length ? parts : [''];
    }

    // Merges Markdown texts section by section ("#"/"##" headings): sections with the same
    // heading are combined in first-seen order, and repeated lines are dropped.
    function mergeSections(texts) {
        const order = [], body = new Map();
        for (const t of texts) {
            let head = '';
            for (const raw of String(t || '').split('\n')) {
                const line = raw.trimEnd();
                if (/^#{1,6}\s/.test(line.trim())) { head = line.trim(); }
                if (!body.has(head)) { body.set(head, []); order.push(head); }
                if (line.trim() === head && head) continue;
                const lines = body.get(head);
                if (line.trim() && !lines.some(l => l.trim() === line.trim())) lines.push(line);
            }
        }
        return order.map(h => [h, ...body.get(h)].filter(Boolean).join('\n'))
            .filter(s => s.trim()).join('\n');
    }

    // Combines the page_edits of several import parts: edits to the same existing page join
    // one item (all parts saw the same snapshot, so line numbers agree), and new pages with
    // the same name (case-insensitive) become one page whose text is merged by section.
    function mergePageEdits(lists) {
        const out = [], byPage = new Map(), byNew = new Map();
        for (const p of lists.flat()) {
            if (p.page) {
                if (byPage.has(p.page)) byPage.get(p.page).edits.push(...(p.edits || []));
                else { const c = { ...p, edits: [...(p.edits || [])] }; byPage.set(p.page, c); out.push(c); }
                continue;
            }
            const key = String(p.new_name || '').trim().toLowerCase();
            const text = (p.edits || []).map(e => e.text || '').join('\n');
            if (key && byNew.has(key)) {
                const c = byNew.get(key);
                c._texts.push(text);
                c.new_subtitle ||= p.new_subtitle;
                c.new_category ||= p.new_category;
            } else {
                const c = { ...p, _texts: [text] };
                if (key) byNew.set(key, c);
                out.push(c);
            }
        }
        return out.map(c => {
            if (!c._texts) return c;
            const { _texts, ...rest } = c;
            const reason = (c.edits || [])[0]?.reason || 'New page';
            return { ...rest, edits: [{ op: 'insert_after', line: 0, end_line: 0, text: _texts.length > 1 ? mergeSections(_texts) : _texts[0], reason }] };
        });
    }

    // Pages worth sending in full: those whose name (a distinctive word of it) appears in the
    // haystack (transcript + draft, or an import part). The rest go as names only.
    const NAME_STOP = new Set(['the', 'professor', 'prof', 'headmaster', 'head', 'lady', 'lord', 'sir', 'doctor', 'captain',
        'king', 'queen', 'prince', 'princess', 'college', 'house', 'school', 'city', 'town', 'and', 'of']);
    function mentioned(name, haystack) {
        const hay = String(haystack || '').toLowerCase();
        const words = String(name || '').toLowerCase().split(/[^a-z0-9'À-ɏ]+/)
            .filter(w => w.length >= 3 && !NAME_STOP.has(w));
        if (!words.length) return hay.includes(String(name || '').toLowerCase().trim());   // e.g. "The Doctor": whole name
        return words.some(w => new RegExp(`(^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(hay));
    }

    // ── Wrong-campaign check (runs in the browser before anything is sent) ────

    // Which campaign does a transcript sound like? names: [{ campaign_id, name }], every wiki
    // page of every campaign (recaps left out). Counts the distinct name words that belong to
    // one campaign only. Returns { best, score, current } when another campaign clearly beats
    // the chosen one, else null.
    // ponytail: plain word matching, blind to misheard names and to campaigns with almost no
    // pages. Claude's own check in the draft (campaign_match) covers those.
    function wrongCampaign(text, names, currentId) {
        const split = s => String(s || '').toLowerCase().split(/[^a-z0-9'\u00c0-\u024f]+/).map(w => w.replace(/^'+|'s$|'+$/g, ''));
        const owner = new Map();   // word -> campaign id, or null when several campaigns use it
        for (const { campaign_id, name } of names) {
            for (const w of split(name)) {
                if (w.length < 4 || NAME_STOP.has(w)) continue;
                owner.set(w, owner.has(w) && owner.get(w) !== campaign_id ? null : campaign_id);
            }
        }
        const score = new Map();
        for (const w of new Set(split(text))) {
            const id = owner.get(w);
            if (id) score.set(id, (score.get(id) || 0) + 1);
        }
        const current = score.get(currentId) || 0;
        const [best, top] = [...score].filter(([id]) => id !== currentId).sort((a, b) => b[1] - a[1])[0] || [null, 0];
        return top >= WRONG_MIN && top >= current * WRONG_RATIO ? { best, score: top, current } : null;
    }
    const WRONG_MIN = 5, WRONG_RATIO = 2;

    // ── Undo a run ────────────────────────────────────────────────────────────

    // Same content whatever the key order (Postgres jsonb reorders keys) and whatever the row ids.
    const canon = v => Array.isArray(v) ? v.map(canon)
        : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => [k, canon(v[k])])) : v;
    const sameBlocks = (a, b) => JSON.stringify((a || []).map(x => [x.type, canon(x.content)]))
        === JSON.stringify((b || []).map(x => [x.type, canon(x.content)]));

    // What undoing one snapshot should do to the page as it is now (live = null: page is gone).
    // 'restore' | 'delete' | 'done' (nothing left to undo) | 'changed' (edited since: leave it alone)
    function undoAction(snap, live) {
        if (snap.kind === 'create') {
            if (!live) return 'done';
            const untouched = live.name === snap.entry_name && (live.subtitle || null) === (snap.entry_subtitle || null)
                && !live.profile_image && !live.banner_image && !Object.keys(live.extra_props || {}).length;
            // No blocks: the page was made but writing its text failed.
            return untouched && (!live.blocks.length || sameBlocks(live.blocks, snap.after_blocks)) ? 'delete' : 'changed';
        }
        if (!live) return 'changed';
        if (sameBlocks(live.blocks, snap.after_blocks)) return 'restore';
        return sameBlocks(live.blocks, snap.before_blocks) ? 'done' : 'changed';
    }

    return { number, apply, splitDoc, mergeSections, mergePageEdits, mentioned, wrongCampaign, undoAction };
})();

if (typeof module !== 'undefined') module.exports = SummarizerEdits;
