"""Compress saved option-chain snapshots and optionally thin old raw responses.

Lossless by default: every uncompressed JSON payload is rewritten as a zlib BLOB
(the collector already writes new snapshots this way) and missing summary rows are
created. Nothing is deleted unless --thin-raw-older-than is given.

Stop the collector first (Ctrl+C) so the two do not contend for the database.

    python scripts/compact-snapshots.py --dry-run
    python scripts/compact-snapshots.py
    python scripts/compact-snapshots.py --thin-raw-older-than 30 --keep-every 15
    python scripts/compact-snapshots.py --vacuum

SQLite reuses freed pages for new data. The file itself only shrinks after
--vacuum, which temporarily needs free disk space about the size of the database.
"""

from __future__ import annotations

import argparse
import shutil
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))

from store import Store, decode_payload, encode_payload  # noqa: E402

TABLES = ("chain_snapshots", "raw_chain_snapshots")


def count_text(store: Store, table: str) -> tuple[int, int]:
    with store.connect() as db:
        rows, size = db.execute(f"SELECT COUNT(*), COALESCE(SUM(LENGTH(payload)),0) FROM {table} "
                                "WHERE typeof(payload)='text'").fetchone()
    return rows, size


def compress_table(store: Store, table: str, batch: int) -> tuple[int, int, int]:
    done = before = after = 0
    while True:
        with store.connect() as db:
            rows = db.execute(f"SELECT rowid, payload FROM {table} WHERE typeof(payload)='text' "
                              "LIMIT ?", (batch,)).fetchall()
        if not rows:
            if done:
                print()
            return done, before, after
        updates = []
        for rowid, payload in rows:
            blob = encode_payload(decode_payload(payload))
            before += len(payload.encode("utf-8"))
            after += len(blob)
            updates.append((blob, rowid))
        with store.connect() as db:
            db.executemany(f"UPDATE {table} SET payload=? WHERE rowid=?", updates)
        done += len(rows)
        print(f"  {table}: {done} rows compressed", end="\r", flush=True)


def thin_raw(store: Store, older_than_days: int, keep_minutes: int, dry_run: bool) -> int:
    cutoff = int(time.time()) - older_than_days * 86400
    bucket = keep_minutes * 60
    where = ("observed_at < ? AND rowid NOT IN (SELECT MIN(rowid) FROM raw_chain_snapshots "
             "WHERE observed_at < ? GROUP BY expiry, observed_at / ?)")
    with store.connect() as db:
        count = db.execute(f"SELECT COUNT(*) FROM raw_chain_snapshots WHERE {where}",
                           (cutoff, cutoff, bucket)).fetchone()[0]
        if not dry_run and count:
            db.execute(f"DELETE FROM raw_chain_snapshots WHERE {where}", (cutoff, cutoff, bucket))
    return count


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--db", type=Path, default=ROOT / ".local" / "terminal.sqlite3")
    parser.add_argument("--batch", type=int, default=300)
    parser.add_argument("--dry-run", action="store_true", help="Report what would change; write nothing")
    parser.add_argument("--thin-raw-older-than", type=int, metavar="DAYS",
                        help="Keep one raw FYERS response per --keep-every minutes for snapshots older than DAYS. "
                             "Normalized chains and summaries are always kept.")
    parser.add_argument("--keep-every", type=int, default=15, metavar="MINUTES")
    parser.add_argument("--vacuum", action="store_true", help="Rebuild the file to return freed space to the disk")
    args = parser.parse_args()
    if not args.db.exists():
        raise SystemExit(f"No database at {args.db}")
    store = Store(args.db)
    try:
        print(f"Database: {args.db} ({args.db.stat().st_size / 1e9:.2f} GB)")
        for table in TABLES:
            rows, size = count_text(store, table)
            print(f"{table}: {rows} uncompressed rows, {size / 1e6:.1f} MB")
        if args.thin_raw_older_than is not None:
            count = thin_raw(store, args.thin_raw_older_than, args.keep_every, dry_run=True)
            print(f"raw_chain_snapshots older than {args.thin_raw_older_than} days: {count} rows beyond "
                  f"one per {args.keep_every} minutes")
        if args.dry_run:
            return
        for table in TABLES:
            done, before, after = compress_table(store, table, args.batch)
            if done:
                print(f"  {table}: {done} rows, {before / 1e6:.1f} MB -> {after / 1e6:.1f} MB")
        created = store.ensure_summaries()
        print(f"chain_summary: {created} rows created")
        if args.thin_raw_older_than is not None:
            removed = thin_raw(store, args.thin_raw_older_than, args.keep_every, dry_run=False)
            print(f"raw_chain_snapshots: {removed} rows removed")
        with store.connect() as db:
            db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        if args.vacuum:
            free = shutil.disk_usage(args.db.parent).free
            if free < args.db.stat().st_size * 1.1:
                raise SystemExit("Not enough free disk space to VACUUM safely; skipped.")
            print("Vacuuming (this can take several minutes)...")
            with store.connect() as db:
                db.isolation_level = None
                db.execute("VACUUM")
        print(f"Done. File size now {args.db.stat().st_size / 1e9:.2f} GB")
    finally:
        store.close()


if __name__ == "__main__":
    main()
