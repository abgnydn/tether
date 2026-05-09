#!/usr/bin/env bash

# SPDX-License-Identifier: Apache-2.0

# markview-brain — rollback-pages
# Hephaestus-DevOps: roll back a Cloudflare Pages production deployment.
#
# What this does:
#   1. Lists deployments via `wrangler pages deployment list --json`.
#   2. Identifies the active production deployment.
#   3. Picks a target — either --to <id> or the previous successful production deployment.
#   4. Confirms with the operator (unless --dry-run).
#   5. Issues a rollback via Cloudflare's API:
#        POST /accounts/:account_id/pages/projects/:project/deployments/:deployment/rollback
#      Wrangler 4.x has NO `pages deployment activate/rollback` verb (verified
#      against wrangler 4.84.1 — `wrangler pages deployment --help` shows only
#      list/create/tail/delete). The API path is the supported way as of
#      late-2025/early-2026; revisit if a future wrangler ships a CLI verb.
#   6. Smoke-tests the prod URL post-rollback. Different exit code on smoke
#      failure so the caller can tell rollback-but-broken from rollback-failed.
#
# Required env (for non-dry runs):
#   CLOUDFLARE_API_TOKEN   — Pages:Edit
#   CLOUDFLARE_ACCOUNT_ID  — same one used by deploy-prod.yml
#
# Required tools: wrangler, jq, curl.
#
# Usage:
#   bash apps/mcp/scripts/rollback-pages.sh <project> [--to <id>] [--dry-run]
#
#   project:    markview-app | davakasasi
#   --to:       roll back to a specific deployment id (must already exist)
#   --dry-run:  print what would happen, do not call the rollback API
#
# Exit codes:
#   0  rollback succeeded and post-rollback smoke passed
#      (or --dry-run completed, or user aborted at confirm prompt — abort is
#       not an error, so it's exit 1, see below)
#   1  fatal: missing tool, no prior deployment, user typed something other than
#      "rollback", or rollback API call failed
#   2  rollback API succeeded but the prod URL smoke test failed — manual
#      investigation needed (the deployment is live, but the response wasn't
#      what we expected)
#
# Floor: bash 3.2 (macOS default). Same portability rules as provision-cf.sh.

set -eu

# ---------------------------------------------------------------------------
# args
# ---------------------------------------------------------------------------
PROJECT=""
TARGET_ID=""
DRY_RUN=0

usage() {
  cat <<USAGE
Usage: rollback-pages.sh <project> [--to <deployment-id>] [--dry-run]

  project:    markview-app | davakasasi
  --to <id>:  specific deployment id; otherwise rolls back to PREVIOUS active
  --dry-run:  print what would happen, exit 0

Required env (non-dry):
  CLOUDFLARE_API_TOKEN
  CLOUDFLARE_ACCOUNT_ID
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --to)
      shift
      if [ $# -eq 0 ]; then
        echo "error: --to requires an argument" >&2
        exit 1
      fi
      TARGET_ID="$1"
      shift ;;
    --dry-run)
      DRY_RUN=1
      shift ;;
    --help|-h)
      usage; exit 0 ;;
    -*)
      echo "unknown flag: $1" >&2
      usage >&2
      exit 1 ;;
    *)
      if [ -z "$PROJECT" ]; then
        PROJECT="$1"
      else
        echo "unexpected positional arg: $1" >&2
        usage >&2
        exit 1
      fi
      shift ;;
  esac
done

if [ -z "$PROJECT" ]; then
  echo "error: project name required" >&2
  usage >&2
  exit 1
fi

case "$PROJECT" in
  markview-app)  PROD_URL="https://markview.app" ;;
  davakasasi)    PROD_URL="https://davakasasi.com" ;;
  *)
    echo "error: unknown project \"$PROJECT\" (expected markview-app or davakasasi)" >&2
    exit 1 ;;
esac

# ---------------------------------------------------------------------------
# logging
# ---------------------------------------------------------------------------
log()  { printf '\033[36m[rollback]\033[0m %s\n' "$*" >&2; }
warn() { printf '\033[33m[rollback]\033[0m %s\n' "$*" >&2; }
err()  { printf '\033[31m[rollback]\033[0m %s\n' "$*" >&2; }
ok()   { printf '\033[32m[rollback]\033[0m %s\n' "$*" >&2; }

# ---------------------------------------------------------------------------
# tools
# ---------------------------------------------------------------------------
WRANGLER_REAL="${WRANGLER_BIN:-wrangler}"
JQ_REAL="${JQ_BIN:-jq}"
CURL_REAL="${CURL_BIN:-curl}"

if ! command -v "$WRANGLER_REAL" >/dev/null 2>&1; then
  err "wrangler not found on PATH."
  err "install with: npm i -g wrangler@latest"
  exit 1
fi
if ! command -v "$JQ_REAL" >/dev/null 2>&1; then
  err "jq not found on PATH."
  err "install with: brew install jq  (macOS)  or  apt-get install jq  (Linux)"
  exit 1
fi
if ! command -v "$CURL_REAL" >/dev/null 2>&1; then
  err "curl not found on PATH."
  exit 1
fi

# ---------------------------------------------------------------------------
# fetch deployment list
# ---------------------------------------------------------------------------
log "listing deployments for project=$PROJECT..."
if ! list_json=$("$WRANGLER_REAL" pages deployment list --project-name "$PROJECT" --json 2>&1); then
  err "wrangler pages deployment list failed:"
  printf '%s\n' "$list_json" >&2
  exit 1
