#!/bin/sh
# Nocni backup Centralnog admina, dve odvojene kopije sifrovane age-om, svaka za SVOG primaoca (javni kljuc):
#   1. baza: pg_dump -Fc kroz docker exec, za primaoca iz AGE_RECIPIENTS_FILE;
#   2. potpisni kljucevi (keys volume, SIGNING_KEYS_DIR): tar kroz docker cp, za primaoca iz KEYS_AGE_RECIPIENTS_FILE.
# Skripta odbija da radi ako dva fajla dele ijednog primaoca (poredi se normalizovano, bez CR i razmaka) ili ako
# u recipient fajlu ima bilo cega osim age1... linija. NAS drzi samo JAVNE kljuceve; privatni kljucevi su kod
# vlasnika i ova skripta ih nikad ne cita, ne trazi i ne pominje.
# PLAINTEXT NIKAD NE STOJI NA DISKU: dump i tar idu iskljucivo kroz cevi (pg_dump i docker cp se pokrecu dva puta,
# jednom za proveru citljivosti, jednom za sifrovanje). U radnom folderu su samo sifrovane kopije, prazne oznake i
# popisi imena (toc.txt: imena tabela, keys.lst: imena fajlova, bez sadrzaja).
# Zato nema sta da procuri posle KILL-a, restarta, nestanka struje, u snimke ni u Hyper Backup.
# Obe kopije imaju UTC vreme u imenu i sha256, cuvaju se lokalno (14 dnevnih + 8 nedeljnih) i idu rclone-om
# na Drive: baza u RCLONE_REMOTE/{daily,weekly}, kljucevi u RCLONE_REMOTE/$KEYS_REMOTE_SUBDIR/{daily,weekly}.
# Bez privatnog kljuca skripta ne moze da dekriptuje sopstvenu kopiju: da se kopija otvara dokazuje restore test.
#   BACKUP_ENV=/volume1/docker/admin-prod/backup.env sh /opt/admin-backup/backup.sh   (kopija u folderu koji pripada rootu, vidi README)
# Izlazni kod 0 samo kad je sve uspelo; na bilo koju gresku ili prekid je razlicit od 0, uz poruku i Telegram alarm.
# shellcheck disable=SC2209,SC2034,SC2010  # _pf_ls=ls is a command name, not output; LOCKDIR is read by lib.sh; ls|grep runs over our own anchored names
set -eu
umask 077
# preflight begin (isti blok u sva tri skripta, test.sh to proverava). Radi PRE svakog spoljnog programa i PRE ucitavanja lib.sh:
# kao root PATH je fiksan (dirname, ls ne dolaze sa PATH-a koji bira pozivalac), a skripta, njen folder i lib.sh moraju da
# pripadaju rootu (uid 0) i da nisu upisivi grupi ni svetu (inace korisnik koji ih menja dobija root kroz NOPASSWD sudo ili Task Scheduler).
# _pf_id i _pf_ls su promenljive u samoj skripti (ne cita ih iz okruzenja); test.sh ih menja u kopiji skripte da bi pokrenuo celu skriptu kao "root".
_pf_id=/usr/bin/id
_pf_ls=ls
_pf_root() { [ "$("$_pf_id" -u 2> /dev/null || /bin/id -u 2> /dev/null || echo 0)" = 0 ]; }
_pf_pin() {
  if _pf_root; then PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin; export PATH; fi
}
_pf_check() { # $1 = folder skripte, $2 = putanja skripte
  _pf_root || return 0
  _pf_d=$1; _pf_s=$2
  for _f in "$_pf_d" "$_pf_d/lib.sh" "$_pf_s"; do
    _pf_l=$("$_pf_ls" -ldLn "$_f" 2> /dev/null) || { echo "ERROR: cannot read the owner of $_f" >&2; exit 1; }
    set -- $_pf_l
    case ${3:-x} in 0) ;; *) echo "ERROR: $_f must be owned by root when the script runs as root (run the copy in /opt/admin-backup, see README)" >&2; exit 1 ;; esac
    case ${1:-x} in
      ?????w* | ????????w*) echo "ERROR: $_f must not be writable by group or others when the script runs as root" >&2; exit 1 ;;
    esac
  done
}
# preflight end
_pf_pin
HERE=$(cd "$(dirname "$0")" && pwd)
_pf_check "$HERE" "$0"
# shellcheck source=lib.sh
. "$HERE/lib.sh"

