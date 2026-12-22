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

# Prepisi pa obrisi sve pod $1 (obican rm -rf gde nema shred).
wipe() {
  [ -n "${1:-}" ] && [ -d "$1" ] || return 0
  if command -v shred > /dev/null 2>&1; then find "$1" -type f -exec shred -u {} + 2> /dev/null || true; fi
  rm -rf "$1"
}

# Prvi argument je broj sacuvanih kopija; na stdin imena fajlova; ispisuje imena .dump.enc fajlova
# koja nisu medju najnovijih N (ime nosi UTC vreme, pa je sortiranje po imenu sortiranje po vremenu).
old_dumps() {
  grep '^admin-central-[0-9]\{8\}T[0-9]\{6\}Z\.dump\.enc$' | sort -r | tail -n +"$(($1 + 1))"
}
