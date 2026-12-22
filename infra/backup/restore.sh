#!/usr/bin/env bash
# STAGING ONLY (age, staging container names). Production uses infra/production/backup/ (restore-test.sh).
# Fetches the newest complete backup set (db + keys + manifest), decrypts it and loads the dump into a
# NEW scratch database whose name ends in _restorecheck. Any other name is refused before anything is
# dropped, so this script cannot touch the live database or anyone else's. Restoring over live data
# is a manual procedure (docs/production-deploy-plan.md section 7, docs/backup-restore.md).
#
#   AGE_IDENTITY=/path/to/key.txt restore.sh WORKDIR [--source daily|weekly|/local/dir] [--ts TS] [--db NAME_restorecheck]
#
# WORKDIR gets plaintext: db.dump, keys/ (extracted keys directory), manifest.txt, TS. It is left in place
# for the caller (the drill wipes it); wipe it yourself when you run this by hand.
set -Eeuo pipefail
umask 077
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
. "$HERE/lib.sh"
fail() { log "RESTORE FAILED: $*" >&2; exit 1; }
trap 'log "RESTORE FAILED at line $LINENO" >&2' ERR

CONF=${BACKUP_ENV:-/volume1/ci/admin-panel/backup.env}
[ -r "$CONF" ] || fail "config $CONF is not readable"
# shellcheck disable=SC1090
. "$CONF"
: "${RCLONE_REMOTE:?set RCLONE_REMOTE in backup.env}"
: "${AGE_IDENTITY:?set AGE_IDENTITY to the private key file for this run}"
DOCKER=${DOCKER:-docker}; RCLONE=${RCLONE:-rclone}; AGE=${AGE:-age}
PG_CONTAINER=${PG_CONTAINER:-postgres-claude}; PG_USER=${PG_USER:-admin_panel}
if [ -n "${RCLONE_CONFIG:-}" ]; then export RCLONE_CONFIG; fi

[ $# -ge 1 ] || fail "usage: restore.sh WORKDIR [--source daily|weekly|DIR] [--ts TS] [--db NAME_restorecheck]"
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
# Allow-list, checked before any docker call: only scratch databases may be dropped and recreated.
case $TARGET_DB in
  *[!a-z0-9_]* | '' | [0-9]*) fail "database name '$TARGET_DB' is not a plain lowercase identifier" ;;
  *_restorecheck) ;;
  *) fail "refusing database '$TARGET_DB': the name must end in _restorecheck" ;;
esac
[ -s "$AGE_IDENTITY" ] || fail "identity file $AGE_IDENTITY missing or empty"
mkdir -p "$WORK"

if [ -d "$SOURCE" ]; then list() { ls -1 "$SOURCE"; }; else list() { "$RCLONE" lsf "$RCLONE_REMOTE/$SOURCE" --files-only; }; fi
if [ -z "$TS" ]; then
  names=$(list)
  # Newest set that has all three files; a partial set is not a backup.
  for f in $(printf '%s\n' "$names" | grep '^db-.*\.dump\.age$' | sort -r); do
    t=${f#db-}; t=${t%.dump.age}
    if printf '%s\n' "$names" | grep -Fx "keys-$t.tar.age" > /dev/null &&
       printf '%s\n' "$names" | grep -Fx "manifest-$t.txt.age" > /dev/null; then TS=$t; break; fi
  done
fi
[ -n "$TS" ] || fail "no complete backup set in $SOURCE"
log "using backup $TS from $SOURCE"

if [ -d "$SOURCE" ]; then
  cp "$SOURCE/db-$TS.dump.age" "$SOURCE/keys-$TS.tar.age" "$SOURCE/manifest-$TS.txt.age" "$WORK/"
else
  "$RCLONE" copy "$RCLONE_REMOTE/$SOURCE" "$WORK" --include "db-$TS.dump.age" --include "keys-$TS.tar.age" --include "manifest-$TS.txt.age"
fi
"$AGE" -d -i "$AGE_IDENTITY" -o "$WORK/db.dump" "$WORK/db-$TS.dump.age"
"$AGE" -d -i "$AGE_IDENTITY" -o "$WORK/keys.tar" "$WORK/keys-$TS.tar.age"
"$AGE" -d -i "$AGE_IDENTITY" -o "$WORK/manifest.txt" "$WORK/manifest-$TS.txt.age"
mkdir -p "$WORK/keys"
tar -xf "$WORK/keys.tar" -C "$WORK/keys" --strip-components=1   # the archive holds one top directory
wipe "$WORK/keys.tar"
echo "$TS" > "$WORK/TS"

log "load into $TARGET_DB"
"$DOCKER" exec "$PG_CONTAINER" dropdb -U "$PG_USER" --if-exists "$TARGET_DB"
"$DOCKER" exec "$PG_CONTAINER" createdb -U "$PG_USER" "$TARGET_DB"
"$DOCKER" exec -i "$PG_CONTAINER" pg_restore -U "$PG_USER" -d "$TARGET_DB" --no-owner < "$WORK/db.dump"
log "RESTORE OK $TS into $TARGET_DB, files in $WORK"
