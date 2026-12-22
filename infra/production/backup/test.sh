#!/bin/sh
# Test skripti bez Docker-a i bez mreze: sintaksa (shellcheck ako postoji, inace sh -n), grep provere (nema
# openssl-a, privatni kljuc nigde u komandama), odbijanje produkcione baze i zajednickog primaoca, tok backup.sh,
# restore-test.sh i restore-test-keys.sh sa LAZNIM docker, age, rclone i curl (pravi tar i sha256sum).
# Lazni age je ROT13 sa zaglavljem i proverom para primalac/identity; NE dokazuje da pravi age, rclone i
# Postgres rade kao lazni. To dokazuju prvi pravi backup i oba restore testa na serveru.
#   sh infra/production/backup/test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
# Git for Windows: izvrsni fajlovi ne vole /tmp putanje, pa se u fajlovima koristi Windows oblik (na NAS-u cygpath ne postoji).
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

# 2. Privatni kljuc i simetricni kljucevi. Relativne putanje (cd), jer putanja repoa moze da ima razmak.
# shellcheck disable=SC2086
t "the grep checks really read the scripts" "$(cd "$HERE" && grep -h 'IDENTITY' $SCRIPTS | wc -l | tr -d ' ' | awk '{ print ($1 > 5) ? "yes" : "no" }')" yes
# shellcheck disable=SC2086
t "no openssl and no symmetric key file anywhere" "$(cd "$HERE" && grep -ci 'openssl\|BACKUP_KEY_FILE' $SCRIPTS | awk -F: '{ n += $NF } END { print n + 0 }')" 0
t "backup.sh never mentions the private key" "$(cd "$HERE" && grep -ci 'IDENTITY\|age -d\|-d -i' backup.sh)" 0
# shellcheck disable=SC2086
t "no secret key literal outside the refusal guard" "$(cd "$HERE" && grep -h 'AGE-SECRET-KEY' $SCRIPTS | grep -vc 'grep')" 0
# shellcheck disable=SC2086
t "no rclone/cp/mv/curl/scp line mentions the identity" "$(cd "$HERE" && grep -hE 'rclone|(^|[^a-z_])(cp|mv|curl|scp|rsync) ' $SCRIPTS | grep -ci 'IDENTITY')" 0
# shellcheck disable=SC2086
t "the identity is only passed to age -i" "$(cd "$HERE" && grep -h 'IDENTITY' $SCRIPTS | grep -v -e '-i "\$AGE_IDENTITY"' -e '^: "' -e '^\[ -r' -e '^# ' | wc -l | tr -d ' ')" 0

# 3. Lazni alati
mkdir -p "$T/bin" "$T/remote" "$T/local" "$T/keys/keys"
echo PRIVATE-KEY-SECRET > "$T/keys/keys/k1.pem"
cat > "$T/bin/docker" <<'EOF'
#!/bin/sh
echo "$*" >> "$FAKE/docker.log"
case "$*" in
  *pg_dump*) [ -z "${FAKE_DUMP_FAIL:-}" ] || exit 1; head -c 5000 /dev/zero | tr '\0' x ;;
  *"pg_restore -l"*) cat > /dev/null; for t in schema_migrations installation subscription license; do echo "1; 0 0 TABLE DATA public $t postgres"; done ;;
  *pg_restore*) cat > /dev/null ;;
  cp*) tar -C "$FAKE/keys" -cf - keys ;;
  *"select key_id"*) echo "${FAKE_IDS-k1}" ;;
  *"count(*)"*) echo 3 ;;
esac
EOF
cat > "$T/bin/age" <<'EOF'
#!/bin/sh
echo "$*" >> "$FAKE/age.log"
dec=0; out=; rcpt=; id=; in=
while [ $# -gt 0 ]; do
  case $1 in -d) dec=1; shift ;; -R) rcpt=$2; shift 2 ;; -i) id=$2; shift 2 ;; -o) out=$2; shift 2 ;; *) in=$1; shift ;; esac
done
rot() { tr 'A-Za-z' 'N-ZA-Mn-za-m'; }
if [ $dec = 1 ]; then
  want="age1$(sed 's/^AGE-SECRET-KEY-//' "$id")"
  [ "$(sed -n 2p "$in")" = "-> X25519 $want" ] || { echo "no identity matched" >&2; exit 1; }
  tail -n +3 "$in" | rot
else
  r=$(grep '^age1' "$rcpt" | head -n 1); [ -n "$r" ] || exit 1
  { echo age-encryption.org/v1; echo "-> X25519 $r"; if [ -n "$in" ]; then rot < "$in"; else rot; fi; } > "${out:-/dev/stdout}"
