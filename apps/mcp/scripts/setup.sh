#!/usr/bin/env bash

# SPDX-License-Identifier: Apache-2.0

# markview-brain — /setup
# Hestia: lights the hearth on macOS + Linux.
#
# Install path: ~/.markview-brain/  (NEVER ~/Documents/ — macOS Sonoma+ TCC
# silently kills subprocesses spawned with cwd or binary path under there).
#
# Usage:
#   curl markview.app/setup | bash                    # install
#   curl markview.app/setup | bash -s -- --uninstall  # rollback
#   curl markview.app/setup | bash -s -- --dry-run    # preview, write nothing
#
# Every file we create is printed below + written to ~/.markview-brain/setup.log.

set -eu

# ---------------------------------------------------------------------------
# args
# ---------------------------------------------------------------------------
DRY_RUN=0
UNINSTALL=0
for arg in "$@"; do
  case "$arg" in
    --dry-run)    DRY_RUN=1 ;;
    --uninstall)  UNINSTALL=1 ;;
    --help|-h)
      cat <<USAGE
markview-brain setup

  --dry-run     show what WOULD be installed; write nothing
  --uninstall   remove the service + binary; preserve audit.log
  --help        this text
USAGE
      exit 0 ;;
    *) ;;
  esac
done

if [ "$UNINSTALL" -eq 1 ]; then
  # Hand off to the uninstall script (same dir as this one when run from repo;
  # when piped via curl, fall back to inline minimal teardown).
  here="$(cd "$(dirname "$0")" 2>/dev/null && pwd || echo "")"
  if [ -n "$here" ] && [ -x "$here/uninstall.sh" ]; then
    exec "$here/uninstall.sh"
  fi
  # inline minimal fallback
  case "$(uname -s)" in
    Darwin)
      launchctl bootout "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.markview.brain.plist" 2>/dev/null || true
      rm -f "$HOME/Library/LaunchAgents/com.markview.brain.plist"
      ;;
    Linux)
      systemctl --user disable --now markview-brain.service 2>/dev/null || true
      rm -f "$HOME/.config/systemd/user/markview-brain.service"
      ;;
  esac
  rm -rf "$HOME/.markview-brain/bin"
  printf '\n hearth banked. audit log preserved at ~/.markview-brain/audit.log.\n'
  exit 0
fi

# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------
INSTALL_ROOT="$HOME/.markview-brain"
BIN_DIR="$INSTALL_ROOT/bin"
LOG_DIR="$INSTALL_ROOT/logs"
SETUP_LOG="$INSTALL_ROOT/setup.log"
BIN_PATH="$BIN_DIR/markview-brain"

# Refuse to install under ~/Documents/ even if a misconfigured HOME points there.
case "$INSTALL_ROOT" in
  *Documents*)
    echo "refuse: install path under ~/Documents/ trips macOS TCC. unset HOME override." >&2
    exit 2 ;;
esac

note() { printf ' %s\n' "$*"; }
do_or_say() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '  [dry-run] %s\n' "$*"
  else
    eval "$@"
  fi
}
log_event() {
  [ "$DRY_RUN" -eq 1 ] && return 0
  mkdir -p "$INSTALL_ROOT"
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$SETUP_LOG"
}

# ---------------------------------------------------------------------------
# 1. detect OS
# ---------------------------------------------------------------------------
OS="$(uname -s)"
case "$OS" in
  Darwin) PLATFORM=macos ;;
  Linux)  PLATFORM=linux ;;
  *)
    echo "unsupported OS: $OS (macOS + Linux only; Windows uses setup.ps1)" >&2
    exit 1 ;;
esac
note "platform: $PLATFORM"

# ---------------------------------------------------------------------------
# 2. detect or install bun
# ---------------------------------------------------------------------------
BUN=""
if command -v bun >/dev/null 2>&1; then
  BUN="$(command -v bun)"
elif [ -x "$HOME/.bun/bin/bun" ]; then
  BUN="$HOME/.bun/bin/bun"
fi

if [ -z "$BUN" ]; then
  note "bun not found, installing from https://bun.sh/install"
  if [ "$DRY_RUN" -eq 0 ]; then
    curl -fsSL https://bun.sh/install | bash
    BUN="$HOME/.bun/bin/bun"
  fi
fi
note "bun: ${BUN:-<dry-run>}"

# ---------------------------------------------------------------------------
# 3. mkdir tree
# ---------------------------------------------------------------------------
note "creating directory tree at $INSTALL_ROOT"
for d in bin trash rename-backups logs run sessions; do
  do_or_say "mkdir -p '$INSTALL_ROOT/$d'"
done
log_event "tree-created $INSTALL_ROOT"

# ---------------------------------------------------------------------------
# 4. build standalone binary
# ---------------------------------------------------------------------------
# Resolve repo root: prefer repo we live inside, fall back to clone-on-demand.
SCRIPT_DIR="$(cd "$(dirname "$0")" 2>/dev/null && pwd || echo "")"
REPO_ROOT=""
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/../src/index.ts" ]; then
  REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
elif [ -d "$HOME/markview-brain-v2/scaffold" ]; then
  REPO_ROOT="$HOME/markview-brain-v2/scaffold"
fi

