import assert from 'node:assert/strict';
import { cycleBounds } from './billing.js';

const env = { BILLING_CYCLE_DAY: '14' };
let b = cycleBounds(env, new Date('2026-11-17T00:00:00Z'));
assert.equal(b.start.toISOString().slice(0, 10), '2026-11-14');
assert.equal(b.end.toISOString().slice(0, 10), '2026-12-14');
b = cycleBounds(env, new Date('2026-01-05T00:00:00Z'));        // before renewal day, crosses year
assert.equal(b.start.toISOString().slice(0, 10), '2025-12-14');
assert.equal(b.end.toISOString().slice(0, 10), '2026-01-14');
assert.equal(cycleBounds({ BILLING_CYCLE_DAY: '31' }, new Date('2026-02-20Z')).start.getUTCDate(), 28);
console.log('billing ok');

// ── Line edits (scripts/summarizer-edits.js) ────────────────────────────────
import { createRequire } from 'node:module';
const { apply, number } = createRequire(import.meta.url)('../../scripts/summarizer-edits.js');

const base = 'a\nb\nc\nd';
assert.equal(number('x\ny'), '1| x\n2| y');
assert.deepEqual(apply(base, []), { text: base, conflicts: [] });
// replace, delete range, append, insert at top and after a line
let r = apply(base, [
    { op: 'replace', line: 2, end_line: 2, text: 'B' },
    { op: 'delete', line: 3, end_line: 4 },
    { op: 'append', line: 1, text: 'more' },
    { op: 'insert_after', line: 0, text: 'top' },
    { op: 'insert_after', line: 2, text: 'new1\nnew2' },
]);
assert.equal(r.text, 'top\na more\nB\nnew1\nnew2');
assert.deepEqual(r.conflicts, []);
// overlapping edits and bad line numbers are skipped, not guessed
r = apply(base, [
    { op: 'replace', line: 2, end_line: 3, text: 'X' },
    { op: 'delete', line: 3, end_line: 3 },        // overlaps edit 0
    { op: 'append', line: 2, text: 'y' },          // line already replaced
    { op: 'replace', line: 9, end_line: 9, text: 'z' }, // out of range
    { op: 'explode', line: 1 },                    // unknown op
]);
assert.equal(r.text, 'a\nX\nd');
assert.deepEqual(r.conflicts, [1, 2, 3, 4]);
// empty doc: only insert_after 0 works (first reference doc for a campaign)
assert.equal(apply('', [{ op: 'insert_after', line: 0, text: 'The Party\n  Bob' }]).text, 'The Party\n  Bob');
console.log('edits ok');

// ── Transcript cleaner (scripts/transcript-clean.js) ────────────────────────
const { clean: c } = createRequire(import.meta.url)('../../scripts/transcript-clean.js');
const clean = t => c(t).text;
assert.equal(clean('0:00\n0 seconds\n[music]\n0:05\n5 seconds\n[music]'), '[00:00:00] [music]\n[00:00:05] [music]');
assert.equal(clean('10:52\n10 minutes, 52 seconds\nback. Hey\n17:00\n17 minutes\nthem are'), '[00:10:52] back. Hey\n[00:17:00] them are');
assert.equal(clean('1:00:04\n1 hour, 4 seconds\nYeah.\n1:01:35\n1 hour, 1 minute, 35 seconds\nI I could'), '[01:00:04] Yeah.\n[01:01:35] I I could');
assert.equal(clean('1:02:001 hour, 2 minutes So, after swallowing'), '[01:02:00] So, after swallowing');
assert.equal(clean('17:0017 minutes them\n0:055 seconds hi'), '[00:17:00] them\n[00:00:05] hi');
assert.equal(clean('We met at 3:30 sharp'), 'We met at 3:30 sharp');   // no duration -> untouched
assert.equal(clean('1:05\nhello'), '[00:01:05]\nhello');            // bare stamp line
assert.equal(clean('1:02:00\n1 hour, 2 minutes 5 people came'), '[01:02:00] 5 people came');
assert.deepEqual(c('1:02:00\n1 hour, 2 minutes\nok\n0:10\n10 seconds\nbacktrack').flags.length, 1);   // goes backward
assert.equal(c('1:02:00\n1 hour, 3 minutes\nok').flags.length, 1);   // duration mismatch
assert.equal(c('0:05\n5 seconds\nfine').flags.length, 0);
const mid = c('so then 1:02:00 1 hour, 2 minutes he left');
assert.equal(mid.text, 'so then 1:02:00 1 hour, 2 minutes he left');   // mid-line: skipped + flagged
assert.equal(mid.flags.length, 1);
console.log('transcript-clean ok');

