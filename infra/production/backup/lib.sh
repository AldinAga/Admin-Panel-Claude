# Zajednicke funkcije za backup.sh i restore-test.sh. Izvrsava se samo kroz ".", nije samostalna skripta.
# POSIX sh, bez bash-izama (Synology DSM ima busybox/ash).

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }

# Mod fajla iz "ls -ld" (npr. -rw-r--r--). mode_gw: upisiv grupi ili svetu. mode_private: grupa i svet bez ikakvog prava.
mode_gw() { case $1 in ?????w* | ????????w*) return 0 ;; esac; return 1; }
mode_private() { [ "$(printf '%s' "$1" | cut -c5-10)" = ------ ]; }

# Da li skripta radi kao root (sudo, Task Scheduler). Apsolutna putanja, da PATH koji bira pozivalac ne podmetne "id".
# Bez id-a se pretpostavlja root: strozije pravilo (ignorise DOCKER/AGE/RCLONE iz okruzenja) je sigurnija greska.
is_root() { [ "$(/usr/bin/id -u 2> /dev/null || /bin/id -u 2> /dev/null || echo 0)" = 0 ]; }

# Kao root alati se ne biraju iz okruzenja procesa: "sudo env DOCKER=/tmp/x sh backup.sh" bi pokrenulo /tmp/x kao root.
# Iz okruzenja se brisu DOCKER, AGE, RCLONE i PATH se postavlja na fiksan; vrednosti iz backup.env ostaju, a taj fajl
# mora da pripada rootu i da nije upisiv drugima (proverava load_env).
pin_tools() {
  is_root || return 0
  unset DOCKER AGE RCLONE
  PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
  export PATH
}

# Fajl pripada korisniku koji pokrece skriptu (kao root: rootu). Posebna funkcija da se u testu moze zameniti.
# shellcheck disable=SC3067  # test -O is not POSIX but dash, busybox (Synology) and bash all have it
is_mine() { [ -O "$1" ]; }

# Kao root svaki izvrsni fajl koji skripta pokrece (docker, age, rclone) mora da pripada rootu i da nije upisiv grupi ni svetu.
# Poziva ga skripta posle podrazumevanih vrednosti, sa fail() kao zastitom.
check_tools() {
  is_root || return 0
  for _c in "$@"; do
    _p=$(command -v "$_c" 2> /dev/null) || continue
    is_mine "$_p" || fail "$_c ($_p) must be owned by root when the script runs as root"
    if mode_gw "$(ls -ldL "$_p" | cut -c1-10)"; then fail "$_c ($_p) must not be writable by group or others when the script runs as root"; fi
  done
}

