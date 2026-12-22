#!/bin/sh
# Nocni backup Centralnog admina, dve odvojene sifrovane kopije (openssl aes-256-cbc, pbkdf2):
#   1. baza: pg_dump -Fc kroz docker exec, sifrovana kljucem iz BACKUP_KEY_FILE;
#   2. potpisni kljucevi (keys volume, SIGNING_KEYS_DIR): tar kroz docker cp, sifrovan ZASEBNIM kljucem
#      iz KEYS_BACKUP_KEY_FILE. Skripta odbija da radi ako su ta dva kljuca isti fajl ili ista vrednost.
# Obe kopije imaju UTC vreme u imenu i sha256, cuvaju se lokalno (14 dnevnih + 8 nedeljnih) i idu rclone-om
# na Drive: baza u RCLONE_REMOTE/{daily,weekly}, kljucevi u RCLONE_REMOTE/$KEYS_REMOTE_SUBDIR/{daily,weekly}.
# Plaintext nikad ne stoji na disku (sve ide kroz cev). Fajlovi kljuceva se samo citaju (-pass file:):
# ne kopiraju se, ne salju rclone-u ni Telegramu, ne ulaze u log. Pokretanje:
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
: "${KEYS_BACKUP_KEY_FILE:?set KEYS_BACKUP_KEY_FILE in backup.env}" "${KEYS_CONTAINER:?set KEYS_CONTAINER in backup.env}"
: "${BACKUP_DIR:?set BACKUP_DIR in backup.env}"
DOCKER=${DOCKER:-docker}; RCLONE=${RCLONE:-rclone}
KEYS_PATH=${KEYS_PATH:-/var/lib/admin-panel/keys}; KEYS_REMOTE_SUBDIR=${KEYS_REMOTE_SUBDIR:-keys}
KEEP_DAILY=${KEEP_DAILY:-14}; KEEP_WEEKLY=${KEEP_WEEKLY:-8}
if [ -n "${RCLONE_CONFIG:-}" ]; then export RCLONE_CONFIG; fi
for v in "$KEEP_DAILY" "$KEEP_WEEKLY"; do
  case $v in '' | *[!0-9]* | 0) fail "KEEP_DAILY and KEEP_WEEKLY must be whole numbers >= 1" ;; esac
