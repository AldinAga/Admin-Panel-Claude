#!/bin/sh
# Test skripti bez Docker-a i bez mreze: sintaksa (shellcheck ako postoji, inace sh -n), grep provere (nema
# openssl-a, privatni kljuc nigde u komandama, plaintext nikad na disku), odbijanje produkcione baze i zajednickog
# primaoca, tok backup.sh, restore-test.sh i restore-test-keys.sh sa LAZNIM docker, age, rclone i curl (pravi tar
# i sha256sum). Zastite se dokazuju mutacijama: kad se zastita ukloni iz kopije skripte, odgovarajuci test mora da
# prestane da odbija. Lazni age je ROT13 sa zaglavljem i proverom para primalac/identity; test NE dokazuje da pravi
# age, rclone i Postgres rade kao lazni. To dokazuju prvi pravi backup i oba restore testa na serveru.
#   sh infra/production/backup/test.sh        (ili: pnpm run test:backup iz korena repoa)
# shellcheck disable=SC2010,SC2209,SC1090  # ls|grep over names this test creates; FAKE_HANG=cp is an env assignment for sh; nofind sources a path given at run time
set -u
# backup.env se pravi iz ovog testa: sa umask 002 bi bio upisiv grupi i load_env bi ga odbio.
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); [ -n "$T" ] && [ -d "$T" ] || { echo "mktemp failed"; exit 1; }; trap 'rm -rf "$T"' EXIT
# Git for Windows: izvrsni fajlovi ne vole /tmp putanje, pa se u fajlovima koristi Windows oblik (na NAS-u cygpath ne postoji).
TP=$T
if command -v cygpath > /dev/null 2>&1; then T=$(cygpath -m "$T"); fi
ok=0; bad=0
t() { if [ "$2" = "$3" ]; then ok=$((ok + 1)); echo "ok   $1"; else bad=$((bad + 1)); echo "FAIL $1 (got '$2', want '$3')"; fi; }
nz() { if [ "$1" -ne 0 ]; then echo yes; else echo no; fi; }
SCRIPTS="backup.sh restore-test.sh restore-test-keys.sh lib.sh"

# 1. Sintaksa
# U CI-ju (CI je postavljen) shellcheck mora da postoji, a preskakanje delova testa je greska, ne preskok.
if [ -n "${CI:-}" ] && ! command -v shellcheck > /dev/null 2>&1; then bad=$((bad + 1)); echo "FAIL shellcheck is required when CI is set"; fi
for f in lib.sh backup.sh restore-test.sh restore-test-keys.sh test.sh; do
  if command -v shellcheck > /dev/null 2>&1; then shellcheck -s sh -S warning "$HERE/$f" > "$T/o" 2>&1; rc=$?; else sh -n "$HERE/$f" > "$T/o" 2>&1; rc=$?; fi
  [ "$rc" -eq 0 ] || cat "$T/o"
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

t "restore scripts have no cat, tee or dd except the expected key id file" "$(cd "$HERE" && grep -hE '(^|[^a-z_])(cat|tee|dd) ' restore-test.sh restore-test-keys.sh | grep -vc 'EXPECTED_KEY_ID_FILE')" 0
t "errors of find -mmin are not hidden in lib.sh" "$(cd "$HERE" && grep -h 'find' lib.sh | grep 'mmin' | grep -c '2> /dev/null')" 0

# Samoprovera: nijedan red ne sme da ima dva t-poziva (zalepljen "t" iza "$? 0" se tiho ne izvrsava kao provera). Mutant: red sa dva poziva.
glued_t() { awk '{ n = gsub(/(^|[ \t;])t "/, "&"); if (n > 1) c++ } END { print c + 0 }' "$1"; }
t "no line of test.sh holds two t calls" "$(glued_t "$HERE/test.sh")" 0
gl='t "'; printf 'x; %sa" 0  %sb" 0\n' "$gl" "$gl" > "$T/glued.txt"
t "the glued-t detector sees a glued line (test is live)" "$(glued_t "$T/glued.txt")" 1
printf 'x; %sa" 0\n%sb" 0\n' "$gl" "$gl" > "$T/glued.txt"
t "the glued-t detector accepts separate lines" "$(glued_t "$T/glued.txt")" 0
# 3. Lazni alati
mkdir -p "$T/bin" "$T/remote" "$T/local" "$T/cwd" "$T/keys/keys" "$T/keys_empty/keys" "$T/keys_bad/keys" "$T/keys_cert/keys"
# Detektor plaintext-a koji koriste svi lazni alati: dump (x), sadrzaj .pem i privatni age kljuc ne smeju da se nadju
# u radnom folderu, u TMPDIR ni u cwd. Zove se u vise tacaka: posle dekripcije (age), posle potrosaca (tar, pg_restore).
cat > "$T/scan.sh" <<'EOF'
scan_plain() { grep -rlE 'PRIVATE-KEY-SECRET|AGE-SECRET-KEY|x{64}' "$FAKE/local" "$FAKE/tmpwork" "$FAKE/cwd" >> "$FAKE/plaintext.seen" 2> /dev/null || true; }
EOF
printf -- '-----BEGIN PRIVATE KEY-----\nPRIVATE-KEY-SECRET\n-----END PRIVATE KEY-----\n' > "$T/keys/keys/k1.pem"
printf -- '-----BEGIN CERTIFICATE-----\nPRIVATE-KEY-SECRET\n-----END CERTIFICATE-----\n' > "$T/keys_cert/keys/k1.pem"
: > "$T/keys_empty/keys/k1.pem"
echo 'this is not a pem' > "$T/keys_bad/keys/k1.pem"
cat > "$T/bin/docker" <<'EOF'
#!/bin/sh
echo "$*" >> "$FAKE/docker.log"
# Svaki poziv trazi plaintext (znaci dump ili sadrzaj .pem) bilo gde pod BACKUP_DIR: backup ga ne sme nigde da upise.
. "$FAKE/scan.sh"; scan_plain
# Redni broj poziva (pg_dump, cp), da test moze da obori samo drugi poziv.
bump() { n=$(cat "$FAKE/cnt.$1" 2> /dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE/cnt.$1"; echo "$n"; }
case "$*" in
  *pg_dump*) n=$(bump dump); [ -z "${FAKE_DUMP_FAIL:-}" ] || exit 1; [ "${FAKE_DUMP_FAIL_AT:-0}" != "$n" ] || exit 1
             head -c "${FAKE_DUMP_BYTES:-100000}" /dev/zero | tr '\0' x ;;
  # pg_restore -l cita samo pocetak (TOC) i izlazi. Tek "&& cat" iz backup.sh cita ostatak. Bez toga pisac dobija SIGPIPE.
  *"pg_restore -l"*) head -c 100 > /dev/null; for t in schema_migrations installation subscription license signing_key key_set; do [ "$t" = "${FAKE_TOC_MISSING:-}" ] || echo "1; 0 0 TABLE DATA public $t postgres"; done
                     case "$*" in *"&& cat"*) cat > /dev/null ;; esac ;;
  # Pravi pg_restore cita ceo ulaz, a na praznom (age nije dao nista) javlja gresku.
  # Posle potrosnje ulaza se opet trazi plaintext: pisac je mozda tek tada (tee) upisao dump na disk. FAKE_RESTORE_FAIL: ulaz je
  # procitan i dekriptovan, a pg_restore ipak pada.
  *pg_restore*) [ "${FAKE_HANG:-}" != pg_restore ] || { : > "$FAKE/hang.pg_restore"; sleep 4; }
                bytes=$(cat | wc -c | tr -d ' '); scan_plain
                [ "$bytes" -gt 0 ] || exit 1; [ -z "${FAKE_RESTORE_FAIL:-}" ] || exit 1 ;;
  cp*) n=$(bump cp); [ "${FAKE_HANG:-}" != cp ] || sleep 4; [ "${FAKE_CP_FAIL_AT:-0}" != "$n" ] || exit 1; tar -C "${FAKE_KEYS_DIR:-$FAKE/keys}" -cf - keys ;;
  *"select key_id"*) echo "${FAKE_IDS-k1}" ;;
  # Broj redova: FAKE_R_<tabela> za privremenu bazu (ime sa _restoretest), FAKE_L_<tabela> za zivu; podrazumevano 3.
  *"count(*)"*) for tbl; do :; done; tbl=${tbl##* }
                case "$*" in *_restoretest*) eval "v=\${FAKE_R_$tbl:-3}" ;; *) eval "v=\${FAKE_L_$tbl:-3}" ;; esac; echo "$v" ;;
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
  # Posle dekripcije: nijedan fajl pod BACKUP_DIR, TMPDIR ni cwd ne sme da sadrzi plaintext (dump, kljuc, privatni age kljuc). Cev ga ne ostavlja.
  . "$FAKE/scan.sh"; scan_plain
  exit 0
