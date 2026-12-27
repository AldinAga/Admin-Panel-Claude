#!/usr/bin/env bash
# STAGING ONLY: tests the staging scripts in this folder. Production tests: infra/production/backup/test.sh.
# Control-flow test of backup.sh, restore.sh and restore-drill.sh with stand-ins for docker, age, rclone
# and curl (no network, no Docker, no real age). It proves the scripts' logic: exit codes, failure
# notifications, refusals, retention by sets, manifest comparison, key checks, clean-up, and with three
# mutation checks that the tests really fail when a guard is removed. Real openssl is used for key
# derivation. It does NOT prove that real age, rclone or Postgres behave as the stand-ins do; that is
# what the first real drill is for.
#   bash infra/backup/selftest.sh
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/remote" "$T/keys/keys" "$T/mig" "$T/local"
touch "$T/mig/0001_a.sql" "$T/mig/0002_b.sql"
printf 'x%.0s' $(seq 5000) > "$T/dump.bin"
echo age1selftestrecipient > "$T/recipients"; echo identity > "$T/identity"
openssl genpkey -algorithm ed25519 -out "$T/keys/keys/k1.pem" 2> /dev/null
# shellcheck source=lib.sh
. "$HERE/lib.sh"
FAKE_PUB=$(pub_from_pem "$T/keys/keys/k1.pem")

cat > "$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
a="$*"; echo "$a" >> "$FAKE/docker.log"
case "$a" in
  *pg_dump*) head -c "${FAKE_DUMP_BYTES:-5000}" "$FAKE/dump.bin" ;;
  *"pg_restore -l"*) cat > /dev/null
     for t in operator client license signing_key key_set invoice outbox_event schema_migrations; do
       [ "$t" = "${FAKE_TOC_MISSING:-}" ] || echo "1; 0 0 TABLE DATA public $t postgres"; done ;;
  *"pg_restore -a -t "*) cat > /dev/null; t=${a##* }; d=1; [ "$t" = license ] && d=3; [ "$t" = schema_migrations ] && d=2
     v=FAKE_ROWS_$t; n=${!v:-$d}; echo "COPY public.$t (id) FROM stdin;"; for _ in $(seq "$n"); do echo row; done; echo '\.' ;;
  *pg_restore*) cat > /dev/null ;;
  cp*) tar -C "$FAKE/keys" -cf - keys ;;
  *"select key_id from signing_key"*) echo "${FAKE_IDS-k1}" ;;
  *"jsonb_array_elements"*) echo "k1|${FAKE_SET_PUB:-$FAKE_PUB}" ;;
  *"status in"*) echo "k1|$FAKE_PUB" ;;
  *"status = 'active'"*) echo "${FAKE_ACTIVE:-1}" ;;
  *"from schema_migrations order"*) echo "${FAKE_NEWEST-0002_b.sql}" ;;
  *"count(*) from "*) t=${a##*from }; t=${t%% *}; d=1; [ "$t" = license ] && d=3; [ "$t" = schema_migrations ] && d=2
     v=FAKE_COUNT_$t; echo "${!v:-$d}" ;;
esac
EOF
cat > "$T/bin/age" <<'EOF'
#!/usr/bin/env bash
dec=0; while [ $# -gt 1 ]; do case $1 in -d) dec=1; shift;; -R|-i) shift 2;; -o) out=$2; shift 2;; *) break;; esac; done
if [ $dec = 1 ]; then tail -n +2 "$1" > "$out"; else { echo AGE-STUB; cat "$1"; } > "$out"; fi
EOF
cat > "$T/bin/rclone" <<'EOF'
#!/usr/bin/env bash
cmd=$1; shift; p() { echo "$FAKE/remote/${1#gd:}"; }
rc=0; [ "${FAKE_RCLONE_FAIL:-}" = "$cmd" ] && rc=1
case $cmd in
  copy) src=$1; dst=$2; shift 2; case $src in gd:*) src=$(p "$src");; esac; case $dst in gd:*) dst=$(p "$dst"); mkdir -p "$dst";; esac
        while [ $# -gt 0 ]; do cp "$src/$2" "$dst/"
          # a real mismatch: the remote copy gets one extra byte, so check must find it by comparing content
          [ -n "${FAKE_CORRUPT:-}" ] && printf 'X' >> "$dst/$2"
          shift 2; done ;;
  check) a=$1; b=$(p "$2"); shift 2; while [ $# -gt 0 ]; do if [ "$1" = --include ]; then cmp -s "$a/$2" "$b/$2" || exit 1; fi; shift; done ;;
  lsf) d=$(p "$1"); [ -d "$d" ] && ls "$d" ;;
  deletefile) [ $rc = 0 ] && rm "$(p "$1")" ;;
