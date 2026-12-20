#!/usr/bin/env bash
# Restore drill: newest off-site backup -> scratch database -> checks -> clean up.
# Prints "DRILL OK" and exits 0, or "DRILL FAILED" and exits 1 (every failed check is listed first).
# The live database is only read (row counts to compare); the scratch database is dropped at the end.
#
#   AGE_IDENTITY=/path/to/key.txt infra/backup/restore-drill.sh [restore.sh options, e.g. --source weekly]
set -uo pipefail
umask 077

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }

CONF=${BACKUP_ENV:-/volume1/ci/admin-panel/backup.env}
# shellcheck disable=SC1090
[ -r "$CONF" ] && . "$CONF"
DOCKER=${DOCKER:-docker}
PG_CONTAINER=${PG_CONTAINER:-postgres-claude}; PG_USER=${PG_USER:-admin_panel}; PG_DB=${PG_DB:-admin_panel}
LOCAL_DIR=${LOCAL_DIR:-/volume1/ci/admin-panel/backups}
MIGRATIONS_DIR=${MIGRATIONS_DIR:-/volume1/ci/admin-panel/src/apps/admin-api/src/db/migrations}
SCRATCH=admin_panel_restorecheck
START=$(date +%s)
problems=()
problem() { problems+=("$1"); log "CHECK FAILED: $1" >&2; }

mkdir -p "$LOCAL_DIR"
WORK=$(mktemp -d "$LOCAL_DIR/.drill.XXXXXX")
cleanup() {
  "$DOCKER" exec "$PG_CONTAINER" dropdb -U "$PG_USER" --if-exists "$SCRATCH" > /dev/null 2>&1
  rm -rf "$WORK"
}
trap cleanup EXIT

q() { "$DOCKER" exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$1" -At -c "$2"; }

if ! "$HERE/restore.sh" "$WORK" --db "$SCRATCH" "$@"; then
  problem "restore.sh failed (decrypt, download or pg_restore)"
else
  TS=$(cat "$WORK/TS")

  # 1. Migrations: the restored table has rows and its newest file is one the repo knows.
  n=$(q "$SCRATCH" 'select count(*) from schema_migrations') || n=0
  newest=$(q "$SCRATCH" 'select name from schema_migrations order by name desc limit 1') || newest=
  [ "${n:-0}" -gt 0 ] || problem "schema_migrations is empty"
  if [ -d "$MIGRATIONS_DIR" ]; then
    repo=$(find "$MIGRATIONS_DIR" -maxdepth 1 -name '*.sql' | wc -l)
    [ -e "$MIGRATIONS_DIR/$newest" ] || problem "newest restored migration '$newest' is not in the repo"
    [ "$n" -le "$repo" ] || problem "restored DB has $n migrations, the repo only $repo"
    [ "$n" -eq "$repo" ] || log "note: backup has $n migrations, repo $repo (a deploy after the backup is normal)"
  else
    log "note: $MIGRATIONS_DIR not found, migration file comparison skipped"
  fi

  # 2. Key tables: restored count vs live count. Zero where live has rows means an empty restore.
  for tbl in operator client license signing_key key_set invoice outbox_event; do
    r=$(q "$SCRATCH" "select count(*) from $tbl") || { problem "table $tbl missing in restored DB"; continue; }
    l=$(q "$PG_DB" "select count(*) from $tbl") || l='?'
    log "rows $tbl: restored $r, live $l"
    if [ "$r" -eq 0 ] && [ "$l" != '?' ] && [ "$l" -gt 0 ]; then problem "table $tbl is empty in the restore but has $l rows live"; fi
  done

  # 3. Every active or retiring key has its .pem file in the keys archive.
  while read -r k; do
    [ -n "$k" ] || continue
    if [ -s "$WORK/keys/$k.pem" ]; then log "key ok $k"; else problem "key file $k.pem missing from the keys archive"; fi
  done < <(q "$SCRATCH" "select key_id from signing_key where status in ('active','retiring')")
fi

elapsed=$(( $(date +%s) - START ))
if [ ${#problems[@]} -eq 0 ]; then
  log "DRILL OK (backup ${TS:-?}, ${elapsed}s)"
  if [ -n "${DRILL_PING_URL:-}" ]; then curl -fsS -m 10 "$DRILL_PING_URL" > /dev/null || log "warning: ping failed"; fi
  exit 0
fi
log "DRILL FAILED: ${#problems[@]} problem(s), ${elapsed}s" >&2
exit 1
