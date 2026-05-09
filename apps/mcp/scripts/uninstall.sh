#!/usr/bin/env bash

# SPDX-License-Identifier: Apache-2.0

# markview-brain — /uninstall
# Hestia: bank the hearth. Default keeps the audit log; --purge removes it.

set -eu

PURGE=0
ASSUME_YES=0
for arg in "$@"; do
  case "$arg" in
    --purge|--remove-audit) PURGE=1 ;;
    -y|--yes)               ASSUME_YES=1 ;;
    --help|-h)
      cat <<USAGE
markview-brain uninstall

  (default)        unload service, remove binary; KEEP audit.log + config
  --purge          also delete the audit log
  -y, --yes        skip the audit-log prompt; KEEP it (audit logs are forensic)
USAGE
      exit 0 ;;
  esac
done

INSTALL_ROOT="$HOME/.markview-brain"
BIN_DIR="$INSTALL_ROOT/bin"

case "$(uname -s)" in
  Darwin)
    PLIST="$HOME/Library/LaunchAgents/com.markview.brain.plist"
    if [ -f "$PLIST" ]; then
      launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
      rm -f "$PLIST"
      printf ' unloaded launchd agent: %s\n' "$PLIST"
    fi
    ;;
  Linux)
    UNIT="$HOME/.config/systemd/user/markview-brain.service"
    if [ -f "$UNIT" ]; then
      systemctl --user disable --now markview-brain.service 2>/dev/null || true
      systemctl --user daemon-reload 2>/dev/null || true
      rm -f "$UNIT"
      printf ' disabled systemd unit: %s\n' "$UNIT"
    fi
    ;;
  *)
    echo "uninstall: unsupported OS $(uname -s)" >&2
    exit 1 ;;
esac

if [ -d "$BIN_DIR" ]; then
  rm -rf "$BIN_DIR"
  printf ' removed binary dir: %s\n' "$BIN_DIR"
fi

# Audit log decision
AUDIT="$INSTALL_ROOT/audit.log"
if [ "$PURGE" -eq 1 ]; then
  rm -f "$AUDIT"
  printf ' purged audit log: %s\n' "$AUDIT"
elif [ "$ASSUME_YES" -eq 0 ] && [ -f "$AUDIT" ] && [ -t 0 ]; then
  printf 'remove %s too? [y/N] ' "$AUDIT"
  read -r ans || ans=""
  case "$ans" in
    y|Y|yes|YES) rm -f "$AUDIT"; printf ' purged audit log\n' ;;
    *)           printf ' kept audit log\n' ;;
  esac
fi

cat <<DONE

 hearth banked. audit log preserved at $AUDIT.
DONE