esac
exit $rc
EOF
cat > "$T/bin/curl" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$FAKE/curl.args"
case "$*" in *"-K -"*) sed -n 's/^url = "\(.*\)"$/\1/p' >> "$FAKE/curl.log" ;; esac
EOF
printf '#!/usr/bin/env bash\necho "$*" >> "$FAKE/failcmd.log"\n' > "$T/bin/failcmd"
chmod +x "$T/bin/"*
cat > "$T/backup.env" <<EOF
RCLONE_REMOTE=gd:b
AGE_RECIPIENTS_FILE=$T/recipients
LOCAL_DIR=$T/local
MIGRATIONS_DIR=$T/mig
KEEP_DAILY=14
PING_URL=http://ping/ok
FAIL_URL=http://ping/fail
PRUNE_FAIL_URL=http://ping/prune
FAIL_CMD=$T/bin/failcmd
EOF
export FAKE=$T FAKE_PUB BACKUP_ENV=$T/backup.env PATH="$T/bin:$PATH" AGE_IDENTITY=$T/identity

ok=0; bad=0

ok=0; bad=0
t() { if [ "$2" = "$3" ]; then ok=$((ok + 1)); echo "ok   $1"; else bad=$((bad + 1)); echo "FAIL $1 (got $2, want $3)"; fi; }
nz() { if [ "$1" -ne 0 ]; then echo yes; else echo no; fi; }
cnt() { ls "$T/remote/b/daily" 2> /dev/null | grep -c "^$1-"; }
calls() { grep -c "$1" "$T/curl.log" 2> /dev/null || true; }
rl() { : > "$T/curl.log"; : > "$T/curl.args"; : > "$T/failcmd.log"; }
fresh() { sleep 1; "$HERE/backup.sh" > "$T/out.bak" 2>&1; }
bak() { sleep 1; "$HERE/backup.sh" > "$T/o" 2>&1; }
sed 's#^PING_URL=.*#PING_URL=https://hc-ping.example/CHANGE_ME#' "$T/backup.env" > "$T/bad.env"
sed 's#^KEEP_DAILY=.*#KEEP_DAILY=0\nKEEP_WEEKLY=0#' "$T/backup.env" > "$T/keep0.env"

# Seed 20 old sets, a foreign file and stale plaintext dirs (old ones must be wiped, a fresh one kept).
mkdir -p "$T/remote/b/daily" "$T/local/.work.old" "$T/local/.drill.old" "$T/local/.work.recent"
echo secret > "$T/local/.work.old/x"; touch -d '3 days ago' "$T/local/.work.old" "$T/local/.drill.old"
for i in $(seq -w 1 20); do touch "$T/remote/b/daily/db-202001${i}T000000Z.dump.age" "$T/remote/b/daily/keys-202001${i}T000000Z.tar.age" "$T/remote/b/daily/manifest-202001${i}T000000Z.txt.age"; done
touch "$T/remote/b/daily/README.txt"
rl; BACKUP_STATUS_DIR="$T/status" "$HERE/backup.sh" > "$T/out1" 2>&1; t "backup exits 0" $? 0
t "a verified run writes last-success.json with a UTC stamp" "$(grep -c '^{"lastSuccessAt":"20[2-9][0-9]-[01][0-9]-[0-3][0-9]T[0-9:]*Z"}$' "$T/status/last-success.json" 2> /dev/null)" 1
t "retention keeps 14 sets (db)" "$(cnt db)" 14
t "retention keeps 14 sets (keys)" "$(cnt keys)" 14
t "retention keeps 14 sets (manifest)" "$(cnt manifest)" 14
t "retention never touches a foreign file" "$([ -e "$T/remote/b/daily/README.txt" ] && echo kept)" kept
t "success calls the dead-man ping once" "$(calls http://ping/ok)" 1
t "success does not call the fail url" "$(calls http://ping/fail)" 0
t "ping URL is never on the command line" "$(grep -c ping "$T/curl.args")" 0
t "stale .work/.drill dirs older than a day are wiped" "$(ls -a "$T/local" | grep -c '^\.\(work\|drill\)\.old')" 0
t "a recent work dir is left alone" "$([ -d "$T/local/.work.recent" ] && echo kept)" kept
rm -rf "$T/local/.work.recent"
t "no plaintext work dir is left behind" "$(ls -a "$T/local" | grep -c '^\.work')" 0
before=$(ls "$T/remote/b/daily" | wc -l)

