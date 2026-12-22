#!/bin/sh
# Probni restore potpisnih kljuceva: uzme poslednju age arhivu (sa Drive-a ili lokalno), proveri sha256,
# dekriptuje je U CEV privatnim kljucem za kljuceve (AGE_IDENTITY, daje ga vlasnik privremeno), izlista sadrzaj
# (tar -t) i proveri da u njoj postoji <key_id>.pem za svaki ocekivani aktivni key_id. Nista se ne raspakuje na
# disk, privatni kljuc se samo prosledi age-u (-i), a ispisuju se samo imena fajlova, nikad sadrzaj kljuceva.
# Ocekivani key_id: aktivni kljuc iz javnog GET /v1/keys (onaj sa "active_until": null u payload.keys).
#   AGE_IDENTITY=<putanja> EXPECTED_KEY_ID="sig-..." BACKUP_ENV=... sh restore-test-keys.sh [remote|local]
#   EXPECTED_KEY_ID_FILE=<fajl sa jednim key_id po redu> ...
# Izlaz 0 samo kad su svi ocekivani key_id u arhivi.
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
    log "KEYS RESTORE TEST FAILED (exit $rc)" >&2
    notify "Admin Central keys restore test FAILED on $(hostname), exit $rc"
  fi
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
fail() { log "ERROR: $*" >&2; exit 1; }

load_env "${BACKUP_ENV:-/volume1/docker/admin-prod/backup.env}"
: "${AGE_IDENTITY:?set AGE_IDENTITY to the owner's temporary identity file}" "${BACKUP_DIR:?set BACKUP_DIR in backup.env}"
DOCKER=${DOCKER:-docker}; RCLONE=${RCLONE:-rclone}; AGE=${AGE:-age}
KEYS_REMOTE_SUBDIR=${KEYS_REMOTE_SUBDIR:-keys}
SOURCE=${1:-remote}
[ -r "$AGE_IDENTITY" ] || fail "identity file is not readable (AGE_IDENTITY)"
if [ -n "${RCLONE_CONFIG:-}" ]; then export RCLONE_CONFIG; fi

EXPECTED=${EXPECTED_KEY_ID:-}
if [ -n "${EXPECTED_KEY_ID_FILE:-}" ]; then EXPECTED="$EXPECTED $(cat "$EXPECTED_KEY_ID_FILE")"; fi
[ -n "$(printf '%s' "$EXPECTED" | tr -d ' \n')" ] || fail "set EXPECTED_KEY_ID or EXPECTED_KEY_ID_FILE (the active key_id from GET /v1/keys)"

[ "$SOURCE" != remote ] || : "${RCLONE_REMOTE:?set RCLONE_REMOTE in backup.env}"
mkdir -p "$BACKUP_DIR"
TMP=$(mktemp -d "$BACKUP_DIR/.restore.XXXXXX")
fetch_latest "$SOURCE" "${RCLONE_REMOTE:-}/$KEYS_REMOTE_SUBDIR/daily" "$BACKUP_DIR/$KEYS_REMOTE_SUBDIR/daily" admin-central-keys 'tar\.age' "$TMP"
log "using $NAME ($SOURCE)"

( cd "$TMP" && sha256sum -c "$NAME.sha256" ) || fail "sha256 does not match"
( "$AGE" -d -i "$AGE_IDENTITY" "$TMP/$NAME" || : > "$TMP/decfail" ) | tar -tf - > "$TMP/keys.lst" || fail "the archive cannot be listed"
[ ! -e "$TMP/decfail" ] || fail "decryption failed (wrong identity or damaged file)"
log "archive holds $(grep -c '\.pem$' "$TMP/keys.lst" || true) .pem files"

for k in $EXPECTED; do
  case $k in *[!A-Za-z0-9_-]*) fail "unexpected characters in an expected key_id" ;; esac
  grep -E "(^|/)$k\.pem$" "$TMP/keys.lst" > /dev/null || fail "key $k.pem is not in the archive"
  log "found $k.pem"
done
log "KEYS RESTORE TEST OK ($NAME)"