TMP=
LOCKDIR=
# shellcheck disable=SC2317  # poziva se samo kroz trap
finish() {
  rc=$?
  trap - EXIT HUP INT QUIT PIPE TERM
  wipe "$TMP"
  release_lock
  if [ "$rc" -ne 0 ]; then
    log "BACKUP FAILED (exit $rc)" >&2
    _pn=
    ping_url /fail || { log "warning: ping failed" >&2; _pn=", ping failed"; }
    notify "Admin Central backup FAILED on $(hostname), exit $rc$_pn"
  fi
  exit "$rc"
}
trap finish EXIT
trap_signals
fail() { log "ERROR: $*" >&2; exit 1; }

load_env "${BACKUP_ENV:-/volume1/docker/admin-prod/backup.env}"
check_ping_url || fail "PING_URL must be an http(s) URL without spaces, quotes, ? or # (the value is not shown)"
: "${PG_CONTAINER:?set PG_CONTAINER in backup.env}" "${PG_DB:?set PG_DB in backup.env}" "${PG_USER:?set PG_USER in backup.env}"
: "${AGE_RECIPIENTS_FILE:?set AGE_RECIPIENTS_FILE in backup.env}" "${RCLONE_REMOTE:?set RCLONE_REMOTE in backup.env}"
: "${KEYS_AGE_RECIPIENTS_FILE:?set KEYS_AGE_RECIPIENTS_FILE in backup.env}" "${KEYS_CONTAINER:?set KEYS_CONTAINER in backup.env}"
: "${BACKUP_DIR:?set BACKUP_DIR in backup.env}"
DOCKER=${DOCKER:-docker}; RCLONE=${RCLONE:-rclone}; AGE=${AGE:-age}
KEYS_PATH=${KEYS_PATH:-/var/lib/admin-panel/keys}; KEYS_REMOTE_SUBDIR=${KEYS_REMOTE_SUBDIR:-keys}
KEEP_DAILY=${KEEP_DAILY:-14}; KEEP_WEEKLY=${KEEP_WEEKLY:-8}; MIN_BACKUP_BYTES=${MIN_BACKUP_BYTES:-1000}
if [ -n "${RCLONE_CONFIG:-}" ]; then export RCLONE_CONFIG; fi
export RCLONE_ASK_PASSWORD=false
check_remote "$RCLONE_REMOTE" || fail "$REMOTE_MSG"
command -v "$AGE" > /dev/null 2>&1 || fail "age is not installed on this machine (see README)"
check_tools "$DOCKER" "$AGE" "$RCLONE"
{ positive_int "$KEEP_DAILY" 9999 && positive_int "$KEEP_WEEKLY" 9999 && positive_int "$MIN_BACKUP_BYTES"; } ||
  fail "KEEP_DAILY and KEEP_WEEKLY must be whole numbers from 1 to 9999 and MIN_BACKUP_BYTES a whole number >= 1, all without leading zeros"
