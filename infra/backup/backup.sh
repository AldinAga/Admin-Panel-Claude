#!/usr/bin/env bash
# STAGING ONLY (age, staging container names). Production uses infra/production/backup/ (age with two public recipients, database and signing keys).
# Nightly encrypted backup of the Admin Panel: the admin_panel database (pg_dump -Fc) and the
# signing keys directory, always together (docs/staging-runbook.md, "Backup and restore"), plus a
# manifest with the row count of every key table as the dump holds it. All three are encrypted with
# age to the PUBLIC recipient only, uploaded with rclone, verified on the remote, then old sets are pruned.
#
# Exit code 0 only when everything worked. Any other code means "no good backup tonight": FAIL_URL
# and FAIL_CMD (backup.env) are called on it, and PING_URL (the dead-man ping) is called only on
# success, so a silent night is an alarm too (docs/backup-restore.md).
#
#   BACKUP_ENV=/volume1/ci/admin-panel/backup.env infra/backup/backup.sh
#
# The age private key is never stored on this machine; it is typed in only for a restore drill.
set -Eeuo pipefail
umask 077
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
. "$HERE/lib.sh"

WORK=
fail() { log "BACKUP FAILED: $*" >&2; exit 1; }
finish() {
  local rc=$?
  trap - EXIT
  wipe "$WORK"   # the plaintext lives only in $WORK and only while this runs
  if [ $rc -ne 0 ]; then
    log "BACKUP FAILED (exit $rc)" >&2
    if [ -n "${FAIL_URL:-}" ]; then curl_url "$FAIL_URL" 2> /dev/null || log "warning: FAIL_URL call failed" >&2; fi
    if [ -n "${FAIL_CMD:-}" ]; then "$FAIL_CMD" "$rc" || log "warning: FAIL_CMD failed" >&2; fi
  fi
  exit $rc
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'log "error at line $LINENO" >&2' ERR

CONF=${BACKUP_ENV:-/volume1/ci/admin-panel/backup.env}
[ -r "$CONF" ] || fail "config $CONF is not readable"
# shellcheck disable=SC1090
. "$CONF"

: "${RCLONE_REMOTE:?set RCLONE_REMOTE in backup.env}"
: "${AGE_RECIPIENTS_FILE:?set AGE_RECIPIENTS_FILE in backup.env}"
: "${PING_URL:?set PING_URL in backup.env: the dead-man ping is required, see docs/backup-restore.md}"
case $PING_URL in *CHANGE_ME* | *example* | *REPLACE*) fail "PING_URL in backup.env is still the placeholder" ;; esac
DOCKER=${DOCKER:-docker}; RCLONE=${RCLONE:-rclone}; AGE=${AGE:-age}
PG_CONTAINER=${PG_CONTAINER:-postgres-claude}; PG_USER=${PG_USER:-admin_panel}; PG_DB=${PG_DB:-admin_panel}
KEYS_CONTAINER=${KEYS_CONTAINER:-admin-api-claude}; KEYS_PATH=${KEYS_PATH:-/var/lib/admin-panel/keys}
LOCAL_DIR=${LOCAL_DIR:-/volume1/ci/admin-panel/backups}
KEEP_DAILY=${KEEP_DAILY:-14}; KEEP_WEEKLY=${KEEP_WEEKLY:-8}; KEEP_LOCAL=${KEEP_LOCAL:-3}
MIN_DB_BYTES=${MIN_DB_BYTES:-2000}
# Retention minimum is 1 set, so the set just uploaded can never be pruned.
for v in KEEP_DAILY KEEP_WEEKLY KEEP_LOCAL; do if [ "${!v}" -lt 1 ] 2> /dev/null; then printf -v "$v" 1; fi; done
if [ -n "${RCLONE_CONFIG:-}" ]; then export RCLONE_CONFIG; fi
[ -s "$AGE_RECIPIENTS_FILE" ] || fail "recipients file $AGE_RECIPIENTS_FILE missing or empty"
grep '^age1' "$AGE_RECIPIENTS_FILE" > /dev/null || fail "no age1... public recipient in $AGE_RECIPIENTS_FILE"
if grep 'AGE-SECRET-KEY' "$AGE_RECIPIENTS_FILE" > /dev/null; then fail "a PRIVATE key is in $AGE_RECIPIENTS_FILE, remove it"; fi

TS=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p "$LOCAL_DIR"
clean_stale "$LOCAL_DIR"
WORK=$(mktemp -d "$LOCAL_DIR/.work.XXXXXX")

log "dump $PG_DB from $PG_CONTAINER"
"$DOCKER" exec "$PG_CONTAINER" pg_dump -U "$PG_USER" -Fc "$PG_DB" > "$WORK/db.dump"
size=$(wc -c < "$WORK/db.dump")
[ "$size" -ge "$MIN_DB_BYTES" ] || fail "dump is $size bytes (< $MIN_DB_BYTES), looks empty"
# pg_restore must be able to read it and it must hold the data of every table we rely on.
"$DOCKER" exec -i "$PG_CONTAINER" pg_restore -l < "$WORK/db.dump" > "$WORK/toc.txt" || fail "pg_restore cannot read the dump"
for t in $TABLES; do
  grep -E "TABLE DATA public $t( |$)" "$WORK/toc.txt" > /dev/null || fail "dump has no TABLE DATA entry for $t"
done

