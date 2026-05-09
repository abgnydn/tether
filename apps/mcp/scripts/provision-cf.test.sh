#!/usr/bin/env bash

# SPDX-License-Identifier: Apache-2.0

# provision-cf.test.sh — bash-based dry-run test for provision-cf.sh
#
# Strategy:
#   1. Create a fake `wrangler` shim in a temp dir, point WRANGLER_BIN at it.
#   2. The shim returns canned outputs for each subcommand.
#   3. Snapshot both wrangler.toml files, run provision-cf.sh.
#   4. Assert the placeholders were replaced with the canned ids.
#   5. Restore from .bak, clean up.
#
# Exit 0 = pass, anything else = fail.

set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SCAFFOLD_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
ROOT_TOML="$SCAFFOLD_ROOT/wrangler.toml"
WORKERS_TOML="$SCAFFOLD_ROOT/apps/mcp/workers/wrangler.toml"

CANNED_KV_ID="testkvid_aaaaaaaaaaaaaaaaaaaaaaaaaaaa1234"
CANNED_KV_PREVIEW_ID="testkvprev_bbbbbbbbbbbbbbbbbbbbbbbbbbbb5678"

pass() { printf '\033[32m[PASS]\033[0m %s\n' "$*"; }
fail() { printf '\033[31m[FAIL]\033[0m %s\n' "$*" >&2; FAILED=1; }

FAILED=0
TMPDIR_T=$(mktemp -d 2>/dev/null || mktemp -d -t provcf)
trap 'rm -rf "$TMPDIR_T"' EXIT

# ---------------------------------------------------------------------------
# build the wrangler shim
# ---------------------------------------------------------------------------
SHIM="$TMPDIR_T/wrangler"
cat > "$SHIM" <<SHIM_EOF
#!/usr/bin/env bash
# fake wrangler — used by provision-cf.test.sh
case "\$1 \${2:-}" in
  "whoami ")
    echo "You are logged in as test@example.com"
    exit 0 ;;
  "pages project")
    echo "Successfully created the 'markview-brain' project."
    exit 0 ;;
  "r2 bucket")
    echo "Created bucket \$3"
    exit 0 ;;
  "kv:namespace create")
    is_preview=0
    for a in "\$@"; do
      if [ "\$a" = "--preview" ]; then is_preview=1; fi
    done
    if [ "\$is_preview" -eq 1 ]; then
      echo '{ binding = "SHARE_KV", preview_id = "$CANNED_KV_PREVIEW_ID" }'
    else
      echo '{ binding = "SHARE_KV", id = "$CANNED_KV_ID" }'
    fi
    exit 0 ;;
  *)
    echo "fake-wrangler: unhandled \$*" >&2
    exit 0 ;;
esac
SHIM_EOF
chmod +x "$SHIM"

# ---------------------------------------------------------------------------
# snapshot original files
# ---------------------------------------------------------------------------
SNAP_ROOT="$TMPDIR_T/root.toml.orig"
SNAP_WORKERS="$TMPDIR_T/workers.toml.orig"
cp "$ROOT_TOML" "$SNAP_ROOT"
cp "$WORKERS_TOML" "$SNAP_WORKERS"

restore() {
  cp "$SNAP_ROOT" "$ROOT_TOML"
  cp "$SNAP_WORKERS" "$WORKERS_TOML"
  rm -f "$ROOT_TOML.bak" "$WORKERS_TOML.bak"
}

# ---------------------------------------------------------------------------
# sanity: placeholders exist in original
# ---------------------------------------------------------------------------
if ! grep -q "REPLACE_WITH_SHARE_KV_ID" "$ROOT_TOML"; then
  fail "REPLACE_WITH_SHARE_KV_ID not in $ROOT_TOML before run"
fi
if ! grep -q "REPLACE_WITH_SHARE_KV_PREVIEW_ID" "$ROOT_TOML"; then
  fail "REPLACE_WITH_SHARE_KV_PREVIEW_ID not in $ROOT_TOML before run"
fi
if ! grep -q "REPLACE_WITH_SHARE_KV_ID" "$WORKERS_TOML"; then
  fail "REPLACE_WITH_SHARE_KV_ID not in $WORKERS_TOML before run"
