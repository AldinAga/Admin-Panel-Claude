#!/usr/bin/env bash
# Control-flow test of backup.sh, restore.sh and restore-drill.sh with stand-ins for docker, age
# and rclone (no network, no Docker, no real crypto). It proves the scripts' logic: exit codes,
# empty-dump refusal, retention counts, key-file check, drill verdicts. It does NOT prove that
# real age, rclone or Postgres behave as the stand-ins do; that is what the first real drill is for.
#   bash infra/backup/selftest.sh
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/remote" "$T/keys/keys" "$T/mig" "$T/local"
echo pem > "$T/keys/keys/k1.pem"; touch "$T/mig/0001_a.sql" "$T/mig/0002_b.sql"
printf 'x%.0s' $(seq 5000) > "$T/dump.bin"
echo age1selftestrecipient > "$T/recipients"; echo identity > "$T/identity"

cat > "$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
a="$*"
case "$a" in
  *pg_dump*) head -c "${FAKE_DUMP_BYTES:-5000}" "$FAKE/dump.bin" ;;
  *"pg_restore -l"*) cat > /dev/null; echo "; TABLE DATA public operator" ;;
  *pg_restore*) cat > /dev/null ;;
  cp*) tar -C "$FAKE/keys" -cf - keys ;;
  *"from signing_key where"*) echo k1 ;;
  *"from schema_migrations order"*) echo 0002_b.sql ;;
  *"count(*) from schema_migrations"*) echo 2 ;;
  *"count(*) from signing_key"*) echo "${FAKE_ROWS:-1}" ;;
  *"count(*)"*) echo 1 ;;
  *) : ;;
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
case $cmd in
  copy) src=$1; dst=$2; shift 2; case $src in gd:*) src=$(p "$src");; esac; case $dst in gd:*) dst=$(p "$dst"); mkdir -p "$dst";; esac
        while [ $# -gt 0 ]; do cp "$src/$2" "$dst/"; shift 2; done ;;
  check) a=$1; b=$(p "$2"); shift 2; while [ $# -gt 0 ]; do [ "$1" = --include ] && { cmp -s "$a/$2" "$b/$2" || exit 1; }; shift; done ;;
  lsf) d=$(p "$1"); [ -d "$d" ] && ls "$d" ;;
  deletefile) rm "$(p "$1")" ;;
esac
EOF
chmod +x "$T/bin/"*
cat > "$T/backup.env" <<EOF
RCLONE_REMOTE=gd:b
AGE_RECIPIENTS_FILE=$T/recipients
LOCAL_DIR=$T/local
MIGRATIONS_DIR=$T/mig
KEEP_DAILY=14
EOF
export FAKE=$T BACKUP_ENV=$T/backup.env PATH="$T/bin:$PATH" AGE_IDENTITY=$T/identity

ok=0; bad=0
t() { if [ "$2" = "$3" ]; then ok=$((ok + 1)); echo "ok   $1"; else bad=$((bad + 1)); echo "FAIL $1 (got $2, want $3)"; fi; }
count() { ls "$T/remote/b/daily" 2>/dev/null | grep -c "^$1-"; }

mkdir -p "$T/remote/b/daily"
for i in $(seq -w 1 20); do touch "$T/remote/b/daily/db-202001${i}T000000Z.dump.age" "$T/remote/b/daily/keys-202001${i}T000000Z.tar.age"; done
"$HERE/backup.sh" > "$T/out1" 2>&1; t "backup exits 0" $? 0
t "retention keeps 14 db files" "$(count db)" 14
t "retention keeps 14 keys files" "$(count keys)" 14
t "newest copy is the one just made" "$(ls "$T/remote/b/daily" | grep -c "^db-$(date -u +%Y)")" 1

before=$(ls "$T/remote/b/daily" | wc -l)
FAKE_DUMP_BYTES=10 "$HERE/backup.sh" > "$T/out2" 2>&1; rc=$?
t "empty dump exits non-zero" "$([ $rc -ne 0 ] && echo yes)" yes
t "empty dump uploads and prunes nothing" "$(ls "$T/remote/b/daily" | wc -l)" "$before"

sleep 1; mv "$T/remote/b/daily" "$T/remote/b/daily.keep"; mkdir "$T/remote/b/daily"
cp "$T/remote/b/daily.keep/"*"T"*"Z.dump.age" "$T/remote/b/daily/" 2>/dev/null
"$HERE/restore-drill.sh" > "$T/out3" 2>&1; t "drill refuses a half pair" "$([ $? -ne 0 ] && echo yes)" yes
rm -rf "$T/remote/b/daily"; mv "$T/remote/b/daily.keep" "$T/remote/b/daily"

"$HERE/restore-drill.sh" > "$T/out4" 2>&1; t "drill OK exits 0" $? 0
t "drill says DRILL OK" "$(grep -c 'DRILL OK' "$T/out4")" 1
"$HERE/restore.sh" "$T/w" --db scratch > /dev/null 2>&1
t "decrypted dump equals the original" "$(cmp -s "$T/w/db.dump" "$T/dump.bin" && echo same)" same
t "keys extracted without the top dir" "$(cat "$T/w/keys/k1.pem")" pem
"$HERE/restore.sh" "$T/w2" --db admin_panel > /dev/null 2>&1; t "restore refuses the live db name" "$([ $? -ne 0 ] && echo yes)" yes

rm "$T/keys/keys/k1.pem"; sleep 1
"$HERE/backup.sh" > "$T/out6" 2>&1; t "backup refuses keys archive missing a key the DB lists" "$([ $? -ne 0 ] && echo yes)" yes
FAKE_ROWS=0 "$HERE/backup.sh" > /dev/null 2>&1  # a pair without the key file, as if the stand-in DB listed none
"$HERE/restore-drill.sh" > "$T/out5" 2>&1; t "drill fails when a key file is missing" "$?" 1
t "drill names the missing key" "$(grep -c 'k1.pem missing' "$T/out5")" 1

echo "$ok passed, $bad failed"; [ $bad -eq 0 ]
