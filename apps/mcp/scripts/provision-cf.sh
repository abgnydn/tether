#!/usr/bin/env bash

# SPDX-License-Identifier: Apache-2.0

# markview-brain — provision-cf
# Hephaestus-DevOps: collapses the 8-step pre-deploy CF checklist into one command.
#
# What this does (idempotent — safe to re-run):
#   1. Verifies wrangler is on PATH (offers `npm i -g wrangler@latest` install).
#   2. Verifies `wrangler whoami` returns a logged-in user.
#   3. Creates Cloudflare Pages project: markview-brain (production-branch main).
#   4. Creates R2 buckets: markview-shares + markview-shares-preview.
#   5. Creates KV namespaces: SHARE_KV + SHARE_KV (--preview), captures the 4 IDs.
#   6. Replaces the REPLACE_WITH_* placeholders in BOTH wrangler.toml files.
#   7. Shows `git diff --stat` of what was changed.
#   8. Prints follow-up instructions for setting GitHub secrets.
#   9. With --with-secrets AND `gh` on PATH: prompts for token + account id and
#      pushes them via `gh secret set`.
#
# Usage:
#   bash apps/mcp/scripts/provision-cf.sh                  # full run
#   bash apps/mcp/scripts/provision-cf.sh --dry-run        # mock wrangler, no real CF calls
#   bash apps/mcp/scripts/provision-cf.sh --with-secrets   # also gh secret set ...
#
# Floor: bash 3.2 (macOS default). No `[[ ... ]]`, no `${var,,}`, no `mapfile`,
# no process substitution. Uses POSIX `[ ... ]` and POSIX `sed` patterns.
# Cross-platform sed: writes to a temp file + mv (avoids BSD vs GNU `-i.bak` skew).

set -eu

# ---------------------------------------------------------------------------
# args
# ---------------------------------------------------------------------------
DRY_RUN=0
WITH_SECRETS=0
for arg in "$@"; do
  case "$arg" in
    --dry-run)       DRY_RUN=1 ;;
    --with-secrets)  WITH_SECRETS=1 ;;
    --help|-h)
      cat <<USAGE
