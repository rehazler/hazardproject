"""Weekly ProjectPastel backup: every public wiki table, complete, as JSON.

Usage: SUPABASE_URL=... SUPABASE_ANON_KEY=... python projectpastel_backup.py <output dir>

Supabase returns at most 1000 rows per request and says nothing when it cuts a
table short, so tables are read page by page and checked against the server's
own row count. Anything missing fails the job (GitHub then emails the owner);
nothing is written unless every table is complete.

The editor-only tables (private notes, transcripts, run history) are NOT here:
the public key can't read them, and they must never be committed to this repo.
"""
import json
import os
import sys
import time
import urllib.request

TABLES = ["campaigns", "categories", "entries", "blocks", "templates", "media_assets", "playlists"]
# child table -> (column, parent table): every child row must have its parent in the backup
PARENTS = {"categories": ("campaign_id", "campaigns"), "entries": ("category_id", "categories"), "blocks": ("entry_id", "entries")}
PAGE = 1000


def get(table, offset):
    key = os.environ["SUPABASE_ANON_KEY"]
    req = urllib.request.Request(
        f"{os.environ['SUPABASE_URL'].rstrip('/')}/rest/v1/{table}?select=*&order=id&limit={PAGE}&offset={offset}",
        headers={"apikey": key, "Authorization": f"Bearer {key}", "Prefer": "count=exact"},
    )
    with urllib.request.urlopen(req, timeout=60) as res:
        return json.load(res), int(res.headers["Content-Range"].split("/")[1])


def fetch(table, get=get):
    rows = []
    while True:
        page, total = get(table, len(rows))
        rows += page
        if not page or len(rows) >= total:
            break
    if len({r["id"] for r in rows}) != total or len(rows) != total:
        raise ValueError(f"{table}: got {len(rows)} rows, the database has {total}")
    return rows


def fetch_all():
    data = {t: fetch(t) for t in TABLES}
    for child, (col, parent) in PARENTS.items():
        if not data[child]:
            raise ValueError(f"{child}: table is empty")
        orphans = {r[col] for r in data[child]} - {r["id"] for r in data[parent]}
        if orphans:
            raise ValueError(f"{child}: {len(orphans)} rows point at {parent} missing from the backup")
    return data


def main(out):
    for attempt in range(3):   # an editor saving mid-backup can shift the pages; just read again
        try:
            data = fetch_all()
            break
        except (ValueError, OSError) as e:
            print(f"Attempt {attempt + 1} failed: {e}", file=sys.stderr)
            if attempt == 2:
                sys.exit("ERROR: backup is incomplete, nothing written")
            time.sleep(20)
    os.makedirs(out, exist_ok=True)
    for table, rows in data.items():
        with open(os.path.join(out, f"{table}.json"), "w", encoding="utf-8") as f:
            # one row per line, so git stores week-to-week changes compactly
            f.write("[" + ",\n".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) for r in rows) + "]\n")
        print(f"{table}: {len(rows)} rows")


def demo():
    db = [{"id": i} for i in range(2500)]
    assert fetch("t", lambda t, o: (db[o:o + PAGE], len(db))) == db
    for bad in (lambda t, o: (db[:PAGE] if o == 0 else [], len(db)),           # cut short
                lambda t, o: (db[max(0, o - 1):][:PAGE], len(db))):            # pages shifted
        try:
            fetch("t", bad)
        except ValueError:
            continue
        raise AssertionError("incomplete read was accepted")
    print("ok")


if __name__ == "__main__":
    demo() if sys.argv[1:] == ["--test"] else main(sys.argv[1])
