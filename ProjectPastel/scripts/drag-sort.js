// ─────────────────────────────────────────────────────────────────────────────
// drag-sort.js — drag-and-drop reordering for a list of elements
// Used by wiki-editor.js (campaigns, categories, entries) and playlists.js.
// Items need data-id; onReorder gets the ids in their new order.
// ─────────────────────────────────────────────────────────────────────────────

function setupDragSort(containerEl, itemSelector, onReorder, { horizontal = false } = {}) {
    if (!containerEl) return;
    let dragSrc = null;
    let ghost   = null;

    const items       = () => [...containerEl.querySelectorAll(itemSelector)];
    const removeGhost = () => { ghost?.remove(); ghost = null; };

    // Container handles the actual drop — fires wherever the user releases.
    // Calling again on the same container (after a re-render) replaces these.
    containerEl._dndAbort?.abort();
    containerEl._dndAbort = new AbortController();
    const signal = containerEl._dndAbort.signal;
    containerEl.addEventListener('dragover', e => e.preventDefault(), { signal });
    containerEl.addEventListener('drop', e => {
        e.preventDefault();
        if (!dragSrc) { removeGhost(); return; }
        if (ghost?.parentNode) ghost.replaceWith(dragSrc);
        removeGhost();
        onReorder(items().map(n => n.dataset.id));
    }, { signal });

    items().forEach(el => {
        el.draggable = true;
        el.addEventListener('dragstart', e => {
            dragSrc = el;
            el.classList.add('wiki-dnd-dragging');
            e.dataTransfer.effectAllowed = 'move';
            const tag = containerEl.tagName === 'UL' || containerEl.tagName === 'OL' ? 'li' : 'div';
            ghost = document.createElement(tag);
            ghost.className = horizontal ? 'wiki-dnd-ghost wiki-dnd-ghost--h' : 'wiki-dnd-ghost';
            if (horizontal) ghost.style.height = el.offsetHeight + 'px';
        });
        el.addEventListener('dragend', () => {
            el.classList.remove('wiki-dnd-dragging');
            removeGhost();
        });
        el.addEventListener('dragover', e => {
            e.preventDefault();
            if (!ghost || !dragSrc || dragSrc === el) return;
            const rect = el.getBoundingClientRect();
            if (horizontal) {
                if (e.clientX < rect.left + rect.width / 2) el.before(ghost);
                else el.after(ghost);
            } else {
                if (e.clientY < rect.top + rect.height / 2) el.before(ghost);
                else el.after(ghost);
            }
        });
        el.addEventListener('dragenter', e => e.preventDefault());
    });
}
