#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# bulk-spdx.sh — idempotent SPDX-License-Identifier header tagger.
#
# Tags every in-scope source file in the markview-brain repo with the canonical
# Apache-2.0 SPDX header at the top of the file.
#
# Modes:
#   ./bulk-spdx.sh             actually tag files
#   ./bulk-spdx.sh --dry-run   print planned changes, do not write
#   ./bulk-spdx.sh --check     exit 1 if any in-scope file LACKS an SPDX line
#                              (CI-friendly; prints offenders)
#
# Comment style is chosen per file extension. Files that already have an
# SPDX-License-Identifier line in their first 3 lines are left untouched
# (true idempotency — re-running this is a no-op).
#
# Skips: node_modules/, dist/, .turbo/, coverage/, playwright-report/,
# *.d.ts, lockfiles, *.min.*, JSON/Markdown, binary files, git submodules.

set -euo pipefail

# Resolve repo root (this script lives in <root>/scripts/).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

MODE="apply"
case "${1:-}" in
  --dry-run) MODE="dry-run" ;;
  --check)   MODE="check" ;;
  "")        MODE="apply" ;;
  *) echo "usage: $0 [--dry-run | --check]" >&2; exit 2 ;;
esac

SPDX_TEXT="SPDX-License-Identifier: Apache-2.0"

# Comment-line builder per extension.
spdx_line_for_ext() {
  case "$1" in
    ts|tsx|mts|cts|js|mjs|cjs|wgsl) echo "// ${SPDX_TEXT}" ;;
    css|scss)                       echo "/* ${SPDX_TEXT} */" ;;
    html)                           echo "<!-- ${SPDX_TEXT} -->" ;;
    sh)                             echo "# ${SPDX_TEXT}" ;;
    yml|yaml|toml)                  echo "# ${SPDX_TEXT}" ;;
    *)                              echo "" ;;
  esac
}