else
  [ -z "${FAKE_AGE_FAIL:-}" ] || { cat > /dev/null; exit 1; }
  # Plaintext mora stici kroz stdin (cev). Ulazni fajl bi znacio da je plaintext stajao na disku.
  [ -z "$in" ] || echo "FILEINPUT $in" >> "$FAKE/age.bad"
  . "$FAKE/scan.sh"; scan_plain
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
in=$(cat); echo "$*" >> "$FAKE/curl.args"; echo "$in" >> "$FAKE/curl.stdin"
[ -z "${FAKE_CURL_FAIL:-}" ] || exit 22
# Pravi curl -S pominje URL u gresci: lazni to radi samo za ping, da test vidi da skripta tu gresku odbacuje.
case $in in *ping.example.invalid*) [ -z "${FAKE_PING_FAIL:-}" ] || { echo "curl: (22) The requested URL returned error: $in"; echo "curl: (22) $in" >&2; exit 22; } ;; esac
EOF
# Omotac oko pravog tara: posle svakog tar poziva (potrosac dekriptovanog toka) opet trazi plaintext, jer pisac ispred njega
# (tee) upise tek dok tar cita, posle skeniranja koje radi age. FAKE_HANG=tar daje tacku za HUP test restore-test-keys.sh.
cat > "$T/bin/tar" <<'EOF'
#!/bin/sh
[ "${FAKE_HANG:-}" != tar ] || { : > "$FAKE/hang.tar"; sleep 4; }
"$FAKE_REALTAR" "$@"; rc=$?
. "$FAKE/scan.sh"; scan_plain
exit $rc
EOF
FAKE_REALTAR=$(command -v tar || true); export FAKE_REALTAR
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
# Skripte rade iz $T/cwd (detektor gleda i cwd: tar -x bi ovde ostavio kljuceve). Na kraju se trazi plaintext i izvan
# privremenih foldera testa: /tmp, /dev/shm i ~/.cache (fajlovi novi od oznake). Skripte ne koriste ni jedan od njih.
cd "$T/cwd" || exit 1
touch "$TP/marker"
outside_scan() {
  # Preskace se (1) fajl u folderu drugog pokretanja ovog testa (ima svoj scan.sh, a njegovi lazni kljucevi i identity su namerno
  # plaintext) i (2) kopija ovog izvora ili njegovog ispisa (sadrzi sam regularni izraz). Pravi plaintext ne sadrzi ni jedno ni drugo.
  { find /tmp /dev/shm "$HOME/.cache" -maxdepth 2 -type f -newer "$TP/marker" 2> /dev/null | grep -v "^$TP/" | while read -r f; do
    [ ! -e "$(dirname "$f")/scan.sh" ] || continue
    ! grep -qF 'PRIVATE-KEY-SECRET|AGE-SECRET-KEY' "$f" 2> /dev/null || continue
    grep -lE 'PRIVATE-KEY-SECRET|AGE-SECRET-KEY-(db|keys)recipient|x{64}' "$f" 2> /dev/null || true
  done; } > "$T/outside.seen"
  wc -c < "$T/outside.seen" | tr -d ' '
}
resetlogs() { : > "$T/docker.log"; : > "$T/rclone.log"; : > "$T/curl.args"; : > "$T/curl.stdin"; : > "$T/age.log"; rm -f "$T"/cnt.*; }
resetlogs
envwith() { sed "s#^$1=.*#$1=$2#" "$T/backup.env" > "$T/$3"; }
# rmtree: rm -rf samo za neprazan, citiran folder ISPOD $T (nikad prazna putanja, nikad koren ni ceo $T).
rmtree() { case $1 in "$T"/?*) rm -rf "$1" ;; *) bad=$((bad + 1)); echo "FAIL rmtree refuses '$1'" ;; esac; }
mutant() { rmtree "$T/mut"; cp -r "$HERE" "$T/mut"; sed -i "$1" "$T/mut/$2"; }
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

# 4b. lib.sh bez docker-a: dozvole fajla, root, KEEP granice, release_lock, find -mmin
lib() { ( . "$HERE/lib.sh"; "$@" ); }
t "mode_gw sees group write" "$(lib mode_gw -rw-rw-r-- && echo y)" y
t "mode_gw sees world write" "$(lib mode_gw -rw-r--rw- && echo y)" y
t "mode_gw ignores a read-only 644 file" "$(lib mode_gw -rw-r--r-- || echo n)" n
t "mode_private accepts 600" "$(lib mode_private -rw------- && echo y)" y
for m in -rw-r----- -rw----r-- -rw-r--r-- -rwxrwxrwx; do t "mode_private refuses $m (a token must not be readable by others)" "$(lib mode_private "$m" || echo n)" n; done
mutant 's/^mode_private() .*$/mode_private() { true; }/' lib.sh
t "mutant mode_private that accepts everything is caught (test is live)" "$( ( . "$T/mut/lib.sh"; mode_private -rw-r--r-- && echo y ) )" y
for spec in 1:1 9999:9999 10000:9999 999999999: 1000000000: 0: 08: 12a: -1:; do
  v=${spec%%:*}; mx=${spec#*:}
  if [ "$v" = 10000 ] || [ "$v" = 1000000000 ] || [ "$v" = 0 ] || [ "$v" = 08 ] || [ "$v" = 12a ] || [ "$v" = -1 ]; then want=n; else want=y; fi
  if [ -n "$mx" ]; then got=$(lib positive_int "$v" "$mx" && echo y || echo n); else got=$(lib positive_int "$v" && echo y || echo n); fi
  t "positive_int '$v' max '$mx'" "$got" "$want"
done
# Kao root alati iz okruzenja (sudo env DOCKER=/tmp/x sh ...) se ne biraju: DOCKER, AGE, RCLONE se brisu iz okruzenja, PATH je fiksan.
rootenv() { rv=$1; ( . "$HERE/lib.sh"; is_root() { return "$rv"; }; DOCKER=/evil; AGE=/evil; RCLONE=/evil; export DOCKER AGE RCLONE; load_env "$T/backup.env"; echo "${DOCKER:-unset} ${AGE:-unset} ${RCLONE:-unset}" ); }
t "as root DOCKER, AGE and RCLONE from the environment are ignored" "$(rootenv 0)" "unset unset unset"
t "as root PATH is fixed" "$( ( . "$HERE/lib.sh"; is_root() { return 0; }; PATH="/evil:$PATH"; load_env "$T/backup.env"; case $PATH in /evil*) echo evil ;; *) echo fixed ;; esac ) )" fixed
t "a normal user keeps DOCKER, AGE and RCLONE from the environment (the tests rely on it)" "$(rootenv 1)" "/evil /evil /evil"
mutant '/^  unset DOCKER AGE RCLONE$/d' lib.sh
t "mutant that keeps the environment tools as root is caught (test is live)" "$( ( . "$T/mut/lib.sh"; is_root() { return 0; }; DOCKER=/evil; export DOCKER; load_env "$T/backup.env"; echo "${DOCKER:-unset}" ) )" /evil
# Kao root svaki alat mora da pripada rootu i da nije upisiv drugima (ovde: samo gde chmod zaista postavlja bit).
cp "$T/bin/age" "$T/tool_gw"; chmod 755 "$T/tool_gw"; chmod o+w "$T/tool_gw"
if [ "$(ls -ld "$T/tool_gw" | cut -c9)" = w ]; then
  t "as root a tool writable by others is refused" "$( ( . "$HERE/lib.sh"; is_root() { return 0; }; fail() { echo "refused: $*"; exit 1; }; check_tools "$T/tool_gw" ) | grep -c 'must not be writable' )" 1
  mutant 's/^    if mode_gw .*_p.*$/    :/' lib.sh
  t "mutant check_tools accepts a tool writable by others (test is live)" "$( ( . "$T/mut/lib.sh"; is_root() { return 0; }; fail() { echo "refused: $*"; exit 1; }; check_tools "$T/tool_gw" ) | grep -c refused )" 0
else
  [ -z "${CI:-}" ] || { bad=$((bad + 1)); echo "FAIL chmod has no effect and CI is set: the check_tools test cannot run"; }
  echo "skip check_tools permission test: chmod has no effect on this file system"
fi
t "as root a normal tool passes check_tools" "$( ( . "$HERE/lib.sh"; is_root() { return 0; }; fail() { echo "refused: $*"; exit 1; }; check_tools "$T/bin/docker" "tool-that-does-not-exist" ) 2>&1 )" ""
t "a normal user is not checked by check_tools" "$( ( . "$HERE/lib.sh"; is_root() { return 1; }; fail() { echo "refused: $*"; exit 1; }; check_tools "$T/tool_gw" ) 2>&1 )" ""
# Preflight blok: stoji na pocetku svake skripte, pre svakog spoljnog programa i pre ucitavanja lib.sh. Test pokrece CELE skripte kao
# "root": u kopiji skripte se _pf_id (id) i _pf_ls (ls) menjaju lazjacima (to su promenljive u samoj skripti, ne cita ih iz okruzenja).
# Nijedna funkcija provere se ne zamenjuje, pa mutant koji izbaci poziv provere obara test.
cat > "$T/fakeid" <<'EOF'
#!/bin/sh
echo "${FAKE_UID:-0}"
EOF
cat > "$T/fakels" <<'EOF'
#!/bin/sh
for a; do p=$a; done
case $p in */lib.sh) echo "$FLS_LIB $p" ;; *.sh) echo "$FLS_SCRIPT $p" ;; *) echo "$FLS_DIR $p" ;; esac
EOF
chmod +x "$T/fakeid" "$T/fakels"
OKM='-rwxr-xr-x 1 0 0 0 Jan 1 00:00'
pfs_prepare() { # $1 = folder sa skriptama (pravi ili mutant)
  rmtree "$T/pfs"; mkdir -p "$T/pfs"
  for f in lib.sh backup.sh restore-test.sh restore-test-keys.sh; do sed -e "s#^_pf_id=.*#_pf_id=$T/fakeid#" -e "s#^_pf_ls=.*#_pf_ls=$T/fakels#" "$1/$f" > "$T/pfs/$f"; done
}
pfs_run() { # $1 = skripta, $2 = ls red foldera, $3 = lib.sh, $4 = skripte, $5 = uid (0 = root)
  FLS_DIR=$2 FLS_LIB=$3 FLS_SCRIPT=$4 FAKE_UID=$5 BACKUP_ENV="$T/no-such.env" sh "$T/pfs/$1" 2>&1
}
order_ok() { # PATH se fiksira pre dirname, provera pre ucitavanja lib.sh
  oa=$(grep -n '^_pf_pin$' "$1" | cut -d: -f1 | head -n 1); ob=$(grep -n '^HERE=' "$1" | cut -d: -f1 | head -n 1)
  oc=$(grep -n '^_pf_check "\$HERE" "\$0"$' "$1" | cut -d: -f1 | head -n 1); od=$(grep -n '^\. "\$HERE/lib.sh"$' "$1" | cut -d: -f1 | head -n 1)
  [ -n "$oa" ] && [ -n "$ob" ] && [ -n "$oc" ] && [ -n "$od" ] && [ "$oa" -lt "$ob" ] && [ "$ob" -lt "$oc" ] && [ "$oc" -lt "$od" ]
}
for s in restore-test.sh restore-test-keys.sh; do
  t "the preflight block of $s is identical to the one in backup.sh" "$(sed -n '/^# preflight begin/,/^# preflight end/p' "$HERE/$s" | cksum)" "$(sed -n '/^# preflight begin/,/^# preflight end/p' "$HERE/backup.sh" | cksum)"
