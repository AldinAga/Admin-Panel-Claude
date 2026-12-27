#!/bin/sh
# Probni restore baze: uzme poslednju age kopiju (sa Drive-a ili lokalno), proveri sha256, dekriptuje je U CEV
# i vrati u PRIVREMENU bazu, uporedi sa zivom bazom i sve obrise. Nikad ne dira produkcionu bazu iz backup.env:
# ciljna baza mora da ima _restoretest u imenu i ne sme biti PG_DB. Zivoj bazi se samo citaju brojevi redova.
# Privatni kljuc (identity) daje vlasnik samo za ovu proveru, ISKLJUCIVO kroz stdin, da nikad ne postane fajl na NAS-u:
#   ssh <nas> 'AGE_IDENTITY=- BACKUP_ENV=... sh .../restore-test.sh' < baza-identity.txt   (stdin dolazi sa vlasnikovog racunara)
# Putanja do fajla (AGE_IDENTITY=<putanja>) se odbija. Skripta kljuc samo prosledi age-u (-i -), ne
# kopira ga, ne cita i ne ispisuje; dekriptovani dump ne stoji na disku.
# Prekinut raniji test ostavlja bazu <PG_DB>_restoretest: na pocetku se uklanja. Dva pokretanja ne mogu istovremeno (lock).
#   sh /opt/admin-backup/restore-test.sh [remote|local]   (kopija u folderu koji pripada rootu, vidi README)
# "remote" (podrazumevano) preuzima kopiju sa Drive-a, pa proverava i sam upload. Izlaz 0 samo kad sve prodje.
# shellcheck disable=SC2209,SC2034  # _pf_ls=ls is a command name, not output; LOCKDIR is read by lib.sh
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

TMP=; CREATED=0; LOCKDIR=
# shellcheck disable=SC2317  # poziva se samo kroz trap
finish() {
  rc=$?
  trap - EXIT HUP INT QUIT PIPE TERM
  if [ "$CREATED" = 1 ]; then
    "$DOCKER" exec "$PG_CONTAINER" dropdb -U "$PG_USER" --if-exists "$RESTORE_DB" > /dev/null 2>&1 || log "warning: could not drop $RESTORE_DB, drop it by hand" >&2
  fi
  wipe "$TMP"
  release_lock
  if [ "$rc" -ne 0 ]; then
    log "RESTORE TEST FAILED (exit $rc)" >&2
    notify "Admin Central restore test FAILED on $(hostname), exit $rc"
  fi
  exit "$rc"
}
trap finish EXIT
trap_signals
fail() { log "ERROR: $*" >&2; exit 1; }

load_env "${BACKUP_ENV:-/volume1/docker/admin-prod/backup.env}"
: "${PG_CONTAINER:?set PG_CONTAINER in backup.env}" "${PG_DB:?set PG_DB in backup.env}" "${PG_USER:?set PG_USER in backup.env}"
DOCKER=${DOCKER:-docker}; RCLONE=${RCLONE:-rclone}; AGE=${AGE:-age}
check_tools "$DOCKER" "$AGE" "$RCLONE"
RESTORE_DB=${RESTORE_DB:-${PG_DB}_restoretest}

# Prvo zastita, pre bilo kakvog poziva docker-a.
case $RESTORE_DB in '' | *[!a-z0-9_]*) fail "refusing database name '$RESTORE_DB': only a-z, 0-9 and _ are allowed" ;; esac
[ "$RESTORE_DB" != "$PG_DB" ] || fail "refusing to restore into the production database $PG_DB"
case $RESTORE_DB in *_restoretest*) ;; *) fail "refusing database '$RESTORE_DB': the name must contain _restoretest" ;; esac

: "${AGE_IDENTITY:?set AGE_IDENTITY=- and pipe the private key into stdin from the owner computer}" "${BACKUP_DIR:?set BACKUP_DIR in backup.env}"
[ "$AGE_IDENTITY" = - ] || fail "AGE_IDENTITY must be - (private key through stdin over ssh); a key file on the NAS is not allowed"
SOURCE=${1:-remote}
if [ -n "${RCLONE_CONFIG:-}" ]; then export RCLONE_CONFIG; fi
export RCLONE_ASK_PASSWORD=false
if [ "$SOURCE" = remote ]; then
  : "${RCLONE_REMOTE:?set RCLONE_REMOTE in backup.env}"
  check_remote "$RCLONE_REMOTE" || fail "$REMOTE_MSG"
fi
acquire_lock "$BACKUP_DIR" || fail "a backup or another restore test is running (lock in $BACKUP_DIR)"
sweep_stale "$BACKUP_DIR"
TMP=$(mktemp -d "$BACKUP_DIR/.restore.XXXXXX")

fetch_latest "$SOURCE" "${RCLONE_REMOTE:-}/daily" "$BACKUP_DIR/daily" admin-central 'dump\.age' "$TMP"
log "using $NAME ($SOURCE)"
warn_if_old "$NAME"

( cd "$TMP" && sha256sum -c "$NAME.sha256" ) || fail "sha256 does not match"

# Baza od prekinutog ranijeg testa (ime je vec provereno gore: nije PG_DB i ima _restoretest).
"$DOCKER" exec "$PG_CONTAINER" dropdb -U "$PG_USER" --if-exists "$RESTORE_DB" > /dev/null 2>&1 || true
log "restore into temporary database $RESTORE_DB"
"$DOCKER" exec "$PG_CONTAINER" createdb -U "$PG_USER" "$RESTORE_DB" || fail "cannot create $RESTORE_DB"
CREATED=1
( "$AGE" -d -i "$AGE_IDENTITY" "$TMP/$NAME" || : > "$TMP/decfail" ) |
  "$DOCKER" exec -i "$PG_CONTAINER" pg_restore -U "$PG_USER" -d "$RESTORE_DB" --no-owner --exit-on-error || : > "$TMP/restorefail"
# Pogresan identity: age ne da nista, pa pg_restore dobije prazan ulaz i padne. Pravi uzrok je prvi.
[ ! -e "$TMP/decfail" ] || fail "decryption failed (wrong identity or damaged file)"
[ ! -e "$TMP/restorefail" ] || fail "pg_restore failed"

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
