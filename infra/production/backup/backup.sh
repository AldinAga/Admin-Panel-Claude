#!/bin/sh
# Nocni backup Centralnog admina, dve odvojene kopije sifrovane age-om, svaka za SVOG primaoca (javni kljuc):
#   1. baza: pg_dump -Fc kroz docker exec, za primaoca iz AGE_RECIPIENTS_FILE;
#   2. potpisni kljucevi (keys volume, SIGNING_KEYS_DIR): tar kroz docker cp, za primaoca iz KEYS_AGE_RECIPIENTS_FILE.
# Skripta odbija da radi ako dva fajla dele ijednog primaoca (ili su isti fajl). NAS drzi samo JAVNE kljuceve;
# privatni kljucevi su kod vlasnika i ova skripta ih nikad ne cita, ne trazi i ne pominje.
# Obe kopije imaju UTC vreme u imenu i sha256, cuvaju se lokalno (14 dnevnih + 8 nedeljnih) i idu rclone-om
# na Drive: baza u RCLONE_REMOTE/{daily,weekly}, kljucevi u RCLONE_REMOTE/$KEYS_REMOTE_SUBDIR/{daily,weekly}.
# Plaintext postoji samo u radnom folderu (chmod 700) dok se kopije proveravaju i sifruju, pa se prepise i brise.
# Bez privatnog kljuca skripta ne moze da dekriptuje sopstvenu kopiju: citljivost proverava pre sifrovanja
# (pg_restore -l, tar -t), a da se kopija stvarno otvara dokazuje restore-test (mesecno).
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
: "${AGE_RECIPIENTS_FILE:?set AGE_RECIPIENTS_FILE in backup.env}" "${RCLONE_REMOTE:?set RCLONE_REMOTE in backup.env}"
: "${KEYS_AGE_RECIPIENTS_FILE:?set KEYS_AGE_RECIPIENTS_FILE in backup.env}" "${KEYS_CONTAINER:?set KEYS_CONTAINER in backup.env}"
: "${BACKUP_DIR:?set BACKUP_DIR in backup.env}"
DOCKER=${DOCKER:-docker}; RCLONE=${RCLONE:-rclone}; AGE=${AGE:-age}
KEYS_PATH=${KEYS_PATH:-/var/lib/admin-panel/keys}; KEYS_REMOTE_SUBDIR=${KEYS_REMOTE_SUBDIR:-keys}
KEEP_DAILY=${KEEP_DAILY:-14}; KEEP_WEEKLY=${KEEP_WEEKLY:-8}
if [ -n "${RCLONE_CONFIG:-}" ]; then export RCLONE_CONFIG; fi
command -v "$AGE" > /dev/null 2>&1 || fail "age is not installed on this machine (see README)"
for v in "$KEEP_DAILY" "$KEEP_WEEKLY"; do
  case $v in '' | *[!0-9]* | 0) fail "KEEP_DAILY and KEEP_WEEKLY must be whole numbers >= 1" ;; esac