rl; BACKUP_ENV=$T/bad.env "$HERE/backup.sh" > "$T/o" 2>&1; t "placeholder PING_URL is refused" "$(nz $?)" yes
rl; FAKE_DUMP_BYTES=10 "$HERE/backup.sh" > "$T/o" 2>&1; rc=$?
t "empty dump exits non-zero" "$(nz $rc)" yes
t "failure calls the fail url" "$(calls http://ping/fail)" 1
t "failure runs FAIL_CMD with the exit code" "$(cat "$T/failcmd.log")" 1
t "failure does not call the dead-man ping" "$(calls http://ping/ok)" 0
t "empty dump leaves the remote untouched" "$(ls "$T/remote/b/daily" | wc -l)" "$before"
bak; FAKE_TOC_MISSING=license "$HERE/backup.sh" > "$T/o" 2>&1; t "dump without a key table is refused" "$(nz $?)" yes
t "key listed in DB but missing in archive is refused" "$(FAKE_IDS='k1 k2' bak; nz $?)" yes
# Empty database: the dump is far over MIN_DB_BYTES, so only row counts and key ids can refuse it.
rl; FAKE_ROWS_operator=0 FAKE_ROWS_license=0 FAKE_ROWS_signing_key=0 FAKE_ROWS_key_set=0 FAKE_IDS="" bak; t "empty database is refused" "$(nz $?)" yes
t "empty database sends no dead-man ping" "$(calls http://ping/ok)" 0
FAKE_ROWS_license=0 bak; t "empty license table alone is refused" "$(nz $?)" yes
FAKE_IDS="" bak; t "no signing_key ids alone is refused" "$(nz $?)" yes
t "failed upload (files already copied) exits non-zero" "$(FAKE_RCLONE_FAIL=copy bak; nz $?)" yes
rl; FAKE_CORRUPT=1 BACKUP_STATUS_DIR="$T/status_fail" bak; t "remote copy differing by one byte exits non-zero" "$(nz $?)" yes
t "a failed check writes no status file" "$([ -e "$T/status_fail/last-success.json" ] && echo yes || echo no)" no
t "mismatch calls the fail url, not the ping" "$(calls http://ping/fail)$(calls http://ping/ok)" 10
t "failed upload or mismatch prunes nothing" "$([ "$(ls "$T/remote/b/daily" | wc -l)" -ge "$before" ] && echo yes)" yes
t "no plaintext work dir after failures" "$(ls -a "$T/local" | grep -c '^\.work')" 0
# The upload-failure status check comes after the fail-url count above, which needs the log to hold the mismatch run only.
rl; FAKE_RCLONE_FAIL=copy BACKUP_STATUS_DIR="$T/status_fail" bak
t "a failed upload writes no status file" "$([ -e "$T/status_fail/last-success.json" ] && echo yes || echo no)" no

# A failed delete after a verified upload must not fail the backup.
rl; FAKE_RCLONE_FAIL=deletefile bak; t "failed prune still exits 0" $? 0
t "failed prune still sends the dead-man ping" "$(calls http://ping/ok)" 1
t "failed prune raises its own signal" "$(calls http://ping/prune)" 1
t "failed prune is not BACKUP FAILED" "$(calls http://ping/fail)" 0

# KEEP_DAILY=0 means 1: the set just uploaded survives, everything older goes.
BACKUP_ENV=$T/keep0.env fresh; newts=$(grep -o 'BACKUP OK [0-9TZ]*' "$T/out.bak" | awk '{print $3}')
t "keep=0 backup exits 0" "$(grep -c 'BACKUP OK' "$T/out.bak")" 1
t "keep=0 leaves exactly the new set" "$(ls "$T/remote/b/daily" | grep -c "^\(db\|keys\|manifest\)-$newts")" 3
t "keep=0 leaves nothing older" "$(ls "$T/remote/b/daily" | grep -c '^db-')" 1

# Restore safety
: > "$T/docker.log"
for badname in postgres admin_panel "x_restorecheck;drop" Foo_restorecheck; do
  "$HERE/restore.sh" "$T/w0" --db "$badname" > /dev/null 2>&1; t "restore refuses db '$badname'" "$(nz $?)" yes
done
t "refused names never reach docker" "$(grep -c dropdb "$T/docker.log")" 0

