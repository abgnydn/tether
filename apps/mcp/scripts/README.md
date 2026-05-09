# scripts/

Three installers + one provisioner + one ops tool. Different concerns, different audiences.

## When to run what

| script                | who runs it      | when                                | what it touches                          |
|-----------------------|------------------|-------------------------------------|------------------------------------------|
| `setup.sh`            | end user         | one-time, after install             | local laptop: launchd/systemd, ~/.markview-brain |
| `provision-cf.sh`     | repo maintainer  | one-time, before first CF deploy    | Cloudflare account: Pages + R2 + KV; rewrites both `wrangler.toml` files |
| `rollback-pages.sh`   | repo maintainer  | when a prod deploy breaks the site  | Cloudflare Pages: promotes a prior deployment to active |
| `uninstall.sh`        | end user         | rollback of `setup.sh`              | local laptop only                        |
| `setup.ps1`           | Windows end user | one-time, after install             | Scheduled Task at logon                  |

`setup.sh` and `provision-cf.sh` are independent — neither depends on the other.

## Recommended order (fresh repo, fresh CF account)

```bash
cd ~/markview-brain-v2/scaffold

# 1. local: get the MCP daemon running so chat works
bun install
bash apps/mcp/scripts/setup.sh --dry-run
bash apps/mcp/scripts/setup.sh

# 2. cloud: provision Cloudflare resources, fill wrangler.toml, set GH secrets
bun run provision:cf                        # interactive
# OR (one-shot if `gh` is on PATH):
bun run provision:cf:with-secrets

# 3. ship
git add wrangler.toml apps/mcp/workers/wrangler.toml
git commit -m "chore: provision CF resources"
git push                                    # deploy-workers.yml fires
```

## `provision-cf.sh` — what it does

Collapses the 8-step pre-deploy checklist into one command. Order:

1. Verify `wrangler` is on PATH; offer `npm i -g wrangler@latest`.
2. Verify `wrangler whoami` (else: print `wrangler login` instruction, exit 1).
3. `wrangler pages project create markview-brain --production-branch main` (idempotent).
4. `wrangler r2 bucket create markview-shares` + `markview-shares-preview` (idempotent).
5. `wrangler kv:namespace create SHARE_KV` (+ `--preview`); parse the 4 IDs.
6. Replace the `REPLACE_WITH_SHARE_KV_ID` and `REPLACE_WITH_SHARE_KV_PREVIEW_ID` placeholders in BOTH `wrangler.toml` files (root + `apps/mcp/workers/`). Backups go to `*.bak` next to each.
7. Show `git diff --stat` of the toml changes.
8. Print follow-up: `gh secret set CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`, then `git push`.
9. Optional `--with-secrets`: prompt for token + account id (token input hidden via `stty -echo`), push them via `gh secret set`.

### Flags

```
--dry-run        mock wrangler, no real CF calls; still rewrites wrangler.toml
                 so you can inspect the diff (revert with the .bak files)
--with-secrets   also prompt for CF api token + account id and push them
                 to the GitHub repo via `gh secret set` (requires `gh`)
--help           usage
```

### Idempotency

Safe to run twice. Each step detects "already exists" responses from wrangler and continues. The KV step recovers existing IDs by listing namespaces if creation fails with the already-exists code. The toml rewrite is also a no-op once the placeholders are gone.

### Rollback

The script writes `wrangler.toml.bak` next to each rewritten file.

```bash
# undo everything provision-cf.sh wrote to the toml files:
mv wrangler.toml.bak wrangler.toml
mv apps/mcp/workers/wrangler.toml.bak apps/mcp/workers/wrangler.toml
```

The `.bak` files are gitignored, so they won't pollute the repo.

Cloudflare resources (Pages project, R2 buckets, KV namespaces) are NOT torn down by rollback — you'd have to delete them manually via dashboard or `wrangler pages project delete` / `wrangler r2 bucket delete` / `wrangler kv:namespace delete`. That's intentional; the resources are usually fine, only the local config needs reverting.

