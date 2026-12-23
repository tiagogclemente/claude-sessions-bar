#!/usr/bin/env python3
"""Hook do Claude Code para a extensão Claude Sessions Bar.

O Claude Code chama este script em cada evento registrado e entrega o evento
em JSON na entrada padrão. O script repassa um resumo do evento à extensão do
GNOME Shell por um socket Unix e, no pedido de permissão, espera a resposta
que a pessoa der no painel.

Regra que vale para tudo aqui: o hook nunca atrapalha o Claude Code. Se a
extensão não estiver rodando, se algo falhar ou se o tempo acabar, o script
sai com código 0 e não imprime nada; o Claude Code segue como se o hook não
existisse e pergunta no terminal.
"""

import json
import os
import re
import socket
import sys

SOCKET_NAME = "claude-sessions-bar.sock"

PROTOCOL_VERSION = 1

CONNECT_TIMEOUT = 0.5
"""Segundos para conectar e para a extensão confirmar um evento comum."""

DEFAULT_PERMISSION_TIMEOUT = 300
"""Segundos que um pedido de permissão espera no painel antes de voltar ao terminal."""

MAX_TEXT = 400
"""Tamanho máximo de cada texto mandado à extensão."""

NOT_INTERCEPTED_TOOLS = {"AskUserQuestion", "ExitPlanMode"}
"""Ferramentas cuja permissão tem resposta própria; o painel só avisa e o terminal responde."""

# O handle que o Orca dá a cada terminal: "term_" e um id. Outro formato não sai do hook.
ORCA_HANDLE = re.compile(r"term_[A-Za-z0-9-]{1,80}")
DENY_MESSAGE = "A pessoa negou esta ação pelo painel do GNOME (Claude Sessions Bar)."


def socket_path(env=None):
    """Caminho do socket da extensão, na pasta de runtime da pessoa (0700)."""
    env = os.environ if env is None else env
    override = env.get("CSB_SOCKET")
    if override:
        return override
    runtime = env.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
    return os.path.join(runtime, SOCKET_NAME)


def truncate(value, limit=MAX_TEXT):
    """Corta textos longos e troca o que não é texto por JSON compacto."""
    if value is None:
        return ""
    if not isinstance(value, str):
        value = json.dumps(value, ensure_ascii=False)
    return value if len(value) <= limit else value[: limit - 1] + "…"


def summarize_tool_input(tool_name, tool_input):
    """Resume a entrada da ferramenta no texto que a pessoa precisa ver para decidir."""
    if not isinstance(tool_input, dict):
        return truncate(tool_input)
    for key in ("command", "file_path", "notebook_path", "url", "pattern", "path", "query", "prompt"):
        if isinstance(tool_input.get(key), str) and tool_input[key]:
            return truncate(tool_input[key])
    return truncate(tool_input)


def read_proc_stat(pid, proc_root="/proc"):
    """Devolve (nome, pid do pai) de um processo, ou None se ele não existir."""
    try:
        with open(os.path.join(proc_root, str(pid), "stat"), encoding="utf-8", errors="replace") as handle:
            data = handle.read()
    except OSError:
        return None
    open_paren, close_paren = data.find("("), data.rfind(")")
    if open_paren < 0 or close_paren < 0:
        return None
    name = data[open_paren + 1 : close_paren]
    fields = data[close_paren + 2 :].split()
    try:
        return name, int(fields[1])
    except (IndexError, ValueError):
        return None


def find_claude_pid(start_pid, proc_root="/proc", max_depth=6):
    """Sobe a árvore de processos até achar o `claude` que chamou o hook.

    O Claude Code roda o hook por um shell, então o pai direto costuma ser
    `sh`. A extensão usa esse pid para tirar do painel a sessão cujo processo
    morreu sem mandar o fim da sessão.
    """
    pid = start_pid
    for _ in range(max_depth):
        info = read_proc_stat(pid, proc_root)
        if info is None:
            return None
        name, parent = info
        if name == "claude" or name.startswith("claude"):
            return pid
        if parent <= 1:
            return None
        pid = parent
    return None


