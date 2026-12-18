# CI

CI runs on GitHub-hosted runners (`ubuntu-latest`) with a `postgres:16` service container. The workflow is
`.github/workflows/ci.yml`, two jobs, "Typecheck and tests" and "Playwright e2e". It needs no secrets and no private registry.

The staging deploy is separate. `infra/staging/deploy.sh` still builds and tests on the NAS through `ci-runner-claude`
(`docker exec`); see [staging-runbook.md](staging-runbook.md). The CI workflow never calls it.

## Triggers

- `pull_request` to `master`. A PR whose base is another branch (a stacked PR) gets no run.
- `workflow_dispatch`, for everything else:

```
gh workflow run ci.yml --repo AldinAga/Admin-Panel-Claude --ref <branch>
gh run watch --exit-status --interval 30
```

A new run on the same ref cancels the one still running (`concurrency`).

## What it runs

1. `pnpm install --frozen-lockfile`
2. `pnpm typecheck` (`tsc --noEmit` in every package)
3. `pnpm test`: admin-api and admin-worker (Jest, one worker) and admin-web (Vitest), one package at a time because they
   share the database `admin_ci_test` (`DATABASE_URL` is set in the job). The test harness refuses any database name that
   does not end in `_test`.

The Playwright suite (`pnpm test:e2e`) is not part of this job. It runs as the separate `e2e` job ("Playwright e2e"):
its own install, its own `postgres:16` service and its own database (`admin_panel_e2e_test`, created by `e2e/setup.ts`),
Chromium from `playwright install --with-deps chromium`, billing on Noop providers. On failure it uploads the Playwright
report and the server logs as the `playwright-report` artifact (7 days).

## `@platform/licensing`

The package is committed as `vendor/platform/platform-licensing-<version>.tgz` and wired in through `pnpm.overrides` in the
root `package.json` (see also `.npmrc`). `apps/admin-api` and `apps/admin-worker` point at the same file in their own
`package.json`. A hosted runner cannot reach the LAN-only registry, which is why the tarball is in the repo.

To refresh it by hand, from a machine on the local network:

1. `npm pack @platform/licensing@<version> --registry http://192.168.1.199:4873 --pack-destination vendor/platform`
2. Inspect the tarball before committing it: `tar -tzf` must list only `dist/`, `SPEC.md`, `vectors/` and `package.json`.
   Search it for `PRIVATE KEY` and `BEGIN`. The vectors hold test keys only (`test-vector-key`); anything else is a stop.
3. Replace the file name in three places: `pnpm.overrides` in the root `package.json`, and the dependency in
   `apps/admin-api/package.json` and `apps/admin-worker/package.json`. They must name the same file.
4. `git rm` the old tarball, run `pnpm install` (it rewrites `pnpm-lock.yaml`), then `pnpm typecheck && pnpm test`.
5. Commit the tarball, the three `package.json` files and the lockfile together.

`--frozen-lockfile` fails in CI if any of these is out of sync.

## Reading a failure

Open the run in the Actions tab, or `gh run view <id> --log-failed`. The step name tells the stage:

- Install: lockfile out of date, or a missing/renamed tarball in `vendor/platform/`. Fix the three references above and
  re-run `pnpm install` locally.
- Typecheck: the `tsc` error names the package and file.
- Test: Jest or Vitest prints the failing spec. Database errors (connection refused, database name rejected) point at the
  `postgres` service or `DATABASE_URL` in `ci.yml`. A suite that times out only on the runner is worth re-running once
  before changing a timeout.