: > "$WORK/manifest.txt"
for t in $TABLES; do n=$(rows_in_dump "$WORK/db.dump" "$t") || fail "cannot count rows of $t in the dump"; echo "$t $n" >> "$WORK/manifest.txt"; done
[ "$(wc -l < "$WORK/manifest.txt")" -eq "$(echo $TABLES | wc -w)" ] || fail "manifest incomplete"
# A dump of an empty database is far bigger than MIN_DB_BYTES, so size cannot tell. Row counts can.
if [ "${BACKUP_ALLOW_EMPTY:-0}" != 1 ]; then
  for t in $REQUIRE_NONEMPTY; do
    n=$(awk -v t="$t" '$1 == t { print $2 }' "$WORK/manifest.txt")
    [ "${n:-0}" -gt 0 ] || fail "table $t is empty in the dump (BACKUP_ALLOW_EMPTY=1 only on a fresh staging)"
  done
fi

log "archive keys from $KEYS_CONTAINER:$KEYS_PATH"
"$DOCKER" cp "$KEYS_CONTAINER:$KEYS_PATH" - > "$WORK/keys.tar"   # tar stream, starts no container
tar -tf "$WORK/keys.tar" > "$WORK/keys.lst"
# Every key_id the database lists must have its own <key_id>.pem in the archive (by name, not by count).
ids=$("$DOCKER" exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -At -c 'select key_id from signing_key')
if [ "${BACKUP_ALLOW_EMPTY:-0}" != 1 ] && [ -z "$ids" ]; then fail "signing_key has no rows"; fi
nkeys=0
for k in $ids; do
  grep -E "(^|/)$k\.pem$" "$WORK/keys.lst" > /dev/null || fail "keys archive has no $k.pem"
  nkeys=$((nkeys + 1))
done

DB_F="db-$TS.dump.age"; KEYS_F="keys-$TS.tar.age"; MAN_F="manifest-$TS.txt.age"
"$AGE" -R "$AGE_RECIPIENTS_FILE" -o "$LOCAL_DIR/$DB_F" "$WORK/db.dump"
"$AGE" -R "$AGE_RECIPIENTS_FILE" -o "$LOCAL_DIR/$KEYS_F" "$WORK/keys.tar"
"$AGE" -R "$AGE_RECIPIENTS_FILE" -o "$LOCAL_DIR/$MAN_F" "$WORK/manifest.txt"
wipe "$WORK"; WORK=
[ "$(wc -c < "$LOCAL_DIR/$DB_F")" -gt "$MIN_DB_BYTES" ] || fail "encrypted dump too small"
[ "$(wc -c < "$LOCAL_DIR/$KEYS_F")" -gt 100 ] || fail "encrypted keys archive too small"

tiers=daily
if [ "$(date -u +%u)" = 7 ]; then tiers="daily weekly"; fi   # Sunday also feeds the weekly set
for t in $tiers; do
  log "upload to $RCLONE_REMOTE/$t"
  "$RCLONE" copy "$LOCAL_DIR" "$RCLONE_REMOTE/$t" --include "$DB_F" --include "$KEYS_F" --include "$MAN_F" || fail "upload to $t failed"
  "$RCLONE" check "$LOCAL_DIR" "$RCLONE_REMOTE/$t" --one-way --include "$DB_F" --include "$KEYS_F" --include "$MAN_F" \
    || fail "remote copy in $t differs from local"
done

# Pruning comes only after a verified upload and counts sets (db + keys + manifest), not files or ages:
# a long outage must never age every good copy out. A failed delete is a warning, not a failed backup
# (the verified copy exists); it raises PRUNE_FAIL_URL once a night instead. An interrupt in the middle
# of a delete can leave an old set incomplete; restore and the drill skip incomplete sets and the next
# night's prune finishes the job.
PRUNE_FAILED=0
for t in daily:"$KEEP_DAILY" weekly:"$KEEP_WEEKLY"; do
  dir=${t%%:*}; keep=${t##*:}
  while read -r old; do
    log "prune $dir/$old"
    "$RCLONE" deletefile "$RCLONE_REMOTE/$dir/$old" || { PRUNE_FAILED=1; log "warning: could not delete $dir/$old" >&2; }
  done < <({ "$RCLONE" lsf "$RCLONE_REMOTE/$dir" --files-only 2> /dev/null || true; } | old_sets "$keep")
done
ls -1 "$LOCAL_DIR" | old_sets "$KEEP_LOCAL" | while read -r old; do rm -f "$LOCAL_DIR/$old"; done
# Status for the Central Admin (mounted read-only into admin-api, docs/backup-restore.md): the UTC time of the last verified
# backup, no secret in it. A write failure does not fail the backup. Skipped when BACKUP_STATUS_DIR is unset.
write_status() {
  [ -n "${BACKUP_STATUS_DIR:-}" ] || return 0
  mkdir -p "$BACKUP_STATUS_DIR" && chmod 755 "$BACKUP_STATUS_DIR" || return 1   # admin-api runs as uid 1000; umask 077 would lock it out
  printf '{"lastSuccessAt":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$BACKUP_STATUS_DIR/.last-success.tmp" &&
    chmod 644 "$BACKUP_STATUS_DIR/.last-success.tmp" &&
    mv -f "$BACKUP_STATUS_DIR/.last-success.tmp" "$BACKUP_STATUS_DIR/last-success.json"
}
write_status || log "warning: could not write the backup status file" >&2
log "BACKUP OK $TS (db $size bytes, $nkeys key files)"
curl_url "$PING_URL" || log "warning: dead-man ping failed" >&2
if [ "$PRUNE_FAILED" = 1 ] && [ -n "${PRUNE_FAIL_URL:-}" ]; then curl_url "$PRUNE_FAIL_URL" || log "warning: PRUNE_FAIL_URL call failed" >&2; fi