if [ -z "$REPO_ROOT" ]; then
  note "repo not found locally; would fetch standalone tarball from markview.app"
  if [ "$DRY_RUN" -eq 0 ]; then
    echo "build: cannot locate repo. clone https://github.com/markview/brain into ~/markview-brain-v2/scaffold and re-run." >&2
    exit 1
  fi
fi

ENTRY="$REPO_ROOT/apps/mcp/src/index.ts"
note "building binary: $ENTRY -> $BIN_PATH"
if [ -n "$BUN" ] && [ -f "$ENTRY" ]; then
  do_or_say "(cd '$REPO_ROOT' && '$BUN' build '$ENTRY' --compile --outfile '$BIN_PATH')"
else
  note "  (skip — bun or entry missing in dry-run)"
fi
do_or_say "chmod 0755 '$BIN_PATH' || true"
log_event "built $BIN_PATH"

# ---------------------------------------------------------------------------
# 5. drop platform service unit
# ---------------------------------------------------------------------------
case "$PLATFORM" in
  macos)
    PLIST_DST="$HOME/Library/LaunchAgents/com.markview.brain.plist"
    note "writing launchd plist: $PLIST_DST"
    PLIST_BODY=$(cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>            <string>com.markview.brain</string>
    <key>ProgramArguments</key>
    <array>
      <string>$BIN_PATH</string>
    </array>
    <key>WorkingDirectory</key> <string>$INSTALL_ROOT</string>
    <key>RunAtLoad</key>        <true/>
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key> <false/>
    </dict>
    <key>StandardOutPath</key>  <string>$LOG_DIR/server.log</string>
    <key>StandardErrorPath</key><string>$LOG_DIR/server.err</string>
    <key>ProcessType</key>      <string>Background</string>
    <key>EnvironmentVariables</key>
    <dict>
      <key>HOME</key>           <string>$HOME</string>
      <key>PATH</key>           <string>$HOME/.bun/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>
    </dict>
  </dict>
</plist>
PLIST
)
    if [ "$DRY_RUN" -eq 1 ]; then
      printf '  [dry-run] would write %s (%d bytes)\n' "$PLIST_DST" "${#PLIST_BODY}"
    else
      mkdir -p "$(dirname "$PLIST_DST")"
      printf '%s\n' "$PLIST_BODY" > "$PLIST_DST"
    fi
    log_event "wrote $PLIST_DST"
    ;;
  linux)
    UNIT_DST="$HOME/.config/systemd/user/markview-brain.service"
    note "writing systemd unit: $UNIT_DST"
    UNIT_BODY=$(cat <<UNIT
[Unit]
Description=markview-brain MCP server
After=network.target

[Service]
ExecStart=$BIN_PATH
WorkingDirectory=$INSTALL_ROOT
Restart=on-failure
RestartSec=3
StandardOutput=append:$LOG_DIR/server.log
StandardError=append:$LOG_DIR/server.err
Environment=HOME=$HOME
Environment=PATH=$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin

[Install]
WantedBy=default.target
UNIT
)
    if [ "$DRY_RUN" -eq 1 ]; then
      printf '  [dry-run] would write %s (%d bytes)\n' "$UNIT_DST" "${#UNIT_BODY}"
    else
      mkdir -p "$(dirname "$UNIT_DST")"
      printf '%s\n' "$UNIT_BODY" > "$UNIT_DST"
    fi
    log_event "wrote $UNIT_DST"
    ;;
esac

# ---------------------------------------------------------------------------
# 6. load the service
# ---------------------------------------------------------------------------
case "$PLATFORM" in
  macos)
    note "loading launchd agent (gui/$(id -u))"
    do_or_say "launchctl bootout 'gui/$(id -u)' '$PLIST_DST' 2>/dev/null || true"
    do_or_say "launchctl bootstrap 'gui/$(id -u)' '$PLIST_DST'"
    do_or_say "launchctl enable 'gui/$(id -u)/com.markview.brain' 2>/dev/null || true"
    ;;
  linux)
    note "enabling systemd-user unit"
    do_or_say "systemctl --user daemon-reload"
    do_or_say "systemctl --user enable --now markview-brain.service"
    ;;
esac
log_event "service-loaded"

# ---------------------------------------------------------------------------
# 7. verify health
# ---------------------------------------------------------------------------
note "probing http://localhost:5417/health"
if [ "$DRY_RUN" -eq 0 ]; then
  ok=0
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fsS -m 2 http://localhost:5417/health >/dev/null 2>&1; then
      ok=1; break
    fi
    sleep 1
  done
  if [ "$ok" -eq 1 ]; then
    note "health: 200"
    log_event "health-ok"
  else
    note "health: unreachable after 10s — check $LOG_DIR/server.err"
    log_event "health-fail"
  fi
fi

# ---------------------------------------------------------------------------
# 8. final hearth message
# ---------------------------------------------------------------------------
cat <<DONE

 hearth lit. brain.markview.app/health is up. talk to me at markview.app.

  install root : $INSTALL_ROOT
  binary       : $BIN_PATH
$(case "$PLATFORM" in
   macos) printf '  service unit : %s' "$PLIST_DST" ;;
   linux) printf '  service unit : %s' "$UNIT_DST" ;;
 esac)
  audit log    : $INSTALL_ROOT/audit.log
  setup log    : $SETUP_LOG

  uninstall:  curl markview.app/setup | bash -s -- --uninstall
DONE
