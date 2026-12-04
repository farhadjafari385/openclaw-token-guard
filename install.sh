#!/usr/bin/env bash
# One command: install openclaw-token-guard into this host's OpenClaw (works without the other repos).
#   ./install.sh              show every change, ask, then apply and verify
#   ./install.sh --yes        the same without the question
#   ./install.sh --dry-run    only show what would change
#   ./install.sh [options]    any other option goes to install/apply.sh, e.g. --coordinator=lead (see install/apply.sh --help)
set -euo pipefail
cd "$(dirname "$0")"
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
YES=0; DRY=0; PASS=()
for arg in "$@"; do
  case "$arg" in
    -h|--help) sed -n '2,6p' "$0"; echo; install/apply.sh --help; exit 0 ;;
    --yes|-y) YES=1 ;;
    --dry-run) DRY=1 ;;
    *) PASS+=("$arg") ;;
  esac
done
command -v python3 >/dev/null || { echo "Python 3 is needed: install it (e.g. sudo apt install python3) and run this again."; exit 1; }
if ! command -v openclaw >/dev/null && [ ! -x "$HOME/.openclaw/bin/openclaw" ]; then
  echo "OpenClaw is not installed. Install it first:"
  echo "  curl -fsSL https://openclaw.ai/install.sh | bash"
  exit 1
fi
say "1/3  What will change (nothing is written yet)"
install/apply.sh --dry-run --patch-legacy "${PASS[@]+"${PASS[@]}"}"
[ "$DRY" = 1 ] && { echo "Dry run: nothing changed."; exit 0; }
if [ "$YES" != 1 ]; then
  read -r -p "Apply these changes? [y/N] " a || a=""
  [[ $a == [yY]* ]] || { echo "Nothing changed."; exit 0; }
fi
say "2/3  Installing (a backup is taken first; install/rollback.sh <backup dir> restores the config and AGENTS.md files)"
install/apply.sh --patch-legacy "${PASS[@]+"${PASS[@]}"}"
say "3/3  Checking"
install/verify.sh
say "Done. Restart the gateway when it is idle so the plugin loads: openclaw gateway restart  (systemd: systemctl --user restart openclaw-gateway)"
