#!/usr/bin/env bash
# Desinstala a Claude Sessions Bar: tira os hooks, a extensão e o script do hook.
#
# Uso: ./uninstall.sh [settings.json ...]  (os mesmos perfis passados ao install.sh)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
UUID="claude-sessions-bar@tiago.clemente"

if [ "$#" -gt 0 ]; then
  TARGETS=("$@")
else
  TARGETS=("${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json")
fi

python3 -I "$ROOT/scripts/claude_hooks.py" uninstall "${TARGETS[@]}"
gnome-extensions disable "$UUID" 2>/dev/null || {
  current="$(gsettings get org.gnome.shell enabled-extensions)"
  gsettings set org.gnome.shell enabled-extensions "$(printf '%s' "$current" | sed "s/, '$UUID'//; s/'$UUID', //; s/'$UUID'//")"
}
rm -rf "$HOME/.local/share/gnome-shell/extensions/$UUID" "$HOME/.local/share/claude-sessions-bar"
echo "Desinstalado. Saia e entre de novo na sessão para o GNOME soltar a extensão."