done
pfs_prepare "$HERE"
for s in backup.sh restore-test.sh restore-test-keys.sh; do
  t "$s pins PATH, then finds its folder, then checks it, then sources lib.sh" "$(order_ok "$HERE/$s" && echo yes)" yes
  t "$s as root over root-owned, non-writable files passes the preflight and reaches load_env" "$(pfs_run "$s" "$OKM" "$OKM" "$OKM" 0 | grep -c 'is not readable')" 1
  t "$s as root over root-owned, non-writable files prints no ERROR" "$(pfs_run "$s" "$OKM" "$OKM" "$OKM" 0 | grep -c 'ERROR')" 0
  t "$s as root refuses a script owned by someone else" "$(pfs_run "$s" "$OKM" "$OKM" '-rwxr-xr-x 1 1000 0 0 Jan 1 00:00' 0 | grep -c 'must be owned by root')" 1
  t "$s as root refuses a folder owned by someone else" "$(pfs_run "$s" '-rwxr-xr-x 1 1000 0 0 Jan 1 00:00' "$OKM" "$OKM" 0 | grep -c 'must be owned by root')" 1
  t "$s as root refuses a lib.sh owned by someone else" "$(pfs_run "$s" "$OKM" '-rwxr-xr-x 1 1000 0 0 Jan 1 00:00' "$OKM" 0 | grep -c 'must be owned by root')" 1
  t "$s as root refuses a script writable by the group" "$(pfs_run "$s" "$OKM" "$OKM" '-rwxrwxr-x 1 0 0 0 Jan 1 00:00' 0 | grep -c 'must not be writable')" 1
  t "$s as root refuses a folder writable by others" "$(pfs_run "$s" '-rwxr-xrwx 1 0 0 0 Jan 1 00:00' "$OKM" "$OKM" 0 | grep -c 'must not be writable')" 1
  t "$s as root refuses a lib.sh writable by others" "$(pfs_run "$s" "$OKM" '-rw-rw-rw- 1 0 0 0 Jan 1 00:00' "$OKM" 0 | grep -c 'must not be writable')" 1
  t "$s as a normal user is not checked by the preflight" "$(pfs_run "$s" '-rwxrwxrwx 1 1000 0 0 Jan 1 00:00' "$OKM" "$OKM" 1000 | grep -c 'is not readable')" 1
  t "$s stops with a failure exit when the preflight refuses" "$(FLS_DIR=$OKM FLS_LIB=$OKM FLS_SCRIPT='-rwxrwxrwx 1 0 0 0 Jan 1 00:00' FAKE_UID=0 BACKUP_ENV="$T/no-such.env" sh "$T/pfs/$s" > /dev/null 2>&1; nz $?)" yes
done
pinpath() { ( . "$T/pf.sh"; _pf_id="$T/fakeid"; FAKE_UID=0; export FAKE_UID; PATH="/evil:$PATH"; _pf_pin; case $PATH in /usr/local/bin:*) echo fixed ;; *) echo evil ;; esac ); }
sed -n '/^# preflight begin/,/^# preflight end/p' "$HERE/backup.sh" > "$T/pf.sh"
t "as root the preflight fixes PATH" "$(pinpath)" fixed
# Mutanti: svaki mora da obori test iznad (isti pozivi, ista ocekivanja, ali ocekivanje "greske nema").
for s in backup.sh restore-test.sh restore-test-keys.sh; do
  mutant 's/^_pf_check "\$HERE" "\$0"$/:/' "$s"; pfs_prepare "$T/mut"
  t "mutant $s without the preflight call accepts a writable script (test is live)" "$(pfs_run "$s" "$OKM" "$OKM" '-rwxrwxrwx 1 1000 0 0 Jan 1 00:00' 0 | grep -c 'ERROR')" 0
done
mutant 's/^    case \${3:-x} in 0) ;; .*$/    :/' backup.sh; pfs_prepare "$T/mut"
t "mutant preflight without the owner check accepts a foreign script (test is live)" "$(pfs_run backup.sh "$OKM" "$OKM" '-rwxr-xr-x 1 1000 0 0 Jan 1 00:00' 0 | grep -c 'ERROR')" 0
mutant 's/^      ?????w\* | ????????w\*) echo .*$/      ?????w* | ????????w*) : ;;/' backup.sh; pfs_prepare "$T/mut"
t "mutant preflight without the permission check accepts a writable script (test is live)" "$(pfs_run backup.sh "$OKM" "$OKM" '-rwxrwxrwx 1 0 0 0 Jan 1 00:00' 0 | grep -c 'ERROR')" 0
mutant 's#PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin; export PATH#:#' backup.sh
sed -n '/^# preflight begin/,/^# preflight end/p' "$T/mut/backup.sh" > "$T/pf.sh"
t "mutant preflight that does not fix PATH is caught (test is live)" "$(pinpath)" evil
mutant 's/^_pf_pin$/# _pf_pin/' backup.sh
t "mutant with the pin call commented out is caught by the order test (test is live)" "$(order_ok "$T/mut/backup.sh" && echo yes)" ""
mutant '/^_pf_check "\$HERE" "\$0"$/d; s#^\. "\$HERE/lib.sh"$#. "$HERE/lib.sh"\n_pf_check "$HERE" "$0"#' backup.sh
t "mutant that checks only after sourcing lib.sh is caught by the order test (test is live)" "$(order_ok "$T/mut/backup.sh" && echo yes)" ""
rmtree "$T/pfs"

# RCLONE_CONFIG kao root (load_env zove check_root_file): pripada rootu i nije upisiv ni citljiv drugima. ls se menja funkcijom
# samo za rclone.conf; poziv iz load_env se ne zamenjuje, pa mutant bez poziva obara test.
echo seed > "$T/rclone.conf"
printf 'RCLONE_CONFIG=%s\n' "$T/rclone.conf" > "$T/rcl.env"
printf 'RCLONE_CONFIG=%s\n' "$T/no-such-rclone.conf" > "$T/rcl2.env"
rcheck() { # $1 = folder sa lib.sh, $2 = env fajl, $3 = yes ako je root; ls red za rclone.conf je u FLS_RC
  ( . "$1/lib.sh"
    if [ "$3" = yes ]; then is_root() { return 0; }; else is_root() { return 1; }; fi
    pin_tools() { :; }
    ls() { case $* in *rclone.conf*) echo "$FLS_RC $*" ;; *) command ls "$@" ;; esac; }
    load_env "$2" ) 2>&1
  echo "rc=$?"
}
GOODRC='-rw------- 1 0 0 0 Jan 1 00:00'
FLS_RC=$GOODRC; t "as root a root-owned 600 rclone config is accepted" "$(rcheck "$HERE" "$T/rcl.env" yes)" "rc=0"
FLS_RC='-rw------- 1 1000 0 0 Jan 1 00:00'; t "as root an rclone config owned by someone else is refused" "$(rcheck "$HERE" "$T/rcl.env" yes | grep -c 'must be owned by root')" 1
FLS_RC='-rw-rw---- 1 0 0 0 Jan 1 00:00'; t "as root an rclone config writable by the group is refused" "$(rcheck "$HERE" "$T/rcl.env" yes | grep -c 'must not be writable')" 1
FLS_RC='-rw-r--r-- 1 0 0 0 Jan 1 00:00'; t "as root an rclone config readable by others is refused (it holds the Drive token)" "$(rcheck "$HERE" "$T/rcl.env" yes | grep -c 'must not be readable')" 1
FLS_RC='-rw------- 1 1000 0 0 Jan 1 00:00'; t "the refusal is a failure exit" "$(rcheck "$HERE" "$T/rcl.env" yes | tail -n 1)" "rc=1"
FLS_RC='-rw-rw-rw- 1 1000 0 0 Jan 1 00:00'; t "a normal user is not checked for the rclone config" "$(rcheck "$HERE" "$T/rcl.env" no)" "rc=0"
FLS_RC='-rw-rw-rw- 1 1000 0 0 Jan 1 00:00'; t "a missing rclone config is not this check's business" "$(rcheck "$HERE" "$T/rcl2.env" yes)" "rc=0"
mutant 's/^    check_root_file "\${RCLONE_CONFIG.*$/    :/' lib.sh
FLS_RC='-rw-rw-rw- 1 1000 0 0 Jan 1 00:00'; t "mutant load_env without the rclone config check accepts a foreign writable config (test is live)" "$(rcheck "$T/mut" "$T/rcl.env" yes)" "rc=0"
mutant 's/^  case \${5:-x} in 0) ;; .*$/  :/' lib.sh
FLS_RC='-rw------- 1 1000 0 0 Jan 1 00:00'; t "mutant check_root_file without the owner check accepts a foreign config (test is live)" "$(rcheck "$T/mut" "$T/rcl.env" yes)" "rc=0"
# (provera upisa bez provere "private" nema mutant: private vec ukljucuje "nije upisiv", pa bi mutant bio ekvivalentan)
mutant 's/^  if \[ "\$2" = private \].*$/  :/' lib.sh
FLS_RC='-rw-r--r-- 1 0 0 0 Jan 1 00:00'; t "mutant check_root_file without the private check accepts a readable config (test is live)" "$(rcheck "$T/mut" "$T/rcl.env" yes)" "rc=0"
t "README tells to create the rclone config with sudo" "$(grep -c 'sudo rclone config' "$HERE/README.md")" 1

