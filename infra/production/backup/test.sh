#!/bin/sh
# Test skripti bez Docker-a i bez mreze: sintaksa (shellcheck ako postoji, inace sh -n), grep provere kljuca,
# odbijanje produkcione baze i tok backup.sh sa lazim docker, rclone i curl (pravi openssl). NE dokazuje da
# pravi pg_dump, rclone i Postgres rade kao lazni; to dokazuje prvi pravi restore-test na serveru.
#   sh infra/production/backup/test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
# Git for Windows: openssl.exe ne razume /tmp putanje, pa mu treba Windows oblik (na NAS-u cygpath ne postoji).
TP=$T
if command -v cygpath > /dev/null 2>&1; then T=$(cygpath -m "$T"); fi
ok=0; bad=0
t() { if [ "$2" = "$3" ]; then ok=$((ok + 1)); echo "ok   $1"; else bad=$((bad + 1)); echo "FAIL $1 (got '$2', want '$3')"; fi; }
nz() { if [ "$1" -ne 0 ]; then echo yes; else echo no; fi; }

# 1. Sintaksa
for f in lib.sh backup.sh restore-test.sh test.sh; do
  if command -v shellcheck > /dev/null 2>&1; then shellcheck -s sh "$HERE/$f" > "$T/o" 2>&1; rc=$?; else sh -n "$HERE/$f" > "$T/o" 2>&1; rc=$?; fi
  t "syntax $f" "$rc" 0
done

# 2. Fajl kljuca: ni jedna komanda ne sme da ga kopira, salje ili stavlja u rclone/curl/scp.
t "no rclone line mentions the key file" "$(grep -h rclone "$HERE/backup.sh" "$HERE/restore-test.sh" "$HERE/lib.sh" | grep -ci 'KEY_FILE')" 0
t "no cp/mv/curl/scp line mentions the key file" "$(grep -hE '(^|[^a-z_])(cp|mv|curl|scp|rsync) ' "$HERE/backup.sh" "$HERE/restore-test.sh" "$HERE/lib.sh" | grep -ci 'KEY_FILE')" 0
t "key is only passed as -pass file:" "$(grep -h 'KEY_FILE' "$HERE/backup.sh" "$HERE/restore-test.sh" | grep -v -e '-pass "file:\$BACKUP_KEY_FILE"' -e '^: "' -e '^\[ -s' -e 'wc -c' -e 'KEY_FILE in backup.env' | wc -l | tr -d ' ')" 0

# 3. Lazni alati
mkdir -p "$T/bin" "$T/remote" "$T/local"
cat > "$T/bin/docker" <<'EOF'
#!/bin/sh
echo "$*" >> "$FAKE/docker.log"
case "$*" in
  *pg_dump*) [ -z "${FAKE_DUMP_FAIL:-}" ] || exit 1; head -c 5000 /dev/zero | tr '\0' x ;;
  *"pg_restore -l"*) cat > /dev/null; for t in schema_migrations installation subscription license; do echo "1; 0 0 TABLE DATA public $t postgres"; done ;;
esac
EOF
cat > "$T/bin/rclone" <<'EOF'
#!/bin/sh
cmd=$1; shift; echo "$cmd $*" >> "$FAKE/rclone.log"
case $cmd in
  copy) src=$1; dst=$2; shift 2; mkdir -p "$dst"; while [ $# -gt 0 ]; do cp "$src/$2" "$dst/"; shift 2; done ;;
  lsf) ls "$1" 2> /dev/null ;;
  deletefile) rm -f "$1" ;;
esac
exit 0
EOF
cat > "$T/bin/curl" <<'EOF'
#!/bin/sh
echo "$*" >> "$FAKE/curl.args"; cat >> "$FAKE/curl.stdin"
EOF
chmod +x "$T/bin/"*
head -c 64 /dev/zero | tr '\0' k > "$T/keyfile"
cat > "$T/backup.env" <<EOF
PG_CONTAINER=fakepg
PG_USER=u
PG_DB=proddb
BACKUP_KEY_FILE=$T/keyfile
BACKUP_DIR=$T/local
RCLONE_REMOTE=$T/remote
KEEP_DAILY=14
EOF
export FAKE="$T" BACKUP_ENV="$T/backup.env" PATH="$TP/bin:$PATH"
: > "$T/docker.log"; : > "$T/rclone.log"; : > "$T/curl.args"; : > "$T/curl.stdin"

