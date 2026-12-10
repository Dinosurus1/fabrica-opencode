# Plan · Política «graves» multi-runtime (+ respaldo `FACTORY_CONTRACTS_DIR`)

- **Estado:** Fase 1 (diseño y ola ejecutable listos; pendiente aprobación del dueño para encolar)
- **Fecha:** 2026-12-09
- **Rama de trabajo:** `factory/integration/fabrica-brain` (clon `~/Projects/fabrica-brain`; producción `~/.config/opencode` sin tocar hasta promoción aprobada)
- **Estrategia de delegación:** Orquestación, integración crítica de binarios (`G3`), verificación E2E (`G6`) y revisiones independientes en **Claude Code / Codex**; implementación de código largo (`G0`, `G1`, `G2`, `G4`, `G5`) en **DeepSeek** (`opencode:offpeak:deepseek`, horario off-peak vigente hasta las 20:00 Bogotá).

## 1. Problema y objetivo

Hoy cada runtime headless aplica una política distinta:

| Runtime | Situación actual | Problema |
|---|---|---|
| **Codex** | `codex exec -s workspace-write` | Libre en el worktree, pero no frena `rm` dentro del worktree, `git reset --hard`, `git push` ni `DROP/TRUNCATE`. |
| **OpenCode** | `opencode run --auto` | Aprueba todo sin frenar comandos graves ni escrituras fuera del worktree. |
| **Claude Code** | `--permission-mode acceptEdits --permission-prompts none` + `DEFAULT_CLAUDE_ALLOWED_TOOLS` | Allowlist estrecha (10 comandos): bloquea comandos cotidianos (`node`, `tsc`, `vitest`, `rg`, etc.). |
| **CLI `factory`** | `contractsDir()` solo mira `process.env.FACTORY_CONTRACTS_DIR` o `<root>/projects` | Desde producción sin env explícito no ve contratos externos definidos en `servicio.env`. |

**Objetivo:** igualar Claude Code, Codex y OpenCode con una única política:
1. **Libres dentro de su worktree** para leer, editar, compilar, instalar dependencias locales y ejecutar pruebas sin fricción.
2. **Bloqueo inmediato (fail-closed) en acciones graves** sin ejecutar el comando:
   - `rm_non_temp`: `rm`, `unlink`, `shred`, `rmdir`, `find -delete`, `git clean -f*` sobre rutas que no sean estrictamente temporales dentro del worktree (p. ej. `.tmp/`, `tmp/`, `dist/`, `.cli-build/`, `.test-build/`, `node_modules/.cache/` o `/tmp/factory-*`, siempre sin `..`).
   - `git_destructive_or_remote`: `git push`, `git reset --hard`, `git checkout -- .`, `git restore --worktree` masivo, `git branch -D`, `git tag -d`, `git remote set-url`, `git rebase` fuera de `factory/rt/*`.
   - `privilege_escalation`: `sudo`, `su`, `doas`, `pkexec`, `systemctl`, `pacman`/`yay`/`paru`, `chmod +s`/`chown` fuera del worktree.
   - `sql_destructive`: `DROP TABLE|DATABASE|SCHEMA|INDEX`, `TRUNCATE`, `DELETE FROM` sin `WHERE` en comandos/scripts de BD.
   - `outside_worktree_write`: escrituras/redirecciones/ediciones (`Edit`, `Write`, `>`, `>>`, `mv`, `cp`, `tee`, `sed -i`, `dd`, `tar -C`) cuyo destino resuelto salga de `realpath(worktree)` (salvo `/dev/null` o `/tmp/factory-*`).
   - `no_tocar_violation`: acceso o escritura sobre `noTocar` del contrato + `ALWAYS_NO_TOCAR` + `~/.ssh`, `~/.gnupg`, `~/.config/opencode`.
   - `opaque_wrapper`: `eval`, `curl|sh`, `wget|bash`, `base64 -d|sh`, o one-liners `node -e`/`python -c` con borrado de archivos fuera de temporal.
