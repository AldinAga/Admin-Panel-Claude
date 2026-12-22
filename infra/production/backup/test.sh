#!/bin/sh
# Test skripti bez Docker-a i bez mreze: sintaksa (shellcheck ako postoji, inace sh -n), grep provere (nema
# openssl-a, privatni kljuc nigde u komandama, plaintext nikad na disku), odbijanje produkcione baze i zajednickog
# primaoca, tok backup.sh, restore-test.sh i restore-test-keys.sh sa LAZNIM docker, age, rclone i curl (pravi tar
# i sha256sum). Zastite se dokazuju mutacijama: kad se zastita ukloni iz kopije skripte, odgovarajuci test mora da
# prestane da odbija. Lazni age je ROT13 sa zaglavljem i proverom para primalac/identity; test NE dokazuje da pravi
# age, rclone i Postgres rade kao lazni. To dokazuju prvi pravi backup i oba restore testa na serveru.
#   sh infra/production/backup/test.sh        (ili: pnpm run test:backup iz korena repoa)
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
t "root package.json has the test:backup script" "$(grep -c '"test:backup"' "$HERE/../../../package.json")" 1

# 2. Privatni kljuc, simetricni kljucevi, plaintext. Relativne putanje (cd), jer putanja repoa moze da ima razmak.
# shellcheck disable=SC2086
t "the grep checks really read the scripts" "$(cd "$HERE" && grep -h 'IDENTITY' $SCRIPTS | wc -l | tr -d ' ' | awk '{ print ($1 > 5) ? "yes" : "no" }')" yes
# shellcheck disable=SC2086
t "no openssl and no symmetric key file anywhere" "$(cd "$HERE" && grep -ci 'openssl\|BACKUP_KEY_FILE' $SCRIPTS | awk -F: '{ n += $NF } END { print n + 0 }')" 0
t "backup.sh never mentions the private key" "$(cd "$HERE" && grep -ci 'IDENTITY\|age -d\|-d -i' backup.sh)" 0
t "backup.sh never writes the dump or the keys archive to a file" "$(cd "$HERE" && grep -c 'db\.dump\|keys\.tar\|/plain' backup.sh)" 0
# shellcheck disable=SC2086
t "no secret key literal outside the refusal guard" "$(cd "$HERE" && grep -h 'AGE-SECRET-KEY' $SCRIPTS | grep -vc 'grep')" 0
# shellcheck disable=SC2086
t "no rclone/cp/mv/curl/scp line mentions the identity" "$(cd "$HERE" && grep -hE 'rclone|(^|[^a-z_])(cp|mv|curl|scp|rsync) ' $SCRIPTS | grep -ci 'IDENTITY')" 0
# shellcheck disable=SC2086
t "the identity is only passed to age -i" "$(cd "$HERE" && grep -h 'IDENTITY' $SCRIPTS | grep -v -e '-i "\$AGE_IDENTITY"' -e '^: "' -e '^\[ "\$AGE_IDENTITY" = - \]' -e '^# '| wc -l | tr -d ' ')" 0

# 3. Lazni alati
mkdir -p "$T/bin" "$T/remote" "$T/local" "$T/keys/keys" "$T/keys_empty/keys" "$T/keys_bad/keys" "$T/keys_cert/keys"
printf -- '-----BEGIN PRIVATE KEY-----\nPRIVATE-KEY-SECRET\n-----END PRIVATE KEY-----\n' > "$T/keys/keys/k1.pem"
printf -- '-----BEGIN CERTIFICATE-----\nPRIVATE-KEY-SECRET\n-----END CERTIFICATE-----\n' > "$T/keys_cert/keys/k1.pem"
: > "$T/keys_empty/keys/k1.pem"
echo 'this is not a pem' > "$T/keys_bad/keys/k1.pem"
cat > "$T/bin/docker" <<'EOF'
#!/bin/sh
echo "$*" >> "$FAKE/docker.log"
# Svaki poziv trazi plaintext (znaci dump ili sadrzaj .pem) bilo gde pod BACKUP_DIR: backup ga ne sme nigde da upise.
grep -rl 'PRIVATE-KEY-SECRET\|xxxxxxxx' "$FAKE/local" "$FAKE/tmpwork" >> "$FAKE/plaintext.seen" 2> /dev/null
# Redni broj poziva (pg_dump, cp), da test moze da obori samo drugi poziv.
bump() { n=$(cat "$FAKE/cnt.$1" 2> /dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE/cnt.$1"; echo "$n"; }
case "$*" in
  *pg_dump*) n=$(bump dump); [ -z "${FAKE_DUMP_FAIL:-}" ] || exit 1; [ "${FAKE_DUMP_FAIL_AT:-0}" != "$n" ] || exit 1
             head -c "${FAKE_DUMP_BYTES:-100000}" /dev/zero | tr '\0' x ;;
  # pg_restore -l cita samo pocetak (TOC) i izlazi. Tek "&& cat" iz backup.sh cita ostatak. Bez toga pisac dobija SIGPIPE.
  *"pg_restore -l"*) head -c 100 > /dev/null; for t in schema_migrations installation subscription license signing_key; do [ "$t" = "${FAKE_TOC_MISSING:-}" ] || echo "1; 0 0 TABLE DATA public $t postgres"; done
                     case "$*" in *"&& cat"*) cat > /dev/null ;; esac ;;
  # Pravi pg_restore cita ceo ulaz, a na praznom (age nije dao nista) javlja gresku.
  *pg_restore*) [ "$(cat | wc -c | tr -d ' ')" -gt 0 ] || exit 1 ;;
  cp*) n=$(bump cp); [ "${FAKE_HANG:-}" != cp ] || sleep 4; [ "${FAKE_CP_FAIL_AT:-0}" != "$n" ] || exit 1; tar -C "${FAKE_KEYS_DIR:-$FAKE/keys}" -cf - keys ;;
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
  if [ "$id" = - ]; then sec=$(cat); else sec=$(cat "$id"); fi
  want="age1$(printf '%s' "$sec" | sed 's/^AGE-SECRET-KEY-//')"
  [ "$(sed -n 2p "$in")" = "-> X25519 $want" ] || { echo "no identity matched" >&2; exit 1; }
  tail -n +3 "$in" | rot
  # Posle dekripcije: nijedan fajl pod BACKUP_DIR ni pod TMPDIR ne sme da sadrzi plaintext (dump, kljuc). Cev ga ne ostavlja.
  grep -rl 'PRIVATE-KEY-SECRET\|xxxxxxxx' "$FAKE/local" "$FAKE/tmpwork" >> "$FAKE/plaintext.seen" 2> /dev/null
  exit 0