# 4. restore-test odbija produkcionu bazu i imena van pravila, pre svakog docker poziva
RESTORE_DB=proddb sh "$HERE/restore-test.sh" > "$T/o" 2>&1; t "restore-test refuses the production database" "$(nz $?)" yes
t "refusal names the reason" "$(grep -c 'production database' "$T/o")" 1
# Samo jednakost sa PG_DB moze da odbije ovaj slucaj (ime ima _restoretest), pa on dokazuje taj guard.
sed 's#^PG_DB=.*#PG_DB=x_restoretest#' "$T/backup.env" > "$T/eq.env"
BACKUP_ENV="$T/eq.env" RESTORE_DB=x_restoretest sh "$HERE/restore-test.sh" > "$T/o" 2>&1; t "restore-test refuses when the name equals PG_DB" "$(grep -c 'production database' "$T/o")" 1
RESTORE_DB=other sh "$HERE/restore-test.sh" > "$T/o" 2>&1; t "restore-test refuses a name without _restoretest" "$(nz $?)" yes
RESTORE_DB='x_restoretest;drop' sh "$HERE/restore-test.sh" > "$T/o" 2>&1; t "restore-test refuses a name with odd characters" "$(nz $?)" yes
t "refusals never reach docker" "$(wc -c < "$T/docker.log" | tr -d ' ')" 0

# 5. backup.sh kroz lazne alate (potrebno je pravi openssl i sha256sum)
if command -v openssl > /dev/null 2>&1 && command -v sha256sum > /dev/null 2>&1; then
  mkdir -p "$T/local/daily"
  i=1; while [ $i -le 20 ]; do n=$(printf 'admin-central-202001%02dT000000Z.dump.enc' $i); : > "$T/local/daily/$n"; : > "$T/local/daily/$n.sha256"; i=$((i + 1)); done
  sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "backup exits 0" "$rc" 0
  t "backup says BACKUP OK" "$(grep -c 'BACKUP OK' "$T/o")" 1
  t "retention keeps 14 dumps locally" "$(ls "$T/local/daily" | grep -c '\.dump\.enc$')" 14
  t "retention keeps 14 checksums locally" "$(ls "$T/local/daily" | grep -c '\.sha256$')" 14
  new=$(ls "$T/local/daily" | grep '\.dump\.enc$' | sort | tail -n 1)
  t "new dump has a UTC name" "$(printf '%s' "$new" | grep -c '^admin-central-20[2-9][0-9][01][0-9][0-3][0-9]T[0-9]\{6\}Z\.dump\.enc$')" 1
  t "new dump reached the remote with its checksum" "$(ls "$T/remote/daily" | grep -c "^$new")" 2
  t "checksum matches the remote copy" "$(cd "$T/remote/daily" && sha256sum -c "$new.sha256" > /dev/null 2>&1 && echo ok)" ok
  t "remote copy decrypts to the dump" "$(openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass "file:$T/keyfile" -in "$T/remote/daily/$new" | wc -c | tr -d ' ')" 5000
  t "remote copy is not plaintext" "$(grep -c xxxxxxxx "$T/remote/daily/$new")" 0
  t "key file is not on the remote" "$(ls -R "$T/remote" | grep -c keyfile)" 0
  t "key path is never given to rclone" "$(grep -c "$T/keyfile" "$T/rclone.log")" 0
  t "no plaintext work dir is left" "$(ls -a "$T/local" | grep -c '^\.work')" 0
  t "old remote dumps are pruned too" "$(ls "$T/remote/daily" | grep -c '\.dump\.enc$')" 1

  before=$(ls "$T/local/daily" | wc -l | tr -d ' ')
  FAKE_DUMP_FAIL=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; t "failed pg_dump exits non-zero" "$(nz $?)" yes
  t "failure prints a clear message" "$(grep -c 'pg_dump failed' "$T/o")" 1
  t "failed pg_dump leaves no new file" "$(ls "$T/local/daily" | wc -l | tr -d ' ')" "$before"
  t "failed run leaves no plaintext work dir" "$(ls -a "$T/local" | grep -c '^\.work')" 0
  t "no Telegram call without a token" "$(wc -c < "$T/curl.args" | tr -d ' ')" 0

  printf 'TELEGRAM_BOT_TOKEN=secrettoken123\nTELEGRAM_CHAT_ID=42\n' >> "$T/backup.env"
  FAKE_DUMP_FAIL=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; t "failure with a token exits non-zero" "$(nz $?)" yes
  t "Telegram alarm is sent once" "$(wc -l < "$T/curl.args" | tr -d ' ')" 1
  t "token is not on the curl command line" "$(grep -c secrettoken123 "$T/curl.args")" 0
  t "token is not in the log" "$(grep -c secrettoken123 "$T/o")" 0
  sh "$HERE/backup.sh" > "$T/o" 2>&1; t "success with a token exits 0" $? 0
  t "success sends no alarm" "$(wc -l < "$T/curl.args" | tr -d ' ')" 1
  head -c 5 "$T/keyfile" > "$T/shortkey"; sed "s#^BACKUP_KEY_FILE=.*#BACKUP_KEY_FILE=$T/shortkey#" "$T/backup.env" > "$T/short.env"
  BACKUP_ENV="$T/short.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a too short key is refused" "$(nz $?)" yes
else
  echo "skip backup.sh flow: openssl or sha256sum missing"
fi

echo "$ok passed, $bad failed"; [ "$bad" -eq 0 ]