done
case $KEYS_REMOTE_SUBDIR in '' | . | .. | daily | weekly | */* | *[!A-Za-z0-9_.-]*) fail "KEYS_REMOTE_SUBDIR must be one plain folder name, not daily or weekly" ;; esac
for f in "$BACKUP_KEY_FILE" "$KEYS_BACKUP_KEY_FILE"; do
  [ -s "$f" ] || fail "an encryption key file is missing or empty (BACKUP_KEY_FILE, KEYS_BACKUP_KEY_FILE)"
  [ "$(wc -c < "$f")" -ge 32 ] || fail "an encryption key file is shorter than 32 bytes"
done
# Dva razlicita kljuca: isti fajl ili ista vrednost znaci da bi jedan procureo kljuc otvorio i bazu i potpisne kljuceve.
[ "$BACKUP_KEY_FILE" != "$KEYS_BACKUP_KEY_FILE" ] && ! cmp -s "$BACKUP_KEY_FILE" "$KEYS_BACKUP_KEY_FILE" ||
  fail "BACKUP_KEY_FILE and KEYS_BACKUP_KEY_FILE are the same file or hold the same value; use two different keys"

ENC() { openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass "file:$BACKUP_KEY_FILE" "$@"; }
ENCK() { openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass "file:$KEYS_BACKUP_KEY_FILE" "$@"; }

TS=$(date -u +%Y%m%dT%H%M%SZ)
NAME="admin-central-$TS.dump.enc"
KNAME="admin-central-keys-$TS.tar.enc"
KDIR="$BACKUP_DIR/$KEYS_REMOTE_SUBDIR"
mkdir -p "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly" "$KDIR/daily" "$KDIR/weekly"
TMP=$(mktemp -d "$BACKUP_DIR/.work.XXXXXX")

# --- 1. baza
log "dump $PG_DB from $PG_CONTAINER"
# Bez pipefail u POSIX sh-u: greska prvog koraka cevi se belezi u fajl, a greska openssl-a je status cevi.
( "$DOCKER" exec "$PG_CONTAINER" pg_dump -U "$PG_USER" -Fc "$PG_DB" || : > "$TMP/dump_failed" ) | ENC -out "$TMP/$NAME"
[ ! -e "$TMP/dump_failed" ] || fail "pg_dump failed"
[ "$(wc -c < "$TMP/$NAME")" -gt 1000 ] || fail "encrypted dump is suspiciously small"
# Kopija mora da se desifruje i da je pg_restore procita, sa tabelama od kojih zavisi licenciranje.
( ENC -d -in "$TMP/$NAME" || : > "$TMP/dump_decfail" ) | "$DOCKER" exec -i "$PG_CONTAINER" pg_restore -l > "$TMP/toc.txt" || fail "the encrypted dump cannot be read back"
[ ! -e "$TMP/dump_decfail" ] || fail "the encrypted dump cannot be decrypted with BACKUP_KEY_FILE"
for t in schema_migrations installation subscription license; do
  grep "TABLE DATA public $t " "$TMP/toc.txt" > /dev/null || fail "dump has no TABLE DATA entry for $t"
done

# --- 2. potpisni kljucevi
log "archive signing keys from $KEYS_CONTAINER:$KEYS_PATH"
( "$DOCKER" cp "$KEYS_CONTAINER:$KEYS_PATH" - || : > "$TMP/keys_failed" ) | ENCK -out "$TMP/$KNAME"
[ ! -e "$TMP/keys_failed" ] || fail "docker cp of the signing keys failed"
[ "$(wc -c < "$TMP/$KNAME")" -gt 100 ] || fail "encrypted keys archive is suspiciously small"
# Samo imena u cevi, sadrzaj kljuceva se ne cita ni ne ispisuje.
( ENCK -d -in "$TMP/$KNAME" || : > "$TMP/keys_decfail" ) | tar -tf - > "$TMP/keys.lst" || fail "the keys archive cannot be listed"
[ ! -e "$TMP/keys_decfail" ] || fail "the keys archive cannot be decrypted with KEYS_BACKUP_KEY_FILE"
ids=$("$DOCKER" exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -At -c 'select key_id from signing_key')
if [ -z "$ids" ] && [ "${BACKUP_ALLOW_EMPTY_KEYS:-0}" != 1 ]; then fail "signing_key has no rows (BACKUP_ALLOW_EMPTY_KEYS=1 only before the first key)"; fi
for k in $ids; do
  case $k in *[!A-Za-z0-9_-]*) fail "unexpected characters in a key_id" ;; esac
  grep -E "(^|/)$k\.pem$" "$TMP/keys.lst" > /dev/null || fail "the keys archive has no $k.pem"
done

# --- 3. cuvanje
for n in "$NAME" "$KNAME"; do ( cd "$TMP" && sha256sum "$n" > "$n.sha256" ); done
mv "$TMP/$NAME" "$TMP/$NAME.sha256" "$BACKUP_DIR/daily/"
mv "$TMP/$KNAME" "$TMP/$KNAME.sha256" "$KDIR/daily/"
tiers=daily
if [ "$(date -u +%u)" = 7 ]; then
  tiers="daily weekly"   # nedelja ide i u nedeljni set
  cp "$BACKUP_DIR/daily/$NAME" "$BACKUP_DIR/daily/$NAME.sha256" "$BACKUP_DIR/weekly/"
  cp "$KDIR/daily/$KNAME" "$KDIR/daily/$KNAME.sha256" "$KDIR/weekly/"
fi

publish() { # lokalni folder, remote folder, ime
  for t in $tiers; do
    log "upload $3 to $2/$t"
    "$RCLONE" copy "$1/$t" "$2/$t" --include "$3" --include "$3.sha256" || fail "upload of $3 to $t failed"
    "$RCLONE" check "$1/$t" "$2/$t" --one-way --include "$3" --include "$3.sha256" || fail "remote copy of $3 in $t differs from local"
  done
}
publish "$BACKUP_DIR" "$RCLONE_REMOTE" "$NAME"
publish "$KDIR" "$RCLONE_REMOTE/$KEYS_REMOTE_SUBDIR" "$KNAME"

# Brisanje tek posle potvrdjenog uploada obe kopije. Najnovija kopija svakog nivoa (uvek medju N >= 1 sacuvanih)
# se nikad ne brise, a udaljeno brisanje se radi samo ako je ta najnovija kopija stvarno vidljiva na Drive-u.
# Neuspelo brisanje je upozorenje, ne pad backupa.
prune() { # lokalni folder, remote folder, prefiks, ekstenzija (regex)
  for spec in daily:"$KEEP_DAILY" weekly:"$KEEP_WEEKLY"; do
    t=${spec%%:*}; keep=${spec##*:}
    newest=$(ls -1 "$1/$t" | grep "^$3-[0-9]\{8\}T[0-9]\{6\}Z\.$4"'$' | sort | tail -n 1)
    [ -n "$newest" ] || continue   # nivo je prazan (npr. weekly pre prve nedelje), nema sta da se brise
    ls -1 "$1/$t" | old_backups "$keep" "$3" "$4" | while read -r old; do
      log "prune local $t/$old"
      rm -f "$1/$t/$old" "$1/$t/$old.sha256"
    done
    listing=$({ "$RCLONE" lsf "$2/$t" --files-only 2> /dev/null || true; })
    if ! printf '%s\n' "$listing" | grep -Fx "$newest" > /dev/null; then
      log "warning: newest $3 copy of $t is not visible on the remote, remote prune skipped" >&2
      continue
    fi
    printf '%s\n' "$listing" | old_backups "$keep" "$3" "$4" | while read -r old; do
      log "prune remote $t/$old"
      "$RCLONE" deletefile "$2/$t/$old" || log "warning: could not delete $t/$old" >&2
      "$RCLONE" deletefile "$2/$t/$old.sha256" || log "warning: could not delete $t/$old.sha256" >&2
    done
  done
}
prune "$BACKUP_DIR" "$RCLONE_REMOTE" admin-central 'dump\.enc'
prune "$KDIR" "$RCLONE_REMOTE/$KEYS_REMOTE_SUBDIR" admin-central-keys 'tar\.enc'
log "BACKUP OK $TS"
