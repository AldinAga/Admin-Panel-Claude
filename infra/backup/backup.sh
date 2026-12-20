#!/usr/bin/env bash
# Nightly encrypted backup of the Admin Panel: the admin_panel database (pg_dump -Fc) and the
# signing keys directory, always as a pair (docs/staging-runbook.md, "Backup and restore").
# Both are encrypted with age to the PUBLIC recipient only, uploaded with rclone, verified on the
# remote, then old copies are pruned. Exit code 0 only when everything worked; any other code means
# "no good backup tonight" and is what a later Telegram alert should watch.
#
#   BACKUP_ENV=/volume1/ci/admin-panel/backup.env infra/backup/backup.sh
#
# Nothing here can decrypt: the age private key never touches this machine (docs/backup-restore.md).
set -Eeuo pipefail
umask 077

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }
fail() { log "BACKUP FAILED: $*" >&2; exit 1; }
trap 'log "BACKUP FAILED at line $LINENO" >&2' ERR

# Newest $1 names stay; the rest are printed (names on stdin). Timestamps sort lexically.
prune_old() { sort -r | tail -n +"$(($1 + 1))"; }

main() {
  CONF=${BACKUP_ENV:-/volume1/ci/admin-panel/backup.env}
  [ -r "$CONF" ] || fail "config $CONF is not readable"
  # shellcheck disable=SC1090
  . "$CONF"

  : "${RCLONE_REMOTE:?set RCLONE_REMOTE in backup.env}"
  : "${AGE_RECIPIENTS_FILE:?set AGE_RECIPIENTS_FILE in backup.env}"
  DOCKER=${DOCKER:-docker}; RCLONE=${RCLONE:-rclone}; AGE=${AGE:-age}
  PG_CONTAINER=${PG_CONTAINER:-postgres-claude}; PG_USER=${PG_USER:-admin_panel}; PG_DB=${PG_DB:-admin_panel}
  KEYS_CONTAINER=${KEYS_CONTAINER:-admin-api-claude}; KEYS_PATH=${KEYS_PATH:-/var/lib/admin-panel/keys}
  LOCAL_DIR=${LOCAL_DIR:-/volume1/ci/admin-panel/backups}
  KEEP_DAILY=${KEEP_DAILY:-14}; KEEP_WEEKLY=${KEEP_WEEKLY:-8}; KEEP_LOCAL=${KEEP_LOCAL:-3}
  MIN_DB_BYTES=${MIN_DB_BYTES:-2000}
  [ -n "${RCLONE_CONFIG:-}" ] && export RCLONE_CONFIG
  [ -s "$AGE_RECIPIENTS_FILE" ] || fail "recipients file $AGE_RECIPIENTS_FILE missing or empty"
  grep -q '^age1' "$AGE_RECIPIENTS_FILE" || fail "no age1... public recipient in $AGE_RECIPIENTS_FILE"
  if grep -q 'AGE-SECRET-KEY' "$AGE_RECIPIENTS_FILE"; then fail "a PRIVATE key is in $AGE_RECIPIENTS_FILE, remove it"; fi

  TS=$(date -u +%Y%m%dT%H%M%SZ)
  mkdir -p "$LOCAL_DIR"
  WORK=$(mktemp -d "$LOCAL_DIR/.work.XXXXXX")
  trap 'rm -rf "$WORK"' EXIT   # the plaintext lives only in $WORK and only while this runs

  log "dump $PG_DB from $PG_CONTAINER"
  "$DOCKER" exec "$PG_CONTAINER" pg_dump -U "$PG_USER" -Fc "$PG_DB" > "$WORK/db.dump"
  size=$(wc -c < "$WORK/db.dump")
  [ "$size" -ge "$MIN_DB_BYTES" ] || fail "dump is $size bytes (< $MIN_DB_BYTES), looks empty"
  # A dump that pg_restore cannot even list, or that holds no table data, is not a backup.
  "$DOCKER" exec -i "$PG_CONTAINER" pg_restore -l < "$WORK/db.dump" | grep 'TABLE DATA' > /dev/null \
    || fail "dump has no TABLE DATA entries"

  log "archive keys from $KEYS_CONTAINER:$KEYS_PATH"
  "$DOCKER" cp "$KEYS_CONTAINER:$KEYS_PATH" - > "$WORK/keys.tar"   # tar stream, starts no container
  pems=$(tar -tf "$WORK/keys.tar" | grep -c '\.pem$' || true)
  rows=$("$DOCKER" exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -At -c 'select count(*) from signing_key')
  [ "$pems" -ge "$rows" ] || fail "keys archive has $pems .pem files but signing_key has $rows rows"

  DB_F="db-$TS.dump.age"; KEYS_F="keys-$TS.tar.age"
  "$AGE" -R "$AGE_RECIPIENTS_FILE" -o "$LOCAL_DIR/$DB_F" "$WORK/db.dump"
  "$AGE" -R "$AGE_RECIPIENTS_FILE" -o "$LOCAL_DIR/$KEYS_F" "$WORK/keys.tar"
  rm -rf "$WORK"
  [ "$(wc -c < "$LOCAL_DIR/$DB_F")" -gt "$MIN_DB_BYTES" ] || fail "encrypted dump too small"
  [ "$(wc -c < "$LOCAL_DIR/$KEYS_F")" -gt 100 ] || fail "encrypted keys archive too small"

  tiers=daily
  [ "$(date -u +%u)" = 7 ] && tiers="daily weekly"   # Sunday also feeds the weekly set
  for t in $tiers; do
    log "upload to $RCLONE_REMOTE/$t"
    "$RCLONE" copy "$LOCAL_DIR" "$RCLONE_REMOTE/$t" --include "$DB_F" --include "$KEYS_F"
    "$RCLONE" check "$LOCAL_DIR" "$RCLONE_REMOTE/$t" --one-way --include "$DB_F" --include "$KEYS_F" \
      || fail "remote copy in $t differs from local"
  done

  # Pruning comes only after a verified upload, and keeps counts, not ages: a long outage must
  # never age every good copy out.
  for t in daily:"$KEEP_DAILY" weekly:"$KEEP_WEEKLY"; do
    dir=${t%%:*}; keep=${t##*:}
    for p in db keys; do
      { "$RCLONE" lsf "$RCLONE_REMOTE/$dir" --files-only 2>/dev/null || true; } | { grep "^$p-" || true; } | prune_old "$keep" |
        while read -r old; do log "prune $dir/$old"; "$RCLONE" deletefile "$RCLONE_REMOTE/$dir/$old"; done
    done
  done
  for p in db keys; do
    find "$LOCAL_DIR" -maxdepth 1 -name "$p-*.age" -printf '%f\n' | prune_old "$KEEP_LOCAL" |
      while read -r old; do rm -f "$LOCAL_DIR/$old"; done
  done

  log "BACKUP OK $TS (db $size bytes, $pems key files)"
  if [ -n "${PING_URL:-}" ]; then curl -fsS -m 10 "$PING_URL" > /dev/null || log "warning: ping failed"; fi
}

# Sourced by selftest.sh without running; executed normally by cron or the timer.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