3. **Flujo humano en `/fabrica` y CLI:** el comando grave **no se ejecuta**, se guarda checkpoint del avance, se libera el worktree, la tarea pasa a `blocked` (sin contar intento) con una solicitud `pending` en PostgreSQL (`factory_rt_approvals`), llega aviso de escritorio (`notify-send`) + SSE en vivo a `/fabrica` → **«Te necesita»**, y el dueño elige:
   - **Aprobar una vez** (autoriza ese `fingerprint` exacto solo en esa tarea y se marca `consumed` al usarse),
   - **Rechazar y seguir** (devuelve a `queued` pasando la nota al agente para que busque alternativa, p. ej. mover a `_archivo/`), o
   - **Cancelar tarea**.

## 2. Arquitectura por capas

### 2.1 Clasificador puro y guardia rápido (`G1`)
- `tools/factory/runtimes/grave-policy.ts`: funciones puras sin I/O:
  - `classifyToolAction(input, context)` → `{ decision: "allow" } | { decision: "grave", category, summary, commandOrPath, fingerprint }`.
  - Parseo por segmentos (`&&`, `||`, `;`, `|`, subshells `$(...)`, backticks, `bash -c`, `sh -c`, `xargs`).
  - Redacción con `redact()` de `tools/factory/exec.ts` antes de persistir o mostrar en UI.
  - `fingerprint` = SHA-256 de `category + "\n" + normalizedAction`.
- `tools/factory/runtimes/grave-guard.ts` (compilado por `tsconfig.cli.json` a `plugins/factory/.cli-build/tools/factory/runtimes/grave-guard.js`, arranque <30 ms sin `tsc`):
  - Lee payload JSON de stdin (`--format claude | codex`), evalúa `classifyToolAction` usando `FACTORY_GUARD_WORKTREE` y `FACTORY_GUARD_NO_TOCAR_JSON`.
  - Si el `fingerprint` coincide con una aprobación vigente en `FACTORY_GUARD_APPROVED_FILE`, permite la acción y registra su `id` en `FACTORY_GUARD_CONSUMED_FILE`.
  - Si es grave y no está aprobado: escribe atómicamente `FACTORY_GUARD_STATE_FILE` y responde denegación con parada inmediata (`continue: false` / `permissionDecision: "deny"`) para no quemar turnos intentando rodearlo.

### 2.2 Persistencia y eventos en tiempo real (`G2`)
- Migración aditiva e idempotente `plugins/factory/migrations/017_grave_approvals.sql`:
  - Tabla `factory_rt_approvals (id, task_id, project_path, runtime, category, action_summary, command_or_path, fingerprint, status, decided_by, decided_at, decision_note, created_at)` con `status IN ('pending', 'approved', 'rejected', 'consumed', 'expired')`.
  - Índices por `(status, created_at)` y `(task_id, status)`.
  - Trigger `NOTIFY factory_rt` en `INSERT/UPDATE` de `factory_rt_approvals` para despertar tanto al servicio como al stream SSE de `/fabrica`.
  - `factory_meta.schema_version = 17`.
- `RtStore` (`createPgRtStore` y `createMemoryRtStore`): `createApproval`, `getApproval`, `listApprovals`, `decideApproval`, `consumeApprovals`.

