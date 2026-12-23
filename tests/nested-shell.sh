#!/usr/bin/env bash
# Teste da extensão dentro de um gnome-shell headless isolado (dados, dconf,
# runtime e barramento D-Bus próprios; a sessão da pessoa não é tocada).
#
# Numa cópia temporária da extensão, acrescenta um trecho de teste que, ao ver
# um pedido de permissão, abre o menu como o clique no ícone, tira uma captura e clica em "Permitir".
# O hook de verdade manda os eventos pelo socket e confere a resposta.
#
# Uso: [CSB_TEST_DND=1] tests/nested-shell.sh [pasta-de-saída]
# CSB_TEST_DND=1 liga o "Não perturbe" do GNOME antes do teste.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UUID="claude-sessions-bar@tiago.clemente"
OUT="${1:-$(mktemp -d)}"
mkdir -p "$OUT"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/data/gnome-shell/extensions" "$WORK/config" "$WORK/runtime"
chmod 700 "$WORK/runtime"
EXT="$WORK/data/gnome-shell/extensions/$UUID"
cp -R "$ROOT/extension" "$EXT"
cat >> "$EXT/extension.js" <<EOF

/** Trecho só do teste: abre o menu no primeiro pedido, captura a tela e clica em Permitir. */
const _testEnable = enable;
/** Grupos visíveis na barra, como "waiting:1,done:1". */
const _testPanel = () => Object.entries(extension._indicator._groups)
    .filter(([, g]) => g.group.visible).map(([state, g]) => state + ':' + g.count.text).join(',');
enable = function () {
    _testEnable();
    log('[csb-test] sessoes-ao-ligar=' + extension._store.list().length);
    let done = false;
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
        const store = extension._store;
        if (!store)
            return GLib.SOURCE_CONTINUE;
        if (done || !store.list().some(s => s.pending.length > 0))
            return GLib.SOURCE_CONTINUE;
        done = true;
        imports.ui.main.overview.hide();
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            const tray = imports.ui.main.messageTray;
            log('[csb-test] aviso na tela: ' + (tray._notification ? tray._notification.title : 'nenhum') +
                ' | pedido na lista: ' + (extension._notifier._byRequest.size > 0 ? 'sim' : 'não'));
            for (const n of extension._notifier._byRequest.values())
                log('[csb-test] urgencia-do-pedido=' + n.urgency);
            log('[csb-test] barra-com-pedido=' + _testPanel());
            const menu = extension._indicator.menu;
            menu.toggle();
            log('[csb-test] menu-abre-no-clique=' + (menu.isOpen ? 'sim' : 'nao'));
            return GLib.SOURCE_REMOVE;
        });
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
            const shot = new imports.gi.Shell.Screenshot();
            const file = Gio.File.new_for_path('$OUT/menu.png');
            const stream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
            shot.screenshot(false, stream, (obj, res) => {
                obj.screenshot_finish(res);
                stream.close(null);
                const find = actor => {
                    if (actor instanceof St.Button && actor.label === 'Permitir')
                        return actor;
                    for (const child of actor.get_children()) {
                        const hit = find(child);
                        if (hit)
                            return hit;
                    }
                    return null;
                };
                const button = find(extension._indicator.menu.box);
                log('[csb-test] botão Permitir ' + (button ? 'achado' : 'NÃO achado'));
                if (button)
                    button.emit('clicked', 1);
                log('[csb-test] barra-depois-do-menu=' + _testPanel());
            });
            return GLib.SOURCE_REMOVE;
        });
        return GLib.SOURCE_REMOVE;
    });
};
EOF

cat > "$WORK/inside.sh" <<'EOF'
set -u
dconf write /org/gnome/shell/enabled-extensions "['$UUID']"
dconf write /org/gnome/shell/disable-user-extensions false
[ "${CSB_TEST_DND:-0}" = 1 ] && dconf write /org/gnome/desktop/notifications/show-banners false
gnome-shell --headless --virtual-monitor 1280x800 --wayland > "$OUT/shell.log" 2>&1 &
SHELL_PID=$!
SOCK="$XDG_RUNTIME_DIR/claude-sessions-bar.sock"
for _ in $(seq 1 60); do [ -S "$SOCK" ] && break; sleep 0.5; done
if [ ! -S "$SOCK" ]; then echo "FALHOU socket não apareceu"; kill $SHELL_PID; exit 1; fi
echo "ok   extensão carregou e abriu o socket"

gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
  --method org.gnome.Shell.Extensions.GetExtensionInfo "$UUID" > "$OUT/info.txt"
grep -q "'state': <1.0>" "$OUT/info.txt" && echo "ok   estado da extensão: ligada" || echo "FALHOU estado: $(cat "$OUT/info.txt")"