# Drill on the good set
"$HERE/restore-drill.sh" > "$T/out4" 2>&1; t "drill OK exits 0" $? 0
t "drill says DRILL OK" "$(grep -c 'DRILL OK' "$T/out4")" 1
t "drill leaves no plaintext behind" "$(ls -a "$T/local" | grep -c '^\.drill')" 0
"$HERE/restore.sh" "$T/w" --db scratch_restorecheck > /dev/null 2>&1
t "decrypted dump equals the original" "$(cmp -s "$T/w/db.dump" "$T/dump.bin" && echo same)" same
t "manifest holds the dump's license rows" "$(grep -c '^license 3$' "$T/w/manifest.txt")" 1
t "keys extracted without the top dir" "$([ -s "$T/w/keys/k1.pem" ] && echo yes)" yes
rl; FAKE_COUNT_license=2 "$HERE/restore-drill.sh" > "$T/o" 2>&1; t "drill fails on 2 of 3 rows" "$(nz $?)" yes
t "drill names the table" "$(grep -c 'table license has 2 rows' "$T/o")" 1
t "failing drill calls FAIL_URL" "$(calls http://ping/fail)" 1
t "failing drill runs FAIL_CMD too" "$(cat "$T/failcmd.log")" 1
FAKE_SET_PUB=AAAA "$HERE/restore-drill.sh" > "$T/o" 2>&1; t "drill fails when key_set disagrees with the PEM" "$(nz $?)" yes
FAKE_ACTIVE=0 "$HERE/restore-drill.sh" > "$T/o" 2>&1; t "drill fails with no active key" "$(nz $?)" yes

# Half set: db files only
mv "$T/remote/b/daily" "$T/remote/b/keep"; mkdir "$T/remote/b/daily"; cp "$T/remote/b/keep/"db-2* "$T/remote/b/daily/"
"$HERE/restore-drill.sh" > "$T/o" 2>&1; t "drill refuses a half set" "$(nz $?)" yes
rm -rf "$T/remote/b/daily"; mv "$T/remote/b/keep" "$T/remote/b/daily"

# Newer backups with bad content: the drill always takes the newest set
FAKE_ROWS_license=0 BACKUP_ALLOW_EMPTY=1 fresh; t "empty license accepted only with BACKUP_ALLOW_EMPTY=1" "$(grep -c 'BACKUP OK' "$T/out.bak")" 1
FAKE_COUNT_license=0 "$HERE/restore-drill.sh" > "$T/o" 2>&1; t "drill fails on an empty license table (0 = 0)" "$(nz $?)" yes
t "drill says the table is empty" "$(grep -c 'license is empty' "$T/o")" 1
FAKE_ROWS_schema_migrations=0 fresh
FAKE_COUNT_schema_migrations=0 FAKE_NEWEST="" "$HERE/restore-drill.sh" > "$T/o" 2>&1; t "drill fails on an empty schema_migrations" "$(nz $?)" yes
t "drill says schema_migrations is empty" "$(grep -c 'schema_migrations is empty' "$T/o")" 1

# Mutation checks: break one guard in a copy; the matching scenario must then be accepted.
mut() { rm -rf "$T/mut"; cp -r "$HERE" "$T/mut"; sed -i "$1" "$T/mut/$2"; }
mut 's/|| fail "remote copy in \$t differs from local"/|| true/' backup.sh
sleep 1; FAKE_CORRUPT=1 "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the rclone check guard passes (test is live)" $? 0
mut '/^write_status || /d' backup.sh
sleep 1; BACKUP_STATUS_DIR="$T/status_mut" "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the write_status call writes no status file (test is live)" "$([ -e "$T/status_mut/last-success.json" ] && echo yes || echo no)" no
mut 's/|| fail "upload to \$t failed"/|| true/' backup.sh
sleep 1; FAKE_RCLONE_FAIL=copy "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the upload guard passes (test is live)" $? 0
mut 's/|| fail "table \$t is empty in the dump[^"]*"/|| true/' backup.sh
sleep 1; FAKE_ROWS_license=0 "$T/mut/backup.sh" > "$T/o" 2>&1; t "mutant without the non-empty guard passes (test is live)" $? 0
mut '/\*) fail "refusing database/d' restore.sh
: > "$T/docker.log"; "$T/mut/restore.sh" "$T/w3" --db postgres > /dev/null 2>&1
t "mutant without the name allow-list reaches dropdb (test is live)" "$(grep -c 'dropdb.*postgres' "$T/docker.log")" 1

# Last, because it removes the key file: a backup made without the by-name check, then the drill must catch it.
rm "$T/keys/keys/k1.pem"; FAKE_IDS="" BACKUP_ALLOW_EMPTY=1 fresh
"$HERE/restore-drill.sh" > "$T/o" 2>&1
t "drill fails when the PEM is missing from the archive" "$(nz $?)" yes
t "drill names the missing key" "$(grep -c 'k1.pem missing' "$T/o")" 1

echo "$ok passed, $bad failed"; [ $bad -eq 0 ]