#!/bin/sh
# Probni restore: uzme poslednju sifrovanu kopiju (sa Drive-a ili lokalno), proveri sha256, desifruje u
# privremeni folder, vrati u PRIVREMENU bazu, uporedi sa zivom bazom i sve obrise. Nikad ne dira
# produkcionu bazu iz backup.env: ciljna baza mora da ima _restoretest u imenu i ne sme biti PG_DB.
# Zivoj bazi se samo citaju brojevi redova.
#   BACKUP_ENV=/volume1/docker/admin-prod/backup.env sh infra/production/backup/restore-test.sh [remote|local]
# "remote" (podrazumevano) preuzima kopiju sa Drive-a, pa proverava i sam upload. Izlaz 0 samo kad sve prodje.
set -eu
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"

TMP=; CREATED=0
finish() {
  rc=$?
  trap - EXIT
  if [ "$CREATED" = 1 ]; then
    "$DOCKER" exec "$PG_CONTAINER" dropdb -U "$PG_USER" --if-exists "$RESTORE_DB" > /dev/null 2>&1 || log "warning: could not drop $RESTORE_DB, drop it by hand" >&2
  fi
  wipe "$TMP"
  if [ "$rc" -ne 0 ]; then
    log "RESTORE TEST FAILED (exit $rc)" >&2
    notify "Admin Central restore test FAILED on $(hostname), exit $rc"
  fi
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
fail() { log "ERROR: $*" >&2; exit 1; }

load_env "${BACKUP_ENV:-/volume1/docker/admin-prod/backup.env}"
: "${PG_CONTAINER:?set PG_CONTAINER in backup.env}" "${PG_DB:?set PG_DB in backup.env}" "${PG_USER:?set PG_USER in backup.env}"
DOCKER=${DOCKER:-docker}; RCLONE=${RCLONE:-rclone}
RESTORE_DB=${RESTORE_DB:-${PG_DB}_restoretest}

# Prvo zastita, pre bilo kakvog poziva docker-a.
case $RESTORE_DB in '' | *[!a-z0-9_]*) fail "refusing database name '$RESTORE_DB': only a-z, 0-9 and _ are allowed" ;; esac
[ "$RESTORE_DB" != "$PG_DB" ] || fail "refusing to restore into the production database $PG_DB"
case $RESTORE_DB in *_restoretest*) ;; *) fail "refusing database '$RESTORE_DB': the name must contain _restoretest" ;; esac

: "${BACKUP_KEY_FILE:?set BACKUP_KEY_FILE in backup.env}" "${BACKUP_DIR:?set BACKUP_DIR in backup.env}"
[ -s "$BACKUP_KEY_FILE" ] || fail "encryption key file is missing or empty (BACKUP_KEY_FILE)"
SOURCE=${1:-remote}
if [ -n "${RCLONE_CONFIG:-}" ]; then export RCLONE_CONFIG; fi
mkdir -p "$BACKUP_DIR"
TMP=$(mktemp -d "$BACKUP_DIR/.restore.XXXXXX")

[ "$SOURCE" != remote ] || : "${RCLONE_REMOTE:?set RCLONE_REMOTE in backup.env}"
fetch_latest "$SOURCE" "${RCLONE_REMOTE:-}/daily" "$BACKUP_DIR/daily" admin-central 'dump\.enc' "$TMP"
log "using $NAME ($SOURCE)"

( cd "$TMP" && sha256sum -c "$NAME.sha256" ) || fail "sha256 does not match"
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass "file:$BACKUP_KEY_FILE" -in "$TMP/$NAME" -out "$TMP/db.dump" || fail "decryption failed (wrong key or damaged file)"

log "restore into temporary database $RESTORE_DB"
"$DOCKER" exec "$PG_CONTAINER" createdb -U "$PG_USER" "$RESTORE_DB" || fail "cannot create $RESTORE_DB"
CREATED=1
"$DOCKER" exec -i "$PG_CONTAINER" pg_restore -U "$PG_USER" -d "$RESTORE_DB" --no-owner --exit-on-error < "$TMP/db.dump" || fail "pg_restore failed"

count() { "$DOCKER" exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$1" -At -c "select count(*) from $2"; }
log "table                restored      live"
total=0
for t in schema_migrations installation subscription license; do
  r=$(count "$RESTORE_DB" "$t") || fail "cannot count $t in the restored database"
  l=$(count "$PG_DB" "$t") || fail "cannot count $t in the live database"
  printf '%-20s %8s  %8s\n' "$t" "$r" "$l"
  case $t in
    schema_migrations)
      [ "$r" -gt 0 ] || fail "schema_migrations is empty after restore"
      [ "$r" -le "$l" ] || fail "restored copy has more migrations ($r) than the live database ($l)"
      ;;
    *) total=$((total + r)) ;;
  esac
done
if [ "$total" -eq 0 ] && [ "${RESTORE_ALLOW_EMPTY:-0}" != 1 ]; then
  fail "installation, subscription and license are all empty (RESTORE_ALLOW_EMPTY=1 only before the first licence)"
fi
log "RESTORE TEST OK ($NAME)"