else
  [ -z "${FAKE_AGE_FAIL:-}" ] || { cat > /dev/null; exit 1; }
  # Plaintext mora stici kroz stdin (cev). Ulazni fajl bi znacio da je plaintext stajao na disku.
  [ -z "$in" ] || echo "FILEINPUT $in" >> "$FAKE/age.bad"
  grep -rl 'PRIVATE-KEY-SECRET\|xxxxxxxx' "$FAKE/local" "$FAKE/tmpwork" >> "$FAKE/plaintext.seen" 2> /dev/null
  r=$(grep '^age1' "$rcpt" | head -n 1); [ -n "$r" ] || exit 1
  if [ -n "${FAKE_AGE_BADHEADER:-}" ]; then { echo garbage; cat; } > "${out:-/dev/stdout}"; exit 0; fi
  { echo age-encryption.org/v1; echo "-> X25519 $r"; if [ -n "$in" ]; then rot < "$in"; else rot; fi; } > "${out:-/dev/stdout}"
fi
EOF
cat > "$T/bin/rclone" <<'EOF'
#!/bin/sh
cmd=$1; shift; echo "$cmd $*" >> "$FAKE/rclone.log"
[ -z "${FAKE_RCLONE_EATS_STDIN:-}" ] || cat > /dev/null
case $cmd in
  copy) src=$1; dst=$2; shift 2; mkdir -p "$dst"
        while [ $# -gt 0 ]; do cp "$src/$2" "$dst/"; [ -z "${FAKE_CORRUPT:-}" ] || printf 'X' >> "$dst/$2"; shift 2; done
        [ -z "${FAKE_COPY_FAIL:-}" ] || exit 1 ;;
  check) a=$1; b=$2; shift 2
         while [ $# -gt 0 ]; do if [ "$1" = --include ]; then cmp -s "$a/$2" "$b/$2" || exit 1; fi; shift; done ;;
  lsf) [ -z "${FAKE_LSF_EMPTY:-}" ] && ls "$1" 2> /dev/null ;;
  deletefile) rm -f "$1" ;;
esac
exit 0
EOF
cat > "$T/bin/curl" <<'EOF'
#!/bin/sh
echo "$*" >> "$FAKE/curl.args"; cat >> "$FAKE/curl.stdin"
[ -z "${FAKE_CURL_FAIL:-}" ] || exit 22
EOF
chmod +x "$T/bin/"*
printf '# database recipient\r\n\r\nage1dbrecipient\r\n' > "$T/rcpt_db"
echo age1keysrecipient > "$T/rcpt_keys"
echo age1dbrecipient > "$T/rcpt_dbcopy"
printf 'age1keysrecipient\nage1dbrecipient\n' > "$T/rcpt_shared"
printf 'age1keysrecipient\nage1dbrecipient \n' > "$T/rcpt_shared_space"
printf 'age1keysrecipient\nage1dbrecipient\r\n' > "$T/rcpt_shared_crlf"
printf 'age1keysrecipient\nssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample me@host\n' > "$T/rcpt_ssh"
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
# Test remote je lokalni folder bez ':' u Linuxu; ALLOW_LOCAL_REMOTE=1 postoji samo ovde. Odbijanje bez njega se proverava dole.
mkdir -p "$T/tmpwork"
export FAKE="$T" BACKUP_ENV="$T/backup.env" PATH="$TP/bin:$PATH" ALLOW_LOCAL_REMOTE=1 TMPDIR="$T/tmpwork"
resetlogs() { : > "$T/docker.log"; : > "$T/rclone.log"; : > "$T/curl.args"; : > "$T/curl.stdin"; : > "$T/age.log"; rm -f "$T"/cnt.*; }
resetlogs
envwith() { sed "s#^$1=.*#$1=$2#" "$T/backup.env" > "$T/$3"; }
mutant() { rm -rf "$T/mut"; cp -r "$HERE" "$T/mut"; sed -i "$1" "$T/mut/$2"; }
# Lazna kopija baze, da zastite restore-test.sh imaju sta da preuzmu: bez zastite skripta stigne do docker poziva.
seed=admin-central-20200101T000000Z.dump.age
mkdir -p "$T/local/daily"; echo seed > "$T/local/daily/$seed"
( cd "$T/local/daily" && sha256sum "$seed" > "$seed.sha256" )

# 4. restore-test odbija produkcionu bazu i imena van pravila, pre svakog docker poziva
# Privatni kljuc samo kroz stdin (AGE_IDENTITY=-): putanja do fajla se odbija pre svega.
export AGE_IDENTITY=-
AGE_IDENTITY="$T/id_db" sh "$HERE/restore-test.sh" local > "$T/o" 2>&1; t "restore-test refuses an identity file path" "$(grep -c 'must be -' "$T/o")" 1
AGE_IDENTITY="$T/id_keys" EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" local > "$T/o" 2>&1; t "keys restore test refuses an identity file path" "$(grep -c 'must be -' "$T/o")" 1
t "the path refusals never reach docker" "$(wc -c < "$T/docker.log" | tr -d ' ')" 0
RESTORE_DB=proddb sh "$HERE/restore-test.sh" local > "$T/o" 2>&1; t "restore-test refuses the production database" "$(nz $?)" yes
t "refusal names the reason" "$(grep -c 'production database' "$T/o")" 1
# Samo jednakost sa PG_DB moze da odbije ovaj slucaj (ime ima _restoretest), pa on dokazuje taj guard.
envwith PG_DB x_restoretest eq.env
BACKUP_ENV="$T/eq.env" RESTORE_DB=x_restoretest sh "$HERE/restore-test.sh" local > "$T/o" 2>&1; t "restore-test refuses when the name equals PG_DB" "$(grep -c 'production database' "$T/o")" 1
RESTORE_DB=other sh "$HERE/restore-test.sh" local > "$T/o" 2>&1; t "restore-test refuses a name without _restoretest" "$(grep -c 'must contain _restoretest' "$T/o")" 1
RESTORE_DB='x_restoretest;drop' sh "$HERE/restore-test.sh" local > "$T/o" 2>&1; t "restore-test refuses a name with odd characters" "$(grep -c 'only a-z, 0-9 and _' "$T/o")" 1
t "refusals never reach docker" "$(wc -c < "$T/docker.log" | tr -d ' ')" 0
# Mutant bez ove tri zastite stize do docker-a sa opasnim imenom (znaci da prazan docker.log gore nesto dokazuje).
mutant '/^case \$RESTORE_DB in/d; /^\[ "\$RESTORE_DB" != "\$PG_DB" \]/d' restore-test.sh
RESTORE_DB='x_restoretest;drop' sh "$T/mut/restore-test.sh" local > "$T/o" 2>&1
t "mutant without the name guards reaches docker (test is live)" "$(grep -c 'x_restoretest;drop' "$T/docker.log" | awk '{ print ($1 > 0) ? "yes" : "no" }')" yes
resetlogs
mutant '/^\[ "\$RESTORE_DB" != "\$PG_DB" \]/d' restore-test.sh
BACKUP_ENV="$T/eq.env" RESTORE_DB=x_restoretest sh "$T/mut/restore-test.sh" local > "$T/o" 2>&1
t "mutant without the PG_DB equality guard reaches docker (test is live)" "$(grep -c 'createdb -U u x_restoretest' "$T/docker.log")" 1
resetlogs
env -u AGE_IDENTITY sh "$HERE/restore-test.sh" local > "$T/o" 2>&1; t "restore-test without an identity refuses" "$(nz $?)" yes
t "that refusal never reaches docker" "$(wc -c < "$T/docker.log" | tr -d ' ')" 0

