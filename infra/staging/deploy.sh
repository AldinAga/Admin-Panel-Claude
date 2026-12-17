#!/usr/bin/env bash
# Ships a commit of this repo to the NAS, runs the full test suite there and,
# only if it is green, rebuilds and restarts the claude-staging project.
#
#   infra/staging/deploy.sh            # deploy HEAD
#   infra/staging/deploy.sh master     # deploy another ref
#   infra/staging/deploy.sh --test-only [ref]   # run the suite, leave staging alone
#
# Run from a machine holding ~/.ssh/synology_claude_ci. The registry token
# lives only in /volume1/ci/.npmrc on the NAS and is mounted read-only into
# ci-runner-claude; it never enters an image layer or this repo.
#
# Nothing this script starts may exit: Synology's Container Manager mails
# "stopped unexpectedly" for every container that stops, `--rm` or not. Builds
# and tests therefore run via `docker exec` in the long-running claude-ci
# project (ci-compose.yml), and migrations run inside admin-api-claude.
set -euo pipefail

TEST_ONLY=0
if [ "${1:-}" = "--test-only" ]; then TEST_ONLY=1; shift; fi
REF="${1:-HEAD}"

NAS="claude-ci@192.168.1.199"
KEY="$HOME/.ssh/synology_claude_ci"
ROOT=/volume1/ci/admin-panel
DOCKER=/usr/local/bin/docker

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

# The CI helpers are started once and then left running; `up -d` is a no-op
# when nothing changed. The runner runs as claude-ci so the files it writes stay
# deletable by the next deploy's rm -rf.
echo "==> CI okruženje (ci-runner-claude, postgres-test-claude)"
nas "mkdir -p /volume1/ci/pnpm-store && CI_UID=\$(id -u) CI_GID=\$(id -g) \
  $DOCKER compose -f $ROOT/src/infra/staging/ci-compose.yml up -d --wait"

# Without root, corepack cannot install pnpm into /usr/local/bin, so it goes to
# /tmp/bin inside the runner.
PNPM="mkdir -p /tmp/bin && corepack enable --install-directory /tmp/bin && export PATH=/tmp/bin:\$PATH"
CI_EXEC="$DOCKER exec -w /ci/admin-panel/src ci-runner-claude"

echo "==> instaliram zavisnosti i gradim"
nas "$CI_EXEC sh -c '$PNPM && pnpm install --frozen-lockfile && pnpm --filter admin-api build && pnpm --filter admin-worker build && pnpm --filter admin-web build'"

# Tests use postgres-test-claude (tmpfs, fsync off), never the staging database:
# the suites TRUNCATE every table before each test, which on the NAS's HDD with
# fsync on exceeded Jest's 5 s hook timeout.
echo "==> pokrećem testove na NAS-u"
nas "$DOCKER exec -w /ci/admin-panel/src \
  -e DATABASE_URL=postgres://postgres:postgres@postgres-test-claude:5432/admin_panel_test \
  ci-runner-claude sh -c '$PNPM && pnpm test && pnpm typecheck'"
echo "==> testovi zeleni ($SHA)"

if [ "$TEST_ONLY" = 1 ]; then exit 0; fi

echo "==> gradim sliku i podižem staging"
nas "cp $ROOT/src/infra/staging/.dockerignore $ROOT/src/.dockerignore && \
  $DOCKER build -q -f $ROOT/src/infra/staging/Dockerfile -t admin-panel-claude:staging -t admin-panel-claude:$SHA $ROOT/src"
# admin-api-claude migrates before it listens; --wait fails the deploy when its
# healthcheck never turns green (e.g. a failed migration). Do not add --no-deps or
# recreate the worker on its own: admin-worker-claude waits for a healthy API only
# through depends_on, and without it the worker runs against the old schema.
nas "$COMPOSE up -d --remove-orphans --wait"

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
