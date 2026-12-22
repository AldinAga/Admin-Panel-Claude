#!/bin/sh
# Test skripti bez Docker-a i bez mreze: sintaksa (shellcheck ako postoji, inace sh -n), grep provere kljuceva,
# odbijanje produkcione baze i istog kljuca za bazu i potpisne kljuceve, tok backup.sh i restore-test-keys.sh
# sa lazni docker, rclone i curl (pravi openssl, tar, sha256sum). NE dokazuje da pravi pg_dump, rclone i
# Postgres rade kao lazni; to dokazuje prvi pravi backup i restore-test na serveru.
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
SCRIPTS="backup.sh restore-test.sh restore-test-keys.sh lib.sh"

# 1. Sintaksa
for f in lib.sh backup.sh restore-test.sh restore-test-keys.sh test.sh; do
  if command -v shellcheck > /dev/null 2>&1; then shellcheck -s sh "$HERE/$f" > "$T/o" 2>&1; rc=$?; else sh -n "$HERE/$f" > "$T/o" 2>&1; rc=$?; fi
  t "syntax $f" "$rc" 0
done

# 2. Fajlovi kljuceva: ni jedna komanda ne sme da ih kopira, salje ili stavlja u rclone/curl/scp.
# Relativne putanje (cd), jer putanja repoa moze da ima razmak. Prvi test dokazuje da grep stvarno cita fajlove.
# shellcheck disable=SC2086
t "the grep checks really read the scripts" "$(cd "$HERE" && grep -h 'KEY_FILE' $SCRIPTS | wc -l | tr -d ' ' | awk '{ print ($1 > 15) ? "yes" : "no" }')" yes
# shellcheck disable=SC2086
t "no rclone line mentions a key file" "$(cd "$HERE" && grep -h rclone $SCRIPTS | grep -ci 'KEY_FILE')" 0
# shellcheck disable=SC2086
t "no cp/mv/curl/scp line mentions a key file" "$(cd "$HERE" && grep -hE '(^|[^a-z_])(cp|mv|curl|scp|rsync) ' $SCRIPTS | grep -ci 'KEY_FILE')" 0
# shellcheck disable=SC2086
t "key files are only read: -pass file:, size and equality checks" "$(cd "$HERE" && grep -h 'KEY_FILE' $SCRIPTS | grep -v -e '-pass "file:\$BACKUP_KEY_FILE"' -e '-pass "file:\$KEYS_BACKUP_KEY_FILE"' -e '^: "' -e '^\[ -s' -e '^# ' -e 'in backup.env' -e '^for f in' -e '^\[ "\$BACKUP_KEY_FILE" !=' -e 'are the same file' -e 'missing or empty' -e 'cannot be decrypted' | wc -l | tr -d ' ')" 0

# 3. Lazni alati
mkdir -p "$T/bin" "$T/remote" "$T/local" "$T/keys/keys"
echo PRIVATE-KEY-SECRET > "$T/keys/keys/k1.pem"
cat > "$T/bin/docker" <<'EOF'
#!/bin/sh
echo "$*" >> "$FAKE/docker.log"
case "$*" in
  *pg_dump*) [ -z "${FAKE_DUMP_FAIL:-}" ] || exit 1; head -c 5000 /dev/zero | tr '\0' x ;;
  *"pg_restore -l"*) cat > /dev/null; for t in schema_migrations installation subscription license; do echo "1; 0 0 TABLE DATA public $t postgres"; done ;;
  cp*) tar -C "$FAKE/keys" -cf - keys ;;
  *"select key_id"*) echo "${FAKE_IDS-k1}" ;;
esac
EOF
cat > "$T/bin/rclone" <<'EOF'
#!/bin/sh
cmd=$1; shift; echo "$cmd $*" >> "$FAKE/rclone.log"
case $cmd in
  copy) src=$1; dst=$2; shift 2; mkdir -p "$dst"; while [ $# -gt 0 ]; do cp "$src/$2" "$dst/"; shift 2; done ;;
  lsf) [ -z "${FAKE_LSF_EMPTY:-}" ] && ls "$1" 2> /dev/null ;;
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
head -c 64 /dev/zero | tr '\0' K > "$T/keyfile2"
cp "$T/keyfile" "$T/keycopy"
cat > "$T/backup.env" <<EOF
PG_CONTAINER=fakepg
PG_USER=u
PG_DB=proddb
BACKUP_KEY_FILE=$T/keyfile
KEYS_BACKUP_KEY_FILE=$T/keyfile2
KEYS_CONTAINER=fakeapi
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

