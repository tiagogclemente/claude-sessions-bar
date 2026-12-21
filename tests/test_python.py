"""Testes do hook e do registro no settings.json. Rodar: python3 -m unittest discover tests"""

import importlib.util
import io
import json
import os
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load(name, relative):
    """Carrega um script do projeto como módulo, sem depender de pacote."""
    spec = importlib.util.spec_from_file_location(name, os.path.join(ROOT, relative))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


hook = load("csb_hook", "hook/csb-hook.py")
claude_hooks = load("claude_hooks", "scripts/claude_hooks.py")


class FakeProc:
    """Monta um /proc de mentira com os processos dados: pid -> (nome, pid do pai)."""

    def __init__(self, processes):
        self.dir = tempfile.TemporaryDirectory()
        for pid, (name, parent) in processes.items():
            os.makedirs(os.path.join(self.dir.name, str(pid)))
            with open(os.path.join(self.dir.name, str(pid), "stat"), "w", encoding="utf-8") as handle:
                handle.write(f"{pid} ({name}) S {parent} 1 1 0 -1\n")


class HookTest(unittest.TestCase):
    """O hook acha o claude certo, resume a entrada e traduz a resposta do painel."""

    def test_finds_claude_above_the_shell(self):
        proc = FakeProc({300: ("sh", 200), 200: ("claude", 100), 100: ("bash", 1)})
        self.assertEqual(hook.find_claude_pid(300, proc.dir.name), 200)

    def test_name_with_spaces_and_parens(self):
        proc = FakeProc({300: ("my (odd) sh", 200), 200: ("claude", 1)})
        self.assertEqual(hook.find_claude_pid(300, proc.dir.name), 200)

    def test_no_claude_in_tree(self):
        proc = FakeProc({300: ("sh", 200), 200: ("bash", 1)})
        self.assertIsNone(hook.find_claude_pid(300, proc.dir.name))

    def test_summary_prefers_command(self):
        self.assertEqual(hook.summarize_tool_input("Bash", {"command": "ls -la", "description": "x"}), "ls -la")
        self.assertEqual(hook.summarize_tool_input("Edit", {"file_path": "/a/b.py", "old_string": "x"}), "/a/b.py")

    def test_long_text_is_cut(self):
        text = hook.truncate("a" * 1000)
        self.assertEqual(len(text), hook.MAX_TEXT)
        self.assertTrue(text.endswith("…"))

    def test_permission_message_flags(self):
        event = {"hook_event_name": "PermissionRequest", "session_id": "s", "cwd": "/p",
                 "tool_name": "Bash", "tool_input": {"command": "make"}, "permission_suggestions": [{}]}
        message = hook.build_message(event, 42)
        self.assertTrue(message["blocking"])
        self.assertTrue(message["can_always"])
        self.assertEqual(message["detail"], "make")
        self.assertEqual(message["pid"], 42)

    def test_orca_terminal_goes_with_the_message(self):
        event = {"hook_event_name": "Stop", "session_id": "s", "cwd": "/p"}
        message = hook.build_message(event, None, {"ORCA_TERMINAL_HANDLE": "term_1deb51a6-a8c0-4705-a331-b908f58c8fd5"})
        self.assertEqual(message["orca_terminal"], "term_1deb51a6-a8c0-4705-a331-b908f58c8fd5")

    def test_no_orca_terminal_outside_orca_or_with_odd_value(self):
        event = {"hook_event_name": "Stop", "session_id": "s", "cwd": "/p"}
        for env in ({}, {"ORCA_TERMINAL_HANDLE": "term_x; echo oi"}, {"ORCA_TERMINAL_HANDLE": "abc"}):
            self.assertNotIn("orca_terminal", hook.build_message(event, None, env), env)

    def test_question_tools_are_not_blocking(self):
        for tool in ("AskUserQuestion", "ExitPlanMode"):
            message = hook.build_message({"hook_event_name": "PermissionRequest", "tool_name": tool}, None)
            self.assertFalse(message["blocking"], tool)

    def test_decisions(self):
        suggestions = [{"type": "addRules"}]
        event = {"permission_suggestions": suggestions}
        allow = hook.decision_output({"decision": "allow"}, event)
        self.assertEqual(allow["hookSpecificOutput"]["decision"], {"behavior": "allow"})
        always = hook.decision_output({"decision": "always"}, event)
        self.assertEqual(always["hookSpecificOutput"]["decision"]["updatedPermissions"], suggestions)
        deny = hook.decision_output({"decision": "deny"}, event)
        self.assertEqual(deny["hookSpecificOutput"]["decision"]["behavior"], "deny")
        self.assertIsNone(hook.decision_output({"decision": "terminal"}, event))
        self.assertIsNone(hook.decision_output({}, event))
        self.assertIsNone(hook.decision_output(None, event))

    def test_timeout_bounds(self):
        self.assertEqual(hook.permission_timeout({}), hook.DEFAULT_PERMISSION_TIMEOUT)
        self.assertEqual(hook.permission_timeout({"CSB_PERMISSION_TIMEOUT": "1"}), 5)
        self.assertEqual(hook.permission_timeout({"CSB_PERMISSION_TIMEOUT": "99999"}), 3600)
        self.assertEqual(hook.permission_timeout({"CSB_PERMISSION_TIMEOUT": "abc"}), hook.DEFAULT_PERMISSION_TIMEOUT)

    def test_socket_path(self):
        self.assertEqual(hook.socket_path({"XDG_RUNTIME_DIR": "/run/user/7"}), "/run/user/7/claude-sessions-bar.sock")
        self.assertEqual(hook.socket_path({"CSB_SOCKET": "/tmp/x.sock"}), "/tmp/x.sock")

    def test_run_without_extension_prints_nothing(self):
        out = io.StringIO()
        event = json.dumps({"hook_event_name": "PermissionRequest", "tool_name": "Bash", "session_id": "s"})
        code = hook.run(io.StringIO(event), out, env={"CSB_SOCKET": "/nonexistent/x.sock"}, start_pid=1)
        self.assertEqual(code, 0)
        self.assertEqual(out.getvalue(), "")


