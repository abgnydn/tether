#!/usr/bin/env bash

# SPDX-License-Identifier: Apache-2.0

# rollback-pages.test.sh — bash-based tests for rollback-pages.sh
#
# Strategy: same as provision-cf.test.sh — drop fake `wrangler`, `jq`, `curl`
# binaries into a tmp dir, override via env vars (WRANGLER_BIN, JQ_BIN,
# CURL_BIN), assert the script does the right thing.
#
# Specs:
#   1. Bails on missing wrangler
#   2. --dry-run exits 0 without invoking rollback (curl never called)
#   3. Picks index-1 deployment when no --to
#   4. Picks --to <id> when given
#   5. Aborts when user types something other than "rollback"
#   6. Returns exit 2 when smoke fails post-rollback
#   7. Returns exit 1 when only one production deployment exists

set -u
# Note: NO `set -e`. Each spec deliberately runs the SUT and asserts on its
# non-zero exit code; `set -e` would abort the whole harness on the first
# non-zero from the SUT. We surface failures via the FAILED counter instead.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROLLBACK="$SCRIPT_DIR/rollback-pages.sh"

pass() { printf '\033[32m[PASS]\033[0m %s\n' "$*"; }
fail() { printf '\033[31m[FAIL]\033[0m %s\n' "$*" >&2; FAILED=1; }

FAILED=0
TMPDIR_T=$(mktemp -d 2>/dev/null || mktemp -d -t rollbackt)
trap 'rm -rf "$TMPDIR_T"' EXIT

# Sample deployment list — 2 prod successes (id A latest, id B prior), 1 preview.
DEP_LIST_TWO_PROD='[
  {"id":"AAA-aaaa-aaaa","environment":"production","created_on":"2026-04-27T10:00:00Z","url":"https://aaa.markview-app.pages.dev","latest_stage":{"status":"success"}},
  {"id":"BBB-bbbb-bbbb","environment":"production","created_on":"2026-04-26T10:00:00Z","url":"https://bbb.markview-app.pages.dev","latest_stage":{"status":"success"}},
  {"id":"PRE-preview","environment":"preview","created_on":"2026-04-26T11:00:00Z","url":"https://pre.markview-app.pages.dev","latest_stage":{"status":"success"}}
]'

DEP_LIST_ONE_PROD='[
  {"id":"AAA-aaaa-aaaa","environment":"production","created_on":"2026-04-27T10:00:00Z","url":"https://aaa.markview-app.pages.dev","latest_stage":{"status":"success"}}
]'

# ---------------------------------------------------------------------------
# fake wrangler — emits the deployment list passed to it via env
# ---------------------------------------------------------------------------
make_fake_wrangler() {
  list_json="$1"
  out="$TMPDIR_T/wrangler"
  cat > "$out" <<SHIM_EOF
#!/usr/bin/env bash
case "\$1 \$2" in
  "pages deployment")
    if [ "\$3" = "list" ]; then
      cat <<JSON
$list_json
JSON
      exit 0
    fi
    ;;
esac
echo "fake-wrangler: unhandled \$*" >&2
exit 1
SHIM_EOF
  chmod +x "$out"
  echo "$out"
}

# ---------------------------------------------------------------------------
# fake curl — records its call to a log file, returns canned http
#   $TMPDIR_T/curl.log gets one line per invocation
#   CURL_HTTP_CODE env tells the shim what status to return for POST
#   CURL_SMOKE_OK env tells the shim whether GET should return a <title> body
# ---------------------------------------------------------------------------
make_fake_curl() {
  out="$TMPDIR_T/curl"
  cat > "$out" <<'SHIM_EOF'
#!/usr/bin/env bash
# Log every invocation
echo "curl-call: $*" >> "$CURL_LOG"

# Distinguish by args: -X POST means rollback; otherwise it's the smoke GET
is_post=0
url_after_w=""
mode_w=0
for a in "$@"; do
  if [ "$a" = "POST" ]; then is_post=1; fi
  if [ "$mode_w" = 1 ]; then url_after_w="$a"; mode_w=0; fi
  if [ "$a" = "-w" ]; then mode_w=1; fi
done

if [ "$is_post" = "1" ]; then
  # rollback API. Echo body, then __HTTP_STATUS__:CODE on a new line via -w.
  echo '{"success":true,"result":{"id":"rolled-back"}}'
  printf '\n__HTTP_STATUS__:%s' "${CURL_HTTP_CODE:-200}"
  exit 0
fi

# Smoke GET — emit a <title> if smoke is supposed to pass, otherwise empty.
if [ "${CURL_SMOKE_OK:-1}" = "1" ]; then
  echo "<html><head><title>markview</title></head><body></body></html>"
  exit 0
else
  echo "broken page no title here"
  exit 0
fi
SHIM_EOF
  chmod +x "$out"
  echo "$out"
}

CURL_LOG="$TMPDIR_T/curl.log"
export CURL_LOG

