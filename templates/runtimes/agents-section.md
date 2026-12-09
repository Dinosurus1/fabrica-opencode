<!-- factory:multi-runtime:start -->
## Fábrica multi-runtime

Este repositorio lo trabajan OpenCode, Claude Code y Codex a la vez. La fuente de verdad es git (ramas `factory/rt/<id>`), PostgreSQL (cola, claims, estado de runtimes) y `.factory/` (bandeja e HANDOFF). Ninguna sesión depende de la memoria de otra.

- Toma trabajo con `factory next --runtime <opencode|claude-code|codex>`; trabaja solo en el worktree y los archivos que indica el brief.
- Checkpoint frecuente: `factory checkpoint <id> -m "<mensaje>"`. Cierre: `factory done <id>` (exige `.factory/tasks/<id>/HANDOFF.md` con Objetivo, Estado, Decisiones, Archivos tocados, Qué falta, Cómo probar, Bloqueos).
- Revisiones: sin editar; `factory review <id> --verdict approved|changes_requested --notes "…"`. El revisor es de otra familia de modelo.
- Límite de uso: `factory limit <runtime> --message "<texto del aviso>"` y detente. No intentes saltarte ventanas ni usar otras cuentas.
- No hagas push ni merge: integra el orquestador con aprobación humana (`factory integrate <id> --approve`).
<!-- factory:multi-runtime:end -->