def orca_terminal(env=None):
    """Terminal do Orca onde a sessão roda, pelo ORCA_TERMINAL_HANDLE que o Orca põe na aba; "" fora do Orca."""
    env = os.environ if env is None else env
    handle = env.get("ORCA_TERMINAL_HANDLE", "")
    return handle if ORCA_HANDLE.fullmatch(handle) else ""


def build_message(event, claude_pid, env=None):
    """Monta a mensagem do protocolo a partir do evento que o Claude Code entregou."""
    name = event.get("hook_event_name", "")
    message = {
        "v": PROTOCOL_VERSION,
        "event": name,
        "session_id": event.get("session_id", ""),
        "cwd": event.get("cwd", ""),
        "pid": claude_pid,
    }
    terminal = orca_terminal(env)
    if terminal:
        message["orca_terminal"] = terminal
    if name == "UserPromptSubmit":
        message["prompt"] = truncate(event.get("prompt", ""), 200)
    elif name == "Notification":
        message["text"] = truncate(event.get("message", ""), 200)
        message["kind"] = event.get("notification_type", "")
    elif name in ("PermissionRequest", "PostToolUse"):
        tool_name = event.get("tool_name", "")
        message["tool"] = tool_name
        message["detail"] = summarize_tool_input(tool_name, event.get("tool_input"))
        if name == "PermissionRequest":
            message["blocking"] = tool_name not in NOT_INTERCEPTED_TOOLS
            message["can_always"] = bool(event.get("permission_suggestions"))
    elif name == "SessionStart":
        message["source"] = event.get("source", "")
    return message


def decision_output(answer, event):
    """Traduz a resposta do painel na saída que o Claude Code espera, ou None."""
    choice = answer.get("decision") if isinstance(answer, dict) else None
    if choice == "allow":
        body = {"behavior": "allow"}
    elif choice == "always":
        body = {"behavior": "allow"}
        suggestions = event.get("permission_suggestions")
        if suggestions:
            body["updatedPermissions"] = suggestions
    elif choice == "deny":
        body = {"behavior": "deny", "message": DENY_MESSAGE}
    else:
        return None
    return {"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": body}}


def exchange(path, message, wait_seconds):
    """Manda uma linha JSON e lê uma linha de resposta; None se a extensão não responder."""
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        client.settimeout(CONNECT_TIMEOUT)
        client.connect(path)
        client.sendall((json.dumps(message, ensure_ascii=False) + "\n").encode("utf-8"))
        client.settimeout(wait_seconds)
        chunks = []
        while True:
            chunk = client.recv(65536)
            if not chunk:
                break
            chunks.append(chunk)
            if b"\n" in chunk:
                break
        line = b"".join(chunks).split(b"\n", 1)[0]
        return json.loads(line.decode("utf-8")) if line.strip() else None
    except (OSError, ValueError):
        return None
    finally:
        client.close()


def permission_timeout(env=None):
    """Tempo de espera do pedido de permissão, ajustável por CSB_PERMISSION_TIMEOUT."""
    env = os.environ if env is None else env
    try:
        value = int(env.get("CSB_PERMISSION_TIMEOUT", DEFAULT_PERMISSION_TIMEOUT))
    except ValueError:
        return DEFAULT_PERMISSION_TIMEOUT
    return max(5, min(value, 3600))


def run(stdin, stdout, env=None, start_pid=None):
    """Processa um evento. Devolve sempre 0, para nunca bloquear o Claude Code."""
    try:
        event = json.loads(stdin.read() or "{}")
    except ValueError:
        return 0
    if not isinstance(event, dict) or not event.get("hook_event_name"):
        return 0
    claude_pid = find_claude_pid(os.getppid() if start_pid is None else start_pid)
    message = build_message(event, claude_pid, env)
    blocking = message.get("blocking", False)
    answer = exchange(
        socket_path(env),
        message,
        permission_timeout(env) if blocking else CONNECT_TIMEOUT,
    )
    if blocking and answer is not None:
        output = decision_output(answer, event)
        if output is not None:
            stdout.write(json.dumps(output))
            stdout.flush()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(run(sys.stdin, sys.stdout))
    except Exception:  # noqa: BLE001 — o hook nunca pode derrubar a sessão
        sys.exit(0)