// ── Wiki page text <-> blocks (scripts/wiki-text.js) ────────────────────────
const W = createRequire(import.meta.url)('../../scripts/wiki-text.js');
const page = [
    { id: 'h', type: 'heading_2', content: { html: 'Bio', color: '#f3b0c3', divider: 'full' } },
    { id: 'img', type: 'image', content: { url: 'x.png' } },
    { id: 'p', type: 'paragraph', content: { html: 'A <strong>tall</strong> elf<br>from the north &amp; west.' } },
    { id: 'l', type: 'bulleted_list', content: { items: ['one', 'two <a href="#">link</a>', 'three'] } },
    { id: 'pr', type: 'props_block', content: { mode: 'vertical', rows: [{ key: 'Status', value: 'Alive' }] } },
    { id: 't', type: 'toggle', content: { heading: { html: 'Secrets', level: 3 }, blocks: [{ type: 'paragraph', content: { html: 'hidden' } }] } },
    { id: 'c', type: 'columns', content: { items: [{ blocks: [{ type: 'paragraph', content: { html: 'left' } }] }, [{ type: 'quote', content: { html: 'right' } }]] } },
    { id: 'old', type: 'toggle', content: { heading: 'Legacy', body: 'old body' } },
];
const L = W.toLines(page);
assert.equal(L.text, [
    '# Bio', 'A **tall** elf from the north & west.', '- one', '- two link', '- three',
    'Status: Alive', '## Secrets', 'hidden', 'left', '> right', '# Legacy',
].join('\n'));
assert.equal(L.units[3].rich, true);                       // the link line
assert.equal(L.units[2].rich, false);
// no edits: identical blocks
assert.deepEqual(W.applyEdits(page, []).blocks, page);
// replace keeps heading style; strips Claude's prefix; untouched rich HTML preserved
let w = W.applyEdits(page, [
    { op: 'replace', line: 1, end_line: 1, text: '# Biography' },
    { op: 'replace', line: 3, end_line: 3, text: '- uno' },
    { op: 'replace', line: 6, end_line: 6, text: 'Status: Dead' },
    { op: 'append', line: 9, text: 'side <b>' },
]);
assert.deepEqual(w.conflicts, []);
assert.deepEqual(w.blocks[0].content, { html: 'Biography', color: '#f3b0c3', divider: 'full' });
assert.deepEqual(w.blocks[3].content.items, ['uno', 'two <a href="#">link</a>', 'three']);
assert.equal(w.blocks[4].content.rows[0].value, 'Dead');
assert.equal(w.blocks[6].content.items[0].blocks[0].content.html, 'left side &lt;b&gt;');   // escaped
assert.equal(w.blocks[1].id, 'img');                       // non-text blocks untouched
// insert_after: bullets into the same list, prose after the block, into a toggle, at the top
w = W.applyEdits(page, [
    { op: 'insert_after', line: 4, text: '- two and a half' },
    { op: 'insert_after', line: 2, text: 'New fact.\nAnother.' },
    { op: 'insert_after', line: 7, text: '- first secret' },
    { op: 'insert_after', line: 0, text: '# Top' },
]);
assert.deepEqual(w.conflicts, []);
assert.equal(w.blocks[0].type, 'heading_2');
assert.deepEqual(w.blocks[0].content, { html: 'Top' });
assert.deepEqual(w.blocks[6].content.items, ['one', 'two <a href="#">link</a>', 'two and a half', 'three']);
assert.deepEqual(w.blocks.slice(4, 6).map(b => b.content.html), ['New fact.', 'Another.']);
assert.equal(w.blocks[8].content.blocks[0].type, 'bulleted_list');
// delete items; a list emptied out disappears; multi-line replace in a list adds items
w = W.applyEdits(page, [{ op: 'delete', line: 3, end_line: 5 }]);
assert.equal(w.blocks.find(b => b.id === 'l'), undefined);
w = W.applyEdits(page, [{ op: 'replace', line: 3, end_line: 4, text: '- a\n- b\n- c' }]);
assert.deepEqual(w.blocks[3].content.items, ['a', 'b', 'c', 'three']);
// conflicts: cross-type range, read-only legacy toggle, deleting a toggle heading, bad line, overlap
w = W.applyEdits(page, [
    { op: 'replace', line: 2, end_line: 3, text: 'x' },
    { op: 'replace', line: 11, end_line: 11, text: 'y' },
    { op: 'delete', line: 7, end_line: 7 },
    { op: 'append', line: 99, text: 'z' },
    { op: 'replace', line: 9, end_line: 9, text: 'L' },
    { op: 'append', line: 9, text: 'M' },
]);
assert.deepEqual(w.conflicts, [1, 2, 3, 5]);                // a paragraph+list replace is allowed now
assert.match(w.reasons[3], /doesn't exist/);
assert.match(w.reasons[5], /already changed/);
// mixed kinds in one container: replaced by new blocks in place
w = W.applyEdits(page, [{ op: 'replace', line: 2, end_line: 3, text: 'New para.\n- new item' }]);
assert.deepEqual(w.blocks.slice(2, 5).map(b => b.type), ['paragraph', 'bulleted_list', 'bulleted_list']);
assert.equal(w.blocks[2].content.html, 'New para.');
assert.deepEqual(w.blocks[4].content.items, ['two <a href="#">link</a>', 'three']);
assert.deepEqual(W.applyEdits(page, []).blocks, page);     // input never mutated
console.log('wiki-text ok');
// review fixes: prop newline stays one line; empty replace = delete; legacy toggle body kept
const pp = [{ type: 'props_block', content: { rows: [{ key: 'Status', value: 'Alive\nwell' }] } }, { type: 'paragraph', content: { html: 'x' } }];
assert.equal(W.toLines(pp).text, 'Status: Alive well\nx');
assert.deepEqual(W.applyEdits(pp, [{ op: 'replace', line: 2, end_line: 2, text: '' }]).blocks.length, 1);
assert.deepEqual(W.applyEdits(page, [{ op: 'replace', line: 11, end_line: 11, text: 'a\nb' }]).conflicts, [0]);
console.log('wiki-text review fixes ok');
// layout notes, prose after a property line, new page from a category layout
const tpl = [
    { type: 'props_block', content: { rows: [{ key: 'Race', value: 'Elf' }] } },
    { type: 'columns', content: { items: [
        { width: 4, blocks: [{ type: 'toggle', content: { heading: { html: 'Backstory', level: 3 }, blocks: [] } }] },
        { width: 1, blocks: [{ type: 'props_block', content: { label: 'Attributes', rows: [{ key: 'Age', value: '30' }] } }, { type: 'image', content: { url: 'x' } }] },
    ] } },
];
const T = W.toLines(tpl);
assert.equal(T.text, 'Race: Elf\n## Backstory\nAge: 30');
assert.deepEqual(T.layout.map(x => x[0]), [0, 1, 2, 2]);
assert.match(T.layout[2][1], /empty: insert_after line 2/);
assert.match(T.layout[3][1], /narrow side column › property box “Attributes”/);
// prose aimed after a side-column property line moves to the end of the main text (inside the toggle heading's spot)
w = W.applyEdits(tpl, [{ op: 'insert_after', line: 3, end_line: 3, text: '- prose' }]);
assert.deepEqual(w.conflicts, []);
assert.equal(w.moved[0], 2);
assert.equal(w.blocks[1].content.items[0].blocks[0].content.blocks[0].content.items[0], 'prose');
assert.deepEqual(W.applyEdits([{ type: 'props_block', content: { rows: [{ key: 'A', value: '' }] } }],
    [{ op: 'insert_after', line: 1, end_line: 1, text: 'prose' }]).conflicts, [0]);   // no main text anywhere
assert.equal(W.applyEdits(tpl, [{ op: 'insert_after', line: 2, end_line: 2, text: '- inside' }]).blocks[1].content.items[0].blocks[0].content.blocks[0].content.items[0], 'inside');
const np = W.fromTemplate(tpl, 'Race: Orc\nAge: 41\n# History\n- Did things.');
assert.equal(np[0].content.rows[0].value, 'Orc');
assert.equal(np[1].content.items[1].blocks.length, 1);                                 // image dropped
assert.equal(np[1].content.items[1].blocks[0].content.rows[0].value, '41');
assert.deepEqual(np[1].content.items[0].blocks[0].content.blocks.map(b => b.type), ['heading_4', 'bulleted_list']);
assert.equal(W.hasLayout(tpl), true);
assert.deepEqual(W.layoutKeys(tpl), ['Race', 'Age']);
console.log('wiki-text layout ok');
// headings added inside a toggle sit below the toggle's heading level
w = W.applyEdits(tpl, [{ op: 'insert_after', line: 2, end_line: 2, text: '## Description\n- x' }]);
assert.equal(w.blocks[1].content.items[0].blocks[0].content.blocks[0].type, 'heading_4');
console.log('wiki-text toggle headings ok');
// ── Big inputs (summarizer-edits.js) ───────────────────────────────────────
const SE = createRequire(import.meta.url)('../../scripts/summarizer-edits.js');
let parts = SE.splitDoc('a1\na2\n\nb1\n\nc1 ' + 'x'.repeat(30), 20);
assert.ok(parts.every(p => p.length <= 40));
assert.equal(parts.join('\n\n').replace(/\s+/g, ''), ('a1a2b1c1' + 'x'.repeat(30)));   // nothing lost
assert.deepEqual(SE.splitDoc('short', 100), ['short']);
assert.equal(SE.mergeSections(['# A\n- 1\n- 2\n# B\n- 3', '# A\n- 2\n- 4\n# C\n- 5']), '# A\n- 1\n- 2\n- 4\n# B\n- 3\n# C\n- 5');
assert.equal(SE.mergeSections(['## Pronunciations & Aliases\n- X — y\n## Table Notes', '## Table Notes\n- n']),
    '## Pronunciations & Aliases\n- X — y\n## Table Notes\n- n');
const mp = SE.mergePageEdits([
    [{ page: 'P1', edits: [{ op: 'append', line: 1, text: 'a' }] }, { page: '', new_name: 'Rose', new_category: 'NPCs', new_subtitle: '', edits: [{ op: 'insert_after', line: 0, text: '# D\n- one', reason: 'r' }] }],
    [{ page: 'P1', edits: [{ op: 'append', line: 2, text: 'b' }] }, { page: '', new_name: 'rose', new_category: '', new_subtitle: 'Officer', edits: [{ op: 'insert_after', line: 0, text: '# D\n- one\n- two' }] }],
]);
assert.equal(mp.length, 2);
assert.equal(mp[0].edits.length, 2);
assert.equal(mp[1].edits[0].text, '# D\n- one\n- two');
assert.equal(mp[1].new_subtitle, 'Officer');
assert.equal(mp[1].new_category, 'NPCs');
assert.equal(SE.mentioned('Professor Arnav Havelock', 'then havelock said'), true);
assert.equal(SE.mentioned('Professor Wit', 'a witty remark'), false);
assert.equal(SE.mentioned('The Doctor', 'then the doctor came'), true);         // only stop words: whole-name match
assert.equal(SE.mentioned('The Doctor', 'a doctor came'), false);
console.log('big inputs ok');
// ── Wrong-campaign check and undo (summarizer-edits.js) ────────────────────
const nm = [...['Havelock', 'Rosalind', 'Thornwick', 'Mirabel', 'Quillon', 'Silver Tower'].map(name => ({ campaign_id: 'A', name })),
    ...['Drusk', 'Vashti', 'Silver Coast'].map(name => ({ campaign_id: 'B', name }))];
const said = "havelock met rosalind's friend Thornwick, MIRABEL and quillon at the silver gate";
assert.deepEqual(SE.wrongCampaign(said, nm, 'B'), { best: 'A', score: 5, current: 0 });   // "silver" is in both: not counted
assert.equal(SE.wrongCampaign(said, nm, 'A'), null);
assert.equal(SE.wrongCampaign('havelock and rosalind', nm, 'B'), null);                  // too little to go on
assert.equal(SE.wrongCampaign(said, nm, 'new-campaign').best, 'A');

const bl = (...t) => t.map((html, i) => ({ id: 'r' + i, type: 'paragraph', content: { html, a: 1 } }));
const edit = { kind: 'edit', before_blocks: bl('old'), after_blocks: bl('old', 'new') };
assert.equal(SE.undoAction(edit, { blocks: [{ type: 'paragraph', content: { a: 1, html: 'old' } }, { type: 'paragraph', content: { a: 1, html: 'new' } }] }), 'restore');   // key order and ids don't matter
assert.equal(SE.undoAction(edit, { blocks: bl('old') }), 'done');
assert.equal(SE.undoAction(edit, { blocks: bl('old', 'new', 'mine') }), 'changed');
assert.equal(SE.undoAction(edit, null), 'changed');
const made = { kind: 'create', entry_name: 'Rose', entry_subtitle: null, after_blocks: bl('x') };
const live = { name: 'Rose', subtitle: null, extra_props: {}, blocks: bl('x') };
assert.equal(SE.undoAction(made, live), 'delete');
assert.equal(SE.undoAction(made, { ...live, blocks: [] }), 'delete');
assert.equal(SE.undoAction(made, { ...live, blocks: bl('x', 'mine') }), 'changed');
assert.equal(SE.undoAction(made, { ...live, profile_image: 'u' }), 'changed');
assert.equal(SE.undoAction(made, null), 'done');
console.log('campaign check and undo ok');