fi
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
echo age1dbrecipient > "$T/rcpt_db"
echo age1keysrecipient > "$T/rcpt_keys"
cp "$T/rcpt_db" "$T/rcpt_dbcopy"
printf 'age1keysrecipient\nage1dbrecipient\n' > "$T/rcpt_shared"
printf 'age1ok\nAGE-SECRET-KEY-oops\n' > "$T/rcpt_private"
echo AGE-SECRET-KEY-dbrecipient > "$T/id_db"
echo AGE-SECRET-KEY-keysrecipient > "$T/id_keys"
cat > "$T/backup.env" <<EOF
PG_CONTAINER=fakepg
PG_USER=u
PG_DB=proddb
AGE_RECIPIENTS_FILE=$T/rcpt_db
KEYS_AGE_RECIPIENTS_FILE=$T/rcpt_keys
KEYS_CONTAINER=fakeapi
BACKUP_DIR=$T/local
RCLONE_REMOTE=$T/remote
KEEP_DAILY=14
EOF
export FAKE="$T" BACKUP_ENV="$T/backup.env" PATH="$TP/bin:$PATH"
: > "$T/docker.log"; : > "$T/rclone.log"; : > "$T/curl.args"; : > "$T/curl.stdin"; : > "$T/age.log"
envwith() { sed "s#^$1=.*#$1=$2#" "$T/backup.env" > "$T/$3"; }

# 4. restore-test odbija produkcionu bazu i imena van pravila, pre svakog docker poziva
export AGE_IDENTITY="$T/id_db"
RESTORE_DB=proddb sh "$HERE/restore-test.sh" > "$T/o" 2>&1; t "restore-test refuses the production database" "$(nz $?)" yes
t "refusal names the reason" "$(grep -c 'production database' "$T/o")" 1
# Samo jednakost sa PG_DB moze da odbije ovaj slucaj (ime ima _restoretest), pa on dokazuje taj guard.
envwith PG_DB x_restoretest eq.env
BACKUP_ENV="$T/eq.env" RESTORE_DB=x_restoretest sh "$HERE/restore-test.sh" > "$T/o" 2>&1; t "restore-test refuses when the name equals PG_DB" "$(grep -c 'production database' "$T/o")" 1
RESTORE_DB=other sh "$HERE/restore-test.sh" > "$T/o" 2>&1; t "restore-test refuses a name without _restoretest" "$(nz $?)" yes
RESTORE_DB='x_restoretest;drop' sh "$HERE/restore-test.sh" > "$T/o" 2>&1; t "restore-test refuses a name with odd characters" "$(nz $?)" yes
t "refusals never reach docker" "$(wc -c < "$T/docker.log" | tr -d ' ')" 0
env -u AGE_IDENTITY sh "$HERE/restore-test.sh" > "$T/o" 2>&1; t "restore-test without an identity refuses" "$(nz $?)" yes