# Clan arhive za kljuc je tacno <poslednji deo KEYS_PATH>/<key_id>.pem; podfolder (old-<UTC>) se ne racuna.
mre() { ( . "$HERE/lib.sh"; keys_member_re "$1" ); }
t "keys_member_re matches keys/k1.pem" "$(printf 'keys/k1.pem\n' | grep -Ec "$(mre k1)")" 1
t "keys_member_re matches ./keys/k1.pem" "$(printf './keys/k1.pem\n' | grep -Ec "$(mre k1)")" 1
t "keys_member_re does not match keys/old-20260101T000000Z/k1.pem" "$(printf 'keys/old-20260101T000000Z/k1.pem\n' | grep -Ec "$(mre k1)")" 0
t "keys_member_re does not match another key with the same ending" "$(printf 'keys/xk1.pem\n' | grep -Ec "$(mre k1)")" 0
t "keys_member_re does not match a bare k1.pem" "$(printf 'k1.pem\n' | grep -Ec "$(mre k1)")" 0
t "keys_member_re follows KEYS_PATH (trailing slash too)" "$(KEYS_PATH=/data/signing/ mre k1)" '^(\./)?signing/k1\.pem$'
mkdir -p "$T/keys_old/keys/old-20260101T000000Z"; cp "$T/keys/keys/k1.pem" "$T/keys_old/keys/old-20260101T000000Z/k1.pem"
# Uputstvo: kljucevi se vracaju kroz privremeni kontejner kao root (docker exec chown ne radi uz cap_drop ALL i zaustavljen kontejner),
# stari .pem se sklanja, izlazni kod age se proverava posebno, a docker komande imaju sudo.
RD="$HERE/README.md"; GL="$HERE/../../../docs/go-live.md"
t "README recovers keys through docker run --volumes-from as root" "$(grep -c 'docker run --rm -u 0 --entrypoint sh --volumes-from' "$RD" | awk '{print ($1 >= 3) ? "yes" : "no"}')" yes
t "README no longer uses docker exec for chown or ls on the keys container" "$(grep -c 'docker exec -u root\|docker exec <KEYS_CONTAINER>' "$RD")" 0
t "README moves old pem files away before key recovery" "$(grep -c 'mv /var/lib/admin-panel/keys/\*.pem' "$RD")" 1
t "README checks the age exit code separately (no pipefail on DSM)" "$(grep -cF 'echo 1 > "$rc"' "$RD")" 1
t "README says that a wrong identity can still give exit 0" "$(grep -c 'pogresan identity moze da vrati izlazni kod 0' "$RD")" 1
t "README recovery runs in a root shell on the NAS (ssh -t, sudo -i), not as ssh commands without a terminal" "$(grep -cF 'ssh -t <nas>' "$RD")" 1
t "README has no ssh line that runs docker (no terminal for sudo, no stdin for the identity)" "$(grep -E 'ssh <nas>' "$RD" | grep -cE 'docker (exec|cp|run)')" 0
t "README uses IMG only after defining it on the NAS" "$(grep -c 'IMG=\$(docker inspect' "$RD")" 1
t "README restore tests are called through sudo" "$(grep -E 'ssh <nas> .AGE_IDENTITY' "$RD" | grep -vc 'sudo -n /bin/sh')" 0
t "go-live restore tests are called through sudo" "$(grep -E 'ssh <nas> .AGE_IDENTITY' "$GL" | grep -vc 'sudo -n /bin/sh')" 0
t "go-live first backup is run through sudo" "$(grep -c 'sudo env BACKUP_ENV=<path to backup.env> sh /opt/admin-backup/backup.sh' "$GL")" 1
t "README recovery fetches the keys copy from keys/daily with its sha256" "$(grep -cF 'rclone copy <RCLONE_REMOTE>/keys/daily' "$RD")" 1
t "README recovery checks both sha256 files before age -d" "$(grep -c 'sha256sum -c admin-central-\(keys-\)\{0,1\}<UTC>' "$RD")" 2
# Starost kopije: upozorenje, ne greska.
t "an old copy name gets a WARN" "$(lib warn_if_old admin-central-20200101T000000Z.dump.age 2>&1 | grep -c 'WARN: newest copy')" 1
t "a fresh copy name gets no WARN" "$(lib warn_if_old "admin-central-$(date -u +%Y%m%dT%H%M%SZ).dump.age" 2>&1 | wc -c | tr -d ' ')" 0
t "RESTORE_WARN_AGE_HOURS can raise the limit" "$(RESTORE_WARN_AGE_HOURS=999999 lib warn_if_old admin-central-20200101T000000Z.dump.age 2>&1 | wc -c | tr -d ' ')" 0
t "RESTORE_WARN_AGE_HOURS must be a number" "$( ( . "$HERE/lib.sh"; fail() { echo "refused: $*"; exit 1; }; RESTORE_WARN_AGE_HOURS=abc warn_if_old admin-central-20200101T000000Z.dump.age ) 2>&1 | grep -c 'RESTORE_WARN_AGE_HOURS must be')" 1
mutant 's/ -gt "\$((_h \* 3600))"/ -gt 99999999999/' lib.sh
t "mutant that never warns is caught (test is live)" "$( ( . "$T/mut/lib.sh"; warn_if_old admin-central-20200101T000000Z.dump.age ) 2>&1 | grep -c WARN)" 0
# release_lock skida samo svoj lock.
mkdir -p "$T/lk"
t "release_lock removes its own lock" "$( ( . "$HERE/lib.sh"; acquire_lock "$T/lk"; release_lock; [ -d "$T/lk/.lock.d" ] || echo gone ) )" gone
t "release_lock leaves a lock that now belongs to another process" "$( ( . "$HERE/lib.sh"; acquire_lock "$T/lk"; echo "1 x:y" > "$LOCKDIR/pid"; release_lock; [ -d "$T/lk/.lock.d" ] && echo kept ) )" kept
rmtree "$T/lk"
mkdir -p "$T/lk"
mutant 's/^  if \[ "\$_cur" = "\$\$" \]; then rm -rf "\$LOCKDIR"; fi$/  rm -rf "$LOCKDIR"/' lib.sh
t "mutant release_lock that removes any lock is caught (test is live)" "$( ( . "$T/mut/lib.sh"; acquire_lock "$T/lk"; echo "1 x:y" > "$LOCKDIR/pid"; release_lock; [ -d "$T/lk/.lock.d" ] && echo kept ) )" ""
rmtree "$T/lk"
# find bez -mmin (busybox): glasno upozorenje, a prazan pid fajl se ne preuzima (bezbedan smer).
mkdir -p "$T/findbin" "$T/lk/.lock.d"
printf '#!/bin/sh\necho "find: unknown option -mmin" >&2\nexit 1\n' > "$T/findbin/find"; chmod +x "$T/findbin/find"
: > "$T/lk/.lock.d/pid"; touch -t 202001010000 "$T/lk/.lock.d"
nofind() { ( PATH="$1/findbin:$PATH"; . "$2"; acquire_lock "$T/lk" ) 2>&1; }
out=$(nofind "$TP" "$HERE/lib.sh"); rc=$?
t "a find without -mmin is reported, not hidden" "$(printf '%s' "$out" | grep -c 'find -mmin failed')" 1
t "a find without -mmin does not take over a lock" "$([ -d "$T/lk/.lock.d" ] && echo kept)" kept
mutant '/warning: find -mmin failed/d' lib.sh
out=$(nofind "$TP" "$T/mut/lib.sh")
t "mutant that hides the find error is caught (test is live)" "$(printf '%s' "$out" | grep -c 'find -mmin failed')" 0
rmtree "$T/lk"
rmtree "$T/findbin"