markview-brain provision-cf

  --dry-run        mock wrangler, no real CF calls; still rewrites wrangler.toml
                   so you can inspect the diff (revert with the .bak files)
  --with-secrets   also prompt for CF api token + account id and push them
                   to the GitHub repo via \`gh secret set\` (requires \`gh\`)
  --help           this text
USAGE
      exit 0 ;;
    *)
      echo "unknown arg: $arg" >&2
      echo "run with --help for usage" >&2
      exit 2 ;;
  esac
done

# ---------------------------------------------------------------------------
# locate repo root from this script's path
# ---------------------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# scripts -> mcp -> apps -> scaffold (repo root)
SCAFFOLD_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
ROOT_TOML="$SCAFFOLD_ROOT/wrangler.toml"
WORKERS_TOML="$SCAFFOLD_ROOT/apps/mcp/workers/wrangler.toml"

# ---------------------------------------------------------------------------
# logging helpers
# ---------------------------------------------------------------------------
log()  { printf '\033[36m[provision-cf]\033[0m %s\n' "$*" >&2; }
warn() { printf '\033[33m[provision-cf]\033[0m %s\n' "$*" >&2; }
err()  { printf '\033[31m[provision-cf]\033[0m %s\n' "$*" >&2; }
ok()   { printf '\033[32m[provision-cf]\033[0m %s\n' "$*" >&2; }

# Mask a secret-ish string: print only last 4 chars, prefix with stars.
mask() {
  s="$1"
  n=$(printf '%s' "$s" | wc -c | tr -d ' ')
  if [ "$n" -le 4 ]; then
    printf '****'
  else
    last4=$(printf '%s' "$s" | tail -c 4)
    printf '****%s' "$last4"
  fi
}

# ---------------------------------------------------------------------------
# wrangler shim — when --dry-run is set, return canned output instead of
# hitting Cloudflare. When the env var WRANGLER_BIN is set (test harness),
# call that shim instead of the real binary.
# ---------------------------------------------------------------------------
WRANGLER_REAL="${WRANGLER_BIN:-wrangler}"

run_wrangler() {
  if [ "$DRY_RUN" -eq 1 ] && [ -z "${WRANGLER_BIN:-}" ]; then
    # Pure --dry-run with no test shim: emit canned outputs ourselves.
    case "$1 ${2:-}" in
      "whoami ")
        echo "You are logged in as dryrun@example.com"
        return 0 ;;
      "pages project")
        # `pages project create ...`
        echo "Successfully created the 'markview-brain' project."
        return 0 ;;
      "r2 bucket")
        echo "Created bucket."
        return 0 ;;
      "kv:namespace create")
        # The third arg is the binding; if the next arg is --preview, emit preview id.
        binding="${3:-SHARE_KV}"
        is_preview=0
        for a in "$@"; do
          if [ "$a" = "--preview" ]; then is_preview=1; fi
        done
        if [ "$is_preview" -eq 1 ]; then
          echo "{ binding = \"$binding\", preview_id = \"dryrun_preview_id_0000000000000001\" }"
        else
          echo "{ binding = \"$binding\", id = \"dryrun_id_0000000000000002\" }"
        fi
        return 0 ;;
      *)
        echo ""
        return 0 ;;
    esac
  fi
  "$WRANGLER_REAL" "$@"
}

# ---------------------------------------------------------------------------
# step 1 — verify wrangler on PATH
# ---------------------------------------------------------------------------
if ! command -v "$WRANGLER_REAL" >/dev/null 2>&1; then
  warn "wrangler not found on PATH."
  if [ "$DRY_RUN" -eq 1 ]; then
    log "(--dry-run) skipping global install."
  else
    printf 'Install with `npm i -g wrangler@latest`? [y/N] '
    read -r reply || reply=""
    case "$reply" in
      y|Y|yes|YES)
        npm i -g wrangler@latest
        ;;
      *)
        err "aborting: install wrangler first, then re-run."
        exit 1 ;;
    esac
  fi
fi

# ---------------------------------------------------------------------------
# step 2 — verify logged in
# ---------------------------------------------------------------------------
log "verifying wrangler login..."
if ! whoami_out=$(run_wrangler whoami 2>&1); then
  err "wrangler whoami failed:"
  err "$whoami_out"
  err "run \`wrangler login\` and try again."
  exit 1
fi
ok "logged in: $(printf '%s' "$whoami_out" | head -n 1)"

# ---------------------------------------------------------------------------
# step 3 — pages project (idempotent)
# ---------------------------------------------------------------------------
log "creating Pages project markview-brain..."
if pages_out=$(run_wrangler pages project create markview-brain --production-branch main 2>&1); then
  ok "Pages project created."
else
  case "$pages_out" in
    *"already exists"*|*"already a project"*|*"8000007"*)
      log "Pages project already exists — continuing."
      ;;
    *)
      err "wrangler pages project create failed:"
      err "$pages_out"
      exit 1 ;;
  esac
fi

# ---------------------------------------------------------------------------
# step 4 — R2 buckets (idempotent)
# ---------------------------------------------------------------------------
create_bucket() {
  bucket="$1"
  log "creating R2 bucket $bucket..."
  if out=$(run_wrangler r2 bucket create "$bucket" 2>&1); then
    ok "R2 bucket $bucket created."
  else
    case "$out" in
      *"already exists"*|*"AlreadyExists"*|*"10004"*)
        log "R2 bucket $bucket already exists — continuing."
        ;;
      *)
        err "wrangler r2 bucket create $bucket failed:"
        err "$out"
        exit 1 ;;
    esac
  fi
}
create_bucket "markview-shares"
create_bucket "markview-shares-preview"

# ---------------------------------------------------------------------------
# step 5 — KV namespaces, capture ids
# ---------------------------------------------------------------------------
# wrangler kv:namespace create prints something like:
#   { binding = "SHARE_KV", id = "abc123..." }
# OR:
#   { binding = "SHARE_KV", preview_id = "abc123..." }
# Pass mode=preview to grab `preview_id`, mode=normal for plain `id`.
# Also strip any trailing whitespace/CR so it doesn't leak into sed pattern.
parse_kv_id() {
  out="$1"
  mode="$2"   # "normal" or "preview"
  if [ "$mode" = "preview" ]; then
    pat='s/.*preview_id *= *"\([^"]*\)".*/\1/p'
  else
    # `id` not preceded by "preview_": match a non-word boundary using a leading space/comma/{
    pat='s/.*[ ,{]id *= *"\([^"]*\)".*/\1/p'
  fi
  printf '%s\n' "$out" | sed -n "$pat" | head -n 1 | tr -d '\r\n'
}

# create or recover existing KV id by listing namespaces
ensure_kv() {
  is_preview="$1"   # 0 or 1
  if [ "$is_preview" -eq 1 ]; then
    log "creating KV namespace SHARE_KV (--preview)..."
    if out=$(run_wrangler kv:namespace create SHARE_KV --preview 2>&1); then
      parse_kv_id "$out" "preview"
      return 0
    fi
  else
    log "creating KV namespace SHARE_KV..."
    if out=$(run_wrangler kv:namespace create SHARE_KV 2>&1); then
      parse_kv_id "$out" "normal"
      return 0
    fi
  fi

  # Already-exists path: list and recover by title
  case "$out" in
    *"already exists"*|*"10014"*)
      log "KV namespace already exists — recovering id from list..."
      list_out=$(run_wrangler kv:namespace list 2>&1 || echo "[]")
      # title looks like markview-brain-SHARE_KV or SHARE_KV_preview depending on ver
      if [ "$is_preview" -eq 1 ]; then
        title_pat="SHARE_KV.*preview"
      else
        title_pat="SHARE_KV"
      fi
      # Pull the id field next to the matching title (very forgiving regex).
      printf '%s' "$list_out" | tr ',' '\n' | grep -E "$title_pat" -A1 \
        | sed -n 's/.*id" *: *"\([^"]*\)".*/\1/p' | head -n 1 | tr -d '\r\n'
      ;;
    *)
      err "wrangler kv:namespace create failed:"
      err "$out"
      exit 1 ;;
  esac
}

SHARE_KV_ID=$(ensure_kv 0)
SHARE_KV_PREVIEW_ID=$(ensure_kv 1)

if [ -z "$SHARE_KV_ID" ] || [ -z "$SHARE_KV_PREVIEW_ID" ]; then
  err "could not determine one or both KV namespace ids."
  err "  SHARE_KV_ID=$(mask "${SHARE_KV_ID:-}")"
  err "  SHARE_KV_PREVIEW_ID=$(mask "${SHARE_KV_PREVIEW_ID:-}")"
  exit 1
fi

ok "SHARE_KV id          : $(mask "$SHARE_KV_ID")"
ok "SHARE_KV preview_id  : $(mask "$SHARE_KV_PREVIEW_ID")"

# ---------------------------------------------------------------------------
# step 6 — rewrite wrangler.toml placeholders (portable sed: temp file + mv)
# ---------------------------------------------------------------------------
# Placeholders confirmed against the files:
#   REPLACE_WITH_SHARE_KV_ID
#   REPLACE_WITH_SHARE_KV_PREVIEW_ID
rewrite_toml() {
  target="$1"
  if [ ! -f "$target" ]; then
    warn "skipping (not found): $target"
    return 0
  fi
  cp "$target" "$target.bak"
  tmp="$target.tmp.$$"
  # Use a delimiter unlikely to appear in ids: |. POSIX sed (no -E, no \b).
  sed \
    -e "s|REPLACE_WITH_SHARE_KV_ID|$SHARE_KV_ID|g" \
    -e "s|REPLACE_WITH_SHARE_KV_PREVIEW_ID|$SHARE_KV_PREVIEW_ID|g" \
    "$target" > "$tmp"
  mv "$tmp" "$target"
  log "rewrote $target (backup: $(basename "$target").bak)"
}

rewrite_toml "$ROOT_TOML"
rewrite_toml "$WORKERS_TOML"

# ---------------------------------------------------------------------------
# step 7 — show diff
# ---------------------------------------------------------------------------
if command -v git >/dev/null 2>&1 && [ -d "$SCAFFOLD_ROOT/.git" ]; then
  log "git diff --stat:"
  ( cd "$SCAFFOLD_ROOT" && git diff --stat -- wrangler.toml apps/mcp/workers/wrangler.toml ) || true
else
  log "git not available or scaffold not a git repo — skipping diff."
  log "compare manually: diff $ROOT_TOML.bak $ROOT_TOML"
fi

# ---------------------------------------------------------------------------
# step 8 — secrets follow-up
# ---------------------------------------------------------------------------
echo
ok "provision complete."
echo
echo "Next:"
echo "  Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID on the GitHub repo:"
echo "    gh secret set CLOUDFLARE_API_TOKEN"
echo "    gh secret set CLOUDFLARE_ACCOUNT_ID"
echo "  Then \`git push\` to trigger the deploy."
echo

# ---------------------------------------------------------------------------
# step 9 — optional: gh secret set
# ---------------------------------------------------------------------------
if [ "$WITH_SECRETS" -eq 1 ]; then
  if ! command -v gh >/dev/null 2>&1; then
    warn "--with-secrets given but \`gh\` not on PATH — skipping."
    exit 0
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    log "(--dry-run) skipping gh secret set."
    exit 0
  fi

  printf 'Cloudflare API token (input hidden): '
  stty_state=$(stty -g 2>/dev/null || echo "")
  stty -echo 2>/dev/null || true
  IFS= read -r CF_TOKEN || CF_TOKEN=""
  stty "$stty_state" 2>/dev/null || true
  echo
  printf 'Cloudflare account id: '
  IFS= read -r CF_ACCOUNT || CF_ACCOUNT=""

  if [ -z "$CF_TOKEN" ] || [ -z "$CF_ACCOUNT" ]; then
    err "empty input — aborting secret set."
    exit 1
  fi

  log "setting CLOUDFLARE_API_TOKEN ($(mask "$CF_TOKEN"))..."
  printf '%s' "$CF_TOKEN" | gh secret set CLOUDFLARE_API_TOKEN
  log "setting CLOUDFLARE_ACCOUNT_ID ($(mask "$CF_ACCOUNT"))..."
  printf '%s' "$CF_ACCOUNT" | gh secret set CLOUDFLARE_ACCOUNT_ID
  ok "secrets set."
fi