case $KEYS_REMOTE_SUBDIR in '' | .* | daily | weekly | */* | *[!A-Za-z0-9_.-]*) fail "KEYS_REMOTE_SUBDIR must be one plain folder name, not daily or weekly" ;; esac

acquire_lock "$BACKUP_DIR" || fail "another backup or restore test is running (lock in $BACKUP_DIR)"
sweep_stale "$BACKUP_DIR"
TMP=$(mktemp -d "$BACKUP_DIR/.work.XXXXXX")
ping_url /start || :   # samo meri trajanje; ako ne stigne, pravi ping na kraju odlucuje

# Primaoci: samo age1... linije (bez komentara, CR i razmaka); sve ostalo, ukljucujuci ssh-... primaoce i privatne
# kljuceve, se odbija. Skripta sifruje fajlovima koje je sama normalizovala, pa je proveren upravo onaj koji se koristi.
for spec in db:"$AGE_RECIPIENTS_FILE" keys:"$KEYS_AGE_RECIPIENTS_FILE"; do
  n=${spec%%:*}; f=${spec#*:}
  [ -s "$f" ] || fail "recipients file $f is missing or empty"
  if grep -i 'AGE-SECRET-KEY' "$f" > /dev/null; then fail "a PRIVATE key is in $f, remove it"; fi
  recipients_of "$f" > "$TMP/rcpt.$n"
  [ -s "$TMP/rcpt.$n" ] || fail "no age1... public recipient in $f"
  if recipients_of "$f" | grep -v '^age1[a-z0-9]*$' > /dev/null; then fail "$f may contain only age1... recipients (and # comment lines)"; fi
done
# Dva razlicita primaoca: isti fajl ili zajednicki primalac znaci da bi jedan privatni kljuc otvorio i bazu i potpisne kljuceve.
[ "$AGE_RECIPIENTS_FILE" != "$KEYS_AGE_RECIPIENTS_FILE" ] || fail "AGE_RECIPIENTS_FILE and KEYS_AGE_RECIPIENTS_FILE are the same file; use two different recipients"
while read -r r; do
  ! grep -Fx "$r" "$TMP/rcpt.db" > /dev/null || fail "the database and the signing keys share a recipient; use two different recipients"
done < "$TMP/rcpt.keys"

TS=$(date -u +%Y%m%dT%H%M%SZ)
NAME="admin-central-$TS.dump.age"
KNAME="admin-central-keys-$TS.tar.age"
KDIR="$BACKUP_DIR/$KEYS_REMOTE_SUBDIR"
mkdir -p "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly" "$KDIR/daily" "$KDIR/weekly"
dump() { "$DOCKER" exec "$PG_CONTAINER" pg_dump -U "$PG_USER" -Fc "$PG_DB"; }
keys_tar() { "$DOCKER" cp "$KEYS_CONTAINER:$KEYS_PATH" -; }

# --- 1. baza. Prvo citljivost (pg_restore -l cita dump iz cevi), pa sifrovanje drugog pg_dump-a, opet kroz cev.
log "dump $PG_DB from $PG_CONTAINER"
# pg_restore -l cita samo TOC; "&& cat" cita ostatak, inace pg_dump dobija SIGPIPE (cev ~64 KB) i svaki backup vece baze pada.
( dump || : > "$TMP/dump_failed" ) | "$DOCKER" exec -i "$PG_CONTAINER" sh -c 'pg_restore -l && cat > /dev/null' > "$TMP/toc.txt" || fail "pg_restore cannot read the dump"
[ ! -e "$TMP/dump_failed" ] || fail "pg_dump failed"
for t in schema_migrations installation subscription license signing_key key_set; do
  grep "TABLE DATA public $t " "$TMP/toc.txt" > /dev/null || fail "dump has no TABLE DATA entry for $t"
done
( dump || : > "$TMP/dump_failed2" ) | "$AGE" -R "$TMP/rcpt.db" -o "$TMP/$NAME" || fail "age failed on the dump"
[ ! -e "$TMP/dump_failed2" ] || fail "pg_dump failed during encryption"

# --- 2. potpisni kljucevi: provera po imenu i zaglavlju, bez ispisa sadrzaja
log "archive signing keys from $KEYS_CONTAINER:$KEYS_PATH"
( keys_tar || : > "$TMP/keys_failed" ) | drain_after tar -tf - > "$TMP/keys.lst" 2> /dev/null || : > "$TMP/list_failed"
[ ! -e "$TMP/keys_failed" ] || fail "docker cp of the signing keys failed"
[ ! -e "$TMP/list_failed" ] || fail "the keys archive cannot be listed"
ids=$("$DOCKER" exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -At -c 'select key_id from signing_key')
if [ -z "$ids" ] && [ "${BACKUP_ALLOW_EMPTY_KEYS:-0}" != 1 ]; then fail "signing_key has no rows (BACKUP_ALLOW_EMPTY_KEYS=1 only before the first key)"; fi
for k in $ids; do
  case $k in *[!A-Za-z0-9_-]*) fail "unexpected characters in a key_id" ;; esac
  member=$(grep -E "$(keys_member_re "$k")" "$TMP/keys.lst" | head -n 1 || true)
  [ -n "$member" ] || fail "the keys archive has no $k.pem"
  # Samo prva linija (zaglavlje PEM-a, bez kljuca) dokazuje da fajl nije prazan i da je PRIVATE KEY, ne CERTIFICATE ni PUBLIC KEY.
  hdr=$( ( keys_tar || true ) | tar -xOf - "$member" 2> /dev/null | head -n 1 | head -c 80 || true)
  is_private_pem "$hdr" || fail "$k.pem in the archive is empty or is not a private key PEM file"
done
( keys_tar || : > "$TMP/keys_failed2" ) | "$AGE" -R "$TMP/rcpt.keys" -o "$TMP/$KNAME" || fail "age failed on the keys archive"
[ ! -e "$TMP/keys_failed2" ] || fail "docker cp of the signing keys failed during encryption"

# --- 3. provera sifrovanih kopija (zaglavlje age i velicina; prazan ili skracen izlaz ne prolazi)
for n in "$NAME" "$KNAME"; do
  [ "$(head -c 21 "$TMP/$n")" = "age-encryption.org/v1" ] || fail "$n is not an age file"
  [ "$(wc -c < "$TMP/$n")" -gt "$MIN_BACKUP_BYTES" ] || fail "$n is suspiciously small (<= $MIN_BACKUP_BYTES bytes)"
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
    "$RCLONE" copy "$1/$t" "$2/$t" --include "$3" --include "$3.sha256" < /dev/null || fail "upload of $3 to $t failed"
    "$RCLONE" check "$1/$t" "$2/$t" --one-way --include "$3" --include "$3.sha256" < /dev/null || fail "remote copy of $3 in $t differs from local"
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
    listing=$({ "$RCLONE" lsf "$2/$t" --files-only < /dev/null 2> /dev/null || true; })
    if ! printf '%s\n' "$listing" | grep -Fx "$newest" > /dev/null; then
      log "warning: newest $3 copy of $t is not visible on the remote, remote prune skipped" >&2
      continue
    fi
    printf '%s\n' "$listing" | old_backups "$keep" "$3" "$4" | while read -r old; do
      log "prune remote $t/$old"
      "$RCLONE" deletefile "$2/$t/$old" < /dev/null || log "warning: could not delete $t/$old" >&2
      "$RCLONE" deletefile "$2/$t/$old.sha256" < /dev/null || log "warning: could not delete $t/$old.sha256" >&2
    done
  done
}
prune "$BACKUP_DIR" "$RCLONE_REMOTE" admin-central 'dump\.age'
prune "$KDIR" "$RCLONE_REMOTE/$KEYS_REMOTE_SUBDIR" admin-central-keys 'tar\.age'
# Mrtvacki prekidac: ping tek posle proverenog uploada obe kopije. Neuspeo ping ne obara backup, ali se javlja.
if ! ping_url ""; then
  log "warning: ping failed" >&2
  notify "Admin Central backup OK on $(hostname), but ping failed: the dead man switch was not told"
fi
# Status za Centralni admin (admin-api ga cita samo za citanje, docs/backup-restore.md): UTC vreme poslednjeg proverenog backupa,
# bez ikakve tajne. Pise se tek ovde, posle uploada, provere i brisanja; greska pri pisanju ne obara backup. Bez BACKUP_STATUS_DIR se preskace.
write_status() {
  [ -n "${BACKUP_STATUS_DIR:-}" ] || return 0
  mkdir -p "$BACKUP_STATUS_DIR" && chmod 755 "$BACKUP_STATUS_DIR" || return 1   # kontejner admin-api radi kao uid 1000, umask 077 ovde bi ga ukljucio
  printf '{"lastSuccessAt":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$BACKUP_STATUS_DIR/.last-success.tmp" &&
    chmod 644 "$BACKUP_STATUS_DIR/.last-success.tmp" &&
    mv -f "$BACKUP_STATUS_DIR/.last-success.tmp" "$BACKUP_STATUS_DIR/last-success.json"
}
write_status || log "warning: could not write the backup status file" >&2
log "BACKUP OK $TS"
