#!/usr/bin/env bash
# Consistent copies of the trading records (SQLite online backup), kept for 60 days in .local/backups.
# The candle database is not copied: it can be rebuilt from FYERS history. Pull the backups to your PC
# now and then:  scp -r ubuntu@<server>:/opt/nifty-terminal/.local/backups ./server-backups
set -euo pipefail
APP=/opt/nifty-terminal
DEST="$APP/.local/backups"
STAMP=$(TZ=Asia/Kolkata date +%Y-%m-%d)
mkdir -p "$DEST"
for name in trading-live trading-paper; do
  src="$APP/.local/$name.sqlite3"
  [[ -f "$src" ]] || continue
  "$APP/.venv/bin/python" - "$src" "$DEST/$name-$STAMP.sqlite3" <<'PY'
import sqlite3, sys
source = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
target = sqlite3.connect(sys.argv[2])
source.backup(target)
target.close(); source.close()
PY
done
find "$DEST" -name '*.sqlite3' -mtime +60 -delete
echo "Backed up to $DEST"
