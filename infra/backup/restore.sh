#!/usr/bin/env bash
# Fetches the newest backup pair, decrypts it and loads it into a NEW, empty database.
# It never touches the live database: restoring over live data is a manual procedure
# (docs/production-deploy-plan.md section 7, docs/backup-restore.md).
#
#   AGE_IDENTITY=/path/to/key.txt restore.sh WORKDIR [--source daily|weekly|/local/dir] [--ts TS] [--db NAME]
#
# WORKDIR gets: db.dump, keys/ (the extracted keys directory), TS (the backup timestamp used).
# AGE_IDENTITY is the private key, typed in from the printout for this run only; it is not kept here.
set -Eeuo pipefail
umask 077

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }
fail() { log "RESTORE FAILED: $*" >&2; exit 1; }
trap 'log "RESTORE FAILED at line $LINENO" >&2' ERR

CONF=${BACKUP_ENV:-/volume1/ci/admin-panel/backup.env}
[ -r "$CONF" ] || fail "config $CONF is not readable"
# shellcheck disable=SC1090
. "$CONF"
: "${RCLONE_REMOTE:?set RCLONE_REMOTE in backup.env}"
: "${AGE_IDENTITY:?set AGE_IDENTITY to the private key file for this run}"
DOCKER=${DOCKER:-docker}; RCLONE=${RCLONE:-rclone}; AGE=${AGE:-age}
PG_CONTAINER=${PG_CONTAINER:-postgres-claude}; PG_USER=${PG_USER:-admin_panel}; PG_DB=${PG_DB:-admin_panel}
[ -n "${RCLONE_CONFIG:-}" ] && export RCLONE_CONFIG

[ $# -ge 1 ] || fail "usage: restore.sh WORKDIR [--source daily|weekly|DIR] [--ts TS] [--db NAME]"
WORK=$1; shift
SOURCE=daily; TS=; TARGET_DB=admin_panel_restorecheck
while [ $# -gt 0 ]; do
  case $1 in
    --source) SOURCE=$2; shift 2 ;;
    --ts) TS=$2; shift 2 ;;
    --db) TARGET_DB=$2; shift 2 ;;
    *) fail "unknown argument $1" ;;
  esac
done
[ "$TARGET_DB" != "$PG_DB" ] || fail "refusing to restore into the live database $PG_DB"
[ -s "$AGE_IDENTITY" ] || fail "identity file $AGE_IDENTITY missing or empty"
mkdir -p "$WORK"

if [ -d "$SOURCE" ]; then list() { ls "$SOURCE"; }; else list() { "$RCLONE" lsf "$RCLONE_REMOTE/$SOURCE" --files-only; }; fi
if [ -z "$TS" ]; then
  # Newest db file that has its keys twin; a half pair is not a backup.
  for f in $(list | grep '^db-.*\.dump\.age$' | sort -r); do
    t=${f#db-}; t=${t%.dump.age}
    if list | grep -x "keys-$t.tar.age" > /dev/null; then TS=$t; break; fi
  done
fi
[ -n "$TS" ] || fail "no complete backup pair in $SOURCE"
log "using backup $TS from $SOURCE"

if [ -d "$SOURCE" ]; then
  cp "$SOURCE/db-$TS.dump.age" "$SOURCE/keys-$TS.tar.age" "$WORK/"
else
  "$RCLONE" copy "$RCLONE_REMOTE/$SOURCE" "$WORK" --include "db-$TS.dump.age" --include "keys-$TS.tar.age"
fi
"$AGE" -d -i "$AGE_IDENTITY" -o "$WORK/db.dump" "$WORK/db-$TS.dump.age"
"$AGE" -d -i "$AGE_IDENTITY" -o "$WORK/keys.tar" "$WORK/keys-$TS.tar.age"
mkdir -p "$WORK/keys"
tar -xf "$WORK/keys.tar" -C "$WORK/keys" --strip-components=1   # the archive holds one top directory
rm -f "$WORK/keys.tar"
echo "$TS" > "$WORK/TS"

log "load into $TARGET_DB"
"$DOCKER" exec "$PG_CONTAINER" dropdb -U "$PG_USER" --if-exists "$TARGET_DB"
"$DOCKER" exec "$PG_CONTAINER" createdb -U "$PG_USER" "$TARGET_DB"
"$DOCKER" exec -i "$PG_CONTAINER" pg_restore -U "$PG_USER" -d "$TARGET_DB" --no-owner < "$WORK/db.dump"
log "RESTORE OK $TS into $TARGET_DB, keys in $WORK/keys"