# Tacan clan arhive za kljuc $1: "docker cp <kontejner>:KEYS_PATH -" pravi tar sa clanovima "<poslednji deo KEYS_PATH>/<fajl>", pa je to
# keys/<key_id>.pem (opciono sa ./). Podfolder poput keys/old-<UTC>/<key_id>.pem se NE racuna (stari fajlovi nisu aktivni kljuc).
keys_member_re() {
  _kb=${KEYS_PATH:-/var/lib/admin-panel/keys}; _kb=${_kb%/}; _kb=${_kb##*/}
  printf '^(\./)?%s/%s\.pem$' "$_kb" "$1"
}

# Upozorenje (ne greska) kad je kopija $1 starija od RESTORE_WARN_AGE_HOURS (podrazumevano 48). Starost se cita iz UTC vremena u
# imenu (admin-central-<YYYYMMDDTHHMMSSZ>...). Ako se vreme ne moze izracunati (date bez -d), to je takodje samo upozorenje.
warn_if_old() {
  _h=${RESTORE_WARN_AGE_HOURS:-48}
  positive_int "$_h" || fail "RESTORE_WARN_AGE_HOURS must be a whole number of hours >= 1"
  _ts=$(printf '%s' "$1" | sed -n 's/.*-\([0-9]\{4\}\)\([0-9]\{2\}\)\([0-9]\{2\}\)T\([0-9]\{2\}\)\([0-9]\{2\}\)\([0-9]\{2\}\)Z\..*/\1-\2-\3 \4:\5:\6/p')
  _then=$(date -u -d "$_ts" +%s 2> /dev/null) || _then=
  if [ -z "$_ts" ] || [ -z "$_then" ]; then log "WARN: cannot read the age of $1 (date -d), check by hand that it is recent" >&2; return 0; fi
  _now=$(date -u +%s)
  if [ "$((_now - _then))" -gt "$((_h * 3600))" ]; then
    log "WARN: newest copy $1 is $(((_now - _then) / 3600)) hours old (limit $_h): the nightly backup may have stopped" >&2
  fi
}

# Kao root fajl $1 mora da pripada rootu (uid 0) i da nije upisiv grupi ni svetu; uz $2=private ni citljiv grupi i svetu (nosi token).
# Fajl koji ne postoji se preskace (rclone sam javlja da nema konfiguracije). Vraca 0 kad je u redu, 1 sa porukom kad nije.
check_root_file() {
  is_root || return 0
  [ -e "$1" ] || return 0
  _crl=$(ls -ldLn "$1") || { log "cannot read the owner of $1" >&2; return 1; }
  set -- "$1" "${2:-}" $_crl
  case ${5:-x} in 0) ;; *) log "$1 must be owned by root when the script runs as root" >&2; return 1 ;; esac
  if mode_gw "$3"; then log "$1 must not be writable by group or others when the script runs as root (chmod 600)" >&2; return 1; fi
  if [ "$2" = private ] && ! mode_private "$3"; then log "$1 holds a token and must not be readable by group or others (chmod 600)" >&2; return 1; fi
  return 0
}
# Ucitaj env fajl ($1). Fajl je shell sintakse, chmod 600, nije u repou.
load_env() {
  pin_tools
  [ -r "$1" ] || { log "config $1 is not readable" >&2; exit 1; }
  # Fajl se izvrsava kao shell i drzi token: mora da pripada korisniku koji pokrece skriptu i da nije upisiv grupi ni svetu.
  # shellcheck disable=SC3067  # same as is_mine
  [ -O "$1" ] || { log "config $1 must be owned by the user who runs the script" >&2; exit 1; }
  _m=$(ls -ld "$1" | cut -c1-10)
  if mode_gw "$_m"; then log "config $1 must not be writable by group or others (chmod 600)" >&2; exit 1; fi
  # ALLOW_LOCAL_REMOTE vazi samo iz okruzenja procesa (test.sh), nikad iz backup.env.
  _al=${ALLOW_LOCAL_REMOTE:-}
  # shellcheck disable=SC1090
  . "$1"
  ALLOW_LOCAL_REMOTE=$_al
  # Token za Telegram je tajna: ostali korisnici NAS-a ne smeju ni da procitaju fajl (chmod 600).
  if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && ! mode_private "$_m"; then
    log "config $1 holds TELEGRAM_BOT_TOKEN and must not be readable by group or others (chmod 600)" >&2
    TELEGRAM_BOT_TOKEN=; PING_URL=   # a refused file is not trusted: the EXIT trap must not send its secrets anywhere
    exit 1
  fi
  # PING_URL nosi tajni token mrtvackog prekidaca: isto pravilo (chmod 600).
  if [ -n "${PING_URL:-}" ] && ! mode_private "$_m"; then
    log "config $1 holds PING_URL and must not be readable by group or others (chmod 600)" >&2
    TELEGRAM_BOT_TOKEN=; PING_URL=
    exit 1
  fi
  # Kao root i rclone konfiguracija (token za Drive; sftp/ssh= u njoj bi pokrenuo komandu kao root) mora da pripada rootu i da je 600.
  # RCLONE_CONFIG iz backup.env, inace podrazumevana putanja rclone-a za HOME procesa.
  if is_root; then
    check_root_file "${RCLONE_CONFIG:-${HOME:-/root}/.config/rclone/rclone.conf}" private || exit 1
  fi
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

# Mrtvacki prekidac (healthchecks.io: GET na PING_URL, /start i /fail). URL je tajna: ne ide u log, poruku ni argumente
# (kroz stdin, curl -K -), a stdout i stderr curl-a se odbacuju jer greske curl-a navode URL.
# check_ping_url: prazan PING_URL je upozorenje (kod 0), nevazeci (nije http(s), razmak, navodnik, ? ili #) vraca 1 i brise vrednost.
check_ping_url() {
  if [ -z "${PING_URL:-}" ]; then
    log "WARNING: PING_URL is not set: dead man switch disabled, a job that never starts is not detected (see README)" >&2
    return 0
  fi
  printf '%s' "$PING_URL" | grep -Eq '^https?://[A-Za-z0-9._~:/%@+-]+$' || { PING_URL=; return 1; }
}
# ping_url SUFIKS ("", /start ili /fail). Bez PING_URL-a ne radi nista (kod 0). Kod != 0: ping nije stigao.
ping_url() {
  [ -n "${PING_URL:-}" ] || return 0
  printf 'url = "%s%s"\n' "${PING_URL%/}" "$1" | curl -fsS -m 10 --retry 2 -K - -o /dev/null > /dev/null 2>&1
}

# Obrisi sve pod $1. Plaintext privatnih kljuceva i dump-a nikad ne stoji na disku (ide kroz cevi), pa u radnom folderu
# ima samo sifrovanih kopija, praznih oznaka i popisa imena (toc.txt: imena tabela, keys.lst: imena fajlova, bez sadrzaja).
# shred se ne smatra garancijom (btrfs, SSD, snimci).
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
# Najvise 9 cifara i najvise $2 (podrazumevano 999999999): $(($1 + 1)) u old_backups ne sme da preliva u negativan broj.
positive_int() { printf '%s' "$1" | grep -Eq '^[1-9][0-9]{0,8}$' && [ "$1" -le "${2:-999999999}" ]; }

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
  if ! kill -0 "$_p" 2> /dev/null && [ ! -d "/proc/$_p" ]; then return 1; fi
  _n=$(proc_token "$_p")
  if [ "$_t" != ":" ] && [ "$_n" != ":" ] && [ "$_t" != "$_n" ]; then return 1; fi
  return 0
}
# Folder $1 stariji od ~60 s. Greska find-a se NE krije: bez -mmin (busybox bez te opcije) prazan pid fajl bi ostao zakljucan
# zauvek, pa se to glasno javlja; lock se tada ne preuzima (bezbedan smer).
older_than_min() {
  _o=$(find "$1" -maxdepth 0 -mmin +1) || {
    log "warning: find -mmin failed here: a lock with an empty pid file is not taken over, remove it by hand" >&2
    return 1
  }
  [ -n "$_o" ]
}
acquire_lock() {
  mkdir -p "$1"
  if ! mkdir "$1/.lock.d" 2> /dev/null; then
    _old=$(cat "$1/.lock.d/pid" 2> /dev/null || true)
    if [ -z "$_old" ]; then
      # Prazan pid: vlasnik ga tek upisuje, ili je ubijen izmedju mkdir i upisa. Starije od ~60 s je zastarelo.
      older_than_min "$1/.lock.d" || return 1
    elif lock_alive "$_old"; then
      return 1
    fi
    # Zastareo lock: sme da ga skine samo drzalac mutexa .lock.break (mkdir je atomican). Posle uzimanja mutexa se
    # pid cita ponovo: ako je u medjuvremenu neko drugi uzeo lock, pid vise nije onaj koji smo procenili kao mrtav.
    if ! mkdir "$1/.lock.break" 2> /dev/null; then
      if older_than_min "$1/.lock.break"; then rm -rf "$1/.lock.break"; fi
      return 1
    fi
    if [ "$(cat "$1/.lock.d/pid" 2> /dev/null || true)" != "$_old" ]; then rmdir "$1/.lock.break"; return 1; fi
    rm -rf "$1/.lock.d"
    mkdir "$1/.lock.d" 2> /dev/null || { rmdir "$1/.lock.break"; return 1; }
    LOCKDIR="$1/.lock.d"
    printf '%s %s\n' "$$" "$(proc_token $$)" > "$LOCKDIR/pid"
    rmdir "$1/.lock.break"
    return 0
  fi
  LOCKDIR="$1/.lock.d"
  printf '%s %s\n' "$$" "$(proc_token $$)" > "$LOCKDIR/pid"
}
# Skida samo lock koji je njegov (pid u fajlu je nas). Ako je lock u medjuvremenu preuzeo drugi proces, ne dira ga.
release_lock() {
  [ -n "${LOCKDIR:-}" ] || return 0
  _cur=$(cut -d' ' -f1 "$LOCKDIR/pid" 2> /dev/null || true)
  if [ "$_cur" = "$$" ]; then rm -rf "$LOCKDIR"; fi
}

