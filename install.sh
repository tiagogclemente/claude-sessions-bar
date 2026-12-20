#!/usr/bin/env bash
# Instala a Claude Sessions Bar: a extensão do GNOME Shell e o hook do Claude Code.
#
# Uso: ./install.sh [settings.json ...]
# Sem argumentos, registra os hooks no perfil em uso ($CLAUDE_CONFIG_DIR, ou ~/.claude).
# Passe um ou mais settings.json para registrar em outros perfis (Orca, por exemplo).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
UUID="claude-sessions-bar@tiago.clemente"
EXT_DIR="$HOME/.local/share/gnome-shell/extensions/$UUID"
HOOK_DIR="$HOME/.local/share/claude-sessions-bar"
HOOK="$HOOK_DIR/csb-hook.py"

command -v python3 >/dev/null || { echo "python3 não encontrado" >&2; exit 1; }

if [ "$#" -gt 0 ]; then
  TARGETS=("$@")
else
  TARGETS=("${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json")
fi

echo "[1/3] Extensão em $EXT_DIR"
rm -rf "$EXT_DIR"
mkdir -p "$EXT_DIR"
cp -r "$ROOT/extension/." "$EXT_DIR/"

echo "[2/3] Hook em $HOOK"
mkdir -p "$HOOK_DIR"
install -m 0755 "$ROOT/hook/csb-hook.py" "$HOOK"

echo "[3/3] Hooks do Claude Code"
python3 -I "$ROOT/scripts/claude_hooks.py" install "$HOOK" "${TARGETS[@]}"

gnome-extensions enable "$UUID" 2>/dev/null || {
  current="$(gsettings get org.gnome.shell enabled-extensions)"
  case "$current" in
    *"'$UUID'"*) ;;
    "@as []") gsettings set org.gnome.shell enabled-extensions "['$UUID']" ;;
    *) gsettings set org.gnome.shell enabled-extensions "${current%]}, '$UUID']" ;;
  esac
}

echo
echo "Pronto. No Wayland, saia e entre de novo na sessão para o GNOME carregar a extensão."
echo "Sessões do Claude Code já abertas só passam a aparecer depois de reiniciadas."
