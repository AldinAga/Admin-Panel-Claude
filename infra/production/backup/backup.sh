#!/bin/sh
# Nocni backup baze Centralnog admina: pg_dump -Fc kroz docker exec, sifrovanje (openssl aes-256-cbc,
# pbkdf2, kljuc iz fajla na serveru), sha256, retencija na NAS-u i rclone kopija na Google Drive.
# Dump ide pravo u openssl, plaintext nikad ne stoji na disku. Fajl kljuca se samo cita (-pass file:),
# ne kopira se, ne salje rclone-u ni Telegramu. Pokretanje:
#   BACKUP_ENV=/volume1/docker/admin-prod/backup.env sh infra/production/backup/backup.sh
# Izlazni kod 0 samo kad je sve uspelo; na bilo koju gresku je 1 (ili kod signala), uz poruku i Telegram alarm.
set -eu
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"

TMP=
finish() {
  rc=$?
  trap - EXIT
  wipe "$TMP"
  if [ "$rc" -ne 0 ]; then
    log "BACKUP FAILED (exit $rc)" >&2
    notify "Admin Central backup FAILED on $(hostname), exit $rc"
  fi
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
fail() { log "ERROR: $*" >&2; exit 1; }

load_env "${BACKUP_ENV:-/volume1/docker/admin-prod/backup.env}"
: "${PG_CONTAINER:?set PG_CONTAINER in backup.env}" "${PG_DB:?set PG_DB in backup.env}" "${PG_USER:?set PG_USER in backup.env}"
: "${BACKUP_KEY_FILE:?set BACKUP_KEY_FILE in backup.env}" "${RCLONE_REMOTE:?set RCLONE_REMOTE in backup.env}"
: "${BACKUP_DIR:?set BACKUP_DIR in backup.env}"
DOCKER=${DOCKER:-docker}; RCLONE=${RCLONE:-rclone}
KEEP_DAILY=${KEEP_DAILY:-14}; KEEP_WEEKLY=${KEEP_WEEKLY:-8}
if [ -n "${RCLONE_CONFIG:-}" ]; then export RCLONE_CONFIG; fi
for v in "$KEEP_DAILY" "$KEEP_WEEKLY"; do
  case $v in '' | *[!0-9]* | 0) fail "KEEP_DAILY and KEEP_WEEKLY must be whole numbers >= 1" ;; esac
done
[ -s "$BACKUP_KEY_FILE" ] || fail "encryption key file is missing or empty (BACKUP_KEY_FILE)"
[ "$(wc -c < "$BACKUP_KEY_FILE")" -ge 32 ] || fail "encryption key file is shorter than 32 bytes"

ENC() { openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass "file:$BACKUP_KEY_FILE" "$@"; }

TS=$(date -u +%Y%m%dT%H%M%SZ)
NAME="admin-central-$TS.dump.enc"
mkdir -p "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly"
TMP=$(mktemp -d "$BACKUP_DIR/.work.XXXXXX")

log "dump $PG_DB from $PG_CONTAINER"
# Bez pipefail u POSIX sh-u: greska pg_dump-a se belezi u fajl, a greska openssl-a je status cevi.
( "$DOCKER" exec "$PG_CONTAINER" pg_dump -U "$PG_USER" -Fc "$PG_DB" || : > "$TMP/dump_failed" ) | ENC -out "$TMP/$NAME"
[ ! -e "$TMP/dump_failed" ] || fail "pg_dump failed"
[ "$(wc -c < "$TMP/$NAME")" -gt 1000 ] || fail "encrypted dump is suspiciously small"

# Kopija mora da se desifruje i da je pg_restore procita, sa tabelama od kojih zavisi licenciranje.
ENC -d -in "$TMP/$NAME" | "$DOCKER" exec -i "$PG_CONTAINER" pg_restore -l > "$TMP/toc.txt" || fail "the encrypted copy cannot be decrypted and read back"
for t in schema_migrations installation subscription license; do
  grep "TABLE DATA public $t " "$TMP/toc.txt" > /dev/null || fail "dump has no TABLE DATA entry for $t"
done

( cd "$TMP" && sha256sum "$NAME" > "$NAME.sha256" )
mv "$TMP/$NAME" "$TMP/$NAME.sha256" "$BACKUP_DIR/daily/"
tiers=daily
if [ "$(date -u +%u)" = 7 ]; then
  tiers="daily weekly"   # nedelja ide i u nedeljni set
  cp "$BACKUP_DIR/daily/$NAME" "$BACKUP_DIR/daily/$NAME.sha256" "$BACKUP_DIR/weekly/"
fi

for t in $tiers; do
  log "upload to $RCLONE_REMOTE/$t"
  "$RCLONE" copy "$BACKUP_DIR/$t" "$RCLONE_REMOTE/$t" --include "$NAME" --include "$NAME.sha256" || fail "upload to $t failed"
  "$RCLONE" check "$BACKUP_DIR/$t" "$RCLONE_REMOTE/$t" --one-way --include "$NAME" --include "$NAME.sha256" || fail "remote copy in $t differs from local"
done

# Brisanje tek posle potvrdjenog uploada. Neuspelo brisanje je upozorenje, ne pad backupa.
for spec in daily:"$KEEP_DAILY" weekly:"$KEEP_WEEKLY"; do
  t=${spec%%:*}; keep=${spec##*:}
  ls -1 "$BACKUP_DIR/$t" | old_dumps "$keep" | while read -r old; do
    log "prune local $t/$old"
    rm -f "$BACKUP_DIR/$t/$old" "$BACKUP_DIR/$t/$old.sha256"
  done
  { "$RCLONE" lsf "$RCLONE_REMOTE/$t" --files-only 2> /dev/null || true; } | old_dumps "$keep" | while read -r old; do
    log "prune remote $t/$old"
    "$RCLONE" deletefile "$RCLONE_REMOTE/$t/$old" || log "warning: could not delete $t/$old" >&2
    "$RCLONE" deletefile "$RCLONE_REMOTE/$t/$old.sha256" || log "warning: could not delete $t/$old.sha256" >&2
  done
done
log "BACKUP OK $TS"
