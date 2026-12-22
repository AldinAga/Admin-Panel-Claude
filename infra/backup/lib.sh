# STAGING ONLY (see infra/production/backup/ for production).
# Shared helpers, sourced by backup.sh, restore.sh and restore-drill.sh. Not executable on its own.
# Portable on purpose (busybox on Synology DSM): no find -printf, no base64 -w, no GNU-only flags.

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }

# Tables whose data must be in every dump and whose row counts go into the manifest.
TABLES=${MANIFEST_TABLES:-operator client license signing_key key_set invoice outbox_event schema_migrations}

# Tables that must hold rows in a real backup and in a restore (an empty database must never count as a backup).
REQUIRE_NONEMPTY=${REQUIRE_NONEMPTY:-operator license signing_key key_set}

# GET a URL without putting it on the command line (a ping URL is a secret; ps would show it).
curl_url() { printf 'url = "%s"\n' "$1" | curl -fsS -m 10 -K - -o /dev/null; }

# Plaintext work dirs that a kill -9 or a power cut left behind (older than a day) are wiped.
clean_stale() {
  local d
  for d in $(find "$1" -maxdepth 1 \( -name '.work.*' -o -name '.drill.*' \) -mtime +0 2> /dev/null); do wipe "$d"; done
}

# Overwrite then delete every file under $1 (plain rm -rf where shred is missing).
wipe() {
  [ -n "${1:-}" ] && [ -e "$1" ] || return 0
  if command -v shred > /dev/null 2>&1; then find "$1" -type f -exec shred -u {} + 2> /dev/null || true; fi
  rm -rf "$1"
}

# Ed25519 public key of a PEM private key as base64url without padding (32 raw bytes).
pub_from_pem() {
  openssl pkey -in "$1" -pubout -outform DER | tail -c 32 | openssl base64 -A | tr '+/' '-_' | tr -d '='
}

# Normalise a stored public key the same way, so base64 vs base64url spelling cannot cause a false verdict.
norm_pub() { printf '%s' "$1" | tr '+/' '-_' | tr -d '=\n'; }

# Row count of table $2 inside the dump file $1, read from the dump itself (COPY blocks), so the number
# describes exactly what the dump holds, with no snapshot race against the live database.
rows_in_dump() {
  "$DOCKER" exec -i "$PG_CONTAINER" pg_restore -a -t "$2" < "$1" |
    awk '/^COPY /{c=1;next} /^\\\.$/{c=0} c{n++} END{print n+0}'
}

# Reads names on stdin, prints those whose timestamp is not among the newest $1 timestamps.
# Files are grouped by timestamp, so a db, keys and manifest file always go together (a "set").
# Names that carry no timestamp are never printed.
old_sets() {
  local names keep f ts
  names=$(cat)
  keep=$(printf '%s\n' "$names" | sed -n 's/^[a-z]*-\([0-9]\{8\}T[0-9]\{6\}Z\)\..*/\1/p' | sort -ru | head -n "$1")
  printf '%s\n' "$names" | while read -r f; do
    ts=$(printf '%s\n' "$f" | sed -n 's/^[a-z]*-\([0-9]\{8\}T[0-9]\{6\}Z\)\..*/\1/p')
    [ -n "$ts" ] || continue
    printf '%s\n' "$keep" | grep -Fx "$ts" > /dev/null || printf '%s\n' "$f"
  done
}