hook() { python3 -I "$HOOK" <<< "$1"; }
hook '{"hook_event_name":"SessionStart","session_id":"s1","cwd":"/home/x/projeto-alfa","source":"startup"}'
hook '{"hook_event_name":"UserPromptSubmit","session_id":"s1","cwd":"/home/x/projeto-alfa","prompt":"rode os testes e corrija o que falhar"}'
hook '{"hook_event_name":"SessionStart","session_id":"s2","cwd":"/home/x/projeto-beta","source":"startup"}'
hook '{"hook_event_name":"UserPromptSubmit","session_id":"s2","cwd":"/home/x/projeto-beta","prompt":"resuma o README"}'
hook '{"hook_event_name":"Stop","session_id":"s2","cwd":"/home/x/projeto-beta"}'
ANSWER=$(CSB_PERMISSION_TIMEOUT=30 python3 -I "$HOOK" <<< '{"hook_event_name":"PermissionRequest","session_id":"s1","cwd":"/home/x/projeto-alfa","tool_name":"Bash","tool_input":{"command":"npm test -- --runInBand"},"permission_suggestions":[{"type":"addRules"}]}')
echo "$ANSWER" > "$OUT/answer.json"
case "$ANSWER" in
  *'"behavior": "allow"'*) echo "ok   clique em Permitir chegou ao hook" ;;
  *) echo "FALHOU resposta do hook: '$ANSWER'" ;;
esac
# O GNOME desliga as extensões ao bloquear a tela e as liga ao desbloquear.
gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
  --method org.gnome.Shell.Extensions.DisableExtension "$UUID" >/dev/null
sleep 1
gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
  --method org.gnome.Shell.Extensions.EnableExtension "$UUID" >/dev/null
for _ in $(seq 1 20); do [ -S "$SOCK" ] && break; sleep 0.5; done
hook '{"hook_event_name":"SessionEnd","session_id":"s1","cwd":"/home/x/projeto-alfa"}'
sleep 1
gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
  --method org.gnome.Shell.Extensions.DisableExtension "$UUID" >/dev/null
sleep 1
[ -S "$SOCK" ] && echo "FALHOU socket ficou depois de desligar" || echo "ok   desligar a extensão apaga o socket"
kill $SHELL_PID 2>/dev/null; wait $SHELL_PID 2>/dev/null
if grep -E "JS ERROR|JS WARNING|Claude Sessions Bar\]" "$OUT/shell.log" | grep -v csb-test; then
  echo "FALHOU erros da extensão no log"
else
  echo "ok   nenhum erro da extensão no log do shell"
fi
grep "csb-test" "$OUT/shell.log" | sed 's/^/     /'
# O clique no ícone chama menu.toggle(); o GNOME não abre menu vazio.
if grep -q "menu-abre-no-clique=sim" "$OUT/shell.log"; then
  echo "ok   o clique no ícone abre o menu"
else
  echo "FALHOU o clique no ícone não abre o menu"
fi
# Barra no pedido: projeto-alfa espera você e projeto-beta concluiu. Depois do
# clique, o menu fecha: alfa volta a trabalhar e beta, já vista, fica parada.
grep -q "barra-com-pedido=waiting:1,done:1$" "$OUT/shell.log" \
  && echo "ok   barra mostra 1 esperando e 1 concluída" \
  || echo "FALHOU barra no pedido: $(grep -o 'barra-com-pedido=.*' "$OUT/shell.log")"
grep -q "barra-depois-do-menu=working:1,idle:1$" "$OUT/shell.log" \
  && echo "ok   depois de ver o menu: 1 trabalhando e 1 parada" \
  || echo "FALHOU barra depois do menu: $(grep -o 'barra-depois-do-menu=.*' "$OUT/shell.log")"
# Bloquear e desbloquear a tela não apaga as sessões: projeto-alfa e projeto-beta continuam.
grep -q "sessoes-ao-ligar=2$" "$OUT/shell.log" \
  && echo "ok   desligar e ligar (bloqueio de tela) mantém as 2 sessões" \
  || echo "FALHOU sessões depois de religar: $(grep -o 'sessoes-ao-ligar=.*' "$OUT/shell.log" | tr '\n' ' ')"
# Urgência do MessageTray: 1 = normal, 3 = crítica (a crítica fura o "Não perturbe").
expected=3
[ "${CSB_TEST_DND:-0}" = 1 ] && expected=1
if grep -q "urgencia-do-pedido=$expected" "$OUT/shell.log"; then
  echo "ok   urgência do pedido = $expected com \"Não perturbe\" ${CSB_TEST_DND:-0}"
else
  echo "FALHOU urgência do pedido diferente de $expected com \"Não perturbe\" ${CSB_TEST_DND:-0}"
fi
EOF

env -i HOME="$HOME" PATH="$PATH" LANG="${LANG:-C.UTF-8}" \
  XDG_DATA_HOME="$WORK/data" XDG_CONFIG_HOME="$WORK/config" XDG_RUNTIME_DIR="$WORK/runtime" \
  UUID="$UUID" OUT="$OUT" HOOK="$ROOT/hook/csb-hook.py" CSB_TEST_DND="${CSB_TEST_DND:-0}" \
  dbus-run-session -- bash "$WORK/inside.sh"
echo "Saída em $OUT"
