#!/usr/bin/env python3
"""Visor en vivo de la fábrica: qué hacen Codex, Claude y DeepSeek/OpenCode.

Sigue (solo lectura):
- sesiones de Codex en ~/.codex/sessions (comandos y mensajes del agente);
- transcripciones de Claude Code de los worktrees de la fábrica;
- logs de los despachadores (~/.local/share/factory/runs/dispatch/*.log).

No muestra contenidos de archivos leídos por los agentes, solo comandos y mensajes.
Uso: scripts/factory-live.py   (Ctrl+C para salir)
"""

import glob
import json
import os
import time

HOME = os.path.expanduser("~")
DISPATCH = os.path.join(HOME, ".local/share/factory/runs/dispatch")
COLORS = {"codex": "\033[36m", "claude": "\033[35m", "opencode": "\033[33m", "fábrica": "\033[32m"}
RESET = "\033[0m"
offsets: dict[str, int] = {}


def say(who: str, text: str) -> None:
    text = " ".join(text.split())
    if not text:
        return
    stamp = time.strftime("%H:%M:%S")
    print(f"{COLORS.get(who, '')}{stamp} [{who:8}]{RESET} {text[:220]}", flush=True)


def new_lines(path: str) -> list[str]:
    try:
        size = os.path.getsize(path)
    except OSError:
        return []
    first_time = path not in offsets
    # Archivo nuevo: solo el final para dar contexto (la primera línea puede venir cortada).
    start = max(0, size - 4000) if first_time else offsets[path]
    if size < start:
        start = 0
    with open(path, encoding="utf-8", errors="replace") as handle:
        handle.seek(start)
        data = handle.read()
    offsets[path] = size
    lines = data.splitlines()
    return lines[1:] if first_time and start > 0 else lines


def codex_event(line: str) -> None:
    try:
        payload = json.loads(line).get("payload", {})
    except json.JSONDecodeError:
        return
    kind = payload.get("type")
    if kind == "function_call":
        try:
            args = json.loads(payload.get("arguments") or "{}")
        except json.JSONDecodeError:
            args = {}
        cmd = args.get("command") or args.get("cmd") or ""
        if isinstance(cmd, list):
            cmd = " ".join(cmd)
        say("codex", f"$ {cmd}")
    elif kind == "message" and payload.get("role") == "assistant":
        text = " ".join(c.get("text", "") for c in payload.get("content", []) if isinstance(c, dict))
        say("codex", f"» {text}")
    elif kind == "agent_message":
        say("codex", f"» {payload.get('message', '')}")


def claude_event(line: str) -> None:
    try:
        event = json.loads(line)
    except json.JSONDecodeError:
        return
    message = event.get("message") or {}
    if event.get("type") != "assistant":
        return
    for part in message.get("content") or []:
        if not isinstance(part, dict):
            continue
        if part.get("type") == "tool_use":
            data = part.get("input") or {}
            detail = data.get("command") or data.get("file_path") or data.get("pattern") or ""
            say("claude", f"{part.get('name')}: {detail}")
        elif part.get("type") == "text":
            say("claude", f"» {part.get('text', '')}")


def dispatch_event(path: str, line: str) -> None:
    who = os.path.basename(path).split("-")[0].split(".")[0]
    who = {"claude": "claude", "codex": "codex", "opencode": "opencode"}.get(who, "fábrica")
    stripped = line.strip()
    if not stripped.startswith("{"):
        if stripped.startswith("factory:"):
            say(who, stripped)
        return
    try:
        event = json.loads(stripped)
    except json.JSONDecodeError:
        return  # fragmento de un JSON multilínea
    if not isinstance(event, dict):
        return
    result = event.get("result") or {}
    say("fábrica", f"{event.get('runtime')} {event.get('status')} {result.get('status', '')} "
                   f"{(result.get('taskId') or '')[:8]} {result.get('verdict', '')} {event.get('reason', '')}")


def main() -> None:
    print("Visor de la fábrica · Codex (cian) · Claude (magenta) · OpenCode/DeepSeek (amarillo) · eventos (verde)\n", flush=True)
    while True:
        today = time.strftime("%Y/%m/%d")
        codex_files = sorted(glob.glob(os.path.join(HOME, ".codex/sessions", today, "*.jsonl")), key=os.path.getmtime)[-3:]
        claude_files = sorted(
            glob.glob(os.path.join(HOME, ".claude/projects/*factory-worktrees*/*.jsonl")), key=os.path.getmtime
        )[-3:]
        for path in codex_files:
            for line in new_lines(path):
                codex_event(line)
        for path in claude_files:
            for line in new_lines(path):
                claude_event(line)
        for path in glob.glob(os.path.join(DISPATCH, "*.log")):
            for line in new_lines(path):
                if line.strip():
                    dispatch_event(path, line)
        time.sleep(2)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
