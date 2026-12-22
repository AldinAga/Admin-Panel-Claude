#!/usr/bin/env bash
# STAGING ONLY (age, staging container names). Production uses infra/production/backup/ (restore-test.sh, restore-test-keys.sh).
# Restore drill: newest off-site backup -> scratch database -> checks -> clean up.
# Prints "DRILL OK" and exits 0, or "DRILL FAILED" and exits 1 (every failed check is listed first).
# The live database is not read at all: the restored copy is compared with the manifest written at
# backup time (row counts as the dump held them). The scratch database and all decrypted files are
# removed on exit, also on Ctrl-C and on kill.
#
#   AGE_IDENTITY=/path/to/key.txt infra/backup/restore-drill.sh [restore.sh options, e.g. --source weekly]
set -uo pipefail
umask 077
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
. "$HERE/lib.sh"

CONF=${BACKUP_ENV:-/volume1/ci/admin-panel/backup.env}
# shellcheck disable=SC1090
if [ -r "$CONF" ]; then . "$CONF"; fi
DOCKER=${DOCKER:-docker}
PG_CONTAINER=${PG_CONTAINER:-postgres-claude}; PG_USER=${PG_USER:-admin_panel}
LOCAL_DIR=${LOCAL_DIR:-/volume1/ci/admin-panel/backups}
MIGRATIONS_DIR=${MIGRATIONS_DIR:-/volume1/ci/admin-panel/src/apps/admin-api/src/db/migrations}
# REQUIRE_NONEMPTY (lib.sh): a table in it that is legitimately empty (fresh staging without licences)
# makes the drill fail on purpose: an empty restore must never pass.
SCRATCH=admin_panel_restorecheck
START=$(date +%s)
problems=()
problem() { problems+=("$1"); log "CHECK FAILED: $1" >&2; }

mkdir -p "$LOCAL_DIR"
clean_stale "$LOCAL_DIR"
WORK=$(mktemp -d "$LOCAL_DIR/.drill.XXXXXX")
cleanup() {
  trap - EXIT
  "$DOCKER" exec "$PG_CONTAINER" dropdb -U "$PG_USER" --if-exists "$SCRATCH" > /dev/null 2>&1
  wipe "$WORK"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

q() { "$DOCKER" exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$SCRATCH" -At -c "$1"; }

TS=
if ! "$HERE/restore.sh" "$WORK" --db "$SCRATCH" "$@"; then
  problem "restore.sh failed (download, decrypt or pg_restore)"
else
  TS=$(cat "$WORK/TS")

  # 1. Migrations: rows exist and the newest restored file is one the repo knows.
  n=$(q 'select count(*) from schema_migrations') || n=0
  newest=$(q 'select name from schema_migrations order by name desc limit 1') || newest=
  [ "${n:-0}" -gt 0 ] && [ -n "$newest" ] || problem "schema_migrations is empty"
  if [ -d "$MIGRATIONS_DIR" ]; then
    repo=$(find "$MIGRATIONS_DIR" -maxdepth 1 -name '*.sql' | wc -l)
    [ -f "$MIGRATIONS_DIR/$newest" ] || problem "newest restored migration '$newest' is not in the repo"
    [ "$n" -le "$repo" ] || problem "restored DB has $n migrations, the repo only $repo"
    [ "$n" -eq "$repo" ] || log "note: backup has $n migrations, repo $repo (a deploy after the backup is normal)"
  else
    log "note: $MIGRATIONS_DIR not found, migration file comparison skipped"
  fi

  # 2. Row counts must equal the manifest exactly, and the key tables must not be empty.
  [ -s "$WORK/manifest.txt" ] || problem "manifest is missing or empty"
  while read -r tbl want; do
    [ -n "$tbl" ] || continue
    got=$(q "select count(*) from $tbl") || { problem "table $tbl missing in restored DB"; continue; }
    log "rows $tbl: restored $got, manifest $want"
    [ "$got" = "$want" ] || problem "table $tbl has $got rows, the manifest says $want"
  done < "$WORK/manifest.txt"
  for tbl in $REQUIRE_NONEMPTY; do
    got=$(q "select count(*) from $tbl") || got=0
    [ "${got:-0}" -gt 0 ] || problem "table $tbl is empty in the restore"
  done

  # 3. Signing keys: at least one active key; each active/retiring key has a PEM whose derived public key
  #    equals signing_key.public_key and the entry for that key_id in the newest key_set.
  active=$(q "select count(*) from signing_key where status = 'active'") || active=0
  [ "${active:-0}" -ge 1 ] || problem "no active signing key in the restore"
  keyset=$(q "select (k->>'key_id') || '|' || (k->>'public_key') from key_set, jsonb_array_elements(envelope->'payload'->'keys') k where issued_at = (select max(issued_at) from key_set)") || keyset=
  checked=0
  while IFS='|' read -r kid stored; do
    [ -n "$kid" ] || continue
    pem="$WORK/keys/$kid.pem"
    if [ ! -s "$pem" ]; then problem "key file $kid.pem missing from the keys archive"; continue; fi
    derived=$(pub_from_pem "$pem") || { problem "$kid.pem is not a readable private key"; continue; }
    [ "$derived" = "$(norm_pub "$stored")" ] || { problem "public key derived from $kid.pem differs from signing_key.public_key"; continue; }
    inset=$(printf '%s\n' "$keyset" | grep "^$kid|" | head -n 1 | cut -d'|' -f2-)
    [ -n "$inset" ] || { problem "key $kid is not in the newest key_set"; continue; }
    [ "$derived" = "$(norm_pub "$inset")" ] || { problem "public key of $kid in key_set differs from the PEM"; continue; }
    checked=$((checked + 1)); log "key ok $kid"
  done < <(q "select key_id || '|' || public_key from signing_key where status in ('active','retiring')")
  [ "$checked" -ge 1 ] || problem "no signing key was verified"
fi

elapsed=$(( $(date +%s) - START ))
if [ ${#problems[@]} -eq 0 ]; then
  log "DRILL OK (backup ${TS:-?}, ${elapsed}s)"
  if [ -n "${DRILL_PING_URL:-}" ]; then curl_url "$DRILL_PING_URL" || log "warning: ping failed" >&2; fi
  exit 0
fi
log "DRILL FAILED: ${#problems[@]} problem(s), ${elapsed}s" >&2
if [ -n "${FAIL_URL:-}" ]; then curl_url "$FAIL_URL" 2> /dev/null || true; fi
if [ -n "${FAIL_CMD:-}" ]; then "$FAIL_CMD" 1 || true; fi
exit 1
