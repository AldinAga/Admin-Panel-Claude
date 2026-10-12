#!/usr/bin/env bash
# Ships a commit of this repo to the NAS, runs the full test suite there and,
# only if it is green, rebuilds and restarts the claude-staging project.
#
#   infra/staging/deploy.sh            # deploy HEAD
#   infra/staging/deploy.sh master     # deploy another ref
#   infra/staging/deploy.sh --test-only [ref]   # run the suite, leave staging alone
#
# Run from a machine holding ~/.ssh/synology_claude_ci. The registry token
# lives only in /volume1/ci/.npmrc on the NAS and is mounted read-only into the
# throwaway install container; it never enters an image layer or this repo.
set -euo pipefail

TEST_ONLY=0
if [ "${1:-}" = "--test-only" ]; then TEST_ONLY=1; shift; fi
REF="${1:-HEAD}"

NAS="claude-ci@192.168.1.199"
KEY="$HOME/.ssh/synology_claude_ci"
ROOT=/volume1/ci/admin-panel
DOCKER=/usr/local/bin/docker
NODE_IMAGE=node:20-bookworm-slim

cd "$(git rev-parse --show-toplevel)"
SHA="$(git rev-parse --short "$REF")"
nas() { ssh -i "$KEY" -o BatchMode=yes -o LogLevel=ERROR "$NAS" "$@"; }

echo "==> $SHA: kopiram izvorni kod na NAS"
nas "rm -rf $ROOT/src && mkdir -p $ROOT/src"
git archive --format=tar "$REF" | nas "tar -x -C $ROOT/src"

# staging.env is created once with a random password and then left alone, so a
# redeploy never changes the credentials of a database that already has data.
nas "umask 077; test -f $ROOT/staging.env || echo POSTGRES_PASSWORD=\$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n') > $ROOT/staging.env"

COMPOSE="$DOCKER compose -f $ROOT/src/infra/staging/docker-compose.yml --env-file $ROOT/staging.env"

# Throwaway Node containers run as claude-ci, not root: files they leave in the
# bind-mounted tree must stay deletable by the next deploy's rm -rf. Without
# root, corepack cannot install pnpm into /usr/local/bin, so it goes to /tmp/bin.
NODE_RUN="$DOCKER run --rm --user \$(id -u):\$(id -g) -e HOME=/tmp -e npm_config_store_dir=/store \
  -v $ROOT/src:/src -v $ROOT/pnpm-store:/store -w /src"
PNPM="mkdir -p /tmp/bin && corepack enable --install-directory /tmp/bin && export PATH=/tmp/bin:\$PATH"

echo "==> instaliram zavisnosti i gradim (privremeni kontejner)"
nas "mkdir -p $ROOT/pnpm-store && $NODE_RUN --name build-admin-panel-claude \
  -v /volume1/ci/.npmrc:/tmp/.npmrc:ro $NODE_IMAGE \
  sh -c '$PNPM && pnpm install --frozen-lockfile && pnpm --filter admin-api build && pnpm --filter admin-worker build && pnpm --filter admin-web build'"

# Tests get their own throwaway Postgres, not the staging one: the suites
# TRUNCATE every table before each test, and on the NAS's HDD with fsync on
# that took over Jest's 5 s hook timeout (733 of 908 tests timed out). Data on
# tmpfs with fsync off is safe here because the database dies with the run.
TEST_NET=tests-admin-panel-claude
cleanup_tests() {
  nas "$DOCKER rm -f postgres-test-claude >/dev/null 2>&1; $DOCKER network rm $TEST_NET >/dev/null 2>&1; true"
}
trap cleanup_tests EXIT
cleanup_tests

echo "==> pokrećem testove na NAS-u"
nas "$DOCKER network create $TEST_NET >/dev/null && \
  $DOCKER run -d --name postgres-test-claude --network $TEST_NET \
  -e POSTGRES_PASSWORD=postgres --tmpfs /var/lib/postgresql/data:rw,size=1g \
  postgres:16-alpine -c fsync=off -c synchronous_commit=off -c full_page_writes=off >/dev/null && \
  until $DOCKER exec postgres-test-claude pg_isready -h 127.0.0.1 -U postgres -q; do sleep 1; done"
nas "$NODE_RUN --name tests-admin-panel-claude --network $TEST_NET \
  -e DATABASE_URL=postgres://postgres:postgres@postgres-test-claude:5432/admin_panel_test \
  $NODE_IMAGE sh -c '$PNPM && pnpm test && pnpm typecheck'"
echo "==> testovi zeleni ($SHA)"

if [ "$TEST_ONLY" = 1 ]; then exit 0; fi

echo "==> gradim sliku i podižem staging"
nas "cp $ROOT/src/infra/staging/.dockerignore $ROOT/src/.dockerignore && \
  $DOCKER build -q -f $ROOT/src/infra/staging/Dockerfile -t admin-panel-claude:staging -t admin-panel-claude:$SHA $ROOT/src"
# Migrations first, as a container that is removed when it exits (see the
# profile note in docker-compose.yml). set -e stops here if they fail, before
# the running API and worker are replaced.
nas "$COMPOSE up -d --wait postgres-claude && \
  $COMPOSE --profile migrate run --rm --name admin-migrate-claude admin-migrate-claude"
nas "$COMPOSE up -d --remove-orphans"

# Every deploy tags a new admin-panel-claude:<sha> image (~1 GB) and nothing
# removed them, so the NAS filled up one deploy at a time. Keep the newest 3
# commit tags: the one just deployed (excluded from the list explicitly, so a
# cached rebuild of an older commit can never untag what is running) plus the
# two before it, as rollback targets. Only tags of admin-panel-claude are ever
# touched, never :staging, never another repository, and never
# `docker image prune -a`, which would hit containers that are not ours.
# `docker images` lists newest first. Removing a tag deletes the image only
# when no other tag holds it. A failed removal must not fail a deploy that has
# already succeeded, hence the trailing `true`. `\$tag` is escaped so the NAS
# shell expands it, not this one.
echo "==> brišem stare slike admin-panel-claude (ostaju 3 najnovije)"
nas "$DOCKER images admin-panel-claude --format '{{.Tag}}' \
  | grep -v -x -e staging -e '<none>' -e $SHA \
  | tail -n +3 \
  | while read -r tag; do $DOCKER rmi admin-panel-claude:\$tag >/dev/null && echo \"   obrisana admin-panel-claude:\$tag\"; done; true"
# compose v2.20 on the NAS rejects Go templates in `compose ps --format`.
nas "$DOCKER ps -a --filter label=com.docker.compose.project=claude-staging --format '{{.Names}} {{.Status}}'"
echo "==> staging $SHA: API http://192.168.1.199:4100, web http://192.168.1.199:3100"
