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
# Samo lock folder (mkdir je atomican), isti kod za sve skripte; flock se ne koristi jer ga drugi rezim ne bi video.
# U folderu je fajl pid: "<pid> <boot-id>:<vreme starta procesa>". Proces je ziv ako postoji (kill -0 ILI /proc/<pid>,
# pa proces drugog korisnika, EPERM, nije "mrtav") i ako se token poklapa (posle restarta NAS-a novi proces moze
# imati isti PID). Bez /proc se token ne proverava i ostaje samo kill -0 (shortcut: nema EPERM razlike bez /proc, DSM ima /proc).
proc_token() {
  _b=$(cat /proc/sys/kernel/random/boot_id 2> /dev/null || true)
  _s=$(sed 's/.*) //' "/proc/$1/stat" 2> /dev/null | awk '{ print $20 }' || true)
  printf '%s:%s' "$_b" "$_s"
}
lock_alive() { # $1 = sadrzaj pid fajla
  _p=${1%% *}; _t=${1#* }
  [ -n "$_p" ] || return 0   # prazan pid fajl: vlasnik ga tek pise, tretira se kao ziv
  if ! kill -0 "$_p" 2> /dev/null && [ ! -d "/proc/$_p" ]; then return 1; fi
  _n=$(proc_token "$_p")
  if [ "$_t" != ":" ] && [ "$_n" != ":" ] && [ "$_t" != "$_n" ]; then return 1; fi
  return 0
}
acquire_lock() {
  mkdir -p "$1"
  if ! mkdir "$1/.lock.d" 2> /dev/null; then
    _old=$(cat "$1/.lock.d/pid" 2> /dev/null || true)
    if lock_alive "$_old"; then return 1; fi
    # Zastareo lock: preimenovanje je atomicno, pa samo jedan od istovremenih pokusaja uspeva; ostali odustaju.
    # Ako je u medjuvremenu neko vec uzeo novi lock (pid nije onaj koji smo procenili kao mrtav), vracamo ga.
    _st="$1/.lock.stale.$$"
    mv "$1/.lock.d" "$_st" 2> /dev/null || return 1
    if [ "$(cat "$_st/pid" 2> /dev/null || true)" != "$_old" ]; then mv "$_st" "$1/.lock.d" 2> /dev/null || true; return 1; fi
    rm -rf "$_st"
    mkdir "$1/.lock.d" 2> /dev/null || return 1
  fi
  LOCKDIR="$1/.lock.d"
  printf '%s %s\n' "$$" "$(proc_token $$)" > "$LOCKDIR/pid"
}
release_lock() { if [ -n "${LOCKDIR:-}" ]; then rm -rf "$LOCKDIR"; fi; }

# Procitaj ostatak stdin-a posle komande koja ne mora da cita sve (tar -t staje na kraju arhive): pisac nikad ne dobije SIGPIPE.
drain_after() { "$@"; _rc=$?; cat > /dev/null; return "$_rc"; }

# rclone remote mora imati ':' (gdrive:folder). Bez njega rclone to tumaci kao LOKALNI folder: copy i check prolaze,
# a na Drive-u nema nicega. ALLOW_LOCAL_REMOTE=1 postoji samo za test.sh.
check_remote() { case $1 in *:*) return 0 ;; esac; [ "${ALLOW_LOCAL_REMOTE:-}" = 1 ]; }
REMOTE_MSG="RCLONE_REMOTE must look like <remote>:<folder> (for example gdrive:admin-prod-backup); without the colon rclone treats it as a local folder and nothing reaches Drive"

# PEM privatnog kljuca: prva linija "-----BEGIN [RSA |EC |ENCRYPTED ]PRIVATE KEY-----" (ne CERTIFICATE ni PUBLIC KEY).
is_private_pem() { case $1 in "-----BEGIN "*"PRIVATE KEY-----") return 0 ;; esac; return 1; }

# Radni folderi koje je prekinuto pokretanje (KILL, restart NAS-a, nestanak struje) ostavilo iza sebe. Zove se
# tek pošto je lock uzet, pa nijedan nije u upotrebi.
sweep_stale() {
  for _d in "$1"/.work.* "$1"/.restore.* "$1"/.lock.stale.*; do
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
      NAME=$({ "$RCLONE" lsf "$2" --files-only < /dev/null || true; } | grep "$_pat" | sort | tail -n 1)
      [ -n "$NAME" ] || fail "no backup found in $2"
      # < /dev/null: rclone (sifrovana konfiguracija) ne sme da pojede stdin, kroz koji stize privatni kljuc.
      "$RCLONE" copy "$2" "$6" --include "$NAME" --include "$NAME.sha256" < /dev/null || fail "download failed"
      ;;
    local)
      NAME=$(ls -1 "$3" 2> /dev/null | grep "$_pat" | sort | tail -n 1)
      [ -n "$NAME" ] || fail "no backup found in $3"
      cp "$3/$NAME" "$3/$NAME.sha256" "$6/"
      ;;
    *) fail "source must be remote or local" ;;
  esac
}
