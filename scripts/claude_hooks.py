#!/usr/bin/env python3
"""Registra ou tira os hooks da Claude Sessions Bar no settings.json do Claude Code.

Uso:
    claude_hooks.py install   <caminho-do-hook> <settings.json> [<settings.json> ...]
    claude_hooks.py uninstall <settings.json> [<settings.json> ...]

Antes de gravar, guarda uma cópia em `settings.json.csb-<data>.bak`. Só mexe
nas entradas cujo comando cita `csb-hook.py`; as outras ficam como estão. Rodar
de novo não duplica nada.
"""

import json
import os
import shlex
import shutil
import sys
import time

MARKER = "csb-hook.py"

EVENTS = {
    "SessionStart": 5,
    "UserPromptSubmit": 5,
    "PermissionRequest": 600,
    "PostToolUse": 5,
    "Notification": 5,
    "Stop": 5,
    "SessionEnd": 5,
}
"""Eventos registrados e o tempo máximo de cada hook, em segundos.

O pedido de permissão espera a pessoa no painel por até 300 s (padrão do
hook); o limite de 600 s fica acima disso para o Claude Code não matar o hook
antes de ele devolver a pergunta ao terminal.
"""


def without_marker(groups):
    """Tira das listas de um evento as entradas da Claude Sessions Bar e os grupos que ficarem vazios."""
    kept = []
    for group in groups:
        if isinstance(group, dict) and isinstance(group.get("hooks"), list):
            hooks = [h for h in group["hooks"] if not (isinstance(h, dict) and MARKER in str(h.get("command", "")))]
            if not hooks:
                continue
            group = {**group, "hooks": hooks}
        kept.append(group)
    return kept


def remove_hooks(settings):
    """Devolve as configurações sem nenhum hook da Claude Sessions Bar."""
    hooks = settings.get("hooks")
    if not isinstance(hooks, dict):
        return settings
    cleaned = {}
    for event, groups in hooks.items():
        if isinstance(groups, list):
            groups = without_marker(groups)
            if not groups:
                continue
        cleaned[event] = groups
    result = dict(settings)
    if cleaned:
        result["hooks"] = cleaned
    else:
        result.pop("hooks", None)
    return result


def add_hooks(settings, hook_path):
    """Devolve as configurações com um hook da Claude Sessions Bar em cada evento."""
    result = remove_hooks(settings)
    hooks = dict(result.get("hooks") or {})
    command = f"python3 -I {shlex.quote(hook_path)}"
    for event, timeout in EVENTS.items():
        groups = list(hooks.get(event) or [])
        groups.append({"hooks": [{"type": "command", "command": command, "timeout": timeout}]})
        hooks[event] = groups
    result["hooks"] = hooks
    return result


def rewrite(path, change):
    """Lê o settings.json, guarda uma cópia, aplica a mudança e grava no lugar."""
    if os.path.exists(path):
        with open(path, encoding="utf-8") as handle:
            settings = json.load(handle)
    else:
        settings = {}
    updated = change(settings)
    if updated == settings:
        print(f"  sem mudança: {path}")
        return
    if os.path.exists(path):
        stamp = time.strftime('%Y%m%d-%H%M%S')
        backup, n = f"{path}.csb-{stamp}.bak", 1
        while os.path.exists(backup):
            n += 1
            backup = f"{path}.csb-{stamp}-{n}.bak"
        shutil.copy2(path, backup)
        print(f"  cópia: {backup}")
    text = json.dumps(updated, indent=2, ensure_ascii=False) + "\n"
    with open(path, "r+" if os.path.exists(path) else "w", encoding="utf-8") as handle:
        handle.seek(0)
        handle.write(text)
        handle.truncate()
    print(f"  gravado: {path}")


def main(argv):
    """Interpreta a linha de comando; devolve o código de saída."""
    if len(argv) >= 3 and argv[0] == "install":
        hook_path, targets = argv[1], argv[2:]
        for target in targets:
            rewrite(target, lambda s: add_hooks(s, hook_path))
        return 0
    if len(argv) >= 2 and argv[0] == "uninstall":
        for target in argv[1:]:
            if os.path.exists(target):
                rewrite(target, remove_hooks)
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