class ClaudeHooksTest(unittest.TestCase):
    """O registro acrescenta um hook por evento, sem duplicar e sem tocar nos outros."""

    OTHER = {"type": "command", "command": "outro-hook", "timeout": 10}

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.dir.name, "settings.json")
        with open(self.path, "w", encoding="utf-8") as handle:
            json.dump({"model": "x", "hooks": {"Stop": [{"hooks": [self.OTHER]}], "Custom": "texto"}}, handle)

    def read(self):
        with open(self.path, encoding="utf-8") as handle:
            return json.load(handle)

    def test_install_twice_keeps_one_entry_per_event(self):
        claude_hooks.main(["install", "/h/csb-hook.py", self.path])
        claude_hooks.main(["install", "/h/csb-hook.py", self.path])
        settings = self.read()
        for event in claude_hooks.EVENTS:
            mine = [h for g in settings["hooks"][event] for h in g["hooks"] if "csb-hook.py" in h["command"]]
            self.assertEqual(len(mine), 1, event)
        self.assertEqual(settings["hooks"]["Stop"][0]["hooks"][0], self.OTHER)
        self.assertEqual(settings["hooks"]["Custom"], "texto")
        self.assertEqual(settings["model"], "x")
        backups = [f for f in os.listdir(self.dir.name) if f.endswith(".bak")]
        self.assertGreaterEqual(len(backups), 1)

    def test_uninstall_restores_original(self):
        original = self.read()
        claude_hooks.main(["install", "/h/csb-hook.py", self.path])
        claude_hooks.main(["uninstall", self.path])
        self.assertEqual(self.read(), original)
        backups = sorted(f for f in os.listdir(self.dir.name) if f.endswith(".bak"))
        self.assertEqual(len(backups), 2, "cada gravação guarda a sua cópia, mesmo no mesmo segundo")

    def test_permission_timeout_above_hook_wait(self):
        self.assertGreater(claude_hooks.EVENTS["PermissionRequest"], hook.DEFAULT_PERMISSION_TIMEOUT)


if __name__ == "__main__":
    unittest.main()
