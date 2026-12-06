#!/bin/sh
# Nightly backup of Agent Hub's database (BUILD-PLAN.md section 18).
#
# Uses SQLite's online backup (`sqlite3 .backup`), which is consistent while
# hub-helper is writing, unlike a file copy of a WAL database. Checks the copy,
# then keeps the newest 14.
#
#   HUB_DATA_DIR  defaults to ~/.agent-hub
#   HUB_BACKUP_KEEP  defaults to 14
set -eu
DIR="${HUB_DATA_DIR:-$HOME/.agent-hub}"
KEEP="${HUB_BACKUP_KEEP:-14}"
DEST="$DIR/backups"
DB="$DIR/hub.db"
[ -f "$DB" ] || { echo "no database at $DB" >&2; exit 1; }
mkdir -p "$DEST"
chmod 700 "$DEST"
OUT="$DEST/hub-$(date +%Y-%m-%d_%H%M%S).db"
/usr/bin/sqlite3 "$DB" ".timeout 15000" ".backup '$OUT'"
# One self-contained file: the copy inherits WAL mode, which would leave -wal/-shm files next to it.
/usr/bin/sqlite3 "$OUT" "PRAGMA journal_mode=DELETE;" >/dev/null
rm -f "$OUT-wal" "$OUT-shm"
chmod 600 "$OUT"
if [ "$(/usr/bin/sqlite3 "$OUT" 'PRAGMA integrity_check;')" != "ok" ]; then
  echo "$(date '+%F %T') integrity check failed for $OUT; kept it for inspection" >&2
  exit 1
fi
# Dot's memory is plain files, not in the database: archive its folder alongside (when Dot has one).
if [ -d "$DIR/dot" ]; then
  tar -czf "${OUT%.db}-dot.tgz" -C "$DIR" dot
  chmod 600 "${OUT%.db}-dot.tgz"
  ls -1t "$DEST"/hub-*-dot.tgz 2>/dev/null | tail -n +"$((KEEP + 1))" | while IFS= read -r old; do rm -f "$old"; done
fi
# Newest first; everything after the first $KEEP goes.
ls -1t "$DEST"/hub-*.db 2>/dev/null | tail -n +"$((KEEP + 1))" | while IFS= read -r old; do rm -f "$old" "$old-wal" "$old-shm"; done
echo "$(date '+%F %T') backup ok: $OUT ($(ls -1 "$DEST"/hub-*.db | wc -l | tr -d ' ') kept)"