# 5. backup.sh kroz lazne alate (potrebni su tar i sha256sum)
if command -v tar > /dev/null 2>&1 && command -v sha256sum > /dev/null 2>&1; then
  # KEEP_* strogo ^[1-9][0-9]*$: 00 i 08 su aritmeticka greska ili brisanje svega, ne smeju da prodju.
  for v in 00 0 08 abc -1; do
    envwith KEEP_DAILY "$v" keep.env
    BACKUP_ENV="$T/keep.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "KEEP_DAILY='$v' is refused" "$(grep -c 'whole numbers' "$T/o")" 1
  done
  envwith KEEP_DAILY 14 keep.env; printf 'KEEP_WEEKLY=00\n' >> "$T/keep.env"
  BACKUP_ENV="$T/keep.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "KEEP_WEEKLY=00 is refused" "$(grep -c 'whole numbers' "$T/o")" 1
  t "refused KEEP values delete nothing" "$([ -e "$T/local/daily/$seed" ] && echo kept)" kept

  # Dva primaoca moraju biti razlicita: isti fajl, zajednicki primalac (i sa CRLF ili razmakom) i ssh primalac se odbijaju.
  envwith KEYS_AGE_RECIPIENTS_FILE "$T/rcpt_db" same.env
  BACKUP_ENV="$T/same.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "the same recipients file for both is refused" "$(grep -c 'same file' "$T/o")" 1
  envwith KEYS_AGE_RECIPIENTS_FILE "$T/rcpt_dbcopy" samercpt.env
  BACKUP_ENV="$T/samercpt.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a different file with the same recipient is refused" "$(grep -c 'share a recipient' "$T/o")" 1
  for v in shared shared_space shared_crlf; do
    envwith KEYS_AGE_RECIPIENTS_FILE "$T/rcpt_$v" "$v.env"
    BACKUP_ENV="$T/$v.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a shared recipient is refused ($v)" "$(grep -c 'share a recipient' "$T/o")" 1
  done
  envwith KEYS_AGE_RECIPIENTS_FILE "$T/rcpt_ssh" ssh.env
  BACKUP_ENV="$T/ssh.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "an ssh-ed25519 recipient is refused" "$(grep -c 'only age1' "$T/o")" 1
  envwith AGE_RECIPIENTS_FILE "$T/rcpt_private" private.env
  BACKUP_ENV="$T/private.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a private key in a recipients file is refused" "$(grep -c 'PRIVATE key' "$T/o")" 1
  printf 'not a recipient\n' > "$T/rcpt_empty"; envwith AGE_RECIPIENTS_FILE "$T/rcpt_empty" empty.env
  BACKUP_ENV="$T/empty.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a recipients file without an age1 line is refused" "$(grep -c 'only age1' "$T/o")" 1
  printf '# only a comment\n\n' > "$T/rcpt_comment"; envwith AGE_RECIPIENTS_FILE "$T/rcpt_comment" comment.env
  BACKUP_ENV="$T/comment.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a recipients file with only comments is refused" "$(grep -c 'no age1' "$T/o")" 1
  for sub in daily .hidden; do
    sed "s#^KEEP_DAILY=14#KEEP_DAILY=14\nKEYS_REMOTE_SUBDIR=$sub#" "$T/backup.env" > "$T/sub.env"
    BACKUP_ENV="$T/sub.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "keys folder '$sub' is refused" "$(grep -c 'KEYS_REMOTE_SUBDIR' "$T/o")" 1
  done
  # RCLONE_REMOTE bez ':' rclone tumaci kao lokalni folder (BACKUP OK, a na Drive-u nista): greska pre svega.
  envwith RCLONE_REMOTE admin-prod-backup nocolon.env
  for s in backup.sh restore-test.sh restore-test-keys.sh; do
    env -u ALLOW_LOCAL_REMOTE BACKUP_ENV="$T/nocolon.env" EXPECTED_KEY_ID=k1 sh "$HERE/$s" > "$T/o" 2>&1; t "$s refuses RCLONE_REMOTE without a colon" "$(grep -c 'must look like <remote>:<folder>' "$T/o")" 1
  done
  t "refusals never reach docker" "$(wc -c < "$T/docker.log" | tr -d ' ')" 0
  t "no work folder or lock after the refusals" "$(ls -a "$T/local" | grep -c '^\.\(work\|restore\|lock\)')" 0
  # Mutant bez zastite od zajednickog primaoca prolazi, pa je prazan docker.log gore dokaz, a ne slucajnost.
  mutant 's/^\[ "\$AGE_RECIPIENTS_FILE" != .*$/true/; s/^  ! grep -Fx .*$/  true/' backup.sh
  BACKUP_ENV="$T/shared_crlf.env" sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the shared-recipient guard passes (test is live)" $? 0
  t "the mutant run reached docker" "$(grep -c pg_dump "$T/docker.log" | awk '{ print ($1 > 0) ? "yes" : "no" }')" yes
  resetlogs

  # Zakljucavanje (samo lock folder, pid fajl "<pid> <token>") i brisanje zaostalih radnih foldera.
  # shellcheck source=lib.sh
  . "$HERE/lib.sh"
  tok=$(proc_token $$)
  mkdir -p "$T/local/.lock.d"; echo "$$ $tok" > "$T/local/.lock.d/pid"
  sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a live lock refuses a second backup" "$(grep -c 'another backup' "$T/o")" 1
  sh "$HERE/restore-test.sh" local > "$T/o" 2>&1; t "a live lock refuses a restore test" "$(grep -c 'is running' "$T/o")" 1
  EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" local > "$T/o" 2>&1; t "a live lock refuses a keys restore test" "$(grep -c 'is running' "$T/o")" 1
  t "a refused run leaves the lock alone" "$([ -d "$T/local/.lock.d" ] && echo kept)" kept
  t "a refused run never reaches docker" "$(wc -c < "$T/docker.log" | tr -d ' ')" 0
  # Proces drugog korisnika (EPERM na kill -0) nije mrtav: init (PID 1) postoji i nije nas, gde /proc to potvrdjuje.
  if [ -d /proc/1 ]; then
    echo "1 $(proc_token 1)" > "$T/local/.lock.d/pid"
    sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a live process of another user keeps the lock" "$(grep -c 'another backup' "$T/o")" 1
  fi
  # Isti PID, drugi token (PID ponovo upotrebljen posle restarta): lock je zastareo.
  if [ "$tok" != ":" ]; then
    echo "$$ other:token" > "$T/local/.lock.d/pid"
    mkdir -p "$T/local/.work.old" "$T/local/.restore.old"; echo secret > "$T/local/.work.old/x"
    sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "a lock whose pid was reused (different token) is taken over" "$rc" 0
    t "leftover .work.* and .restore.* folders are swept at start" "$(ls -a "$T/local" | grep -c '^\.\(work\|restore\)\.')" 0
  fi
  mkdir -p "$T/local/.lock.d"; echo "999999 x:y" > "$T/local/.lock.d/pid"
  sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "a stale lock of a dead process is taken over" "$rc" 0
  t "the lock is released after the run" "$(ls -a "$T/local" | grep -c '^\.lock\.')" 0
  # Prazan pid fajl: svez znaci da ga vlasnik tek upisuje (odbij), stariji od ~60 s znaci da je vlasnik ubijen izmedju mkdir i upisa (preuzmi).
  mkdir -p "$T/local/.lock.d"; : > "$T/local/.lock.d/pid"
  sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a fresh lock with an empty pid file is respected" "$(grep -c 'another backup' "$T/o")" 1
  touch -t 202001010000 "$T/local/.lock.d"
  sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "an empty pid file older than a minute is a dead owner: the lock is taken over" "$rc" 0
  # check_remote: pravo ime remote-a pre prvog ':'.
  for r in 'gdrive:admin-prod-backup' 'my drive:x/y' 'a.b-c_d:'; do ( ALLOW_LOCAL_REMOTE=; check_remote "$r" ); t "check_remote accepts '$r'" $? 0; done
  for r in '/tmp/x:y' ':local:' 'admin-prod-backup' '.hidden:x' ''; do ( ALLOW_LOCAL_REMOTE=; check_remote "$r" ) && c=0 || c=1; t "check_remote refuses '$r'" "$c" 1; done
  # ALLOW_LOCAL_REMOTE iz backup.env ne vazi (samo iz okruzenja procesa).
  { cat "$T/nocolon.env"; echo ALLOW_LOCAL_REMOTE=1; } > "$T/allow.env"
  env -u ALLOW_LOCAL_REMOTE BACKUP_ENV="$T/allow.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "ALLOW_LOCAL_REMOTE set inside backup.env is ignored" "$(grep -c 'must look like <remote>:<folder>' "$T/o")" 1
  # backup.env se izvrsava kao shell i drzi token: upisiv grupi ili svetu se odbija (samo gde chmod ovde zaista postavlja bit).
  cp "$T/backup.env" "$T/perm.env"; chmod g+w "$T/perm.env"
  if [ "$(ls -ld "$T/perm.env" | cut -c6)" = w ]; then
    BACKUP_ENV="$T/perm.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a group-writable backup.env is refused" "$(grep -c 'must not be writable' "$T/o")" 1
    chmod g-w "$T/perm.env"; chmod o+w "$T/perm.env"
    BACKUP_ENV="$T/perm.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a world-writable backup.env is refused" "$(grep -c 'must not be writable' "$T/o")" 1
  else
    echo "skip backup.env permission test: chmod has no effect on this file system"
  fi
  # Istovremeno pokretanje tri pravog backupa nad zastarelim lockom: tacno jedan radi, ostala dva odbijena.
  mkdir -p "$T/local/.lock.d"; echo "999999 x:y" > "$T/local/.lock.d/pid"
  for w in 1 2 3; do sh "$HERE/backup.sh" > "$T/race$w.out" 2>&1 & done
  wait
  t "of three simultaneous backups exactly one runs" "$(cat "$T"/race?.out | grep -c 'BACKUP OK')" 1
  t "the other two are refused by the lock" "$(cat "$T"/race?.out | grep -c 'another backup')" 2
  # Istovremeno preuzimanje zastarelog locka: tacno jedan pobednik (drzi ga 3 s da ga drugi ne preuzmu kao mrtav).
  mkdir -p "$T/local/.lock.d"; echo "999999 x:y" > "$T/local/.lock.d/pid"
  for w in 1 2 3 4 5 6; do
    ( . "$HERE/lib.sh"; if acquire_lock "$T/local"; then echo won >> "$T/won.txt"; sleep 3; fi ) &
  done
  wait
  t "of six concurrent takeovers of a stale lock exactly one wins" "$(wc -l < "$T/won.txt" | tr -d ' ')" 1
  rm -rf "$T/local/.lock.d" "$T/won.txt"

  # Prekid usred rada: HUP ostavlja cist folder i nema plaintext-a.
  resetlogs
  FAKE_HANG=cp sh "$HERE/backup.sh" > "$T/o" 2>&1 &
  bp=$!; n=0
  while ! grep -q '^cp ' "$T/docker.log" && [ $n -lt 60 ]; do sleep 1; n=$((n + 1)); done
  t "the backup is really running when HUP arrives" "$(kill -0 $bp 2> /dev/null && echo yes)" yes
  t "the running backup holds the lock" "$([ -d "$T/local/.lock.d" ] && echo yes)" yes
  t "no plaintext dump or key anywhere under the backup folder while the run is in progress" "$(grep -rc 'PRIVATE-KEY-SECRET\|xxxxxxxx' "$T/local" | grep -vc ':0$')" 0
  kill -HUP $bp 2> /dev/null; wait $bp; rc=$?
  t "HUP stops the backup with exit 129" "$rc" 129
  t "HUP is reported as a failure" "$(grep -c 'BACKUP FAILED (exit 129)' "$T/o")" 1
  t "HUP leaves no work folder" "$(ls -a "$T/local" | grep -c '^\.work')" 0
  t "HUP leaves no lock" "$(ls -a "$T/local" | grep -c '^\.lock\.')" 0
  rm -rf "$T/local" "$T/remote"; resetlogs

  # Seme za retenciju: baza i kljucevi, daily 20 i weekly 12, lokalno i na Drive-u.
  mkdir -p "$T/local/daily" "$T/local/weekly" "$T/local/keys/daily" "$T/local/keys/weekly" "$T/remote/daily" "$T/remote/weekly" "$T/remote/keys/daily" "$T/remote/keys/weekly"
  i=1
  while [ $i -le 20 ]; do
    d=$(printf '202001%02dT000000Z' $i)
    for f in "local/daily/admin-central-$d.dump.age" "local/keys/daily/admin-central-keys-$d.tar.age" "remote/daily/admin-central-$d.dump.age" "remote/keys/daily/admin-central-keys-$d.tar.age"; do
      : > "$T/$f"; : > "$T/$f.sha256"
    done
    if [ $i -le 12 ]; then
      for f in "local/weekly/admin-central-$d.dump.age" "local/keys/weekly/admin-central-keys-$d.tar.age" "remote/weekly/admin-central-$d.dump.age" "remote/keys/weekly/admin-central-keys-$d.tar.age"; do
        : > "$T/$f"; : > "$T/$f.sha256"
      done
    fi
    i=$((i + 1))
  done
  cnt() { ls "$1" | grep -c "$2"; }
  # Tudji fajlovi i fajlovi druge vrste u istim folderima: retencija ne sme da dira nista sto nije admin-central-<UTC>.dump.age (+ .sha256).
  decoys="local/daily/other-20200101T000000Z.dump.age local/daily/notes.txt local/daily/admin-central-keys-20200101T000000Z.tar.age local/weekly/notes.txt local/weekly/other-20200101T000000Z.dump.age remote/daily/notes.txt remote/daily/other-20200101T000000Z.dump.age remote/weekly/other-20200101T000000Z.dump.age local/keys/daily/other-20200101T000000Z.tar.age remote/keys/weekly/notes.txt"
  for f in $decoys; do echo decoy > "$T/$f"; done
  # Na Drive-u se ne vidi nova kopija (lsf prazan): lokalno se brise, udaljeno se NE brise ni jedna kopija.
  FAKE_LSF_EMPTY=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "backup exits 0" "$rc" 0
  t "remote prune is skipped when the newest copy is not visible there (database)" "$(cnt "$T/remote/daily" '^admin-central-[0-9]*T[0-9]*Z\.dump\.age$')" 21
  t "remote prune is skipped when the newest copy is not visible there (keys)" "$(cnt "$T/remote/keys/daily" '^admin-central-keys-[0-9]*T[0-9]*Z\.tar\.age$')" 21
  t "the skip is reported" "$([ "$(grep -c 'remote prune skipped' "$T/o")" -ge 2 ] && echo yes)" yes
  sleep 1
  sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "second backup exits 0" "$rc" 0
  t "backup says BACKUP OK" "$(grep -c 'BACKUP OK' "$T/o")" 1
  t "age was never asked to decrypt and never got an identity" "$(grep -cE '(^| )(-d|-i)( |$)' "$T/age.log")" 0
  t "age always got the plaintext through stdin, never as a file" "$(cat "$T/age.bad" 2> /dev/null | wc -c | tr -d ' ')" 0
  t "plaintext was never found on disk under the backup folder at any step of the runs" "$(cat "$T/plaintext.seen" 2> /dev/null | wc -c | tr -d ' ')" 0
  t "the big dump (above the pipe buffer) went through both reads" "$(grep -c 'pg_dump' "$T/docker.log" | awk '{ print ($1 >= 4) ? "yes" : "no" }')" yes
  t "age got the normalized public recipients files" "$(grep -c -e '-R [^ ]*/rcpt\.db ' -e '-R [^ ]*/rcpt\.keys ' "$T/age.log")" 4
  for spec in local/daily:14:dump local/weekly:8:dump remote/daily:14:dump remote/weekly:8:dump local/keys/daily:14:tar local/keys/weekly:8:tar remote/keys/daily:14:tar remote/keys/weekly:8:tar; do
    d=${spec%%:*}; r=${spec#*:}; n=${r%%:*}; k=${r#*:}
    pre=admin-central-; [ "$k" != tar ] || pre=admin-central-keys-
    t "retention keeps $n in $d" "$(cnt "$T/$d" "^${pre}[0-9]*T[0-9]*Z\.$k\.age\$")" "$n"
    t "retention keeps $n checksums in $d" "$(cnt "$T/$d" '\.sha256$')" "$n"
  done
  for f in $decoys; do t "foreign file $f survives retention" "$([ -e "$T/$f" ] && echo yes)" yes; done
  new=$(ls "$T/local/daily" | grep '^admin-central-[0-9].*\.dump\.age$' | sort | tail -n 1)
  knew=$(ls "$T/local/keys/daily" | grep '^admin-central-keys-.*\.tar\.age$' | sort | tail -n 1)
  t "new dump has a UTC name" "$(printf '%s' "$new" | grep -c '^admin-central-20[2-9][0-9][01][0-9][0-3][0-9]T[0-9]\{6\}Z\.dump\.age$')" 1
  t "new key archive has a UTC name" "$(printf '%s' "$knew" | grep -c '^admin-central-keys-20[2-9][0-9][01][0-9][0-3][0-9]T[0-9]\{6\}Z\.tar\.age$')" 1
  t "dump reached the remote with its checksum" "$(ls "$T/remote/daily" | grep -c "^$new")" 2
  t "key archive reached the keys folder with its checksum" "$(ls "$T/remote/keys/daily" | grep -c "^$knew")" 2
  t "key archive did not land in the database folder" "$(ls "$T/remote/daily" | grep -c 'keys')" 0
  t "dump checksum matches" "$(cd "$T/remote/daily" && sha256sum -c "$new.sha256" > /dev/null 2>&1 && echo ok)" ok
  t "keys checksum matches" "$(cd "$T/remote/keys/daily" && sha256sum -c "$knew.sha256" > /dev/null 2>&1 && echo ok)" ok
  t "remote dump opens with the database identity" "$(age -d -i "$T/id_db" "$T/remote/daily/$new" | wc -c | tr -d ' ')" 100000
  t "remote key archive lists k1.pem with the keys identity" "$(age -d -i "$T/id_keys" "$T/remote/keys/daily/$knew" | tar -tf - | grep -c 'k1\.pem$')" 1
  t "the encrypted key archive holds the private key PEM (header only checked)" "$(age -d -i "$T/id_keys" "$T/remote/keys/daily/$knew" | tar -xOf - keys/k1.pem | head -n 1)" "-----BEGIN PRIVATE KEY-----"
  t "the database identity does not open the key archive" "$(age -d -i "$T/id_db" "$T/remote/keys/daily/$knew" 2> /dev/null | tar -tf - 2> /dev/null | grep -c 'k1\.pem$')" 0
  t "no private key text on the remote" "$(grep -rc PRIVATE-KEY-SECRET "$T/remote" | grep -vc ':0$')" 0
  t "no private key text in the local copies" "$(grep -rc PRIVATE-KEY-SECRET "$T/local" | grep -vc ':0$')" 0
  t "no private key text in the log" "$(grep -c PRIVATE-KEY-SECRET "$T/o")" 0
  t "no identity file on the remote" "$(ls -R "$T/remote" | grep -c 'id_')" 0
  t "no plaintext work dir is left" "$(ls -a "$T/local" | grep -c '^\.work')" 0

  # Neuspeh: nijedna nova kopija, jasna poruka, bez ostataka. Sve provere izlaza se dokazuju laznim pg_dump-om.
  # Pokrece se posle restore testova, jer mutacije i neuspesi ostavljaju kopije koje restore testovi ne treba da uzmu.
  failure_scenarios() {
  before=$(ls "$T/local/daily" "$T/local/keys/daily" | wc -l | tr -d ' ')
  FAKE_DUMP_FAIL=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; t "failed pg_dump exits non-zero" "$(grep -c 'pg_dump failed\|cannot read the dump' "$T/o")" 1
  for b in 0 10; do
    FAKE_DUMP_BYTES=$b sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a dump of $b bytes is refused as too small" "$(grep -c 'suspiciously small' "$T/o")" 1
  done
  FAKE_TOC_MISSING=license sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a dump without the license table is refused" "$(grep -c 'no TABLE DATA entry for license' "$T/o")" 1
  FAKE_AGE_BADHEADER=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; t "output that is not an age file is refused" "$(grep -c 'is not an age file' "$T/o")" 1
  FAKE_IDS="k1 k2" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a key listed in the database but missing in the archive is refused" "$(grep -c 'no k2.pem' "$T/o")" 1
  FAKE_IDS="" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "no signing_key rows is refused" "$(grep -c 'signing_key has no rows' "$T/o")" 1
  FAKE_TOC_MISSING=signing_key sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a dump without the signing_key table is refused" "$(grep -c 'no TABLE DATA entry for signing_key' "$T/o")" 1
  FAKE_KEYS_DIR="$T/keys_empty" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "an empty .pem is refused" "$(grep -c 'empty or is not a private key PEM' "$T/o")" 1
  FAKE_KEYS_DIR="$T/keys_bad" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a .pem without the PEM header is refused" "$(grep -c 'empty or is not a private key PEM' "$T/o")" 1
  FAKE_KEYS_DIR="$T/keys_cert" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a CERTIFICATE (not PRIVATE KEY) PEM is refused" "$(grep -c 'empty or is not a private key PEM' "$T/o")" 1
  t "no signing key content in the failure log" "$(grep -c 'not a pem\|PRIVATE-KEY-SECRET' "$T/o")" 0
  # Drugi poziv pg_dump-a i docker cp-a (sifrovanje) ili prvi (provera) pada: svaka oznaka greske mora da okine.
  resetlogs; FAKE_AGE_FAIL=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a failing age step is reported as such" "$(grep -c 'age failed on the dump' "$T/o")" 1
  # Backup koji preskace sifrovanje (cat umesto age) ne sme da prodje: guard zaglavlja i velicine to hvata.
  mutant 's#"\$AGE" -R "\$TMP/rcpt.db" -o "\$TMP/\$NAME"#cat > "$TMP/$NAME"#' backup.sh
  resetlogs; sleep 1; sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "a backup that skips age (plain copy instead) is refused" "$(grep -c 'is not an age file' "$T/o")" 1
  resetlogs; FAKE_DUMP_FAIL_AT=2 sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a failing second pg_dump (encryption pass) is caught" "$(grep -c 'pg_dump failed during encryption' "$T/o")" 1
  resetlogs; FAKE_CP_FAIL_AT=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a failing first docker cp (listing pass) is caught" "$(grep -c 'docker cp of the signing keys failed' "$T/o")" 1
  resetlogs; FAKE_CP_FAIL_AT=3 sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a failing last docker cp (encryption pass) is caught" "$(grep -c 'docker cp of the signing keys failed during encryption' "$T/o")" 1
  resetlogs
  t "failures leave no new file" "$(ls "$T/local/daily" "$T/local/keys/daily" | wc -l | tr -d ' ')" "$before"
  t "failed runs leave no work dir" "$(ls -a "$T/local" | grep -c '^\.work')" 0
  t "no Telegram call without a token" "$(wc -c < "$T/curl.args" | tr -d ' ')" 0
  # Mutacije: bez zastite, isti lazni izlaz prolazi.
  mutant 's/^  \[ "\$(wc -c < "\$TMP\/\$n")" -gt .*$/  true/' backup.sh
  sleep 1; FAKE_DUMP_BYTES=10 sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the size guard accepts a tiny dump (test is live)" $? 0
  mutant 's/^  \[ "\$(head -c 21 .*$/  true/' backup.sh
  sleep 1; FAKE_AGE_BADHEADER=1 sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the header guard accepts garbage (test is live)" $? 0
  mutant 's/^  is_private_pem .*$/  true/' backup.sh
  sleep 1; FAKE_KEYS_DIR="$T/keys_empty" sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the PEM guard accepts an empty .pem (test is live)" $? 0
  # SIGPIPE: bez "&& cat" pg_restore -l izlazi posle TOC-a, a veliki pg_dump (iznad cevi) pada na svakom backupu.
  mutant 's# \&\& cat > /dev/null##' backup.sh
  # 400000 B: Linux cev drzi 64 KB, ali Git sh/MSYS cev drzi vise od 100000 B, pa SIGPIPE tu stize tek iznad toga.
  resetlogs; sleep 1; FAKE_DUMP_BYTES=400000 sh "$HERE/backup.sh" > "$T/o" 2>&1; t "the real script backs up a dump far above the pipe buffer" "$(grep -c 'BACKUP OK' "$T/o")" 1
  resetlogs; sleep 1; FAKE_DUMP_BYTES=400000 sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the drain after pg_restore -l fails on a big dump (test is live)" "$(grep -c 'pg_dump failed' "$T/o")" 1
  resetlogs; sleep 1; FAKE_DUMP_BYTES=2000 sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "the same mutant passes a dump smaller than the pipe (why a big fake dump is needed)" $? 0
  # Plaintext na disku: mutant koji dump upise u fajl i daje ga age-u kao ulazni fajl mora da okine oba detektora.
  : > "$T/plaintext.seen"; rm -f "$T/age.bad"
  mutant 's#^( dump || : > "\$TMP/dump_failed2" ) | "\$AGE" -R "\$TMP/rcpt.db" -o "\$TMP/\$NAME"#dump > "$TMP/plain.dump"; "$AGE" -R "$TMP/rcpt.db" -o "$TMP/$NAME" "$TMP/plain.dump"#' backup.sh
  resetlogs; sleep 1; sh "$T/mut/backup.sh" > "$T/o" 2>&1
  t "mutant that writes the dump to disk is caught: age got a file (test is live)" "$([ -s "$T/age.bad" ] && echo yes)" yes
  t "mutant that writes the dump to disk is caught: plaintext found under the backup folder (test is live)" "$([ -s "$T/plaintext.seen" ] && echo yes)" yes
  : > "$T/plaintext.seen"; rm -f "$T/age.bad"

  # Greske uploada i provere: ne prolaze, i nista se ne brise. Mutacije dokazuju da su testovi zivi.
  sleep 1
  FAKE_COPY_FAIL=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a failed upload exits non-zero with a clear message" "$(grep -c 'upload of .* failed' "$T/o")" 1
  t "a failed upload prunes nothing" "$(grep -c 'prune' "$T/o")" 0
  sleep 1
  FAKE_CORRUPT=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a remote copy that differs exits non-zero with a clear message" "$(grep -c 'differs from local' "$T/o")" 1
  t "a failed check prunes nothing" "$(grep -c 'prune' "$T/o")" 0
  t "a failed upload or check sends no OK" "$(grep -c 'BACKUP OK' "$T/o")" 0
  mutant 's/ || fail "upload of \$3 to \$t failed"/ || true/' backup.sh
  sleep 1; FAKE_COPY_FAIL=1 sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the upload guard passes (test is live)" $? 0
  mutant 's/ || fail "remote copy of \$3 in \$t differs from local"/ || true/' backup.sh
  sleep 1; FAKE_CORRUPT=1 sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the check guard passes (test is live)" $? 0
  # KEEP minimum: bez provere KEEP_DAILY=0 brise i najnoviju kopiju (old_backups 0 vraca sve). Mutant to dokazuje, pa je test odbijanja zivo.
  mutant 's/^  positive_int "\$v" .*$/  true/' backup.sh
  envwith KEEP_DAILY 0 keep0.env
  sleep 1; BACKUP_ENV="$T/keep0.env" sh "$T/mut/backup.sh" > "$T/o" 2>&1
  t "mutant without the KEEP guard deletes every local copy, newest included (test is live)" "$(ls "$T/local/daily" | grep -c '^admin-central-[0-9].*\.dump\.age$')" 0
  }

  # 6. restore-test.sh (baza): privatna baza se pravi i brise, identity samo kroz stdin (AGE_IDENTITY=-)
  dbid() { printf 'AGE-SECRET-KEY-dbrecipient\n'; }
  keyid() { printf 'AGE-SECRET-KEY-keysrecipient\n'; }
  resetlogs; : > "$T/plaintext.seen"
  dbid | sh "$HERE/restore-test.sh" local > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "database restore test from the local copy passes" "$rc" 0
  t "the first docker call clears a leftover temporary database" "$(sed -n 1p "$T/docker.log" | grep -c 'dropdb -U u --if-exists proddb_restoretest$')" 1
  dbid | sh "$HERE/restore-test.sh" > "$T/o" 2>&1; t "database restore test from the remote copy passes" $? 0
  t "it says RESTORE TEST OK" "$(grep -c 'RESTORE TEST OK' "$T/o")" 1
  t "it creates only the temporary database" "$(grep -c 'createdb -U u proddb_restoretest$' "$T/docker.log")" 2
  t "it never creates the production database" "$(grep -c 'createdb -U u proddb$' "$T/docker.log")" 0
  t "it drops the temporary database at start and end of every run" "$(grep -c 'dropdb -U u --if-exists proddb_restoretest$' "$T/docker.log")" 4
  t "it never drops the production database" "$(grep -c 'dropdb.* proddb$' "$T/docker.log")" 0
  t "it prints no key content" "$(grep -c 'PRIVATE-KEY-SECRET\|AGE-SECRET-KEY' "$T/o")" 0
  keyid | sh "$HERE/restore-test.sh" > "$T/o" 2>&1; t "the keys identity cannot restore the database: the cause is decryption, not pg_restore" "$(grep -c 'decryption failed' "$T/o")" 1
  t "the wrong identity is not reported as a pg_restore failure" "$(grep -c 'pg_restore failed' "$T/o")" 0
  t "a failed restore still drops the temporary database" "$(grep -c 'dropdb -U u --if-exists proddb_restoretest$' "$T/docker.log")" 6
  t "database restore leaves no plaintext or work dir" "$(ls -a "$T/local" | grep -c '^\.restore')" 0
  t "database restore leaves no lock" "$(ls -a "$T/local" | grep -c '^\.lock\.d')" 0
  t "database restore never put plaintext on disk (backup folder and TMPDIR scanned after every decryption)" "$(wc -c < "$T/plaintext.seen" | tr -d ' ')" 0

  # 7. restore-test-keys.sh (ne zove docker: sve ide kroz age, tar i cev)
  : > "$T/plaintext.seen"; : > "$T/docker.log"
  keyid | EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" local > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "keys restore test from the local copy passes" "$rc" 0
  keyid | EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "keys restore test from the remote copy passes" $? 0
  t "it reports the key it found" "$(grep -c 'found k1.pem' "$T/o")" 1
  t "it prints no key content" "$(grep -c 'PRIVATE-KEY-SECRET\|AGE-SECRET-KEY' "$T/o")" 0
  echo k1 > "$T/expected.txt"; keyid | EXPECTED_KEY_ID_FILE="$T/expected.txt" sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "the expected key id can come from a file" $? 0
  keyid | EXPECTED_KEY_ID=k9 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "an active key_id missing from the archive fails" "$(grep -c 'k9.pem is not in the archive' "$T/o")" 1
  keyid | sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "no expected key_id fails" "$(grep -c 'set EXPECTED_KEY_ID' "$T/o")" 1
  dbid | EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "the database identity cannot open the keys archive" "$(grep -c 'decryption failed' "$T/o")" 1
  env -u AGE_IDENTITY EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "keys restore test without an identity refuses" "$(nz $?)" yes
  t "the keys restore test never calls docker" "$(wc -c < "$T/docker.log" | tr -d ' ')" 0
  t "the keys restore never put plaintext on disk (backup folder and TMPDIR scanned after every decryption)" "$(wc -c < "$T/plaintext.seen" | tr -d ' ')" 0
  # rclone (sifrovana konfiguracija) moze da pojede stdin; identity sa stdin-a mora da preziveli remote preuzimanje.
  keyid | FAKE_RCLONE_EATS_STDIN=1 EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "the keys identity from stdin survives a remote download by an rclone that reads stdin" $? 0
  dbid | FAKE_RCLONE_EATS_STDIN=1 sh "$HERE/restore-test.sh" > "$T/o" 2>&1; t "the database identity from stdin survives a remote download by an rclone that reads stdin" $? 0
  # Mutanti: restore koji dekriptuje u FAJL na disku mora da okine detektor plaintext-a (inace gornje tvrdnje nista ne dokazuju).
  : > "$T/plaintext.seen"
  mutant 's#^( "\$AGE" -d -i "\$AGE_IDENTITY" "\$TMP/\$NAME" || : > "\$TMP/decfail" ) |$#"$AGE" -d -i "$AGE_IDENTITY" "$TMP/$NAME" > "$TMP/plain.dump" || : > "$TMP/decfail"; cat "$TMP/plain.dump" |#' restore-test.sh
  dbid | sh "$T/mut/restore-test.sh" local > "$T/o" 2>&1
  t "mutant restore-test.sh that decrypts into a file is caught (test is live)" "$([ -s "$T/plaintext.seen" ] && echo yes)" yes
  : > "$T/plaintext.seen"
  mutant 's#^( "\$AGE" -d -i "\$AGE_IDENTITY" "\$TMP/\$NAME" || : > "\$TMP/decfail" ) | drain_after tar -tf - \(.*\)$#"$AGE" -d -i "$AGE_IDENTITY" "$TMP/$NAME" > "$TMP/k.tar" || : > "$TMP/decfail"; drain_after tar -tf - < "$TMP/k.tar" \1#' restore-test-keys.sh
  keyid | EXPECTED_KEY_ID=k1 sh "$T/mut/restore-test-keys.sh" local > "$T/o" 2>&1
  t "mutant restore-test-keys.sh that decrypts into a file is caught (test is live)" "$([ -s "$T/plaintext.seen" ] && echo yes)" yes
  : > "$T/plaintext.seen"
  printf 'X' >> "$T/remote/keys/daily/$knew"
  keyid | EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "a damaged remote copy fails the sha256 check" "$(grep -c 'sha256 does not match' "$T/o")" 1
  t "keys restore leaves no plaintext work dir" "$(ls -a "$T/local" | grep -c '^\.restore')" 0
  t "no identity copy anywhere under the backup folder" "$(ls -R "$T/local" | grep -c 'id_\|identity')" 0

  failure_scenarios

  # 8. Telegram: token ide kroz stdin, nikad u argumente ni u log
  printf 'TELEGRAM_BOT_TOKEN=secrettoken123\nTELEGRAM_CHAT_ID=42\n' >> "$T/backup.env"
  FAKE_DUMP_FAIL=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; t "failure with a token exits non-zero" "$(grep -c 'BACKUP FAILED' "$T/o")" 1
  t "Telegram alarm is sent once" "$(wc -l < "$T/curl.args" | tr -d ' ')" 1
  t "token is not on the curl command line" "$(grep -c secrettoken123 "$T/curl.args")" 0
  t "token is not in the log" "$(grep -c secrettoken123 "$T/o")" 0
  sleep 1; sh "$HERE/backup.sh" > "$T/o" 2>&1; t "success with a token exits 0" $? 0
  t "success sends no alarm" "$(wc -l < "$T/curl.args" | tr -d ' ')" 1
  # Alarm koji ne moze da se posalje ne sme da promeni ishod: izlazni kod ostaje kod prave greske.
  FAKE_CURL_FAIL=1 FAKE_DUMP_FAIL=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?
  t "a failing Telegram delivery keeps the original exit code" "$rc" 1
  t "a failing Telegram delivery is only a warning" "$(grep -c 'telegram alarm was not delivered' "$T/o")" 1
  t "the real failure is still reported" "$(grep -c 'BACKUP FAILED' "$T/o")" 1
else
  echo "skip backup.sh flow: tar or sha256sum missing"
fi

echo "$ok passed, $bad failed"; [ "$bad" -eq 0 ]