# 5. backup.sh kroz lazne alate (potrebni su tar i sha256sum)
if command -v tar > /dev/null 2>&1 && command -v sha256sum > /dev/null 2>&1; then
  # Dva primaoca moraju biti razlicita: isti fajl i zajednicki primalac se odbijaju, pre ijednog docker poziva.
  envwith KEYS_AGE_RECIPIENTS_FILE "$T/rcpt_db" same.env
  BACKUP_ENV="$T/same.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "the same recipients file for both is refused" "$(nz $?)" yes
  t "refusal names the reason" "$(grep -c 'same file' "$T/o")" 1
  envwith KEYS_AGE_RECIPIENTS_FILE "$T/rcpt_dbcopy" samercpt.env
  BACKUP_ENV="$T/samercpt.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a different file with the same recipient is refused" "$(nz $?)" yes
  envwith KEYS_AGE_RECIPIENTS_FILE "$T/rcpt_shared" shared.env
  BACKUP_ENV="$T/shared.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a recipients file that also lists the database recipient is refused" "$(nz $?)" yes
  t "that refusal names the reason" "$(grep -c 'share a recipient' "$T/o")" 1
  envwith AGE_RECIPIENTS_FILE "$T/rcpt_private" private.env
  BACKUP_ENV="$T/private.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a private key in a recipients file is refused" "$(grep -c 'PRIVATE key' "$T/o")" 1
  printf 'not a recipient\n' > "$T/rcpt_empty"; envwith AGE_RECIPIENTS_FILE "$T/rcpt_empty" empty.env
  BACKUP_ENV="$T/empty.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a recipients file without an age1 line is refused" "$(nz $?)" yes
  sed "s#^KEEP_DAILY=14#KEEP_DAILY=14\nKEYS_REMOTE_SUBDIR=daily#" "$T/backup.env" > "$T/sub.env"
  BACKUP_ENV="$T/sub.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "keys folder named daily is refused" "$(nz $?)" yes
  t "refusals never reach docker" "$(wc -c < "$T/docker.log" | tr -d ' ')" 0
  # Mutant bez zastite od zajednickog primaoca prolazi, pa je test iznad zivi.
  rm -rf "$T/mut"; cp -r "$HERE" "$T/mut"
  sed -i 's/^\[ "\$AGE_RECIPIENTS_FILE" != .*$/true/; s/^  ! grep -Fx .*$/  true/' "$T/mut/backup.sh"
  BACKUP_ENV="$T/same.env" sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the shared-recipient guard passes (test is live)" $? 0
  rm -rf "$T/local" "$T/remote"; : > "$T/rclone.log"; : > "$T/age.log"

  mkdir -p "$T/local/daily" "$T/local/keys/daily" "$T/remote/keys/daily"
  i=1
  while [ $i -le 20 ]; do
    d=$(printf '202001%02dT000000Z' $i)
    for f in "local/daily/admin-central-$d.dump.age" "local/keys/daily/admin-central-keys-$d.tar.age" "remote/keys/daily/admin-central-keys-$d.tar.age"; do
      : > "$T/$f"; : > "$T/$f.sha256"
    done
    i=$((i + 1))
  done
  # Na Drive-u se ne vidi nova kopija (lsf prazan): lokalno se brise, udaljeno se NE brise ni jedna kopija.
  FAKE_LSF_EMPTY=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "backup exits 0" "$rc" 0
  t "remote prune is skipped when the newest copy is not visible there" "$(ls "$T/remote/keys/daily" | grep -c '\.tar\.age$')" 21
  t "the skip is reported" "$([ "$(grep -c 'remote prune skipped' "$T/o")" -ge 2 ] && echo yes)" yes
  sleep 1
  sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "second backup exits 0" "$rc" 0
  t "backup says BACKUP OK" "$(grep -c 'BACKUP OK' "$T/o")" 1
  t "age was never asked to decrypt and never got an identity" "$(grep -cE '(^| )(-d|-i)( |$)' "$T/age.log")" 0
  t "age got each public recipients file" "$(grep -c -e "-R $T/rcpt_db " -e "-R $T/rcpt_keys " "$T/age.log")" 4
  t "retention keeps 14 dumps locally" "$(ls "$T/local/daily" | grep -c '\.dump\.age$')" 14
  t "retention keeps 14 checksums locally" "$(ls "$T/local/daily" | grep -c '\.sha256$')" 14
  t "retention keeps 14 key archives locally" "$(ls "$T/local/keys/daily" | grep -c '\.tar\.age$')" 14
  t "retention keeps 14 key archives on the remote" "$(ls "$T/remote/keys/daily" | grep -c '\.tar\.age$')" 14
  t "retention keeps 14 key checksums on the remote" "$(ls "$T/remote/keys/daily" | grep -c '\.sha256$')" 14
  new=$(ls "$T/local/daily" | grep '\.dump\.age$' | sort | tail -n 1)
  knew=$(ls "$T/local/keys/daily" | grep '\.tar\.age$' | sort | tail -n 1)
  t "new dump has a UTC name" "$(printf '%s' "$new" | grep -c '^admin-central-20[2-9][0-9][01][0-9][0-3][0-9]T[0-9]\{6\}Z\.dump\.age$')" 1
  t "new key archive has a UTC name" "$(printf '%s' "$knew" | grep -c '^admin-central-keys-20[2-9][0-9][01][0-9][0-3][0-9]T[0-9]\{6\}Z\.tar\.age$')" 1
  t "dump reached the remote with its checksum" "$(ls "$T/remote/daily" | grep -c "^$new")" 2
  t "key archive reached the keys folder with its checksum" "$(ls "$T/remote/keys/daily" | grep -c "^$knew")" 2
  t "key archive did not land in the database folder" "$(ls "$T/remote/daily" | grep -c 'keys')" 0
  t "dump checksum matches" "$(cd "$T/remote/daily" && sha256sum -c "$new.sha256" > /dev/null 2>&1 && echo ok)" ok
  t "keys checksum matches" "$(cd "$T/remote/keys/daily" && sha256sum -c "$knew.sha256" > /dev/null 2>&1 && echo ok)" ok
  t "remote dump opens with the database identity" "$(age -d -i "$T/id_db" "$T/remote/daily/$new" | wc -c | tr -d ' ')" 5000
  t "remote key archive lists k1.pem with the keys identity" "$(age -d -i "$T/id_keys" "$T/remote/keys/daily/$knew" | tar -tf - | grep -c 'k1\.pem$')" 1
  t "the database identity does not open the key archive" "$(age -d -i "$T/id_db" "$T/remote/keys/daily/$knew" 2> /dev/null | tar -tf - 2> /dev/null | grep -c 'k1\.pem$')" 0
  t "no private key text on the remote" "$(grep -rc PRIVATE-KEY-SECRET "$T/remote" | grep -vc ':0$')" 0
  t "no private key text in the local copies" "$(grep -rc PRIVATE-KEY-SECRET "$T/local" | grep -vc ':0$')" 0
  t "no private key text in the log" "$(grep -c PRIVATE-KEY-SECRET "$T/o")" 0
  t "no identity file on the remote" "$(ls -R "$T/remote" | grep -c 'id_')" 0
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

  # 6. restore-test.sh (baza): privremena baza, brisanje, identity samo kao argument age-a
  : > "$T/docker.log"
  sh "$HERE/restore-test.sh" local > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "database restore test from the local copy passes" "$rc" 0
  sh "$HERE/restore-test.sh" > "$T/o" 2>&1; t "database restore test from the remote copy passes" $? 0
  t "it says RESTORE TEST OK" "$(grep -c 'RESTORE TEST OK' "$T/o")" 1
  t "it creates only the temporary database" "$(grep -c 'createdb -U u proddb_restoretest$' "$T/docker.log")" 2
  t "it never creates the production database" "$(grep -c 'createdb -U u proddb$' "$T/docker.log")" 0
  t "it drops the temporary database every time" "$(grep -c 'dropdb -U u --if-exists proddb_restoretest$' "$T/docker.log")" 2
  t "it never drops the production database" "$(grep -c 'dropdb.* proddb$' "$T/docker.log")" 0
  t "it prints no key content" "$(grep -c 'PRIVATE-KEY-SECRET\|AGE-SECRET-KEY' "$T/o")" 0
  AGE_IDENTITY="$T/id_keys" sh "$HERE/restore-test.sh" > "$T/o" 2>&1; t "the keys identity cannot restore the database" "$(nz $?)" yes
  t "a failed restore still drops the temporary database" "$(grep -c 'dropdb -U u --if-exists proddb_restoretest$' "$T/docker.log")" 3
  t "database restore leaves no plaintext or work dir" "$(ls -a "$T/local" | grep -c '^\.restore')" 0

  # 7. restore-test-keys.sh
  AGE_IDENTITY="$T/id_keys"; export AGE_IDENTITY
  EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" local > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "keys restore test from the local copy passes" "$rc" 0
  EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "keys restore test from the remote copy passes" $? 0
  t "it reports the key it found" "$(grep -c 'found k1.pem' "$T/o")" 1
  t "it prints no key content" "$(grep -c 'PRIVATE-KEY-SECRET\|AGE-SECRET-KEY' "$T/o")" 0
  echo k1 > "$T/expected.txt"; EXPECTED_KEY_ID_FILE="$T/expected.txt" sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "the expected key id can come from a file" $? 0
  EXPECTED_KEY_ID=k9 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "an active key_id missing from the archive fails" "$(nz $?)" yes
  t "the failure names the key" "$(grep -c 'k9.pem is not in the archive' "$T/o")" 1
  sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "no expected key_id fails" "$(nz $?)" yes
  AGE_IDENTITY="$T/id_db" EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "the database identity cannot open the keys archive" "$(nz $?)" yes
  env -u AGE_IDENTITY EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "keys restore test without an identity refuses" "$(nz $?)" yes
  t "the identity path never reaches rclone or docker" "$(cat "$T/rclone.log" "$T/docker.log" | grep -c "$T/id_")" 0
  printf 'X' >> "$T/remote/keys/daily/$knew"
  EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "a damaged remote copy fails the sha256 check" "$(nz $?)" yes
  t "keys restore leaves no plaintext work dir" "$(ls -a "$T/local" | grep -c '^\.restore')" 0
  t "no identity copy anywhere under the backup folder" "$(ls -R "$T/local" | grep -c 'id_\|identity')" 0

  # 8. Telegram: token ide kroz stdin, nikad u argumente ni u log
  printf 'TELEGRAM_BOT_TOKEN=secrettoken123\nTELEGRAM_CHAT_ID=42\n' >> "$T/backup.env"
  FAKE_DUMP_FAIL=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; t "failure with a token exits non-zero" "$(nz $?)" yes
  t "Telegram alarm is sent once" "$(wc -l < "$T/curl.args" | tr -d ' ')" 1
  t "token is not on the curl command line" "$(grep -c secrettoken123 "$T/curl.args")" 0
  t "token is not in the log" "$(grep -c secrettoken123 "$T/o")" 0
  sleep 1; sh "$HERE/backup.sh" > "$T/o" 2>&1; t "success with a token exits 0" $? 0
  t "success sends no alarm" "$(wc -l < "$T/curl.args" | tr -d ' ')" 1
else
  echo "skip backup.sh flow: tar or sha256sum missing"
fi

echo "$ok passed, $bad failed"; [ "$bad" -eq 0 ]