fi
if ! grep -q "REPLACE_WITH_SHARE_KV_PREVIEW_ID" "$WORKERS_TOML"; then
  fail "REPLACE_WITH_SHARE_KV_PREVIEW_ID not in $WORKERS_TOML before run"
fi

# ---------------------------------------------------------------------------
# run provision-cf.sh with WRANGLER_BIN=$SHIM (NOT --dry-run, so it actually
# rewrites the toml; the shim makes the wrangler calls inert)
# ---------------------------------------------------------------------------
LOG="$TMPDIR_T/run.log"
if ! WRANGLER_BIN="$SHIM" bash "$SCRIPT_DIR/provision-cf.sh" > "$LOG" 2>&1; then
  fail "provision-cf.sh exited non-zero. log:"
  cat "$LOG" >&2
  restore
  exit 1
fi
pass "provision-cf.sh exited 0"

# ---------------------------------------------------------------------------
# assertions
# ---------------------------------------------------------------------------
assert_contains() {
  file="$1"; needle="$2"; label="$3"
  if grep -q "$needle" "$file"; then
    pass "$label"
  else
    fail "$label — needle \"$needle\" not found in $file"
  fi
}

assert_not_contains() {
  file="$1"; needle="$2"; label="$3"
  if grep -q "$needle" "$file"; then
    fail "$label — placeholder \"$needle\" still in $file"
  else
    pass "$label"
  fi
}

assert_contains "$ROOT_TOML"     "$CANNED_KV_ID"          "root toml has SHARE_KV id"
assert_contains "$ROOT_TOML"     "$CANNED_KV_PREVIEW_ID"  "root toml has SHARE_KV preview_id"
assert_contains "$WORKERS_TOML"  "$CANNED_KV_ID"          "workers toml has SHARE_KV id"
assert_contains "$WORKERS_TOML"  "$CANNED_KV_PREVIEW_ID"  "workers toml has SHARE_KV preview_id"

assert_not_contains "$ROOT_TOML"    "REPLACE_WITH_SHARE_KV_ID"          "root toml: id placeholder gone"
assert_not_contains "$ROOT_TOML"    "REPLACE_WITH_SHARE_KV_PREVIEW_ID"  "root toml: preview placeholder gone"
assert_not_contains "$WORKERS_TOML" "REPLACE_WITH_SHARE_KV_ID"          "workers toml: id placeholder gone"
assert_not_contains "$WORKERS_TOML" "REPLACE_WITH_SHARE_KV_PREVIEW_ID"  "workers toml: preview placeholder gone"

# .bak files must exist (rollback path)
if [ -f "$ROOT_TOML.bak" ]; then
  pass ".bak file created for root toml"
else
  fail ".bak file missing for root toml"
fi
if [ -f "$WORKERS_TOML.bak" ]; then
  pass ".bak file created for workers toml"
else
  fail ".bak file missing for workers toml"
fi

# Output should NOT contain the raw ids in plaintext (mask check)
if grep -q "$CANNED_KV_ID" "$LOG"; then
  fail "log contains raw KV id (should be masked)"
else
  pass "log does not contain raw KV id (masked)"
fi
if grep -q "$CANNED_KV_PREVIEW_ID" "$LOG"; then
  fail "log contains raw KV preview id (should be masked)"
else
  pass "log does not contain raw KV preview id (masked)"
fi

# ---------------------------------------------------------------------------
# idempotency check — second run should also exit 0 (placeholders already
# replaced; rewrite is a no-op)
# ---------------------------------------------------------------------------
if ! WRANGLER_BIN="$SHIM" bash "$SCRIPT_DIR/provision-cf.sh" > "$TMPDIR_T/run2.log" 2>&1; then
  fail "second provision-cf.sh run exited non-zero (idempotency)"
  cat "$TMPDIR_T/run2.log" >&2
else
  pass "second run exited 0 (idempotent)"
fi

# ---------------------------------------------------------------------------
# restore originals
# ---------------------------------------------------------------------------
restore
pass "restored original wrangler.toml files"

if [ "$FAILED" -ne 0 ]; then
  echo
  echo "TEST FAILED" >&2
  exit 1
fi

echo
echo "TEST OK"
exit 0
