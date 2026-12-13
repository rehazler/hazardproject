// ─────────────────────────────────────────────────────────────────────────────
// playlists.js — YouTube playlists on livestreams.html, editable by editors
// Depends on: api-client.js, auth.js
//
// The static list in livestreams.html is the fallback; once Supabase answers,
// the list is rebuilt from the `playlists` table (supabase-migration-v9.sql).
// ─────────────────────────────────────────────────────────────────────────────

(function () {
    'use strict';

    const list   = document.getElementById('playlist-list');
    const player = document.getElementById('youtube-player');
    const tools  = document.getElementById('playlist-tools');
    const form   = document.getElementById('playlist-form');
    const status = document.getElementById('playlist-status');
    const f      = form.elements; // inputs by name
    const PLACEHOLDER = 'favicon.ico';

    let rows = null;      // from the DB; null while showing the static fallback
    let editing = false;
    let formId = null;    // row being edited; null = adding

    function play(youtubeId, link) {
        player.src = `https://www.youtube.com/embed/videoseries?list=${encodeURIComponent(youtubeId)}`;
        list.querySelectorAll('a').forEach(a => a.classList.remove('active'));
        link.classList.add('active');
    }

    function say(msg) { status.textContent = msg; }

    // Accepts a full YouTube URL (…?list=ID) or a bare playlist ID.
    function playlistId(v) {
        v = v.trim();
        try { return new URL(v).searchParams.get('list') || v; } catch { return v; }
    }

    function render() {
        const activeId = list.querySelector('a.active')?.dataset.playlistId;
        list.replaceChildren(...rows.map((r, i) => {
            const li = document.createElement('li');
            li.dataset.id = r.id;
            const a = document.createElement('a');
            a.href = '#';
            a.dataset.playlistId = r.youtube_id;
            const img = document.createElement('img');
            img.src = r.cover_url || PLACEHOLDER;
            img.alt = 'Playlist Thumbnail';
            img.draggable = a.draggable = false;   // so dragging moves the whole item
            const span = document.createElement('span');
            span.textContent = span.title = r.title;   // title: full name on hover if clamped
            a.append(img, span);
            li.append(a);
            if (editing) {
                const ctl = document.createElement('div');
                ctl.className = 'pl-ctl';
                for (const [act, label, title] of [
                    ['left', '◀', 'Move left'], ['edit', 'Edit', 'Edit title, link or cover'],
                    ['del', '✕', 'Remove'], ['right', '▶', 'Move right'],
                ]) {
                    const b = document.createElement('button');
                    b.className = 'et-btn';
                    b.dataset.act = act;
                    b.dataset.i = i;
                    b.title = title;
                    b.textContent = label;
                    b.disabled = (act === 'left' && i === 0) || (act === 'right' && i === rows.length - 1);
                    ctl.append(b);
                }
                li.append(ctl);
            }
            return li;
        }));
        const active = [...list.querySelectorAll('a')].find(a => a.dataset.playlistId === activeId)
            || list.querySelector('a');
        active?.classList.add('active');
        list.classList.toggle('pl-editing', editing);
        if (editing) setupDragSort(list, 'li[data-id]', ids => {
            rows = ids.map(id => rows.find(r => r.id === id));
            run('Saving order…', saveOrder);
        }, { horizontal: true });
    }

    // Write sort_order = position for every row whose order changed.
    async function saveOrder() {
        await Promise.all(rows.map((r, i) => r.sort_order === i ? null
            : API.updatePlaylist(r.id, { sort_order: i }).then(() => { r.sort_order = i; })));
    }

    async function run(msg, fn) {
        say(msg);
        try { await fn(); say('Saved.'); }
        catch (e) { say('Error: ' + e.message); rows = await API.getPlaylists(); }
        render();
    }

    function openForm(row) {
        formId = row ? row.id : null;
        f.title.value = row ? row.title : '';
        f.youtube.value = row ? row.youtube_id : '';
        f.cover.value = row ? row.cover_url : '';
        form.querySelector('legend').textContent = row ? 'Edit playlist' : 'Add playlist';
        form.hidden = false;
        f.title.focus();
    }

    list.addEventListener('click', e => {
        const btn = e.target.closest('button[data-act]');
        if (btn) {
            e.preventDefault();
            const i = +btn.dataset.i, r = rows[i];
            if (btn.dataset.act === 'edit') return openForm(r);
            if (btn.dataset.act === 'del') {
                if (!confirm(`Remove "${r.title}" from the page?`)) return;
                return run('Removing…', async () => { await API.deletePlaylist(r.id); rows.splice(i, 1); });
            }
            const j = btn.dataset.act === 'left' ? i - 1 : i + 1;
            [rows[i], rows[j]] = [rows[j], rows[i]];
            return run('Saving order…', saveOrder);
        }
        const link = e.target.closest('a');
        if (!link) return;
        e.preventDefault();
        if (link.dataset.playlistId) play(link.dataset.playlistId, link);
    });

    form.addEventListener('submit', e => {
        e.preventDefault();
        const fields = {
            title: f.title.value.trim(),
            youtube_id: playlistId(f.youtube.value),
            cover_url: f.cover.value.trim(),
        };
        if (!fields.title || !fields.youtube_id) return say('Title and playlist are required.');
        const id = formId;
        form.hidden = true;
        run('Saving…', async () => {
            if (id) {
                await API.updatePlaylist(id, fields);
                Object.assign(rows.find(r => r.id === id), fields);
            } else {
                rows.push(await API.createPlaylist(fields));
            }
        });
    });

    form.querySelector('[data-act="cancel"]').addEventListener('click', () => { form.hidden = true; });

    f.upload.addEventListener('change', async () => {
        const file = f.upload.files[0];
        if (!file) return;
        say('Uploading cover…');
        try {
            f.cover.value = await API.uploadMedia(file, 'Playlists');
            say('Cover uploaded. Save to apply it.');
        } catch (e) { say('Upload failed: ' + e.message); }
        f.upload.value = '';
    });

    tools.querySelector('[data-act="toggle"]').addEventListener('click', e => {
        editing = !editing;
        e.target.textContent = editing ? '✓ Done editing' : '✏ Edit playlists';
        tools.querySelector('[data-act="add"]').hidden = !editing;
        if (!editing) form.hidden = true;
        render();
    });
    tools.querySelector('[data-act="add"]').addEventListener('click', () => openForm(null));

    // music-player.js (loaded by navbar.js) reports the Twitch status once per page load.
    // While live, the stream goes above the playlists.
    const liveChecked = new Promise(resolve => document.addEventListener('twitch-live-checked', e => {
        const live = document.getElementById('livestream-section');
        if (e.detail && live) live.parentNode.prepend(live);
        resolve();
    }, { once: true }));

    (async () => {
        try {
            const data = await API.getPlaylists();
            rows = data;
            render();
        } catch (e) {
            console.warn('[playlists] using static list:', e.message);
        }
        try {
            await auth.init();
            // Editing needs DB rows; with only the static fallback there is nothing to edit.
            if (rows && auth.isEditor()) tools.hidden = false;
        } catch (e) {
            console.warn('[playlists] no editor session:', e.message);
        }
        // Reveal the page in one go; the cap keeps a slow live check from hiding it for long.
        await Promise.race([liveChecked, new Promise(r => setTimeout(r, 4000))]);
        document.querySelector('main').classList.remove('wiki-pending');
    })();
})();