# ---------------------------------------------------------------------------
# spec 1 — bails on missing wrangler
# ---------------------------------------------------------------------------
test_missing_wrangler() {
  : > "$CURL_LOG"
  WRANGLER_BIN="/path/to/nowhere/wrangler-does-not-exist" \
  JQ_BIN="$(command -v jq)" \
  CURL_BIN="$(make_fake_curl)" \
    bash "$ROLLBACK" markview-app --dry-run > "$TMPDIR_T/spec1.log" 2>&1
  rc=$?
  if [ "$rc" -eq 1 ] && grep -q "wrangler not found" "$TMPDIR_T/spec1.log"; then
    pass "spec 1: bails on missing wrangler (exit 1, helpful message)"
  else
    fail "spec 1: missing-wrangler — rc=$rc"
    cat "$TMPDIR_T/spec1.log" >&2
  fi
}

# ---------------------------------------------------------------------------
# spec 2 — --dry-run exits 0, never invokes curl
# ---------------------------------------------------------------------------
test_dry_run() {
  : > "$CURL_LOG"
  WRANGLER_BIN="$(make_fake_wrangler "$DEP_LIST_TWO_PROD")" \
  JQ_BIN="$(command -v jq)" \
  CURL_BIN="$(make_fake_curl)" \
    bash "$ROLLBACK" markview-app --dry-run > "$TMPDIR_T/spec2.log" 2>&1
  rc=$?
  if [ "$rc" -ne 0 ]; then
    fail "spec 2: --dry-run should exit 0, got rc=$rc"
    cat "$TMPDIR_T/spec2.log" >&2
    return
  fi
  if [ -s "$CURL_LOG" ]; then
    fail "spec 2: --dry-run invoked curl (it shouldn't):"
    cat "$CURL_LOG" >&2
    return
  fi
  if ! grep -q "Active:.*AAA-aaaa-aaaa" "$TMPDIR_T/spec2.log"; then
    fail "spec 2: --dry-run output missing Active line"
    cat "$TMPDIR_T/spec2.log" >&2
    return
  fi
  if ! grep -q "Target:.*BBB-bbbb-bbbb" "$TMPDIR_T/spec2.log"; then
    fail "spec 2: --dry-run output missing Target line"
    cat "$TMPDIR_T/spec2.log" >&2
    return
  fi
  pass "spec 2: --dry-run exits 0, never calls curl, prints Active+Target"
}

# ---------------------------------------------------------------------------
# spec 3 — picks index-1 deployment when no --to
# ---------------------------------------------------------------------------
test_picks_index_1() {
  : > "$CURL_LOG"
  WRANGLER_BIN="$(make_fake_wrangler "$DEP_LIST_TWO_PROD")" \
  JQ_BIN="$(command -v jq)" \
  CURL_BIN="$(make_fake_curl)" \
  CURL_HTTP_CODE=200 \
  CURL_SMOKE_OK=1 \
  CLOUDFLARE_API_TOKEN=fake-token \
  CLOUDFLARE_ACCOUNT_ID=fake-account \
    bash "$ROLLBACK" markview-app < <(echo "rollback") > "$TMPDIR_T/spec3.log" 2>&1
  rc=$?
  if [ "$rc" -ne 0 ]; then
    fail "spec 3: index-1 pick should succeed, rc=$rc"
    cat "$TMPDIR_T/spec3.log" >&2
    return
  fi
  # The rollback URL must contain BBB-bbbb-bbbb (index 1), NOT AAA (index 0).
  if grep "POST" "$CURL_LOG" | grep -q "deployments/BBB-bbbb-bbbb/rollback"; then
    pass "spec 3: picks index-1 deployment (BBB) when no --to"
  else
    fail "spec 3: did not POST to deployments/BBB.../rollback"
    cat "$CURL_LOG" >&2
  fi
}

# ---------------------------------------------------------------------------
# spec 4 — picks --to <id> when given
# ---------------------------------------------------------------------------
test_picks_to_id() {
  : > "$CURL_LOG"
  WRANGLER_BIN="$(make_fake_wrangler "$DEP_LIST_TWO_PROD")" \
  JQ_BIN="$(command -v jq)" \
  CURL_BIN="$(make_fake_curl)" \
  CURL_HTTP_CODE=200 \
  CURL_SMOKE_OK=1 \
  CLOUDFLARE_API_TOKEN=fake-token \
  CLOUDFLARE_ACCOUNT_ID=fake-account \
    bash "$ROLLBACK" markview-app --to BBB-bbbb-bbbb < <(echo "rollback") > "$TMPDIR_T/spec4.log" 2>&1
  rc=$?
  if [ "$rc" -ne 0 ]; then
    fail "spec 4: --to BBB should succeed, rc=$rc"
    cat "$TMPDIR_T/spec4.log" >&2
    return
  fi
  if grep "POST" "$CURL_LOG" | grep -q "deployments/BBB-bbbb-bbbb/rollback"; then
    pass "spec 4: picks --to <id> (BBB) when explicit"
  else
    fail "spec 4: did not POST to deployments/BBB.../rollback"
    cat "$CURL_LOG" >&2
  fi
}