# 5. backup.sh kroz lazne alate (potrebni su pravi openssl, tar i sha256sum)
if command -v openssl > /dev/null 2>&1 && command -v sha256sum > /dev/null 2>&1 && command -v tar > /dev/null 2>&1; then
  # Dva kljuca moraju biti razlicita: isti fajl i ista vrednost se odbijaju, pre ijednog docker poziva.
  sed "s#^KEYS_BACKUP_KEY_FILE=.*#KEYS_BACKUP_KEY_FILE=$T/keyfile#" "$T/backup.env" > "$T/same.env"
  BACKUP_ENV="$T/same.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "the same key file for both is refused" "$(nz $?)" yes
  t "refusal names the reason" "$(grep -c 'same file or hold the same value' "$T/o")" 1
  sed "s#^KEYS_BACKUP_KEY_FILE=.*#KEYS_BACKUP_KEY_FILE=$T/keycopy#" "$T/backup.env" > "$T/samevalue.env"
  BACKUP_ENV="$T/samevalue.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a different file with the same value is refused" "$(nz $?)" yes
  sed "s#^KEYS_REMOTE_SUBDIR=.*##; s#^KEEP_DAILY=14#KEEP_DAILY=14\nKEYS_REMOTE_SUBDIR=daily#" "$T/backup.env" > "$T/sub.env"
  BACKUP_ENV="$T/sub.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "keys folder named daily is refused" "$(nz $?)" yes
  t "refusals never reach docker" "$(wc -c < "$T/docker.log" | tr -d ' ')" 0
  # Mutant bez zastite od istog kljuca prolazi, pa je test iznad zivi.
  rm -rf "$T/mut"; cp -r "$HERE" "$T/mut"
  sed -i 's/^\[ "\$BACKUP_KEY_FILE" != "\$KEYS_BACKUP_KEY_FILE" \] .*$/true ||/' "$T/mut/backup.sh"
  BACKUP_ENV="$T/same.env" sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the same-key guard passes (test is live)" $? 0
  rm -rf "$T/local" "$T/remote"; : > "$T/rclone.log"

  mkdir -p "$T/local/daily" "$T/local/keys/daily" "$T/remote/keys/daily"
  i=1
  while [ $i -le 20 ]; do
    d=$(printf '202001%02dT000000Z' $i)
    for f in "daily/admin-central-$d.dump.enc" "keys/daily/admin-central-keys-$d.tar.enc" "remote/keys/daily/admin-central-keys-$d.tar.enc"; do
      case $f in remote/*) p="$T/$f" ;; *) p="$T/local/$f" ;; esac
      : > "$p"; : > "$p.sha256"
    done
    i=$((i + 1))
  done
  # Na Drive-u se ne vidi nova kopija (lsf prazan): lokalno se brise, udaljeno se NE brise ni jedna kopija.
  FAKE_LSF_EMPTY=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "backup exits 0" "$rc" 0
  t "remote prune is skipped when the newest copy is not visible there" "$(ls "$T/remote/keys/daily" | grep -c '\.tar\.enc$')" 21
  t "the skip is reported" "$([ "$(grep -c 'remote prune skipped' "$T/o")" -ge 2 ] && echo yes)" yes
  sleep 1
  sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "second backup exits 0" "$rc" 0
  t "backup says BACKUP OK" "$(grep -c 'BACKUP OK' "$T/o")" 1
  t "retention keeps 14 dumps locally" "$(ls "$T/local/daily" | grep -c '\.dump\.enc$')" 14
  t "retention keeps 14 checksums locally" "$(ls "$T/local/daily" | grep -c '\.sha256$')" 14
  t "retention keeps 14 key archives locally" "$(ls "$T/local/keys/daily" | grep -c '\.tar\.enc$')" 14
  t "retention keeps 14 key archives on the remote" "$(ls "$T/remote/keys/daily" | grep -c '\.tar\.enc$')" 14
  t "retention keeps 14 key checksums on the remote" "$(ls "$T/remote/keys/daily" | grep -c '\.sha256$')" 14
  new=$(ls "$T/local/daily" | grep '\.dump\.enc$' | sort | tail -n 1)
  knew=$(ls "$T/local/keys/daily" | grep '\.tar\.enc$' | sort | tail -n 1)
  t "new dump has a UTC name" "$(printf '%s' "$new" | grep -c '^admin-central-20[2-9][0-9][01][0-9][0-3][0-9]T[0-9]\{6\}Z\.dump\.enc$')" 1
  t "new key archive has a UTC name" "$(printf '%s' "$knew" | grep -c '^admin-central-keys-20[2-9][0-9][01][0-9][0-3][0-9]T[0-9]\{6\}Z\.tar\.enc$')" 1
  t "dump reached the remote with its checksum" "$(ls "$T/remote/daily" | grep -c "^$new")" 2
  t "key archive reached the keys folder with its checksum" "$(ls "$T/remote/keys/daily" | grep -c "^$knew")" 2
  t "key archive did not land in the database folder" "$(ls "$T/remote/daily" | grep -c 'keys')" 0
  t "dump checksum matches" "$(cd "$T/remote/daily" && sha256sum -c "$new.sha256" > /dev/null 2>&1 && echo ok)" ok
  t "keys checksum matches" "$(cd "$T/remote/keys/daily" && sha256sum -c "$knew.sha256" > /dev/null 2>&1 && echo ok)" ok
  t "remote dump decrypts with the database key" "$(openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass "file:$T/keyfile" -in "$T/remote/daily/$new" | wc -c | tr -d ' ')" 5000
  t "remote key archive lists k1.pem with the keys key" "$(openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass "file:$T/keyfile2" -in "$T/remote/keys/daily/$knew" | tar -tf - | grep -c 'k1\.pem$')" 1
  t "the database key does not open the key archive" "$(openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass "file:$T/keyfile" -in "$T/remote/keys/daily/$knew" 2> /dev/null | tar -tf - 2> /dev/null | grep -c 'k1\.pem$')" 0
  t "no private key text on the remote" "$(grep -rc PRIVATE-KEY-SECRET "$T/remote" | grep -vc ':0$')" 0
  t "no private key text in the log" "$(grep -c PRIVATE-KEY-SECRET "$T/o")" 0
  t "no key file on the remote" "$(ls -R "$T/remote" | grep -c 'keyfile\|keycopy')" 0
  t "key paths are never given to rclone" "$(grep -c "$T/keyfile" "$T/rclone.log")" 0
  t "no plaintext work dir is left" "$(ls -a "$T/local" | grep -c '^\.work')" 0

  # Neuspeh: nijedna nova kopija, jasna poruka, bez plaintext ostataka.
  before=$(ls "$T/local/daily" "$T/local/keys/daily" | wc -l | tr -d ' ')
  FAKE_DUMP_FAIL=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; t "failed pg_dump exits non-zero" "$(nz $?)" yes
  t "failure prints a clear message" "$(grep -c 'pg_dump failed' "$T/o")" 1
  FAKE_IDS="k1 k2" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a key listed in the database but missing in the archive is refused" "$(nz $?)" yes
  t "the missing key is named" "$(grep -c 'no k2.pem' "$T/o")" 1
  FAKE_IDS="" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "no signing_key rows is refused" "$(nz $?)" yes
  t "failures leave no new file" "$(ls "$T/local/daily" "$T/local/keys/daily" | wc -l | tr -d ' ')" "$before"
  t "failed runs leave no plaintext work dir" "$(ls -a "$T/local" | grep -c '^\.work')" 0
  t "no Telegram call without a token" "$(wc -c < "$T/curl.args" | tr -d ' ')" 0

  # 6. restore-test-keys.sh
  EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" local > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "keys restore test from the local copy passes" "$rc" 0
  EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "keys restore test from the remote copy passes" $? 0
  t "it reports the key it found" "$(grep -c 'found k1.pem' "$T/o")" 1
  t "it prints no key content" "$(grep -c PRIVATE-KEY-SECRET "$T/o")" 0
  echo k1 > "$T/expected.txt"; EXPECTED_KEY_ID_FILE="$T/expected.txt" sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "the expected key id can come from a file" $? 0
  EXPECTED_KEY_ID=k9 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "an active key_id missing from the archive fails" "$(nz $?)" yes
  t "the failure names the key" "$(grep -c 'k9.pem is not in the archive' "$T/o")" 1
  sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "no expected key_id fails" "$(nz $?)" yes
  sed "s#^KEYS_BACKUP_KEY_FILE=.*#KEYS_BACKUP_KEY_FILE=$T/keyfile#" "$T/backup.env" > "$T/wrongkey.env"
  BACKUP_ENV="$T/wrongkey.env" EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "the database key cannot restore the keys archive" "$(nz $?)" yes
  printf 'X' >> "$T/remote/keys/daily/$knew"
  EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "a damaged remote copy fails the sha256 check" "$(nz $?)" yes
  t "keys restore leaves no plaintext work dir" "$(ls -a "$T/local" | grep -c '^\.restore')" 0

  # 7. Telegram: token ide kroz stdin, nikad u argumente ni u log
  printf 'TELEGRAM_BOT_TOKEN=secrettoken123\nTELEGRAM_CHAT_ID=42\n' >> "$T/backup.env"
  FAKE_DUMP_FAIL=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; t "failure with a token exits non-zero" "$(nz $?)" yes
  t "Telegram alarm is sent once" "$(wc -l < "$T/curl.args" | tr -d ' ')" 1
  t "token is not on the curl command line" "$(grep -c secrettoken123 "$T/curl.args")" 0
  t "token is not in the log" "$(grep -c secrettoken123 "$T/o")" 0
  sleep 1; sh "$HERE/backup.sh" > "$T/o" 2>&1; t "success with a token exits 0" $? 0
  t "success sends no alarm" "$(wc -l < "$T/curl.args" | tr -d ' ')" 1
  head -c 5 "$T/keyfile" > "$T/shortkey"; sed "s#^BACKUP_KEY_FILE=.*#BACKUP_KEY_FILE=$T/shortkey#" "$T/backup.env" > "$T/short.env"
  BACKUP_ENV="$T/short.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a too short key is refused" "$(nz $?)" yes
else
  echo "skip backup.sh flow: openssl, tar or sha256sum missing"
fi

echo "$ok passed, $bad failed"; [ "$bad" -eq 0 ]
