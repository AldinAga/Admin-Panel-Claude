#!/bin/sh
# Probni restore potpisnih kljuceva: uzme poslednju age arhivu (sa Drive-a ili lokalno), proveri sha256,
# dekriptuje je U CEV privatnim kljucem za kljuceve (AGE_IDENTITY, daje ga vlasnik privremeno), izlista sadrzaj
# (tar -t) i proveri da u njoj postoji <key_id>.pem za svaki ocekivani aktivni key_id. Nista se ne raspakuje na
# disk, privatni kljuc se samo prosledi age-u (-i), a ispisuju se samo imena fajlova, nikad sadrzaj kljuceva.
# Identity ISKLJUCIVO kroz stdin (AGE_IDENTITY=-), da nikad ne postane fajl na NAS-u; putanja se odbija:
#   ssh <nas> 'AGE_IDENTITY=- EXPECTED_KEY_ID=sig-... BACKUP_ENV=... sh .../restore-test-keys.sh' < kljucevi-identity.txt
# Ocekivani key_id: aktivni kljuc iz javnog GET /v1/keys (onaj sa "active_until": null u payload.keys).
#   EXPECTED_KEY_ID_FILE=<fajl sa jednim key_id po redu> je alternativa. Argument: [remote|local].
# Izlaz 0 samo kad su svi ocekivani key_id u arhivi. Dva pokretanja ne mogu istovremeno (lock).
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

TMP=; LOCKDIR=
# shellcheck disable=SC2317  # poziva se samo kroz trap
finish() {
  rc=$?
  trap - EXIT HUP INT QUIT PIPE TERM
  wipe "$TMP"
  release_lock
  if [ "$rc" -ne 0 ]; then
    log "KEYS RESTORE TEST FAILED (exit $rc)" >&2
    notify "Admin Central keys restore test FAILED on $(hostname), exit $rc"
  fi
  exit "$rc"
}
trap finish EXIT
trap_signals
fail() { log "ERROR: $*" >&2; exit 1; }

load_env "${BACKUP_ENV:-/volume1/docker/admin-prod/backup.env}"
: "${AGE_IDENTITY:?set AGE_IDENTITY=- and pipe the private key into stdin from the owner computer}" "${BACKUP_DIR:?set BACKUP_DIR in backup.env}"
[ "$AGE_IDENTITY" = - ] || fail "AGE_IDENTITY must be - (private key through stdin over ssh); a key file on the NAS is not allowed"
DOCKER=${DOCKER:-docker}; RCLONE=${RCLONE:-rclone}; AGE=${AGE:-age}
check_tools "$DOCKER" "$AGE" "$RCLONE"
KEYS_REMOTE_SUBDIR=${KEYS_REMOTE_SUBDIR:-keys}
SOURCE=${1:-remote}
if [ -n "${RCLONE_CONFIG:-}" ]; then export RCLONE_CONFIG; fi

EXPECTED=${EXPECTED_KEY_ID:-}
if [ -n "${EXPECTED_KEY_ID_FILE:-}" ]; then EXPECTED="$EXPECTED $(cat "$EXPECTED_KEY_ID_FILE")"; fi
[ -n "$(printf '%s' "$EXPECTED" | tr -d ' \n')" ] || fail "set EXPECTED_KEY_ID or EXPECTED_KEY_ID_FILE (the active key_id from GET /v1/keys)"

export RCLONE_ASK_PASSWORD=false
if [ "$SOURCE" = remote ]; then
  : "${RCLONE_REMOTE:?set RCLONE_REMOTE in backup.env}"
  check_remote "$RCLONE_REMOTE" || fail "$REMOTE_MSG"
fi
acquire_lock "$BACKUP_DIR" || fail "a backup or another restore test is running (lock in $BACKUP_DIR)"
sweep_stale "$BACKUP_DIR"
TMP=$(mktemp -d "$BACKUP_DIR/.restore.XXXXXX")
fetch_latest "$SOURCE" "${RCLONE_REMOTE:-}/$KEYS_REMOTE_SUBDIR/daily" "$BACKUP_DIR/$KEYS_REMOTE_SUBDIR/daily" admin-central-keys 'tar\.age' "$TMP"
log "using $NAME ($SOURCE)"
warn_if_old "$NAME"

( cd "$TMP" && sha256sum -c "$NAME.sha256" ) || fail "sha256 does not match"
( "$AGE" -d -i "$AGE_IDENTITY" "$TMP/$NAME" || : > "$TMP/decfail" ) | drain_after tar -tf - > "$TMP/keys.lst" 2> /dev/null || : > "$TMP/listfail"
[ ! -e "$TMP/decfail" ] || fail "decryption failed (wrong identity or damaged file)"
[ ! -e "$TMP/listfail" ] || fail "the archive cannot be listed"
log "archive holds $(grep -c '\.pem$' "$TMP/keys.lst" || true) .pem files"

for k in $EXPECTED; do
  case $k in *[!A-Za-z0-9_-]*) fail "unexpected characters in an expected key_id" ;; esac
  grep -E "$(keys_member_re "$k")" "$TMP/keys.lst" > /dev/null || fail "key $k.pem is not in the archive"
  log "found $k.pem"
done
log "KEYS RESTORE TEST OK ($NAME)"