# Procitaj ostatak stdin-a posle komande koja ne mora da cita sve (tar -t staje na kraju arhive): pisac nikad ne dobije SIGPIPE.
drain_after() { "$@"; _rc=$?; cat > /dev/null; return "$_rc"; }

# rclone remote mora imati ':' (gdrive:folder). Bez njega rclone to tumaci kao LOKALNI folder: copy i check prolaze,
# a na Drive-u nema nicega. ALLOW_LOCAL_REMOTE=1 postoji samo za test.sh.
# Ime remote-a (pre prvog ':') mora biti pravo ime ("gdrive"), pa '/putanja:x' i ':local:' ne prolaze.
check_remote() {
  _rn=${1%%:*}
  if [ "$_rn" != "$1" ] && printf '%s' "$_rn" | grep -Eq '^[A-Za-z0-9_][A-Za-z0-9_. -]*$'; then return 0; fi
  [ "${ALLOW_LOCAL_REMOTE:-}" = 1 ]
}
# shellcheck disable=SC2034  # read by backup.sh and restore-test.sh, which source this file
REMOTE_MSG="RCLONE_REMOTE must look like <remote>:<folder> (for example gdrive:admin-prod-backup); without the colon rclone treats it as a local folder and nothing reaches Drive"

# PEM privatnog kljuca: prva linija "-----BEGIN [RSA |EC |ENCRYPTED ]PRIVATE KEY-----" (ne CERTIFICATE ni PUBLIC KEY).
is_private_pem() { case $1 in "-----BEGIN "*"PRIVATE KEY-----") return 0 ;; esac; return 1; }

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
      NAME=$({ "$RCLONE" lsf "$2" --files-only < /dev/null || true; } | grep "$_pat" | sort | tail -n 1)
      [ -n "$NAME" ] || fail "no backup found in $2"
      # < /dev/null: rclone (sifrovana konfiguracija) ne sme da pojede stdin, kroz koji stize privatni kljuc.
      "$RCLONE" copy "$2" "$6" --include "$NAME" --include "$NAME.sha256" < /dev/null || fail "download failed"
      ;;
    local)
      # shellcheck disable=SC2010  # names are ours (admin-central-<UTC>.ext), matched by an anchored pattern
      NAME=$(ls -1 "$3" 2> /dev/null | grep "$_pat" | sort | tail -n 1)
      [ -n "$NAME" ] || fail "no backup found in $3"
      cp "$3/$NAME" "$3/$NAME.sha256" "$6/"
      ;;
    *) fail "source must be remote or local" ;;
  esac
}
