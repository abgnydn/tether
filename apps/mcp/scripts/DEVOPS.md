<!-- SPDX-License-Identifier: Apache-2.0 -->

# DEVOPS — operator notes for markview-brain v2

Operator-facing catalogue of every workflow + script + Cloudflare resource the repo expects. Aegis owns user-facing docs (`README.md`, `CONTRIBUTING.md`); this is what an on-call would page through at 3am.

## Workflows (`.github/workflows/`)

| name | trigger | what it does |
|---|---|---|
| `ci.yml` | push to `main`, PR to `main`, manual | typecheck + unit + e2e on ubuntu+macos matrix; SPDX header check; THIRD-PARTY-LICENSES freshness warn. Aegis-owned. |
| `codeql.yml` | push to `main`, PR to `main`, weekly Mon 04:23 UTC | GitHub-hosted SAST over `javascript-typescript`. `security-and-quality` query suite. `zero-tvm/` submodule path-ignored. |
| `deploy-prod.yml` | push to `main` (paths: `apps/web/**`, `packages/**`, `provision-cf.sh`) | parallel Pages deploys: `markview-app` + `davakasasi`. Curl smoke at end of each job. Bundle-budget gate enforced (production mode). |
| `preview-pr.yml` | `pull_request` opened/sync/reopened | preview-deploy `markview-app` only (no davakasasi preview, prevents indexing). Upserts PR comment with URL + advisory bundle-budget delta. |
| `deploy-workers.yml` | push to `main` (paths: `apps/mcp/workers/**`, workers `wrangler.toml`) | sequential: `share` Worker (typecheck + test + deploy + 5xx-smoke) → `yjs` Durable Object (deploy only, no public surface). |

## Scripts

| name | purpose | where it runs |
|---|---|---|
| `apps/mcp/scripts/provision-cf.sh` | idempotent CF provisioning: Pages projects, R2 buckets, KV namespaces, DO bindings. Patches `wrangler.toml` files in place. 15/15 self-tests. | local, one-time |
| `apps/mcp/scripts/provision-cf.test.sh` | unit harness for `provision-cf.sh` — mocks `wrangler` + `gh`, asserts idempotency + diff output. | local + CI optional |
| `apps/mcp/scripts/rollback-pages.sh` | fast rollback for `markview-app` + `davakasasi` Pages projects. `--list` shows last 10 deploys; `--to <id>` rolls back; dry-run by default. | local incident-response |
| `apps/mcp/scripts/rollback-pages.test.sh` | 8-spec test harness for `rollback-pages.sh` — covers list, to, dry-run, missing-id, wrong-project, secret-absence. | local + CI optional |
| `scripts/check-bundle-size.mjs` | reads `scripts/bundle-budget.json`, measures `apps/web/dist/**` + `apps/mcp/workers/dist/**`, posts advisory PR comment + enforces prod gate. Wired into `preview-pr.yml` (advisory) + `deploy-prod.yml` (enforced). | CI |

## Cloudflare resources expected

Created by `provision-cf.sh`. The script is idempotent — re-running on a populated account is safe.

| resource | name(s) | binding |
|---|---|---|
| Pages project | `markview-app` (markview.app) | — |
| Pages project | `davakasasi` (davakasasi.com) | — |
| R2 bucket | `markview-shares` | `SHARE_BUCKET` (share Worker) |
| R2 bucket | `markview-shares-preview` | `SHARE_BUCKET` (preview env only) |
| KV namespace | `SHARE_KV` (prod + preview) | `SHARE_KV` (share Worker) |
| Durable Object | `YjsSignalRoom` class binding | `YJS_ROOM` (yjs Worker) |

After provisioning, both `wrangler.toml` (root + `apps/mcp/workers/`) carry real namespace IDs. Both files are committed.

## Required GitHub secrets

Set once on the repo (`gh secret set <name>` or via Settings → Secrets and variables → Actions):

| secret | used by | scope |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | `deploy-prod.yml`, `preview-pr.yml`, `deploy-workers.yml` | account-scoped, `Pages:Edit` + `Workers Scripts:Edit` + `Account:Read` |
| `CLOUDFLARE_ACCOUNT_ID` | same | not secret in the cryptographic sense, but kept in secrets to avoid hardcoding in YAML |

`provision-cf.sh --with-secrets` will run `gh secret set` for both as part of the same provisioning flow.

CodeQL uses the workflow-level `GITHUB_TOKEN` only (no extra secret). Dependabot uses GitHub-managed credentials.

## Failure modes & rollback

If `deploy-prod.yml` ships a broken bundle, `apps/mcp/scripts/rollback-pages.sh --to <last-good-deploy-id>` reverts the Pages project to a known-good deployment in seconds. Run `--list` first to find the target ID. Workers do not have a per-deploy revert — re-deploying the previous commit (`git revert HEAD && git push`) is the path back.

## If you're a contributor reading this

- **Open a PR** → `ci.yml` runs typecheck/unit/e2e; `codeql.yml` runs SAST; `preview-pr.yml` deploys to a preview URL and comments with the link + bundle-budget delta.
- **Merge to `main`** → `deploy-prod.yml` ships Pages, `deploy-workers.yml` ships Workers. Bundle-budget gate is enforced in prod; a regression fails the deploy.
- **Receive a Dependabot PR** → review the changelog of the bumped dep, watch CI go green, merge manually (no auto-merge — supply-chain hygiene).