### Security

- The CF api token is read with `stty -echo` so it never echoes to the terminal.
- All ID/token values printed by the script are masked: only the last 4 chars are shown, prefixed with `****`.
- Raw values are passed to `gh secret set` via stdin, never via argv (no shell history leak).

## Rollback

`rollback-pages.sh` — promote a prior Cloudflare Pages deployment to active when a prod push breaks the site.

### When to use

- A `deploy-prod.yml` run shipped a broken build to `markview.app` or `davakasasi.com` and the smoke step missed it (or the smoke is `<title>`-shallow).
- You need a known-good URL live in under a minute while you fix forward.

### How

```bash
# default: roll back to the deployment immediately before the current active
bun run rollback:pages markview-app

# explicit target
bun run rollback:pages markview-app --to <deployment-id>

# show what would happen, exit 0 without acting
bun run rollback:pages markview-app --dry-run
```

You'll see:

```
Active:   <current-id>  <created_on>  <url>
Target:   <target-id>   <created_on>  <url>

Type "rollback" to confirm:
```

Type `rollback` exactly. Anything else aborts (exit 1).

### What it does

1. Lists deployments via `wrangler pages deployment list --project-name <p> --json`.
2. Filters to production + `latest_stage.status == "success"`, sorted desc by `created_on`.
3. Picks the previous deployment (index 1) — or whichever id you passed via `--to`.
4. Calls the Cloudflare API directly: `POST /accounts/:account_id/pages/projects/:project/deployments/:deployment/rollback` (wrangler 4.x has no rollback verb — verified against 4.84.1).
5. Smoke-tests the prod URL (`https://markview.app` or `https://davakasasi.com`) by curling for `<title>`.

### Required env

- `CLOUDFLARE_API_TOKEN` — same token as `deploy-prod.yml` (Pages:Edit).
- `CLOUDFLARE_ACCOUNT_ID` — same account id.

`--dry-run` does not need either; it never hits the API.

### Required tools

- `wrangler` (4.x), `jq`, `curl`. The script bails with a helpful install hint if any is missing.

### Exit codes

- `0` — rollback API call succeeded AND smoke passed.
- `1` — fatal: missing tool, no prior deployment, user aborted at the confirm prompt, `--to` id not in the deployment list, or the rollback API returned non-2xx.
- `2` — rollback API succeeded BUT post-rollback smoke failed. The deployment is live, but the response wasn't what we expected — manual investigation needed.

### What it does NOT

- **No R2 rollback.** Shared docs in `markview-shares` are user data; a code rollback never touches them. If you corrupted shared content, that's a separate restore (R2 lifecycle / manual delete).
- **No KV rollback.** `SHARE_KV` entries pin shareable links; rolling them back would orphan live URLs.
- **No Worker rollback.** `share` and `yjs` are deployed by `deploy-workers.yml`. Use `wrangler rollback` for those (different surface, different tool).
- **No batch / "rollback both projects" mode.** One project per invocation by design — if you really mean both, run it twice. No batch destroyer.

### Test

```bash
bun run rollback:pages:test
```

Mocks `wrangler`, `jq`, and `curl` via `WRANGLER_BIN` / `JQ_BIN` / `CURL_BIN` env-var overrides. 8 specs cover: missing wrangler, dry-run never calls the API, picks index-1 deployment, picks `--to <id>`, rejects unknown `--to <id>`, aborts on wrong confirm, returns exit 2 on smoke fail, exits 1 when only one prod deployment exists.

## Cross-platform notes

- Bash floor: 3.2 (macOS default). No `[[ ... ]]`, no `${var,,}`, no `mapfile`.
- `sed` portability: writes to a temp file + `mv`, instead of `sed -i.bak` (which differs between BSD/macOS and GNU/Linux).
- Test: `bash apps/mcp/scripts/provision-cf.test.sh`. Mocks `wrangler` via `WRANGLER_BIN=...` env var; asserts both toml files are rewritten with the canned IDs; restores from `.bak` after.