# ---------------------------------------------------------------------------
# spec 4b — --to <unknown id> bails
# ---------------------------------------------------------------------------
test_picks_to_unknown_id() {
  : > "$CURL_LOG"
  WRANGLER_BIN="$(make_fake_wrangler "$DEP_LIST_TWO_PROD")" \
  JQ_BIN="$(command -v jq)" \
  CURL_BIN="$(make_fake_curl)" \
  CLOUDFLARE_API_TOKEN=fake-token \
  CLOUDFLARE_ACCOUNT_ID=fake-account \
    bash "$ROLLBACK" markview-app --to ZZZ-not-real --dry-run > "$TMPDIR_T/spec4b.log" 2>&1
  rc=$?
  if [ "$rc" -eq 1 ] && grep -q "not found" "$TMPDIR_T/spec4b.log"; then
    pass "spec 4b: --to <unknown id> bails with 'not found'"
  else
    fail "spec 4b: expected exit 1 + 'not found' message, rc=$rc"
    cat "$TMPDIR_T/spec4b.log" >&2
  fi
}

# ---------------------------------------------------------------------------
# spec 5 — aborts when user types something other than "rollback"
# ---------------------------------------------------------------------------
test_abort_on_wrong_confirm() {
  : > "$CURL_LOG"
  WRANGLER_BIN="$(make_fake_wrangler "$DEP_LIST_TWO_PROD")" \
  JQ_BIN="$(command -v jq)" \
  CURL_BIN="$(make_fake_curl)" \
  CLOUDFLARE_API_TOKEN=fake-token \
  CLOUDFLARE_ACCOUNT_ID=fake-account \
    bash "$ROLLBACK" markview-app < <(echo "yes") > "$TMPDIR_T/spec5.log" 2>&1
  rc=$?
  if [ "$rc" -ne 1 ]; then
    fail "spec 5: wrong confirm should exit 1, got rc=$rc"
    cat "$TMPDIR_T/spec5.log" >&2
    return
  fi
  if grep "POST" "$CURL_LOG" >/dev/null 2>&1; then
    fail "spec 5: aborted run should not have called rollback API"
    cat "$CURL_LOG" >&2
    return
  fi
  if grep -q "aborted" "$TMPDIR_T/spec5.log"; then
    pass "spec 5: aborts when user types something other than \"rollback\""
  else
    fail "spec 5: missing 'aborted' in stderr"
    cat "$TMPDIR_T/spec5.log" >&2
  fi
}

# ---------------------------------------------------------------------------
# spec 6 — returns exit 2 when smoke fails post-rollback
# ---------------------------------------------------------------------------
test_exit_2_on_smoke_fail() {
  : > "$CURL_LOG"
  WRANGLER_BIN="$(make_fake_wrangler "$DEP_LIST_TWO_PROD")" \
  JQ_BIN="$(command -v jq)" \
  CURL_BIN="$(make_fake_curl)" \
  CURL_HTTP_CODE=200 \
  CURL_SMOKE_OK=0 \
  CLOUDFLARE_API_TOKEN=fake-token \
  CLOUDFLARE_ACCOUNT_ID=fake-account \
    bash "$ROLLBACK" markview-app < <(echo "rollback") > "$TMPDIR_T/spec6.log" 2>&1
  rc=$?
  if [ "$rc" -eq 2 ] && grep -q "smoke failed" "$TMPDIR_T/spec6.log"; then
    pass "spec 6: exit 2 when smoke fails post-rollback"
  else
    fail "spec 6: expected exit 2 + 'smoke failed', got rc=$rc"
    cat "$TMPDIR_T/spec6.log" >&2
  fi
}

# ---------------------------------------------------------------------------
# spec 7 — only one prod deployment, no prior to roll back to
# ---------------------------------------------------------------------------
test_no_prior() {
  : > "$CURL_LOG"
  WRANGLER_BIN="$(make_fake_wrangler "$DEP_LIST_ONE_PROD")" \
  JQ_BIN="$(command -v jq)" \
  CURL_BIN="$(make_fake_curl)" \
  CLOUDFLARE_API_TOKEN=fake-token \
  CLOUDFLARE_ACCOUNT_ID=fake-account \
    bash "$ROLLBACK" markview-app --dry-run > "$TMPDIR_T/spec7.log" 2>&1
  rc=$?
  if [ "$rc" -eq 1 ] && grep -q "no prior deployment" "$TMPDIR_T/spec7.log"; then
    pass "spec 7: exit 1 + 'no prior deployment' when only one prod exists"
  else
    fail "spec 7: expected exit 1 + 'no prior deployment', got rc=$rc"
    cat "$TMPDIR_T/spec7.log" >&2
  fi
}

# ---------------------------------------------------------------------------
# run all
# ---------------------------------------------------------------------------
test_missing_wrangler
test_dry_run
test_picks_index_1
test_picks_to_id
test_picks_to_unknown_id
test_abort_on_wrong_confirm
test_exit_2_on_smoke_fail
test_no_prior

echo
if [ "$FAILED" -ne 0 ]; then
  echo "TEST FAILED" >&2
  exit 1
fi
echo "TEST OK"
exit 0
