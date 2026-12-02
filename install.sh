#!/usr/bin/env bash
# One command: install openclaw-token-guard into this host's OpenClaw (works without the other repos).
#   ./install.sh          show every change, ask, then apply and verify
#   ./install.sh --yes    the same without the question
set -euo pipefail
cd "$(dirname "$0")"
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
command -v python3 >/dev/null || { echo "Python 3 is needed: install it (e.g. sudo apt install python3) and run this again."; exit 1; }
if ! command -v openclaw >/dev/null && [ ! -x "$HOME/.openclaw/bin/openclaw" ]; then
  echo "OpenClaw is not installed. Install it first:"
  echo "  curl -fsSL https://openclaw.ai/install.sh | bash"
  exit 1
fi
say "1/3  What will change (nothing is written yet)"
install/apply.sh --dry-run
if [ "${1:-}" != "--yes" ]; then
  read -r -p "Apply these changes? [y/N] " a
  [[ $a == [yY]* ]] || { echo "Nothing changed."; exit 0; }
fi
say "2/3  Installing (a backup is taken first; install/rollback.sh <backup dir> undoes it)"
install/apply.sh --patch-legacy
say "3/3  Checking"
install/verify.sh
say "Done. Restart the gateway when it is idle so the plugin loads: systemctl --user restart openclaw-gateway"