# 5. backup.sh kroz lazne alate (potrebni su tar i sha256sum)
if command -v tar > /dev/null 2>&1 && command -v sha256sum > /dev/null 2>&1; then
  # KEEP_* strogo ^[1-9][0-9]*$: 00 i 08 su aritmeticka greska ili brisanje svega, ne smeju da prodju.
  for v in 00 0 08 abc -1 10000 99999999999999999999; do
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
    [ -z "${CI:-}" ] || { bad=$((bad + 1)); echo "FAIL chmod has no effect and CI is set: the backup.env permission test cannot run"; }
    echo "skip backup.env permission test: chmod has no effect on this file system"
  fi
  # Istovremeno pokretanje tri pravog backupa nad zastarelim lockom: tacno jedan radi, ostala dva odbijena.
  mkdir -p "$T/local/.lock.d"; echo "999999 x:y" > "$T/local/.lock.d/pid"
  # FAKE_HANG=cp drzi pobednika ~4 s u docker cp: bez toga bi on mogao da zavrsi pre nego sto drugi stignu do locka i da lock
  # bude slobodan (dva BACKUP OK), pa test ne bi bio stabilan.
  for w in 1 2 3; do FAKE_HANG=cp sh "$HERE/backup.sh" > "$T/race$w.out" 2>&1 & done
  wait
  t "of three simultaneous backups exactly one runs" "$(cat "$T"/race?.out | grep -c 'BACKUP OK')" 1
  t "the other two are refused by the lock" "$(cat "$T"/race?.out | grep -c 'another backup')" 2
  # Istovremeno preuzimanje zastarelog locka: tacno jedan pobednik (drzi ga 3 s da ga drugi ne preuzmu kao mrtav).
  mkdir -p "$T/local/.lock.d"; echo "999999 x:y" > "$T/local/.lock.d/pid"
  rm -f "$T/won.txt"  # a leftover from an interrupted earlier run would count as a second winner
  for w in 1 2 3 4 5 6; do
    ( . "$HERE/lib.sh"; if acquire_lock "$T/local"; then echo "won by worker $w" >> "$T/won.txt"; sleep 3; fi ) &
  done
  wait
  t "of six concurrent takeovers of a stale lock exactly one wins" "$(wc -l < "$T/won.txt" | tr -d ' ')" 1
  [ "$(wc -l < "$T/won.txt" | tr -d ' ')" = 1 ] || { echo "winners:"; cat "$T/won.txt"; }
  rmtree "$T/local/.lock.d"
  rm -f "$T/won.txt"

  # Prekid usred rada: HUP ostavlja cist folder i nema plaintext-a.
  resetlogs
  FAKE_HANG=cp sh "$HERE/backup.sh" > "$T/o" 2>&1 &
  bp=$!; n=0
  while ! grep -q '^cp ' "$T/docker.log" && [ "$n" -lt 60 ]; do sleep 1; n=$((n + 1)); done
  t "the backup is really running when HUP arrives" "$(kill -0 "$bp" 2> /dev/null && echo yes)" yes
  t "the running backup holds the lock" "$([ -d "$T/local/.lock.d" ] && echo yes)" yes
  t "no plaintext dump or key anywhere under the backup folder while the run is in progress" "$(grep -rcE 'PRIVATE-KEY-SECRET|AGE-SECRET-KEY|x{64}' "$T/local" | grep -vc ':0$')" 0
  kill -HUP "$bp" 2> /dev/null; wait "$bp"; rc=$?
  t "HUP stops the backup with exit 129" "$rc" 129
  t "HUP is reported as a failure" "$(grep -c 'BACKUP FAILED (exit 129)' "$T/o")" 1
  t "HUP leaves no work folder" "$(ls -a "$T/local" | grep -c '^\.work')" 0
  t "HUP leaves no lock" "$(ls -a "$T/local" | grep -c '^\.lock\.')" 0
  rmtree "$T/local"
  rmtree "$T/remote"
  resetlogs

  # Seme za retenciju: baza i kljucevi, daily 20 i weekly 12, lokalno i na Drive-u.
  mkdir -p "$T/local/daily" "$T/local/weekly" "$T/local/keys/daily" "$T/local/keys/weekly" "$T/remote/daily" "$T/remote/weekly" "$T/remote/keys/daily" "$T/remote/keys/weekly"
  i=1
  while [ "$i" -le 20 ]; do
    d=$(printf '202001%02dT000000Z' "$i")
    for f in "local/daily/admin-central-$d.dump.age" "local/keys/daily/admin-central-keys-$d.tar.age" "remote/daily/admin-central-$d.dump.age" "remote/keys/daily/admin-central-keys-$d.tar.age"; do
      : > "$T/$f"; : > "$T/$f.sha256"
    done
    if [ "$i" -le 12 ]; then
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
  BACKUP_STATUS_DIR="$T/status" sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "second backup exits 0" "$rc" 0
  t "backup says BACKUP OK" "$(grep -c 'BACKUP OK' "$T/o")" 1
  # Status za admin-api (PR 158): mutant bez poziva write_status ispod dokazuje da ovaj test pada kad se poziv izbaci.
  t "a verified run writes last-success.json with a UTC stamp" "$(grep -c '^{"lastSuccessAt":"20[2-9][0-9]-[01][0-9]-[0-3][0-9]T[0-9:]*Z"}$' "$T/status/last-success.json" 2> /dev/null)" 1
  t "the status file is world-readable (admin-api runs as another uid)" "$(ls -l "$T/status/last-success.json" | cut -c1-10)" "-rw-r--r--"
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
  mutant '/^write_status || /d' backup.sh
  sleep 1; BACKUP_STATUS_DIR="$T/status_mut" sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the write_status call still backs up (test is live)" "$(grep -c 'BACKUP OK' "$T/o")" 1
  t "mutant without the write_status call writes no status file (test is live)" "$([ -e "$T/status_mut/last-success.json" ] && echo yes || echo no)" no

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
  # key_set: bez njega povracaj nema lanac kljuceva. Odbijanje dolazi pre sifrovanja, pa nista nije sifrovano ni otpremljeno.
  resetlogs; FAKE_TOC_MISSING=key_set sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?
  t "a dump without the key_set table is refused" "$(grep -c 'no TABLE DATA entry for key_set' "$T/o")" 1
  t "a dump without the key_set table exits non-zero" "$(nz $rc)" yes
  t "a dump without the key_set table is reported as a failed backup" "$(grep -c 'BACKUP FAILED' "$T/o")" 1
  t "a dump without the key_set table encrypts nothing" "$(grep -c -e '-R ' "$T/age.log")" 0
  t "a dump without the key_set table uploads nothing" "$(grep -c '^copy ' "$T/rclone.log")" 0
  FAKE_KEYS_DIR="$T/keys_empty" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "an empty .pem is refused" "$(grep -c 'empty or is not a private key PEM' "$T/o")" 1
  FAKE_KEYS_DIR="$T/keys_bad" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a .pem without the PEM header is refused" "$(grep -c 'empty or is not a private key PEM' "$T/o")" 1
  FAKE_KEYS_DIR="$T/keys_cert" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a CERTIFICATE (not PRIVATE KEY) PEM is refused" "$(grep -c 'empty or is not a private key PEM' "$T/o")" 1
  t "no signing key content in the failure log" "$(grep -c 'not a pem\|PRIVATE-KEY-SECRET' "$T/o")" 0
  # Mutant: poruka o gresci ispise i sadrzaj .pem-a. Isti poziv (keys_cert, druga linija fajla je tajna) mora da ga uhvati.
  mutant 's#is empty or is not a private key PEM file"#is empty: $(keys_tar | tar -xOf - "$member")"#' backup.sh
  FAKE_KEYS_DIR="$T/keys_cert" sh "$T/mut/backup.sh" > "$T/o" 2>&1
  t "mutant that prints the key content in the failure log is caught by the leak check (test is live)" "$(grep -c 'PRIVATE-KEY-SECRET' "$T/o")" 1  # Samo keys/old-<UTC>/k1.pem (bez keys/k1.pem) nije aktivan kljuc: backup mora da odbije, a stari regex (^|/)k1.pem$ je to propustao.
  FAKE_KEYS_DIR="$T/keys_old" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "an archive with only keys/old-<UTC>/k1.pem is refused" "$(grep -c 'the keys archive has no k1.pem' "$T/o")" 1
  mutant 's#grep -E "$(keys_member_re "$k")" "$TMP/keys.lst"#grep -E "(^|/)$k\\.pem$" "$TMP/keys.lst"#' backup.sh
  grep -c '(^|/)$k' "$T/mut/backup.sh" > "$T/o2"; t "the backup mutant with the old unanchored regex was really built" "$(cat "$T/o2")" 1
  FAKE_KEYS_DIR="$T/keys_old" sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant backup.sh with the old regex accepts only old-<UTC>/k1.pem (test is live)" $? 0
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
  # key_set: kad se tabela izbaci iz liste, dump bez nje prolazi (kontrola: sa njom je prosao svaki ostali pun backup).
  mutant 's/license signing_key key_set; do/license signing_key; do/' backup.sh
  t "the key_set mutant was really built" "$(grep -c 'license signing_key; do' "$T/mut/backup.sh")" 1
  resetlogs; sleep 1; FAKE_TOC_MISSING=key_set sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without key_set in the table list accepts a dump without it (test is live)" "$(grep -c 'BACKUP OK' "$T/o")" 1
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
  FAKE_COPY_FAIL=1 BACKUP_STATUS_DIR="$T/status_fail" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a failed upload exits non-zero with a clear message" "$(grep -c 'upload of .* failed' "$T/o")" 1
  t "a failed upload writes no status file" "$([ -e "$T/status_fail/last-success.json" ] && echo yes || echo no)" no
  t "a failed upload prunes nothing" "$(grep -c 'prune' "$T/o")" 0
  sleep 1
  FAKE_CORRUPT=1 BACKUP_STATUS_DIR="$T/status_fail" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a remote copy that differs exits non-zero with a clear message" "$(grep -c 'differs from local' "$T/o")" 1
  t "a failed check writes no status file" "$([ -e "$T/status_fail/last-success.json" ] && echo yes || echo no)" no
  t "a failed check prunes nothing" "$(grep -c 'prune' "$T/o")" 0
  t "a failed upload or check sends no OK" "$(grep -c 'BACKUP OK' "$T/o")" 0
  mutant 's/ || fail "upload of \$3 to \$t failed"/ || true/' backup.sh
  sleep 1; FAKE_COPY_FAIL=1 sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the upload guard passes (test is live)" $? 0
  mutant 's/ || fail "remote copy of \$3 in \$t differs from local"/ || true/' backup.sh
  sleep 1; FAKE_CORRUPT=1 sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the check guard passes (test is live)" $? 0
  # KEEP minimum: bez provere KEEP_DAILY=0 brise i najnoviju kopiju (old_backups 0 vraca sve). Mutant to dokazuje, pa je test odbijanja zivo.
  mutant 's/^{ positive_int "\$KEEP_DAILY".*$/true/; /^  fail "KEEP_DAILY and KEEP_WEEKLY/d' backup.sh
  envwith KEEP_DAILY 0 keep0.env
  sleep 1; BACKUP_ENV="$T/keep0.env" sh "$T/mut/backup.sh" > "$T/o" 2>&1
  t "mutant without the KEEP guard deletes every local copy, newest included (test is live)" "$(ls "$T/local/daily" | grep -c '^admin-central-[0-9].*\.dump\.age$')" 0
  }

  # 6. restore-test.sh (baza): privatna baza se pravi i brise, identity samo kroz stdin (AGE_IDENTITY=-)
  dbid() { printf 'AGE-SECRET-KEY-dbrecipient\n'; }
  keyid() { printf 'AGE-SECRET-KEY-keysrecipient\n'; }
  resetlogs; : > "$T/plaintext.seen"
  dbid | sh "$HERE/restore-test.sh" local > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "database restore test from the local copy passes" "$rc" 0
  t "a fresh copy gives no WARN (database restore)" "$(grep -c WARN "$T/o")" 0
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
  t "database restore never put plaintext on disk (backup folder, TMPDIR and cwd scanned after every decryption and every pg_restore)" "$(wc -c < "$T/plaintext.seen" | tr -d ' ')" 0

  # Zastite nad brojevima redova i nad pg_restore-om. Lazni docker vraca FAKE_R_<tabela> za privremenu bazu, FAKE_L_<tabela> za zivu (inace 3).
  # Svaka zastita ima mutaciju: bez nje ista situacija prolazi, pa test odbijanja nije slucajan.
  dbrun() { dbid | env "$@" sh "$HERE/restore-test.sh" local > "$T/o" 2>&1; }
  dbrun FAKE_R_schema_migrations=0; rc=$?
  t "zero migrations after restore fails" "$(nz $rc)" yes
  t "zero migrations is reported as such" "$(grep -c 'schema_migrations is empty' "$T/o")" 1
  dbrun FAKE_R_schema_migrations=5; rc=$?
  t "more migrations in the copy than in the live database fails" "$(nz $rc)" yes
  t "more migrations is reported as such" "$(grep -c 'more migrations (5) than the live database (3)' "$T/o")" 1
  dbrun FAKE_R_installation=0 FAKE_R_subscription=0 FAKE_R_license=0; rc=$?
  t "an empty installation, subscription and license fails" "$(nz $rc)" yes
  t "the empty database is reported as such" "$(grep -c 'are all empty' "$T/o")" 1
  dbrun FAKE_R_installation=0 FAKE_R_subscription=0 FAKE_R_license=0 RESTORE_ALLOW_EMPTY=1
  t "RESTORE_ALLOW_EMPTY=1 lets the empty tables pass (only before the first licence)" "$(grep -c 'RESTORE TEST OK' "$T/o")" 1
  dbrun FAKE_R_installation=0 FAKE_R_subscription=0 FAKE_R_license=1
  t "one non-empty table among the three is enough" "$(grep -c 'RESTORE TEST OK' "$T/o")" 1
  dbrun FAKE_RESTORE_FAIL=1; rc=$?
  t "pg_restore failing after a successful decryption fails" "$(nz $rc)" yes
  t "that failure says pg_restore, not decryption" "$(grep -c 'pg_restore failed' "$T/o")" 1
  t "that failure is not reported as a decryption failure" "$(grep -c 'decryption failed' "$T/o")" 0
  mutant '/^      \[ "\$r" -gt 0 \]/d' restore-test.sh
  dbid | FAKE_R_schema_migrations=0 sh "$T/mut/restore-test.sh" local > "$T/o" 2>&1; t "mutant without the zero-migrations guard passes (test is live)" $? 0
  mutant '/^      \[ "\$r" -le "\$l" \]/d' restore-test.sh
  dbid | FAKE_R_schema_migrations=5 sh "$T/mut/restore-test.sh" local > "$T/o" 2>&1; t "mutant without the more-migrations guard passes (test is live)" $? 0
  mutant '/^if \[ "\$total" -eq 0 \]/,/^fi$/d' restore-test.sh
  dbid | FAKE_R_installation=0 FAKE_R_subscription=0 FAKE_R_license=0 sh "$T/mut/restore-test.sh" local > "$T/o" 2>&1; t "mutant without the empty-tables guard passes (test is live)" $? 0
  mutant '/^\[ ! -e "\$TMP\/restorefail" \]/d' restore-test.sh
  dbid | FAKE_RESTORE_FAIL=1 sh "$T/mut/restore-test.sh" local > "$T/o" 2>&1; t "mutant without the pg_restore guard passes (test is live)" $? 0
  # sha256 kopije baze: oštećena kopija na Drive-u staje pre nego sto se napravi privremena baza.
  # restore-test.sh opens the NEWEST remote copy; later backup runs above made newer ones than $new, so damage that one.
  rnew=$(ls "$T/remote/daily" | grep '^admin-central-[0-9].*\.dump\.age$' | sort | tail -n 1); cp "$T/remote/daily/$rnew" "$T/rnew.good"
  printf 'X' >> "$T/remote/daily/$rnew"
  creates=$(grep -c 'createdb' "$T/docker.log")
  dbid | sh "$HERE/restore-test.sh" > "$T/o" 2>&1; t "a damaged remote database copy fails the sha256 check" "$(grep -c 'sha256 does not match' "$T/o")" 1
  t "the sha256 failure stops before a temporary database is created" "$(grep -c 'createdb' "$T/docker.log")" "$creates"
  mutant '/sha256sum -c/d' restore-test.sh
  dbid | sh "$T/mut/restore-test.sh" > "$T/o" 2>&1; t "mutant without the sha256 check restores a damaged copy (test is live)" $? 0
  cp "$T/rnew.good" "$T/remote/daily/$rnew"   # popravi kopiju na Drive-u za ostale testove
  # HUP usred restore testa: izlaz 129, privremena baza obrisana, bez foldera i locka.
  resetlogs; rm -f "$T/hang.pg_restore"; dbid > "$T/idin"
  FAKE_HANG=pg_restore sh "$HERE/restore-test.sh" local < "$T/idin" > "$T/o" 2>&1 &
  bp=$!; n=0
  while [ ! -e "$T/hang.pg_restore" ] && [ "$n" -lt 60 ]; do sleep 1; n=$((n + 1)); done
  t "the database restore test is really running when HUP arrives" "$(kill -0 "$bp" 2> /dev/null && echo yes)" yes
  t "the running database restore test holds the lock" "$([ -d "$T/local/.lock.d" ] && echo yes)" yes
  kill -HUP "$bp" 2> /dev/null; wait "$bp"; rc=$?
  t "HUP stops the database restore test with exit 129" "$rc" 129
  t "HUP is reported as a failed restore test" "$(grep -c 'RESTORE TEST FAILED (exit 129)' "$T/o")" 1
  t "HUP drops the temporary database as its last docker call" "$(tail -n 1 "$T/docker.log" | grep -c 'dropdb -U u --if-exists proddb_restoretest$')" 1
  t "HUP leaves no restore folder" "$(ls -a "$T/local" | grep -c '^\.restore')" 0
  t "HUP leaves no lock" "$(ls -a "$T/local" | grep -c '^\.lock\.')" 0
  rm -f "$T/idin"

  # 7. restore-test-keys.sh (ne zove docker: sve ide kroz age, tar i cev)
  : > "$T/plaintext.seen"; : > "$T/docker.log"
  keyid | EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" local > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "keys restore test from the local copy passes" "$rc" 0
  t "a fresh copy gives no WARN (keys restore)" "$(grep -c WARN "$T/o")" 0
  keyid | EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "keys restore test from the remote copy passes" $? 0
  t "it reports the key it found" "$(grep -c 'found k1.pem' "$T/o")" 1
  t "it prints no key content" "$(grep -c 'PRIVATE-KEY-SECRET\|AGE-SECRET-KEY' "$T/o")" 0
  echo k1 > "$T/expected.txt"; keyid | EXPECTED_KEY_ID_FILE="$T/expected.txt" sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "the expected key id can come from a file" $? 0
  keyid | EXPECTED_KEY_ID=k9 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "an active key_id missing from the archive fails" "$(grep -c 'k9.pem is not in the archive' "$T/o")" 1
  # Arhiva sa samo keys/old-<UTC>/k1.pem: restore test mora da javi da k1.pem nema (bez toga bi stari kljuc bio "OK").
  kn=admin-central-keys-$(date -u +%Y%m%dT%H%M%SZ).tar.age; mkdir -p "$T/oldkeys/keys/daily"
  tar -C "$T/keys_old" -cf - keys | "$T/bin/age" -R "$T/rcpt_keys" -o "$T/oldkeys/keys/daily/$kn"
  ( cd "$T/oldkeys/keys/daily" && sha256sum "$kn" > "$kn.sha256" ); envwith BACKUP_DIR "$T/oldkeys" okeys.env
  keyid | EXPECTED_KEY_ID=k1 BACKUP_ENV="$T/okeys.env" sh "$HERE/restore-test-keys.sh" local > "$T/o" 2>&1; t "keys restore test refuses an archive with only keys/old-<UTC>/k1.pem" "$(grep -c 'k1.pem is not in the archive' "$T/o")" 1
  mutant 's#grep -E "$(keys_member_re "$k")" "$TMP/keys.lst"#grep -E "(^|/)$k\\.pem$" "$TMP/keys.lst"#' restore-test-keys.sh
  keyid | EXPECTED_KEY_ID=k1 BACKUP_ENV="$T/okeys.env" sh "$T/mut/restore-test-keys.sh" local > "$T/o" 2>&1; t "mutant restore-test-keys.sh with the old regex says OK for only old-<UTC>/k1.pem (test is live)" "$(grep -c 'KEYS RESTORE TEST OK' "$T/o")" 1
  rmtree "$T/oldkeys"  keyid | sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "no expected key_id fails" "$(grep -c 'set EXPECTED_KEY_ID' "$T/o")" 1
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
  # Plaintext koji pisac ispred potrosaca upise tek dok ovaj cita (tee) ili koji potrosac sam raspakuje u cwd (tar -x): skeniranje
  # odmah posle age-a ga ne vidi, vidi ga samo skeniranje posle potrosaca (omotac oko tara, odnosno lazni pg_restore).
  : > "$T/plaintext.seen"
  mutant 's#| drain_after tar -tf -#| tee "$TMP/k.tar" | drain_after tar -tf -#' restore-test-keys.sh
  keyid | EXPECTED_KEY_ID=k1 sh "$T/mut/restore-test-keys.sh" local > "$T/o" 2>&1
  t "mutant restore-test-keys.sh that tees the plaintext into a file is caught after the consumer (test is live)" "$([ -s "$T/plaintext.seen" ] && echo yes)" yes
  : > "$T/plaintext.seen"
  mutant 's#drain_after tar -tf -#drain_after tar -xf -#' restore-test-keys.sh
  keyid | EXPECTED_KEY_ID=k1 sh "$T/mut/restore-test-keys.sh" local > "$T/o" 2>&1
  t "mutant restore-test-keys.sh that extracts the archive into the working folder is caught (test is live)" "$([ -s "$T/plaintext.seen" ] && echo yes)" yes
  rmtree "$T/cwd"
  mkdir -p "$T/cwd"
  cd "$T/cwd" || exit 1
  : > "$T/plaintext.seen"
  mutant 's#^( "\$AGE" -d -i "\$AGE_IDENTITY"#cat > "$TMP/id"; ( "$AGE" -d -i "$TMP/id"#' restore-test-keys.sh
  keyid | EXPECTED_KEY_ID=k1 sh "$T/mut/restore-test-keys.sh" local > "$T/o" 2>&1
  t "mutant restore-test-keys.sh that copies the identity from stdin into a file is caught (test is live)" "$([ -s "$T/plaintext.seen" ] && echo yes)" yes
  : > "$T/plaintext.seen"
  mutant 's#^( "\$AGE" -d -i "\$AGE_IDENTITY"#cat > "$TMP/id"; ( "$AGE" -d -i "$TMP/id"#' restore-test.sh
  dbid | sh "$T/mut/restore-test.sh" local > "$T/o" 2>&1
  t "mutant restore-test.sh that copies the identity from stdin into a file is caught (test is live)" "$([ -s "$T/plaintext.seen" ] && echo yes)" yes
  : > "$T/plaintext.seen"
  mutant 's#^  "\$DOCKER" exec -i "\$PG_CONTAINER" pg_restore#  tee "$TMP/plain.dump" | "$DOCKER" exec -i "$PG_CONTAINER" pg_restore#' restore-test.sh
  dbid | sh "$T/mut/restore-test.sh" local > "$T/o" 2>&1
  t "mutant restore-test.sh that tees the plaintext into a file is caught after pg_restore (test is live)" "$([ -s "$T/plaintext.seen" ] && echo yes)" yes
  : > "$T/plaintext.seen"
  # HUP usred restore testa kljuceva (zastoj je u tar-u): izlaz 129, bez foldera i locka.
  rm -f "$T/hang.tar"; keyid > "$T/idin"
  FAKE_HANG=tar EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" local < "$T/idin" > "$T/o" 2>&1 &
  bp=$!; n=0
  while [ ! -e "$T/hang.tar" ] && [ "$n" -lt 60 ]; do sleep 1; n=$((n + 1)); done
  t "the keys restore test is really running when HUP arrives" "$(kill -0 "$bp" 2> /dev/null && echo yes)" yes
  t "the running keys restore test holds the lock" "$([ -d "$T/local/.lock.d" ] && echo yes)" yes
  kill -HUP "$bp" 2> /dev/null; wait "$bp"; rc=$?
  t "HUP stops the keys restore test with exit 129" "$rc" 129
  t "HUP is reported as a failed keys restore test" "$(grep -c 'KEYS RESTORE TEST FAILED (exit 129)' "$T/o")" 1
  t "HUP leaves no restore folder after the keys restore test" "$(ls -a "$T/local" | grep -c '^\.restore')" 0
  t "HUP leaves no lock after the keys restore test" "$(ls -a "$T/local" | grep -c '^\.lock\.')" 0
  t "no plaintext in the backup folder, TMPDIR or cwd after the HUP" "$(wc -c < "$T/plaintext.seen" | tr -d ' ')" 0
  rm -f "$T/idin"
  t "no plaintext outside the test folders (/tmp, /dev/shm, ~/.cache) after all restore tests" "$(outside_scan)" 0
  : > "$T/plaintext.seen"
  krnew=$(ls "$T/remote/keys/daily" | grep '^admin-central-keys-.*\.tar\.age$' | sort | tail -n 1); cp "$T/remote/keys/daily/$krnew" "$T/krnew.good"
  printf 'X' >> "$T/remote/keys/daily/$krnew"
  keyid | EXPECTED_KEY_ID=k1 sh "$HERE/restore-test-keys.sh" > "$T/o" 2>&1; t "a damaged remote copy fails the sha256 check" "$(grep -c 'sha256 does not match' "$T/o")" 1
  t "keys restore leaves no plaintext work dir" "$(ls -a "$T/local" | grep -c '^\.restore')" 0
  t "no identity copy anywhere under the backup folder" "$(ls -R "$T/local" | grep -c 'id_\|identity')" 0
  cp "$T/krnew.good" "$T/remote/keys/daily/$krnew"   # popravi kopiju na Drive-u za ostale testove

  # Stara kopija: ispravna kopija (kopija sveze, samo preimenovana u 2020), pa restore testovi PROLAZE (izlaz 0) i samo upozore (WARN).
  # Mutant bez poziva upozorenja prolazi isto, ali bez WARN-a; zato se proverava i izlazni kod i WARN.
  mkdir -p "$T/old/daily" "$T/old/keys/daily"
  oldn=admin-central-20200101T000000Z.dump.age; oldk=admin-central-keys-20200101T000000Z.tar.age
  cp "$T/local/daily/$new" "$T/old/daily/$oldn"; ( cd "$T/old/daily" && sha256sum "$oldn" > "$oldn.sha256" )
  cp "$T/local/keys/daily/$knew" "$T/old/keys/daily/$oldk"; ( cd "$T/old/keys/daily" && sha256sum "$oldk" > "$oldk.sha256" )
  envwith BACKUP_DIR "$T/old" old.env
  dbid | BACKUP_ENV="$T/old.env" sh "$HERE/restore-test.sh" local > "$T/o" 2>&1; rc=$?
  t "database restore test over a 2020 copy still passes (exit 0)" "$rc" 0
  t "database restore test over a 2020 copy says RESTORE TEST OK" "$(grep -c 'RESTORE TEST OK' "$T/o")" 1
  t "database restore test warns about a copy older than 48 hours" "$(grep -c 'WARN: newest copy admin-central-20200101T000000Z.dump.age' "$T/o")" 1
  keyid | EXPECTED_KEY_ID=k1 BACKUP_ENV="$T/old.env" sh "$HERE/restore-test-keys.sh" local > "$T/o" 2>&1; rc=$?
  t "keys restore test over a 2020 copy still passes (exit 0)" "$rc" 0
  t "keys restore test over a 2020 copy says KEYS RESTORE TEST OK" "$(grep -c 'KEYS RESTORE TEST OK' "$T/o")" 1
  t "keys restore test warns about a copy older than 48 hours" "$(grep -c 'WARN: newest copy admin-central-keys-20200101T000000Z.tar.age' "$T/o")" 1
  dbid | RESTORE_WARN_AGE_HOURS=999999 BACKUP_ENV="$T/old.env" sh "$HERE/restore-test.sh" local > "$T/o" 2>&1; rc=$?
  t "RESTORE_WARN_AGE_HOURS raises the limit for the database restore test (still exit 0)" "$rc" 0
  t "and then there is no WARN" "$(grep -c 'WARN' "$T/o")" 0
  mutant '/^warn_if_old/d' restore-test.sh
  dbid | BACKUP_ENV="$T/old.env" sh "$T/mut/restore-test.sh" local > "$T/o" 2>&1; rc=$?
  t "mutant restore-test.sh without the age warning still passes, so the exit code alone proves nothing" "$rc" 0
  t "mutant restore-test.sh without the age warning prints no WARN (test is live)" "$(grep -c 'WARN' "$T/o")" 0
  mutant '/^warn_if_old/d' restore-test-keys.sh
  keyid | EXPECTED_KEY_ID=k1 BACKUP_ENV="$T/old.env" sh "$T/mut/restore-test-keys.sh" local > "$T/o" 2>&1; rc=$?
  t "mutant restore-test-keys.sh without the age warning still passes, so the exit code alone proves nothing" "$rc" 0
  t "mutant restore-test-keys.sh without the age warning prints no WARN (test is live)" "$(grep -c 'WARN' "$T/o")" 0
  mutant 's/^warn_if_old "\$NAME"/# warn_if_old "$NAME"/' restore-test.sh
  dbid | BACKUP_ENV="$T/old.env" sh "$T/mut/restore-test.sh" local > "$T/o" 2>&1
  t "mutant with the warn_if_old call commented out prints no WARN (test is live)" "$(grep -c 'WARN' "$T/o")" 0
  rmtree "$T/old"
  failure_scenarios

  # 8. Telegram: token ide kroz stdin, nikad u argumente ni u log
  printf 'TELEGRAM_BOT_TOKEN=secrettoken123\nTELEGRAM_CHAT_ID=42\n' >> "$T/backup.env"
  FAKE_DUMP_FAIL=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; t "failure with a token exits non-zero" "$(grep -c 'BACKUP FAILED' "$T/o")" 1
  t "Telegram alarm is sent once" "$(wc -l < "$T/curl.args" | tr -d ' ')" 1
  t "token is not on the curl command line" "$(grep -c secrettoken123 "$T/curl.args")" 0
  t "token is not in the log" "$(grep -c secrettoken123 "$T/o")" 0
  t "the token reached curl through stdin, inside the Telegram URL" "$(grep -c 'api.telegram.org/botsecrettoken123/sendMessage' "$T/curl.stdin")" 1
  t "the chat id was sent to curl as data" "$(grep -c 'chat_id=42' "$T/curl.args")" 1
  # Mutacija: URL bez tokena. Bez provere stdin-a gore ovo ne bi bilo primeceno (alarm bi i dalje stizao do curl-a).
  mutant 's#bot%s/sendMessage#bot/sendMessage#' lib.sh
  resetlogs; FAKE_DUMP_FAIL=1 sh "$T/mut/backup.sh" > "$T/o" 2>&1
  t "mutant that drops the token from the URL is caught (test is live)" "$(grep -c 'api.telegram.org/botsecrettoken123/sendMessage' "$T/curl.stdin")" 0
  t "the mutant still called curl once (so the assertion above can fail)" "$(wc -l < "$T/curl.args" | tr -d ' ')" 1
  # backup.env sa tokenom mora da bude 600: ostali korisnici NAS-a ne smeju ni da ga procitaju (samo gde chmod zaista postavlja bit).
  cp "$T/backup.env" "$T/tokperm.env"; chmod 644 "$T/tokperm.env"
  if [ "$(ls -ld "$T/tokperm.env" | cut -c5)" = r ] && [ "$(ls -ld "$T/tokperm.env" | cut -c8)" = r ]; then
    resetlogs; BACKUP_ENV="$T/tokperm.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a readable backup.env that holds the token is refused" "$(grep -c 'must not be readable by group or others' "$T/o")" 1
    t "that refusal reaches neither docker nor Telegram" "$(wc -c < "$T/docker.log" | tr -d ' ')$(wc -c < "$T/curl.args" | tr -d ' ')" 00
    mutant '/^  if \[ -n "\${TELEGRAM_BOT_TOKEN:-}" \] && ! mode_private/,/^  fi$/d' lib.sh
    sleep 1; BACKUP_ENV="$T/tokperm.env" sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the token permission check accepts a 644 backup.env (test is live)" "$(grep -c 'must not be readable' "$T/o")" 0
  else
    [ -z "${CI:-}" ] || { bad=$((bad + 1)); echo "FAIL chmod has no effect and CI is set: the backup.env token permission test cannot run"; }
    echo "skip backup.env token permission test: chmod has no effect on this file system (mode_private is covered above)"
  fi
  resetlogs
  sleep 1; sh "$HERE/backup.sh" > "$T/o" 2>&1; t "success with a token exits 0" $? 0
  t "success sends no alarm" "$(wc -l < "$T/curl.args" | tr -d ' ')" 0
  # Alarm koji ne moze da se posalje ne sme da promeni ishod: izlazni kod ostaje kod prave greske.
  FAKE_CURL_FAIL=1 FAKE_DUMP_FAIL=1 sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?
  t "a failing Telegram delivery keeps the original exit code" "$rc" 1
  t "a failing Telegram delivery is only a warning" "$(grep -c 'telegram alarm was not delivered' "$T/o")" 1
  t "the real failure is still reported" "$(grep -c 'BACKUP FAILED' "$T/o")" 1

  # 9. Mrtvacki prekidac (PING_URL). Token iz URL-a (UUID) se trazi svuda: log, argumenti curl-a (tu je i tekst Telegram poruke).
  PTOK=00000000-aaaa-bbbb-cccc-000000000001
  PU="https://ping.example.invalid/$PTOK"
  pingenv() { cp "$T/backup.env" "$T/$2"; printf 'PING_URL="%s"\n' "$1" >> "$T/$2"; }
  pingenv "$PU" ping.env
  pcount() { grep -cxF "url = \"$1\"" "$T/curl.stdin"; }   # koliko puta je pozvan tacno taj URL
  leaks() { cat "$T/o" "$T/curl.args" | grep -c "$PTOK"; }
  resetlogs; sleep 1
  BACKUP_ENV="$T/ping.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "success with PING_URL exits 0" "$rc" 0
  t "success pings the URL exactly once" "$(pcount "$PU")" 1
  t "success also sent the start ping" "$(pcount "$PU/start")" 1
  t "success sent no fail ping" "$(pcount "$PU/fail")" 0
  t "the ping has a timeout and 2 retries" "$(grep -c -e '-m 10' "$T/curl.args")$(grep -c -e '--retry 2' "$T/curl.args")" 22
  t "the ping URL is not on the curl command line (it goes through stdin)" "$(grep -c ping.example "$T/curl.args")" 0
  t "success sends no Telegram message" "$(grep -c api.telegram.org "$T/curl.stdin")" 0
  t "the ping token is not in the log or in any curl argument" "$(leaks)" 0
  resetlogs
  FAKE_DUMP_FAIL=1 BACKUP_ENV="$T/ping.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?; t "failure with PING_URL exits non-zero" "$(nz "$rc")" yes
  t "failure pings the /fail URL once" "$(pcount "$PU/fail")" 1
  t "failure never pings the success URL" "$(pcount "$PU")" 0
  t "failure still sends the Telegram alarm" "$(grep -c api.telegram.org "$T/curl.stdin")" 1
  t "failure: the ping token is not in the log or in the Telegram text" "$(leaks)" 0
  resetlogs; sleep 1
  FAKE_PING_FAIL=1 BACKUP_ENV="$T/ping.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "a failing ping does not fail the backup" "$rc" 0
  t "a failing ping still ends with BACKUP OK" "$(grep -c 'BACKUP OK' "$T/o")" 1
  t "a failing ping is logged as ping failed" "$(grep -c 'warning: ping failed' "$T/o")" 1
  t "a failing ping is reported in the Telegram text" "$(grep -c 'ping failed' "$T/curl.args")" 1
  t "a failing ping never leaks the URL even though curl printed it" "$(leaks)" 0
  resetlogs
  FAKE_PING_FAIL=1 FAKE_DUMP_FAIL=1 BACKUP_ENV="$T/ping.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?; t "a failing /fail ping keeps the exit code 1" "$rc" 1
  t "a failing /fail ping is reported in the Telegram alarm" "$(grep -c 'FAILED.*ping failed' "$T/curl.args")" 1
  t "a failing /fail ping never leaks the URL" "$(leaks)" 0
  # Bez PING_URL: upozorenje, nijedan ping, backup prolazi.
  resetlogs; sleep 1
  sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?; [ "$rc" -eq 0 ] || cat "$T/o"; t "without PING_URL the backup still succeeds" "$rc" 0
  t "without PING_URL there is a dead man switch warning" "$(grep -c 'dead man switch disabled' "$T/o")" 1
  t "without PING_URL nothing is pinged" "$(grep -c ping.example "$T/curl.stdin")" 0
  # Nevazeci URL se odbija pre svega, bez ikakvog poziva na njega i bez ispisa vrednosti.
  for v in 'ftp://ping.example.invalid/x' 'ping.example.invalid/x' 'https://ping.example.invalid/a b' 'https://ping.example.invalid/x?y=1' 'https://ping.example.invalid/x#f' 'https://' 'javascript:alert(1)'; do
    resetlogs; pingenv "$v" bad.env
    BACKUP_ENV="$T/bad.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?
    t "PING_URL '$v' is refused" "$(grep -c 'PING_URL must be an http(s) URL' "$T/o")$(nz "$rc")" 1yes
    t "the refused value is not printed and never pinged" "$(cat "$T/o" "$T/curl.stdin" | grep -c 'ping.example')$(wc -c < "$T/docker.log" | tr -d ' ')" 00
  done
  # PING_URL je tajna: fajl citljiv grupi ili svetu se odbija (samo gde chmod zaista postavlja bit; bez Telegram tokena, koji ima svoju proveru).
  grep -v '^TELEGRAM_' "$T/backup.env" > "$T/pingperm.env"; printf 'PING_URL="%s"\n' "$PU" >> "$T/pingperm.env"; chmod 644 "$T/pingperm.env"
  if [ "$(ls -ld "$T/pingperm.env" | cut -c5)" = r ] && [ "$(ls -ld "$T/pingperm.env" | cut -c8)" = r ]; then
    resetlogs; BACKUP_ENV="$T/pingperm.env" sh "$HERE/backup.sh" > "$T/o" 2>&1; t "a readable backup.env that holds PING_URL is refused" "$(grep -c 'holds PING_URL' "$T/o")" 1
    mutant '/^  if \[ -n "\${PING_URL:-}" \] && ! mode_private/,/^  fi$/d' lib.sh
    sleep 1; BACKUP_ENV="$T/pingperm.env" sh "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the PING_URL permission check accepts a 644 backup.env (test is live)" "$(grep -c 'holds PING_URL' "$T/o")" 0
  else
    [ -z "${CI:-}" ] || { bad=$((bad + 1)); echo "FAIL chmod has no effect and CI is set: the backup.env PING_URL permission test cannot run"; }
    echo "skip backup.env PING_URL permission test: chmod has no effect on this file system"
  fi
  # Mutanti: svaki mora da obori odgovarajuci test iznad.
  mutant 's/^if ! ping_url "";.*$/if false; then/' backup.sh
  resetlogs; sleep 1; BACKUP_ENV="$T/ping.env" sh "$T/mut/backup.sh" > "$T/o" 2>&1
  t "mutant without the success ping sends none (test is live)" "$(pcount "$PU")" 0
  mutant 's#ping_url /fail#ping_url ""#' backup.sh
  resetlogs; FAKE_DUMP_FAIL=1 BACKUP_ENV="$T/ping.env" sh "$T/mut/backup.sh" > "$T/o" 2>&1
  t "mutant that pings success on failure is caught (test is live)" "$(pcount "$PU")" 1
  mutant 's# > /dev/null 2>&1$##' lib.sh
  resetlogs; sleep 1; FAKE_PING_FAIL=1 BACKUP_ENV="$T/ping.env" sh "$T/mut/backup.sh" > "$T/o" 2>&1
  t "mutant that shows curl's output leaks the URL (test is live)" "$([ "$(leaks)" -gt 0 ] && echo yes)" yes
  mutant 's#^  printf .%s. "\$PING_URL" | grep -Eq.*$#  :#' lib.sh
  resetlogs; pingenv 'ftp://ping.example.invalid/x' bad.env; BACKUP_ENV="$T/bad.env" sh "$T/mut/backup.sh" > "$T/o" 2>&1
  t "mutant without the URL validation accepts an ftp URL (test is live)" "$(grep -c 'PING_URL must be' "$T/o")" 0
  mutant 's/^ping_url \/start.*$//' backup.sh
  resetlogs; sleep 1; BACKUP_ENV="$T/ping.env" sh "$T/mut/backup.sh" > "$T/o" 2>&1
  t "mutant without the start ping sends none (test is live)" "$(pcount "$PU/start")" 0
  resetlogs
else
  # U CI-ju preskakanje nije dozvoljeno: bez tar-a i sha256sum-a odeljci 5 do 8 se ne izvrsavaju, a to mora da bude greska.
  if [ -n "${CI:-}" ]; then bad=$((bad + 1)); echo "FAIL tar or sha256sum is missing and CI is set: sections 5 to 8 would be skipped"; else echo "skip backup.sh flow: tar or sha256sum missing"; fi
fi

echo "$ok passed, $bad failed"; [ "$bad" -eq 0 ]
