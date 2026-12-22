# Zajednicke funkcije za backup.sh i restore-test.sh. Izvrsava se samo kroz ".", nije samostalna skripta.
# POSIX sh, bez bash-izama (Synology DSM ima busybox/ash).

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }

# Ucitaj env fajl ($1). Fajl je shell sintakse, chmod 600, nije u repou.
load_env() {
  [ -r "$1" ] || { log "config $1 is not readable" >&2; exit 1; }
  # shellcheck disable=SC1090
  . "$1"
}

# Telegram alarm, samo ako postoje i token i chat id. Token ide kroz stdin (curl -K -), ne kroz argumente
# (ps bi ga pokazao), i nikad u log. Greska alarma je upozorenje, ne greska backupa.
notify() {
  if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${TELEGRAM_CHAT_ID:-}" ]; then
    printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$TELEGRAM_BOT_TOKEN" |
      curl -fsS -m 10 -K - -o /dev/null --data-urlencode "chat_id=$TELEGRAM_CHAT_ID" --data-urlencode "text=$1" 2> /dev/null ||
      log "warning: telegram alarm was not delivered" >&2
  fi
}

# Obrisi sve pod $1. Plaintext privatnih kljuceva i dump-a nikad ne stoji na disku (ide kroz cevi), pa
# u radnom folderu ima samo sifrovanih kopija i praznih oznaka; shred se ne smatra garancijom (btrfs, SSD, snimci).
wipe() {
  [ -n "${1:-}" ] && [ -d "$1" ] || return 0
  rm -rf "$1"
}

# Hvata i prekide koji ne prolaze kroz EXIT: HUP (zatvoren SSH), INT, QUIT, PIPE, TERM. Skripta mora da ima finish().
trap_signals() {
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 131' QUIT
  trap 'exit 141' PIPE
  trap 'exit 143' TERM
}

# Ceo broj >= 1 bez vodecih nula (08 i 00 su aritmeticka greska ili brisanje svega). Koristi se za sve KEEP_*.
positive_int() { printf '%s' "$1" | grep -Eq '^[1-9][0-9]*$'; }

# Normalizovan spisak primalaca iz recipient fajla $1: bez CR, razmaka, tabova, praznih i komentarskih linija.
# Tako "age1x", "age1x\r" i "age1x " daju isti red i poredjenje primalaca ne moze da se zaobidje razmakom.
recipients_of() { tr -d '\r\t ' < "$1" | grep -v '^#' | grep -v '^$' || true; }

# Zakljucavanje, da dva pokretanja (backup, restore test, rucni prekid pa novi start) ne rade istovremeno.
# flock ako postoji, inace lock folder sa PID-om (zastareo lock mrtvog procesa se preuzima).
# BACKUP_LOCK_MODE=mkdir forsira lock folder (za sisteme bez flock-a i za test).
acquire_lock() {
  mkdir -p "$1"
  if [ "${BACKUP_LOCK_MODE:-auto}" != mkdir ] && command -v flock > /dev/null 2>&1; then
    exec 9> "$1/.lock"
    flock -n 9
    return
  fi
  if ! mkdir "$1/.lock.d" 2> /dev/null; then
    _old=$(cat "$1/.lock.d/pid" 2> /dev/null || true)
    if [ -n "$_old" ] && kill -0 "$_old" 2> /dev/null; then return 1; fi
    rm -rf "$1/.lock.d"
    mkdir "$1/.lock.d" 2> /dev/null || return 1
  fi
  LOCKDIR="$1/.lock.d"
  echo $$ > "$LOCKDIR/pid"
}
release_lock() { if [ -n "${LOCKDIR:-}" ]; then rm -rf "$LOCKDIR"; fi; }

# Radni folderi koje je prekinuto pokretanje (KILL, restart NAS-a, nestanak struje) ostavilo iza sebe. Zove se
# tek pošto je lock uzet, pa nijedan nije u upotrebi.
sweep_stale() {
  for _d in "$1"/.work.* "$1"/.restore.*; do
    [ -d "$_d" ] || continue
    log "removing leftover work folder $_d"
    wipe "$_d"
  done
}

# old_backups KEEP PREFIX EXT: na stdin imena fajlova; ispisuje imena oblika PREFIX-<UTC>.EXT koja nisu
# medju najnovijih KEEP (ime nosi UTC vreme, pa je sortiranje po imenu sortiranje po vremenu). EXT je regex,
# npr. 'dump\.age'. KEEP je uvek >= 1 (proverava positive_int), pa najnovija kopija nikad nije na spisku za brisanje.
old_backups() {
  grep "^$2-[0-9]\{8\}T[0-9]\{6\}Z\.$3"'$' | sort -r | tail -n +"$(($1 + 1))"
}

# fetch_latest SOURCE REMOTE_DIR LOCAL_DIR PREFIX EXT TMP: nadje najnoviju kopiju (remote ili local), upise
# njeno ime u NAME i kopira nju i njen .sha256 u TMP. Zove fail() skripte koja ga koristi.
fetch_latest() {
  _pat="^$4-[0-9]\{8\}T[0-9]\{6\}Z\.$5"'$'
  case $1 in
    remote)
      NAME=$({ "$RCLONE" lsf "$2" --files-only || true; } | grep "$_pat" | sort | tail -n 1)
      [ -n "$NAME" ] || fail "no backup found in $2"
      "$RCLONE" copy "$2" "$6" --include "$NAME" --include "$NAME.sha256" || fail "download failed"
      ;;
    local)
      NAME=$(ls -1 "$3" 2> /dev/null | grep "$_pat" | sort | tail -n 1)
      [ -n "$NAME" ] || fail "no backup found in $3"
      cp "$3/$NAME" "$3/$NAME.sha256" "$6/"
      ;;
    *) fail "source must be remote or local" ;;
  esac
}