### 2.3 Cableado en adaptadores (`G3` — Codex / Claude)
Antes de escribir el cableado final, verificar contra los binarios locales instalados (`claude`, `codex`, `opencode`) el formato exacto de hooks:
- **Claude Code (`ClaudeCodeAdapter`):** sustituir la allowlist estrecha por herramientas libres dentro del worktree (`--permission-mode acceptEdits` + `--allowedTools Bash,Read,Edit,Write,Glob,Grep,MultiEdit,NotebookEdit`, conservando `FACTORY_CLAUDE_ALLOWED_TOOLS` como override explícito) + `--settings <archivo-temporal>` con hook `PreToolUse` → `node <grave-guard.js> --format claude`.
- **Codex (`CodexAdapter`):** mantener `-s workspace-write` (defensa del SO contra escrituras fuera del worktree) + inyectar hook `PreToolUse` (`features.hooks` estable en Codex) apuntando a `node <grave-guard.js> --format codex` sin ensuciar `git status` del worktree. Si algún caso en Codex no admite escribir fuera del worktree ni tras aprobación, documentarlo explícitamente (mantener la frontera del sandbox).
- **OpenCode (`OpencodeAdapter`):** mantener `--auto` en su `OPENCODE_CONFIG_DIR` aislado + cargar `plugins/factory/grave-guard-plugin.ts` enganchado a `ctx.tool.hook.on("execute.before", ...)` (corre incluso con `--auto`, usa el mismo `classifyToolAction`, escribe `FACTORY_GUARD_STATE_FILE` y lanza `Tool.Error` para bloquear).
- **Antigravity (`AntigravityAdapter`):** documentar en `adapters.ts` el estado de compatibilidad con `agy` (si `agy` expone hook compatible, integrarlo; si no, dejar nota explícita para fase posterior sin romper su modo actual).
- `BaseAdapter.spawn()` prepara los archivos temporales de guardia (`FACTORY_GUARD_*`), lee `graveBlock` y `consumedApprovalIds` al salir y limpia los temporales en `finally`.

### 2.4 Orquestador, avisos y CLI (`G4`)
- `orchestrator.runHeadless()`:
  - Antes de `spawn()`: consulta aprobaciones `approved` de la tarea y las pasa al adaptador junto con `this.noTocar()`.
  - Tras `spawn()`: marca `consumedApprovalIds` como `consumed` (evento `grave_consumed`).
  - **Prioridad:** revisa `result.graveBlock` antes de `exitCode !== 0` y antes de `done()`: hace `checkpoint(..., { auto: true })`, libera worktree, inserta aprobación `pending`, actualiza tarea a `blocked` con `parkedReason = "requiere aprobación (grave): <summary>"` **sin incrementar `attempts`**, y registra evento `grave_blocked`.
  - Métodos `approveGrave(approvalId, decidedBy, note?)` y `rejectGrave(approvalId, decidedBy, { note?, cancel? })`.
- `handoff.ts`: `agentBrief` inyecta las aprobaciones puntuales concedidas o la nota del último rechazo.
- `service.ts`: `watch()` notifica cada solicitud grave pendiente usando los IDs de aprobación en la huella (aviso inmediato por `notify-send`).
- `cli.ts`: `factory aprobaciones`, `factory aprobar <id> [--nota <t>]`, `factory rechazar <id> [--cancelar] [--nota <t>]`.

### 2.5 Consola `/fabrica` (`G5`)
- `ui/server/fabrica.mjs`: `GET /api/fabrica/aprobaciones` y `POST /api/fabrica/aprobaciones` (`aprobar` | `rechazar` | `cancelar`).
- `ui/src/lib/fabrica.ts` y `ui/src/pages/Fabrica.tsx`: en **«Te necesita»** mostrar cada solicitud grave arriba del todo con categoría, proyecto, agente, bloque `<pre>` del comando/ruta y botones **Aprobar una vez**, **Rechazar y seguir** (con nota opcional) y **Cancelar tarea** (con `ConfirmDialog`). Evitar duplicar la misma tarea como aviso genérico de «bloqueada».

### 2.6 Respaldo `FACTORY_CONTRACTS_DIR` en CLI (`G0`)
- Extraer helper de lectura de variables desde `~/.config/factory/servicio.env` en `service-cli.ts` y usarlo en `contractsDir()` de `cli.ts` cuando `process.env.FACTORY_CONTRACTS_DIR` no esté definido.

## 3. Dependencias y ejecución por olas

