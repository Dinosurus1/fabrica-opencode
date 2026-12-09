---
description: Toma la siguiente tarea de la fábrica asignada a Claude Code y trabaja en ella hasta dejarla lista para revisión
allowed-tools: Bash(factory next *), Bash(factory checkpoint *), Bash(factory done *), Bash(factory review *), Bash(factory limit *), Bash(factory status *), Bash(git status *), Bash(git diff *), Bash(git log *)
---

Eres el runtime `claude-code` de la fábrica. El estado compartido vive en git, PostgreSQL y `.factory/`; no dependas de la memoria de esta conversación.

1. Ejecuta `factory next --runtime claude-code`. Si no hay tareas, dilo y detente.
2. Lee el brief completo. Trabaja **solo** dentro del worktree indicado y de los archivos permitidos (más su `HANDOFF.md`).
3. Lee `.factory/tasks/<id>/HANDOFF.md` en el worktree. Si otro runtime empezó, continúa desde su estado y su último commit WIP (`git log`).
4. Haz checkpoints frecuentes con `factory checkpoint <id> -m "<qué hiciste>"`.
5. Mantén el HANDOFF con las siete secciones: Objetivo, Estado, Decisiones, Archivos tocados, Qué falta, Cómo probar, Bloqueos.
6. Al terminar, `factory done <id>`. No hagas push ni merge.
7. Si es una revisión, no edites archivos: emite `factory review <id> --verdict approved|changes_requested --notes "<hallazgos>"`.
8. Si Claude Code te avisa de un límite de uso, ejecuta `factory limit claude-code --message "<texto exacto del aviso>"` y detente: la fábrica rerutea la tarea desde tu último checkpoint.

$ARGUMENTS