done
case $KEYS_REMOTE_SUBDIR in '' | . | .. | daily | weekly | */* | *[!A-Za-z0-9_.-]*) fail "KEYS_REMOTE_SUBDIR must be one plain folder name, not daily or weekly" ;; esac
for f in "$AGE_RECIPIENTS_FILE" "$KEYS_AGE_RECIPIENTS_FILE"; do
  [ -s "$f" ] || fail "recipients file $f is missing or empty"
  grep '^age1' "$f" > /dev/null || fail "no age1... public recipient in $f"
  if grep 'AGE-SECRET-KEY' "$f" > /dev/null; then fail "a PRIVATE key is in $f, remove it"; fi
done
# Dva razlicita primaoca: isti fajl ili zajednicki primalac znaci da bi jedan privatni kljuc otvorio i bazu i potpisne kljuceve.
[ "$AGE_RECIPIENTS_FILE" != "$KEYS_AGE_RECIPIENTS_FILE" ] || fail "AGE_RECIPIENTS_FILE and KEYS_AGE_RECIPIENTS_FILE are the same file; use two different recipients"
for r in $(grep '^age1' "$KEYS_AGE_RECIPIENTS_FILE"); do
  ! grep -Fx "$r" "$AGE_RECIPIENTS_FILE" > /dev/null || fail "the database and the signing keys share a recipient; use two different recipients"
done

TS=$(date -u +%Y%m%dT%H%M%SZ)
NAME="admin-central-$TS.dump.age"
KNAME="admin-central-keys-$TS.tar.age"
KDIR="$BACKUP_DIR/$KEYS_REMOTE_SUBDIR"
mkdir -p "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly" "$KDIR/daily" "$KDIR/weekly"
TMP=$(mktemp -d "$BACKUP_DIR/.work.XXXXXX")
mkdir "$TMP/plain"

# --- 1. baza
log "dump $PG_DB from $PG_CONTAINER"
"$DOCKER" exec "$PG_CONTAINER" pg_dump -U "$PG_USER" -Fc "$PG_DB" > "$TMP/plain/db.dump" || fail "pg_dump failed"
[ "$(wc -c < "$TMP/plain/db.dump")" -gt 1000 ] || fail "the dump is suspiciously small"
# pg_restore mora da ga procita, sa tabelama od kojih zavisi licenciranje.
"$DOCKER" exec -i "$PG_CONTAINER" pg_restore -l < "$TMP/plain/db.dump" > "$TMP/toc.txt" || fail "pg_restore cannot read the dump"
for t in schema_migrations installation subscription license; do
  grep "TABLE DATA public $t " "$TMP/toc.txt" > /dev/null || fail "dump has no TABLE DATA entry for $t"
done

# --- 2. potpisni kljucevi (samo imena fajlova se citaju i proveravaju, sadrzaj se ne ispisuje)
log "archive signing keys from $KEYS_CONTAINER:$KEYS_PATH"
"$DOCKER" cp "$KEYS_CONTAINER:$KEYS_PATH" - > "$TMP/plain/keys.tar" || fail "docker cp of the signing keys failed"
tar -tf - < "$TMP/plain/keys.tar" > "$TMP/keys.lst" || fail "the keys archive cannot be listed"
ids=$("$DOCKER" exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -At -c 'select key_id from signing_key')
if [ -z "$ids" ] && [ "${BACKUP_ALLOW_EMPTY_KEYS:-0}" != 1 ]; then fail "signing_key has no rows (BACKUP_ALLOW_EMPTY_KEYS=1 only before the first key)"; fi
for k in $ids; do
  case $k in *[!A-Za-z0-9_-]*) fail "unexpected characters in a key_id" ;; esac
  grep -E "(^|/)$k\.pem$" "$TMP/keys.lst" > /dev/null || fail "the keys archive has no $k.pem"
done

# --- 3. sifrovanje (samo javni kljucevi), pa plaintext van upotrebe
"$AGE" -R "$AGE_RECIPIENTS_FILE" -o "$TMP/$NAME" "$TMP/plain/db.dump" || fail "age failed on the dump"
"$AGE" -R "$KEYS_AGE_RECIPIENTS_FILE" -o "$TMP/$KNAME" "$TMP/plain/keys.tar" || fail "age failed on the keys archive"
wipe "$TMP/plain"
for n in "$NAME" "$KNAME"; do
  [ "$(head -c 21 "$TMP/$n")" = "age-encryption.org/v1" ] || fail "$n is not an age file"
  [ "$(wc -c < "$TMP/$n")" -gt 100 ] || fail "$n is suspiciously small"
done

# --- 4. cuvanje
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
prune "$BACKUP_DIR" "$RCLONE_REMOTE" admin-central 'dump\.age'
prune "$KDIR" "$RCLONE_REMOTE/$KEYS_REMOTE_SUBDIR" admin-central-keys 'tar\.age'
log "BACKUP OK $TS"