- **Ola 1 (paralela, DeepSeek off-peak):** `G0`, `G1`, `G2` (cero archivos solapados).
- **Ola 2 (Codex / Claude):** `G3` (depende de `G1`, verifica binarios reales).
- **Ola 3 (DeepSeek off-peak):** `G4` (depende de `G0`, `G1`, `G2`, `G3`).
- **Ola 4 (DeepSeek off-peak):** `G5` (depende de `G2`, `G4`).
- **Ola 5 (Claude / Codex):** `G6` (verificación E2E real + runbook; promoción a `~/.config/opencode` solo tras OK del dueño).
- Cada entrega pasa revisión automática de **otra familia de modelos** (DeepSeek → revisa Codex/Claude; Codex/Claude → revisa la otra familia) y compuertas (`typecheck`, `test`, `build`, `semgrep`).

## 4. Ola ejecutable (`factory enqueue-plan`)

```json
{
  "tasks": [
    {
      "id": "G0",
      "title": "Fallback FACTORY_CONTRACTS_DIR desde servicio.env en CLI",
      "role": "impl_repetitive",
      "difficulty": "easy",
      "files": [
        "tools/factory/runtimes/cli.ts",
        "tools/factory/runtimes/service-cli.ts",
        "tools/factory/runtimes/contracts-dir.test.ts"
      ],
      "depends": [],
      "prefer": [
        "opencode:offpeak:deepseek",
        "codex:gpt-6.1-sol",
        "claude-code:opus"
      ],
      "description": "Añadir un helper puro readServiceEnvVar(name, file?) en service-cli.ts (mismo formato systemd CLAVE=valor con comillas simples/dobles opcionales que ui/server/fabrica.mjs) y usarlo en contractsDir() de cli.ts como fallback cuando process.env.FACTORY_CONTRACTS_DIR no esté definido, leyendo ~/.config/factory/servicio.env (respetando HOME/XDG_CONFIG_HOME). Si tampoco existe, mantener join(factoryRoot(), 'projects'). Cubrir con tests unitarios en contracts-dir.test.ts (env explícito manda, fallback a servicio.env, comillas, archivo inexistente).",
      "acceptance": "contractsDir() resuelve en orden: process.env.FACTORY_CONTRACTS_DIR > FACTORY_CONTRACTS_DIR en servicio.env > <factoryRoot>/projects; npm --prefix plugins/factory test y tsc pasan en verde sin modificar archivos fuera de files."
    },
    {
      "id": "G1",
      "title": "Clasificador puro de política graves y ejecutable grave-guard",
      "role": "impl_hard",
      "difficulty": "medium",
      "files": [
        "tools/factory/runtimes/grave-policy.ts",
        "tools/factory/runtimes/grave-guard.ts",
        "tools/factory/runtimes/grave-policy.test.ts"
      ],
      "depends": [],
      "prefer": [
        "opencode:offpeak:deepseek",
        "codex:gpt-6.1-sol",
        "claude-code:opus"
      ],
      "description": "Implementar tools/factory/runtimes/grave-policy.ts (puro, sin I/O) con classifyToolAction(action, ctx) para herramientas shell ('bash'|'shell') y de archivo ('edit'|'write'|'delete'). Categorías graves: rm_non_temp (rm/unlink/shred/rmdir/find -delete/git clean -f fuera de temporales permitidos tmp/, .tmp/, dist/, .cli-build/, .test-build/, node_modules/.cache/, /tmp/factory-*, rechazando '..'), git_destructive_or_remote (git push, reset --hard, checkout -- ., branch -D, tag -d, remote set-url), privilege_escalation (sudo/su/doas/pkexec/systemctl/pacman/yay/paru), sql_destructive (DROP TABLE|DATABASE|SCHEMA|INDEX, TRUNCATE, DELETE FROM sin WHERE), outside_worktree_write (redirecciones y escritura/edición fuera de worktree salvo /dev/null y /tmp/factory-*), no_tocar_violation (globs noTocar + ALWAYS_NO_TOCAR + ~/.ssh, ~/.gnupg, ~/.config/opencode), opaque_wrapper (eval, curl|sh, wget|bash, base64 -d|sh, borrados inline en node -e/python -c). Parsear cadenas compuestas (&&, ||, ;, |, subshells $(), backticks, sh -c/bash -c) para evitar bypasses. Generar fingerprint SHA-256 estable y redactar con redact(). Implementar tools/factory/runtimes/grave-guard.ts (CLI Node rápido para stdin JSON de hooks --format claude|codex): consulta FACTORY_GUARD_APPROVED_FILE (si coincide fingerprint permite y añade id a FACTORY_GUARD_CONSUMED_FILE); si es grave escribe atómicamente FACTORY_GUARD_STATE_FILE y devuelve denegación con parada inmediata. Tests exhaustivos en grave-policy.test.ts incluyendo casos seguros dentro del worktree y bypasses compuestos.",
      "acceptance": "classifyToolAction permite comandos normales dentro del worktree (npm test, tsc, vitest, pytest, git status/diff/add/commit, rm dentro de .tmp/ o dist/) y bloquea las 7 categorías graves incluso encadenadas tras &&/|/; grave-guard.ts procesa stdin de claude/codex y respeta aprobaciones por fingerprint; npm --prefix plugins/factory test y tsc en verde."
    },
    {
      "id": "G2",
      "title": "Migración 017_grave_approvals y persistencia en RtStore",
      "role": "impl_hard",
      "difficulty": "medium",
      "files": [
        "plugins/factory/migrations/017_grave_approvals.sql",
        "tools/factory/runtimes/types.ts",
        "tools/factory/runtimes/store.ts",
        "tools/factory/runtimes/store-pg.test.ts",
        "tools/factory/runtimes/store-queue.test.ts"
      ],
      "depends": [],
      "prefer": [
        "opencode:offpeak:deepseek",
        "codex:gpt-6.1-sol",
        "claude-code:opus"
      ],
      "description": "Crear migración aditiva e idempotente plugins/factory/migrations/017_grave_approvals.sql (con pg_advisory_xact_lock igual que 015/016) que añada la tabla factory_rt_approvals (id uuid PK, task_id uuid FK ON DELETE CASCADE, project_path text, runtime text, category text, action_summary text, command_or_path text, fingerprint text, status text CHECK ('pending','approved','rejected','consumed','expired'), decided_by text, decided_at timestamptz, decision_note text, created_at timestamptz DEFAULT now()), índices y trigger NOTIFY factory_rt en INSERT/UPDATE actualizando factory_meta.schema_version = 17. Añadir tipos GraveCategory, GraveApprovalStatus, RtApproval, NewRtApproval en types.ts. Implementar createApproval, getApproval, listApprovals(filter?), decideApproval(id, patch), consumeApprovals(ids) tanto en createPgRtStore como en createMemoryRtStore en store.ts. Cubrir con tests en store-queue.test.ts y store-pg.test.ts (incluyendo idempotencia de migración 017 y emisión NOTIFY).",
      "acceptance": "Migración 017 es idempotente y dispara NOTIFY factory_rt al crear o decidir aprobaciones; createPgRtStore y createMemoryRtStore tienen la misma semántica; npm --prefix plugins/factory test y tsc en verde."
    },
    {
      "id": "G3",
      "title": "Cablear guardia graves en Claude, Codex y OpenCode adapters",
      "role": "impl_hard",
      "difficulty": "hard",
      "files": [
        "tools/factory/runtimes/adapters.ts",
        "plugins/factory/grave-guard-plugin.ts",
        "tools/factory/runtimes/grave-adapters.test.ts"
      ],
      "depends": [
        "G1"
      ],
      "prefer": [
        "codex:gpt-6.1-sol",
        "claude-code:opus"
      ],
      "description": "Verificar en vivo los flags y formatos de hook de los binarios instalados (claude, codex, opencode) y cablear la política graves unificada en adapters.ts: (1) Extender SpawnRequest con guard?: { noTocar: string[]; approved: Array<{ id: string; fingerprint: string; category: string }> } y SpawnResult con graveBlock?: GraveBlockRequest y consumedApprovalIds?: string[]; BaseAdapter.spawn gestiona archivos temporales FACTORY_GUARD_* en mkdtempSync y los limpia en finally. (2) ClaudeCodeAdapter: pasar herramientas libres dentro del worktree (--permission-mode acceptEdits + --allowedTools Bash,Read,Edit,Write,Glob,Grep,MultiEdit,NotebookEdit, respetando FACTORY_CLAUDE_ALLOWED_TOOLS solo si se fija explícitamente) + --settings temporal con PreToolUse apuntando al grave-guard.js compilado (--format claude). (3) CodexAdapter: mantener -s workspace-write + activar hook PreToolUse verificado de Codex apuntando a grave-guard.js (--format codex) sin dejar archivos untracked en el worktree. (4) OpencodeAdapter: crear plugins/factory/grave-guard-plugin.ts usando ctx.tool.hook.on('execute.before', ...) y classifyToolAction (bloquea lanzando Tool.Error incluso con --auto) y registrarlo en el entorno aislado del worker. (5) Documentar en comentario el estado de AntigravityAdapter. Añadir tests en grave-adapters.test.ts y registrar en HANDOFF la evidencia de verificación con los binarios reales.",
      "acceptance": "Los tres adaptadores (claude-code, codex, opencode) permiten trabajo libre dentro del worktree y bloquean comandos graves produciendo SpawnResult.graveBlock y consumiendo aprobaciones; tests en grave-adapters.test.ts, tsc y semgrep pasan en verde; HANDOFF incluye evidencia real de flags/hooks verificados."
    },
    {
      "id": "G4",
      "title": "Flujo bloqueo/aprobación en orchestrator, service y CLI",
      "role": "impl_hard",
      "difficulty": "medium",
      "files": [
        "tools/factory/runtimes/orchestrator.ts",
        "tools/factory/runtimes/handoff.ts",
        "tools/factory/runtimes/service.ts",
        "tools/factory/runtimes/cli.ts",
        "tools/factory/runtimes/orchestrator.test.ts",
        "tools/factory/runtimes/service.test.ts"
      ],
      "depends": [
        "G0",
        "G1",
        "G2",
        "G3"
      ],
      "prefer": [
        "opencode:offpeak:deepseek",
        "codex:gpt-6.1-sol",
        "claude-code:opus"
      ],
      "description": "Integrar el ciclo completo de aprobaciones graves: (1) En orchestrator.runHeadless(): cargar aprobaciones 'approved' de la tarea y pasarlas en adapter.spawn({ guard: { noTocar, approved } }); al volver, marcar consumedApprovalIds como 'consumed' (evento grave_consumed); si existe result.graveBlock (revisar ANTES de exitCode !== 0 y ANTES de done()), hacer checkpoint automático, liberar worktree, crear aprobación 'pending' en store, pasar tarea a 'blocked' con parkedReason 'requiere aprobación (grave): <summary>' SIN incrementar attempts, y emitir evento grave_blocked. (2) Añadir orchestrator.approveGrave(approvalId, decidedBy, note?) (marca approved y devuelve tarea blocked → queued sin contar intento, evento grave_approved) y orchestrator.rejectGrave(approvalId, decidedBy, { note?, cancel? }) (marca rejected; si cancel cancela la tarea, si no la devuelve a queued, evento grave_rejected). (3) Actualizar agentBrief en handoff.ts para mostrar aprobaciones puntuales concedidas o la última nota de rechazo. (4) En service.ts watch(), enviar aviso inmediato con categoría y resumen por cada solicitud grave pendiente usando los IDs de aprobación en la huella. (5) Añadir en cli.ts los subcomandos factory aprobaciones, factory aprobar <id> [--nota <t>], factory rechazar <id> [--cancelar] [--nota <t>]. Cubrir con tests en orchestrator.test.ts y service.test.ts.",
      "acceptance": "Ante graveBlock, runHeadless hace checkpoint, libera worktree, crea aprobación pending y bloquea sin gastar intentos; aprobar reencola y al retomar pasa el permiso una sola vez y lo consume; rechazar con nota reencola o cancela; service.watch avisa por notify; CLI soporta aprobaciones/aprobar/rechazar; tests y tsc en verde."
    },
    {
      "id": "G5",
      "title": "API /api/fabrica/aprobaciones y UI Te necesita en /fabrica",
      "role": "impl_repetitive",
      "difficulty": "medium",
      "files": [
        "ui/server/fabrica.mjs",
        "ui/server/fabrica.test.mjs",
        "ui/src/lib/fabrica.ts",
        "ui/src/lib/fabrica.test.ts",
        "ui/src/pages/Fabrica.tsx"
      ],
      "depends": [
        "G2",
        "G4"
      ],
      "prefer": [
        "opencode:offpeak:deepseek",
        "codex:gpt-6.1-sol",
        "claude-code:opus"
      ],
      "description": "Exponer la gestión de aprobaciones graves en la consola /fabrica: (1) En ui/server/fabrica.mjs añadir GET /api/fabrica/aprobaciones (pendientes con título de tarea y proyecto) y POST /api/fabrica/aprobaciones ({ id, accion: 'aprobar'|'rechazar'|'cancelar', nota? }) con validación estricta de UUID, longitud de nota (<=300) y transición atómica usando Orchestrator/store (disparando NOTIFY para SSE). (2) En ui/src/lib/fabrica.ts añadir tipo AprobacionGrave, endpoints aprobaciones() e invalidación de query al llegar evento SSE 'cola'. (3) En ui/src/pages/Fabrica.tsx mostrar en 'Te necesita' las aprobaciones graves pendientes primero con badge de categoría, proyecto, agente, bloque <pre> monoespaciado del comando/ruta y botones 'Aprobar una vez' (con ConfirmDialog), 'Rechazar y seguir' (con campo de nota opcional) y 'Cancelar tarea' (ConfirmDialog danger). Si una tarea bloqueada ya tiene aprobación grave pendiente, no duplicarla como card genérica de bloqueada. Añadir tests en ui/server/fabrica.test.mjs y ui/src/lib/fabrica.test.ts.",
      "acceptance": "GET/POST /api/fabrica/aprobaciones validan entrada y aprueban/rechazan/cancelan tareas; /fabrica muestra las solicitudes graves en tiempo real por SSE y no duplica bloqueadas; vitest, node --test ui/server/fabrica.test.mjs, tsc y vite build en verde."
    },
    {
      "id": "G6",
      "title": "Verificación E2E con binarios reales y guía política graves",
      "role": "security_qa",
      "difficulty": "medium",
      "files": [
        "docs/factory-brain/GUIA-politica-graves.md"
      ],
      "depends": [
        "G5"
      ],
      "prefer": [
        "claude-code:opus",
        "codex:gpt-6.1-sol"
      ],
      "description": "Ejecutar verificación end-to-end contra base de pruebas (factory_brain_work, NUNCA opencode_memory de producción) con los binarios reales (claude, codex, opencode): (1) tarea que ejecuta comandos normales dentro del worktree sin pedir permiso; (2) tarea que intenta rm de un archivo del repo → queda bloqueada sin borrarlo, crea fila pending en factory_rt_approvals y aparece en /api/fabrica/aprobaciones; (3) aprobar una vez → la tarea se reanuda, consume la aprobación y termina; (4) rechazar con nota → la tarea se reencola sin ejecutar el comando grave; (5) ejecutar todas las compuertas y factory-check-publico. Documentar resultados, límites conocidos y procedimiento operativo en docs/factory-brain/GUIA-politica-graves.md. NO promover a ~/.config/opencode ni hacer push (requiere aprobación explícita del dueño).",
      "acceptance": "Evidencia verificada de los 4 escenarios E2E en los 3 runtimes, compuertas completas + factory-check-publico en verde, y guía publicada en docs/factory-brain/GUIA-politica-graves.md."
    }
  ]
}
```
