// ─────────────────────────────────────────────────────────────────────────────
// wiki-text.js — wiki page blocks <-> numbered text lines, for the summarizer.
// Loaded before summarizer.js; also run by workers/summarizer/test.mjs.
//
// toLines(blocks) turns every text unit of a page (headings, paragraphs, list
// items, quotes, callouts, property rows, toggle headings, and the same inside
// toggles and columns) into exactly one line. Images, tables, embeds and other
// non-text blocks produce no lines and are never touched.
//
// applyEdits(blocks, edits) applies Claude's line edits (same shape as
// summarizer-edits.js: replace / delete / append / insert_after, line numbers
// against toLines(blocks).text) back onto the real blocks. Lines nobody edits
// keep their block and HTML exactly. Edits that can't map cleanly are returned
// as conflicts and skipped.
// ─────────────────────────────────────────────────────────────────────────────

const WikiText = (() => {

    // ── Markdown -> wiki blocks (also used for new pages and the summary) ─────

    const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    // Escapes first, so Claude-written text can never inject HTML.
    const inline = s => esc(s)
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')   // http(s) links only
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');

    const BULLET = /^([-*+]|\d+\.)\s+/;

    // Produces the same block shapes the wiki renderer (supabase-fetch.js) reads.
    function mdToBlocks(md) {
        const blocks = [];
        let list = null, quote = null, para = null;
        const flush = () => {
            if (list)  blocks.push(list);
            if (quote) blocks.push({ type: 'quote', content: { html: quote.join('<br>') } });
            if (para)  blocks.push({ type: 'paragraph', content: { html: para.join(' ') } });
            list = quote = para = null;
        };
        for (const raw of String(md || '').split('\n')) {
            const line = raw.trim();
            let m;
            if (!line) { flush(); continue; }
            if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) {
                flush();
                const lvl = Math.min(4, Math.max(2, m[1].length + 1)); // wiki has no h1
                blocks.push({ type: 'heading_' + lvl, content: { html: inline(m[2]) } });
            } else if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
                flush(); blocks.push({ type: 'divider', content: {} });
            } else if ((m = /^>\s?(.*)$/.exec(line))) {
                if (!quote) { flush(); quote = []; }
                quote.push(inline(m[1]));
            } else if ((m = /^([-*+]|\d+\.)\s+(.*)$/.exec(line))) {
                const type = /\d/.test(m[1]) ? 'numbered_list' : 'bulleted_list';
                if (!list || list.type !== type) { flush(); list = { type, content: { items: [] } }; }
                list.content.items.push(inline(m[2]));
            } else {
                if (list || quote) flush();
                (para ||= []).push(inline(line));
            }
        }
        flush();
        return blocks;
    }

    function blocksToHtml(blocks) {
        return blocks.map(b => {
            const c = b.content;
            if (b.type.startsWith('heading_')) return `<h${b.type.slice(8)}>${c.html}</h${b.type.slice(8)}>`;
            if (b.type === 'divider') return '<hr>';
            if (b.type === 'quote') return `<blockquote>${c.html}</blockquote>`;
            if (b.type.endsWith('_list')) {
                const t = b.type === 'numbered_list' ? 'ol' : 'ul';
                return `<${t}>${c.items.map(i => `<li>${i}</li>`).join('')}</${t}>`;
            }
            return `<p>${c.html}</p>`;
        }).join('');
    }

    // ── HTML -> one line of light Markdown ────────────────────────────────────

    function htmlToText(html) {
        return String(html ?? '')
            .replace(/<br\s*\/?>/gi, ' ')
            .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**')
            .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, '*$2*')
            .replace(/<[^>]*>/g, '')
            .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
            .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
            .replace(/&amp;/g, '&')
            .replace(/\s+/g, ' ').trim();
    }

    // True when the HTML has formatting a rewrite would lose (links, underline, colour...).
    const isRich = html => /<(?!\/?(strong|b|em|i|br)\b)[a-z]/i.test(String(html ?? ''));

    const oneLine = s => String(s ?? '').replace(/\s*\n\s*/g, ' ').trim();

    // ── Blocks -> units ───────────────────────────────────────────────────────
    // A unit: { kind, arr (container array), blk, i (item/row index), line, rich, ro,
    //          where (layout path, e.g. 'column 1 of 2 › toggle “Backstory”'), empty (toggle with no body) }

    const HEAD = blk => '#'.repeat(Math.max(1, Number(blk.type.slice(8)) - 1)) + ' ';

    const within = (where, label) => where ? `${where} › ${label}` : label;

    // tlvl: heading level of the toggle this array sits in (0 = not in a toggle).
    function collect(arr, out, where = '', tlvl = 0) {
        arr.forEach(blk => {
            const c = blk?.content || {};
            const add = (kind, line, extra) => out.push({ kind, arr, blk, line, rich: false, ro: false, where, tlvl, ...extra });
            switch (blk?.type) {
                case 'heading_2': case 'heading_3': case 'heading_4':
                    add('heading', HEAD(blk) + htmlToText(c.html), { rich: isRich(c.html) }); break;
                case 'paragraph':
                    add('paragraph', htmlToText(c.html), { rich: isRich(c.html) }); break;
                case 'callout':
                    add('callout', htmlToText(c.html), { rich: isRich(c.html) }); break;
                case 'quote':
                    add('quote', '> ' + htmlToText(c.html), { rich: isRich(c.html) }); break;
                case 'bulleted_list': case 'numbered_list':
                    (c.items || []).forEach((it, i) => add('item', (blk.type === 'numbered_list' ? `${i + 1}. ` : '- ') + htmlToText(it), { i, rich: isRich(it) }));
                    break;
                case 'props_block':
                    (c.rows || []).forEach((r, i) => add('prop', `${oneLine(r.key)}: ${oneLine(r.value)}`,
                        { i, where: within(where, c.label ? `property box “${htmlToText(c.label)}”` : 'property box') }));
                    break;
                case 'toggle': {
                    const h = c.heading;
                    const title = htmlToText(typeof h === 'object' && h ? h.html : h);
                    const empty = !(Array.isArray(c.blocks) && c.blocks.length) && !c.body;
                    if (h && typeof h === 'object') {
                        add('toggle', '#'.repeat(Math.max(1, (h.level || 2) - 1)) + ' ' + title, { rich: isRich(h.html), empty });
                    } else if (typeof h === 'string' && h) {
                        add('toggle', '# ' + title, { ro: true });   // legacy string heading: read-only
                    }
                    if (!empty && Array.isArray(c.blocks)) collect(c.blocks, out, within(where, `toggle “${title}”`), Number(h?.level) || 2);
                    break;                                                    // legacy string body: no lines
                }
                case 'columns': {
                    const items = c.items || [];
                    const widths = items.map(it => Math.max(1, (Array.isArray(it) ? 1 : it?.width) || 1));
                    const widest = Math.max(...widths);
                    items.forEach((item, k) => {
                        const inner = Array.isArray(item) ? item : item?.blocks;
                        const size = widths.every(w => w === widest) ? '' : widths[k] === widest ? ', main' : ', narrow side column';
                        if (Array.isArray(inner)) collect(inner, out, within(where, `column ${k + 1} of ${items.length}${size}`), tlvl);
                    });
                    break;
                }
                default: break;   // images, tables, embeds, dividers...: no text lines
            }
        });
        return out;
    }

    // layout: [[afterLine, note]] — where the following lines sit on the page, and empty toggles.
    // Shown to Claude between the numbered lines (unnumbered), so it knows columns and toggles.
    function toLines(blocks) {
        const units = collect(blocks || [], []);
        const layout = [];
        units.forEach((u, i) => {
            if (u.where !== (i ? units[i - 1].where : '')) layout.push([i, u.where ? `in ${u.where}:` : 'in the main page:']);
            if (u.empty) layout.push([i + 1, `(this toggle is empty: insert_after line ${i + 1} puts text inside it)`]);
        });
        return { text: units.map(u => u.line).join('\n'), units, layout };
    }

    // ── Apply line edits back onto blocks ─────────────────────────────────────

    const strip = (kind, s, u) => {
        s = String(s ?? '').trim();
        if (kind === 'heading' || kind === 'toggle') return s.replace(/^#+\s*/, '');
        if (kind === 'quote') return s.replace(/^>\s?/, '');
        if (kind === 'item') return s.replace(BULLET, '');
        if (kind === 'prop') {
            const key = String(u.blk.content.rows[u.i].key ?? '');
            return s.toLowerCase().startsWith(key.toLowerCase() + ':') ? s.slice(key.length + 1).trim() : s;
        }
        return s;
    };

    function setText(u, s) {
        const c = u.blk.content;
        const v = strip(u.kind, s, u);
        if (u.kind === 'item') c.items[u.i] = inline(v);
        else if (u.kind === 'prop') c.rows[u.i].value = v;
        else if (u.kind === 'toggle') c.heading.html = inline(v);
        else c.html = inline(v);   // heading, paragraph, quote, callout: style fields untouched
    }

    function appendText(u, t) {
        const c = u.blk.content;
        const sep = /^\s/.test(t) ? '' : ' ';
        if (u.kind === 'item') c.items[u.i] += sep + inline(oneLine(t));
        else if (u.kind === 'prop') c.rows[u.i].value = String(c.rows[u.i].value ?? '') + sep + oneLine(t);
        else if (u.kind === 'toggle') c.heading.html += sep + inline(oneLine(t));
        else c.html = (c.html || '') + sep + inline(oneLine(t));
    }

    // One block per line (a plain line is its own paragraph), adjacent bullets merged into one list.
    // Headings placed inside a toggle sit below the toggle's own heading level.
    const demote = (blocks, tlvl) => !tlvl ? blocks : blocks.map(b => b.type.startsWith('heading_') && Number(b.type.slice(8)) <= tlvl
        ? { ...b, type: 'heading_' + Math.min(4, tlvl + 1) } : b);

    function linesToBlocks(lines) {
        const out = [];
        for (const b of lines.flatMap(l => mdToBlocks(l))) {
            const prev = out[out.length - 1];
            if (prev && b.type.endsWith('_list') && prev.type === b.type) prev.content.items.push(...b.content.items);
            else out.push(b);
        }
        return out;
    }

    function applyEdits(blocks, edits) {
        const root = JSON.parse(JSON.stringify(blocks || []));
        const units = collect(root, []);
        const n = units.length;
        const owner = new Array(n + 1).fill(-1);
        const appended = new Set();
        const conflicts = [];
        const inRange = x => Number.isInteger(x) && x >= 1 && x <= n;

        // Pass 1: validate (same ownership rules as summarizer-edits.js). Every refused edit gets a
        // reason the review shows; prose aimed at a property line is moved to the end of the main text.
        const ok = [];
        const reasons = {};              // edit index -> why it can't be placed
        const moved = {};                // edit index -> line it will actually be inserted after
        const isProse = t => !String(t ?? '').split('\n').filter(l => l.trim()).every(l => /^[^:]+:/.test(l));
        // Last line of the page's main text: not a property, not in a narrow side column.
        let mainEnd = 0;
        units.forEach((u, i) => { if (u.kind !== 'prop' && !/narrow side column/.test(u.where)) mainEnd = i + 1; });
        (edits || []).forEach((e, idx) => {
            if (e.op === 'replace' && !String(e.text ?? '').trim()) e = { ...e, op: 'delete' };   // no empty lines left behind
            const a = e.line, b = Math.max(e.end_line || e.line, e.line);
            const bad = why => { conflicts.push(idx); reasons[idx] = why; };
            if (e.op === 'replace' || e.op === 'delete') {
                if (!inRange(a) || !inRange(b)) return bad(`line ${inRange(a) ? b : a} doesn't exist on this page`);
                const first = units[a - 1];
                let mixed = false;
                for (let i = a; i <= b; i++) {
                    const u = units[i - 1];
                    if (owner[i] !== -1 || appended.has(i)) return bad(`line ${i} is already changed by another change`);
                    if (u.ro) return bad(`line ${i} is an old-style toggle heading and can't be edited here`);
                    if (u.kind === 'prop' || first.kind === 'prop') {
                        if (u.blk !== first.blk || u.kind !== first.kind) return bad('it mixes property lines with other lines');
                    } else if (u.kind === 'toggle' || first.kind === 'toggle') {
                        if (i > a) return bad('it covers a toggle heading together with other lines');
                    } else if (u.arr !== first.arr) {
                        return bad('it spans different parts of the page (e.g. two columns, or a toggle and the page)');
                    } else if (u.kind !== first.kind || (u.kind === 'item' && u.blk !== first.blk)) mixed = true;
                }
                if (e.op === 'delete' && first.kind === 'toggle') return bad('it would delete a whole toggle and everything in it');
                if (first.kind === 'toggle' && /\n/.test(String(e.text ?? '').trim())
                    && !Array.isArray(first.blk.content.blocks) && first.blk.content.body) return bad('the toggle has old-style text that would be lost');
                if (e.op === 'replace' && first.kind === 'prop' && /\n/.test(String(e.text ?? '').trim())) return bad('a property value must be a single line');
                for (let i = a; i <= b; i++) owner[i] = idx;
                if (mixed) e = { ...e, mixed: true };
            } else if (e.op === 'append') {
                if (!inRange(a)) return bad(`line ${a} doesn't exist on this page`);
                if (owner[a] !== -1) return bad(`line ${a} is already changed by another change`);
                if (units[a - 1].ro) return bad(`line ${a} is an old-style toggle heading and can't be edited here`);
                appended.add(a);
            } else if (e.op === 'insert_after') {
                if (!(a === 0 || inRange(a))) return bad(`line ${a} doesn't exist on this page`);
                if (a > 0) {
                    const u = units[a - 1];
                    if (u.kind === 'prop' && isProse(e.text)) {
                        if (!mainEnd) return bad('text can\'t go after a property line, and this page has no main text area to put it in');
                        e = { ...e, line: mainEnd, end_line: mainEnd };
                        moved[idx] = mainEnd;
                    }
                    const t = units[e.line - 1];
                    if (t.kind === 'toggle' && !Array.isArray(t.blk.content.blocks) && t.blk.content.body) return bad('the toggle has old-style text, so nothing can be added inside it');
                }
            } else return bad(`unknown change type "${e.op}"`);
            ok.push(e);
        });

        // Pass 2: mutate by object reference, so earlier changes never shift later targets.
        const dropBlk = new Set();                 // blocks to remove
        const dropItem = new Map();                // blk -> Set(item/row index)
        const afterBlk = new Map();                // blk -> [new blocks]
        const afterItem = new Map();               // blk -> Map(index -> [items])
        const prepend = new Map();                 // container array -> [new blocks]
        const touched = new Set([root]);
        const push = (m, k, v) => m.set(k, [...(m.get(k) || []), ...v]);
        const pushItems = (blk, i, items) => {
            if (!afterItem.has(blk)) afterItem.set(blk, new Map());
            push(afterItem.get(blk), i, items);
        };
        const dropUnit = u => {
            if (u.kind === 'item' || u.kind === 'prop') {
                if (!dropItem.has(u.blk)) dropItem.set(u.blk, new Set());
                dropItem.get(u.blk).add(u.i);
            } else dropBlk.add(u.blk);
            touched.add(u.arr);
        };
        // New content placed after unit u.
        const placeAfter = (u, lines, asKind) => {
            lines = lines.map(l => l.trim()).filter(Boolean);
            if (!lines.length) return;
            const kind = asKind || u.kind;
            if (kind === 'item' && lines.every(l => BULLET.test(l) || asKind)) {
                return pushItems(u.blk, u.i, lines.map(l => inline(l.replace(BULLET, ''))));
            }
            if (kind === 'prop' && lines.every(l => /^[^:]+:\s*/.test(l))) {
                return pushItems(u.blk, u.i, lines.map(l => {
                    const k = l.indexOf(':');
                    return { key: l.slice(0, k).trim(), value: l.slice(k + 1).trim() };
                }));
            }
            if (u.kind === 'toggle') {
                const c = u.blk.content;
                if (!Array.isArray(c.blocks)) c.blocks = [];
                touched.add(c.blocks);
                return push(prepend, c.blocks, demote(linesToBlocks(lines), Number(c.heading?.level) || 2));
            }
            touched.add(u.arr);
            push(afterBlk, u.blk, demote(linesToBlocks(lines), u.tlvl));
        };

        for (const e of ok) {
            const a = e.line, b = Math.max(e.end_line || e.line, e.line);
            if (e.op === 'replace' && e.mixed) {
                // Lines of different kinds (e.g. a heading and paragraphs): replace them all with new blocks.
                for (let i = a; i <= b; i++) dropUnit(units[i - 1]);
                const u = units[a - 1];
                touched.add(u.arr);
                push(afterBlk, u.blk, demote(linesToBlocks(String(e.text ?? '').split('\n').map(l => l.trim()).filter(Boolean)), u.tlvl));
            } else if (e.op === 'replace') {
                const u = units[a - 1];
                const [firstLine, ...rest] = String(e.text ?? '').split('\n');
                setText(u, firstLine);
                for (let i = a + 1; i <= b; i++) dropUnit(units[i - 1]);
                placeAfter(u, rest, u.kind === 'item' ? 'item' : undefined);
            } else if (e.op === 'delete') {
                for (let i = a; i <= b; i++) dropUnit(units[i - 1]);
            } else if (e.op === 'append') {
                appendText(units[a - 1], e.text);
            } else if (a === 0) {
                push(prepend, root, linesToBlocks(String(e.text ?? '').split('\n').map(l => l.trim()).filter(Boolean)));
            } else {
                placeAfter(units[a - 1], String(e.text ?? '').split('\n'));
            }
        }

        // Pass 3: rebuild item lists and row lists, then container arrays.
        const rebuildList = (blk, key) => {
            const old = blk.content[key] || [];
            const gone = dropItem.get(blk) || new Set();
            const add = afterItem.get(blk) || new Map();
            const next = [];
            old.forEach((it, i) => { if (!gone.has(i)) next.push(it); next.push(...(add.get(i) || [])); });
            blk.content[key] = next;
            if (!next.length) dropBlk.add(blk);
        };
        for (const blk of new Set([...dropItem.keys(), ...afterItem.keys()])) {
            rebuildList(blk, blk.type === 'props_block' ? 'rows' : 'items');
        }
        for (const arr of touched) {
            const next = [...(prepend.get(arr) || [])];
            for (const blk of arr) {
                if (!dropBlk.has(blk)) next.push(blk);
                next.push(...(afterBlk.get(blk) || []));
            }
            arr.splice(0, arr.length, ...next);
        }
        // Containers whose list emptied out may live in arrays nobody else touched.
        if (dropBlk.size) {
            const sweep = arr => {
                for (let i = arr.length - 1; i >= 0; i--) if (dropBlk.has(arr[i])) arr.splice(i, 1);
                arr.forEach(blk => {
                    const c = blk?.content;
                    if (blk?.type === 'toggle' && Array.isArray(c?.blocks)) sweep(c.blocks);
                    if (blk?.type === 'columns') (c?.items || []).forEach(it => {
                        const inner = Array.isArray(it) ? it : it?.blocks;
                        if (Array.isArray(inner)) sweep(inner);
                    });
                });
            };
            sweep(root);
        }

        return { blocks: root, conflicts, reasons, moved };
    }

    // ── New page from a category's existing layout ───────────────────────────
    // tpl: blocks of an existing page in the category. Keeps its layout (columns,
    // toggles, property boxes, headings, dividers), drops its text and media, fills
    // property values from "Key: value" lines of md, and puts the rest of md into
    // the main toggle (Backstory / Description / ...), or at the end if it has none.
    const TEXT_OR_MEDIA = new Set(['paragraph', 'bulleted_list', 'numbered_list', 'quote', 'callout', 'image', 'audio',
        'embed', 'bookmark', 'entry_link', 'table']);

    function fromTemplate(tpl, md) {
        const toggles = [], rows = [];
        const blank = arr => arr.filter(b => b && !TEXT_OR_MEDIA.has(b.type)).map(({ type, content }) => {
            const c = JSON.parse(JSON.stringify(content || {}));
            if (type === 'props_block') { (c.rows ||= []).forEach(r => { r.value = ''; rows.push(r); }); }
            if (type === 'toggle') { c.blocks = []; delete c.body; toggles.push(c); }
            if (type === 'columns') {
                c.items = (c.items || []).map(it => Array.isArray(it) ? blank(it) : { ...it, blocks: blank(it?.blocks || []) });
            }
            return { type, content: c };
        });
        const root = blank(tpl || []);
        const keys = new Map(rows.map(r => [String(r.key).trim().toLowerCase(), r]));
        const body = [];
        for (const line of String(md || '').split('\n')) {
            const m = /^([^:#>*\-][^:]{0,40}):\s*(.*)$/.exec(line.trim());
            const row = m && keys.get(m[1].trim().toLowerCase());
            if (row && !row.value) row.value = m[2].trim();
            else body.push(line);
        }
        const blocks = mdToBlocks(body.join('\n'));
        const main = toggles.find(t => /backstory|description|bio|about|story|overview|notes|info/i.test(htmlToText(t.heading?.html ?? t.heading)))
            || toggles[0];
        if (!main) return [...root, ...blocks];
        // Headings inside a toggle sit one level below its own heading.
        const lvl = Number(main.heading?.level) || 2;
        main.blocks = blocks.map(b => b.type.startsWith('heading_')
            ? { ...b, type: 'heading_' + Math.min(4, Number(b.type.slice(8)) + lvl - 1) } : b);
        return root;
    }

    // Does this page have a layout worth copying for new pages of its category?
    const hasLayout = blocks => (blocks || []).some(b => b?.type === 'columns' || b?.type === 'toggle' || b?.type === 'props_block');
    const layoutKeys = blocks => collect(blocks || [], []).filter(u => u.kind === 'prop').map(u => String(u.blk.content.rows[u.i].key).trim()).filter(Boolean);

    return { toLines, applyEdits, fromTemplate, hasLayout, layoutKeys, mdToBlocks, blocksToHtml, inline, htmlToText, esc };
})();

if (typeof module !== 'undefined') module.exports = WikiText;