fi

# Deployments we care about: production + successful, sorted desc by created_on.
# Tolerate either `latest_stage.status` or top-level `latest_stage` shapes.
prod_filtered=$(printf '%s' "$list_json" | "$JQ_REAL" -c '
  [ .[]
    | select(.environment == "production")
    | select((.latest_stage.status // "success") == "success")
  ] | sort_by(.created_on) | reverse
' 2>/dev/null || echo "[]")

count=$(printf '%s' "$prod_filtered" | "$JQ_REAL" 'length' 2>/dev/null || echo 0)
if [ "$count" = "0" ] || [ -z "$count" ]; then
  err "no successful production deployments found for $PROJECT"
  exit 1
fi

CURRENT_ID=$(printf '%s' "$prod_filtered" | "$JQ_REAL" -r '.[0].id')
CURRENT_CREATED=$(printf '%s' "$prod_filtered" | "$JQ_REAL" -r '.[0].created_on')
CURRENT_URL=$(printf '%s' "$prod_filtered" | "$JQ_REAL" -r '.[0].url // ""')

if [ -z "$TARGET_ID" ]; then
  if [ "$count" = "1" ]; then
    err "no prior deployment to roll back to (only $count production deployment exists)"
    exit 1
  fi
  TARGET_ID=$(printf '%s' "$prod_filtered" | "$JQ_REAL" -r '.[1].id')
  TARGET_CREATED=$(printf '%s' "$prod_filtered" | "$JQ_REAL" -r '.[1].created_on')
  TARGET_URL=$(printf '%s' "$prod_filtered" | "$JQ_REAL" -r '.[1].url // ""')
else
  # validate the explicit target is in the list (any environment, any status)
  if ! match=$(printf '%s' "$list_json" | "$JQ_REAL" -c --arg id "$TARGET_ID" '
    [ .[] | select(.id == $id) ] | .[0] // empty
  '); then
    err "could not search deployment list for --to id"
    exit 1
  fi
  if [ -z "$match" ] || [ "$match" = "null" ]; then
    err "--to deployment id \"$TARGET_ID\" not found in project $PROJECT"
    exit 1
  fi
  TARGET_CREATED=$(printf '%s' "$match" | "$JQ_REAL" -r '.created_on')
  TARGET_URL=$(printf '%s' "$match" | "$JQ_REAL" -r '.url // ""')
fi

if [ "$TARGET_ID" = "$CURRENT_ID" ]; then
  err "target deployment is the same as the current active ($CURRENT_ID) — nothing to roll back to"
  exit 1
fi

# ---------------------------------------------------------------------------
# show what we're about to do
# ---------------------------------------------------------------------------
echo
printf 'Active:   %s  %s  %s\n' "$CURRENT_ID" "$CURRENT_CREATED" "$CURRENT_URL"
printf 'Target:   %s  %s  %s\n' "$TARGET_ID" "$TARGET_CREATED" "$TARGET_URL"
echo

if [ "$DRY_RUN" -eq 1 ]; then
  log "(--dry-run) not invoking rollback API. exit 0."
  exit 0
fi

# ---------------------------------------------------------------------------
# confirm
# ---------------------------------------------------------------------------
printf 'Type "rollback" to confirm: '
read -r reply || reply=""
if [ "$reply" != "rollback" ]; then
  err "aborted (got: \"$reply\")"
  exit 1
fi

# ---------------------------------------------------------------------------
# need CF api token + account id for the API call
# ---------------------------------------------------------------------------
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
  err "CLOUDFLARE_API_TOKEN not set in env"
  exit 1
fi
if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  err "CLOUDFLARE_ACCOUNT_ID not set in env"
  exit 1
fi

# ---------------------------------------------------------------------------
# rollback
# ---------------------------------------------------------------------------
log "calling Cloudflare API: rollback $PROJECT to $TARGET_ID..."
api_url="https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/pages/projects/${PROJECT}/deployments/${TARGET_ID}/rollback"

# Capture body + http code separately so we can fail loudly on non-2xx.
http_body=$("$CURL_REAL" -sS -X POST \
  -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
  -H "Content-Type: application/json" \
  -w "\n__HTTP_STATUS__:%{http_code}" \
  "$api_url" 2>&1) || {
  err "curl invocation failed:"
  printf '%s\n' "$http_body" >&2
  exit 1
}

status=$(printf '%s' "$http_body" | sed -n 's/.*__HTTP_STATUS__:\([0-9]*\).*/\1/p' | tail -n 1)
body=$(printf '%s' "$http_body" | sed 's/__HTTP_STATUS__:[0-9]*$//')

case "$status" in
  2*)
    ok "rollback API call returned $status"
    ;;
  *)
    err "rollback API call failed with status=$status"
    err "body: $body"
    exit 1 ;;
esac

# ---------------------------------------------------------------------------
# post-rollback smoke
# ---------------------------------------------------------------------------
log "smoke-testing $PROD_URL..."
if "$CURL_REAL" -fsS "$PROD_URL" | grep -q '<title>'; then
  ok "smoke passed."
  ok "rolled back $PROJECT from $CURRENT_ID to $TARGET_ID"
  exit 0
else
  warn "WARN: rollback completed but smoke failed — manual investigation needed"
  exit 2
fi