# Build the list of in-scope files. NUL-delimited to survive any pathological
# names (there shouldn't be any in this repo, but cheap insurance).
collect_files() {
  # Common find args: prune the heavy/derived dirs.
  local prune_args=(
    -type d \(
      -name node_modules
      -o -name dist
      -o -name .turbo
      -o -name coverage
      -o -name playwright-report
      -o -name test-results
      -o -name .wrangler
      -o -name .vite
      -o -name .cache
      -o -name .git
    \) -prune
  )

  # apps/web/src — ts, tsx, css
  find "${REPO_ROOT}/apps/web/src" "${prune_args[@]}" -o \
    -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.css' \) -print 2>/dev/null

  # apps/web/e2e — ts
  find "${REPO_ROOT}/apps/web/e2e" "${prune_args[@]}" -o \
    -type f -name '*.ts' -print 2>/dev/null

  # apps/mcp/src — ts
  find "${REPO_ROOT}/apps/mcp/src" "${prune_args[@]}" -o \
    -type f -name '*.ts' -print 2>/dev/null

  # apps/mcp/workers — ts (incl. *.test.ts)
  find "${REPO_ROOT}/apps/mcp/workers" "${prune_args[@]}" -o \
    -type f -name '*.ts' -print 2>/dev/null

  # apps/mcp/test — ts (test files)
  find "${REPO_ROOT}/apps/mcp/test" "${prune_args[@]}" -o \
    -type f -name '*.ts' -print 2>/dev/null

  # apps/mcp/scripts — sh
  find "${REPO_ROOT}/apps/mcp/scripts" "${prune_args[@]}" -o \
    -type f -name '*.sh' -print 2>/dev/null

  # packages/*/src (only viewer has it currently)
  for pkg_src in "${REPO_ROOT}"/packages/*/src; do
    [ -d "$pkg_src" ] || continue
    find "$pkg_src" "${prune_args[@]}" -o \
      -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.css' \) -print 2>/dev/null
  done

  # packages/*/*.ts and *.tsx and *.wgsl and *.css at the top level of each pkg
  # (covers core, ingest, kernels, storage, veil, viewer index/dist-config).
  # Excludes config files (tsconfig.json, package.json) and *.d.ts.
  # Includes *.test.ts per task spec.
  for pkg_dir in "${REPO_ROOT}"/packages/*/; do
    [ -d "$pkg_dir" ] || continue
    find "$pkg_dir" -maxdepth 1 -type f \
      \( -name '*.ts' -o -name '*.tsx' -o -name '*.wgsl' -o -name '*.css' \) \
      -not -name '*.d.ts' -print 2>/dev/null
  done

  # packages/*/test — ts (e.g. ingest/test, viewer/test)
  for pkg_test in "${REPO_ROOT}"/packages/*/test; do
    [ -d "$pkg_test" ] || continue
    find "$pkg_test" "${prune_args[@]}" -o \
      -type f -name '*.ts' -not -name '*.d.ts' -print 2>/dev/null
  done
}

# Determine if a file already has an SPDX line in the first 3 lines.
has_spdx_header() {
  head -n 3 "$1" 2>/dev/null | grep -q 'SPDX-License-Identifier'
}

# Tag a single file with the SPDX header.
# Strategy:
#   - shell scripts (.sh): preserve shebang on line 1, then blank, then SPDX, blank, body.
#   - everything else: prepend SPDX line, blank, body.
# Uses tempfile + mv to never write in place.
tag_file() {
  local path="$1"
  local ext="${path##*.}"
  local spdx
  spdx="$(spdx_line_for_ext "$ext")"
  if [ -z "$spdx" ]; then
    return 1  # unknown extension — caller should treat as skipped
  fi

  local tmp
  tmp="$(mktemp "${path}.spdx.XXXXXX")"

  if [ "$ext" = "sh" ]; then
    # Detect shebang.
    local first
    first="$(head -n 1 "$path")"
    if [[ "$first" == \#!* ]]; then
      {
        printf '%s\n' "$first"
        printf '\n'
        printf '%s\n' "$spdx"
        printf '\n'
        tail -n +2 "$path"
      } >"$tmp"
    else
      {
        printf '%s\n' "$spdx"
        printf '\n'
        cat "$path"
      } >"$tmp"
    fi
  else
    {
      printf '%s\n' "$spdx"
      printf '\n'
      cat "$path"
    } >"$tmp"
  fi

  # Preserve perms.
  if command -v chmod >/dev/null && [ -x "$path" ]; then
    chmod +x "$tmp"
  fi
  mv "$tmp" "$path"
}

# Counters.
TAGGED=0
ALREADY=0
SKIPPED=0
TOTAL=0
MISSING=()

# Iterate. We pull the file list once into a temp array.
files_tmp="$(mktemp)"
trap 'rm -f "$files_tmp"' EXIT
collect_files | sort -u >"$files_tmp"

while IFS= read -r f; do
  [ -z "$f" ] && continue
  [ -f "$f" ] || continue
  TOTAL=$((TOTAL + 1))
  ext="${f##*.}"

  # Skip *.d.ts and *.min.* defensively.
  case "$f" in
    *.d.ts|*.min.*) SKIPPED=$((SKIPPED + 1)); continue ;;
  esac

  # Skip if extension has no comment style.
  spdx_line="$(spdx_line_for_ext "$ext")"
  if [ -z "$spdx_line" ]; then
    SKIPPED=$((SKIPPED + 1))
    continue
  fi

  if has_spdx_header "$f"; then
    ALREADY=$((ALREADY + 1))
    continue
  fi

  case "$MODE" in
    check)
      MISSING+=("$f")
      ;;
    dry-run)
      printf 'WOULD TAG: %s\n' "${f#${REPO_ROOT}/}"
      TAGGED=$((TAGGED + 1))
      ;;
    apply)
      tag_file "$f"
      TAGGED=$((TAGGED + 1))
      ;;
  esac
done <"$files_tmp"

case "$MODE" in
  check)
    if [ "${#MISSING[@]}" -gt 0 ]; then
      printf 'SPDX missing (%d files):\n' "${#MISSING[@]}"
      for f in "${MISSING[@]}"; do printf '  %s\n' "${f#${REPO_ROOT}/}"; done
      exit 1
    fi
    printf 'SPDX check: OK (%d files in scope, %d already tagged, %d skipped)\n' \
      "$TOTAL" "$ALREADY" "$SKIPPED"
    ;;
  dry-run)
    printf '\n[dry-run] would tag %d, %d already tagged, %d skipped (binary/excluded), %d total\n' \
      "$TAGGED" "$ALREADY" "$SKIPPED" "$TOTAL"
    ;;
  apply)
    printf '\n%d files tagged, %d already had SPDX, %d skipped (binary/excluded), %d total\n' \
      "$TAGGED" "$ALREADY" "$SKIPPED" "$TOTAL"
    ;;
esac
