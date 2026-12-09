# ADR-002 — Tres runtimes (OpenCode, Claude Code, Codex) sobre un cerebro compartido

- **Estado:** implementado, verificado (con los límites de §5) y en `main` desde el 2026-11-19. Guía: [uso diario](../GUIA-uso-diario-tres-runtimes.md).
- **Fecha:** 2026-11-17.
- **Decisor:** el dueño del proyecto. La matriz de roles se fijó sin esperar aprobación, por instrucción expresa; es ajustable.
- **Base:** rama `factory/chatgpt-go-routing` (`36a8b11`), ver [ADR-001](./ADR-001-ruteo-hibrido-chatgpt-go.md).
- **Implementación y activación:** [`../IMPLEMENTACION-tres-runtimes.md`](../IMPLEMENTACION-tres-runtimes.md).

## 1. Contexto

La fábrica corre en OpenCode (Go + modelos gratuitos + `openai/*` vía ChatGPT Plus). El dueño tiene además **Claude Code (plan Pro)** y **Codex CLI (ChatGPT Plus)**. Cada uno tiene ventanas de uso propias. Se quiere que los tres trabajen en un mismo proyecto, con un estado compartido, y que agotar el cupo de uno no pierda trabajo.

### 1.1 CLIs verificados (2026-11-17)

| CLI | Versión | Auth observada | Flags verificados con `--help` |
|---|---|---|---|
| `claude` | 2.1.326 | `claude auth status`: `authMethod=claude.ai`, `subscriptionType=pro` | `-p/--print`, `--model` (alias `opus`/`sonnet`/`haiku`/`fable` o nombre completo), `--effort low…max`, `--output-format text/json/stream-json`, `--permission-mode`, `--allowedTools`, `--fallback-model`, `--max-budget-usd` (solo `--print`), `--bare` (**no usa la suscripción**: solo `ANTHROPIC_API_KEY`) |
| `codex` | codex-cli 0.169.0 | `codex login status`: `Logged in using ChatGPT` | `exec`, `-m/--model`, `-s/--sandbox read-only/workspace-write/danger-full-access`, `-C/--cd`, `--json`, `-o/--output-last-message`, `--ephemeral`, `--skip-git-repo-check`; `codex debug models` lista `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-luna`, `gpt-6-sol`, … con niveles `low…ultra` |
| `opencode` | v2.2.5 | — | ya usado por la fábrica |

### 1.2 Facturación y límites (fuentes oficiales, verificado 2026-11-17)

- **`claude -p` con sesión de plan consume los límites de la suscripción.** Soporte de Anthropic, *Use the Claude Agent SDK with your Claude plan* (support.claude.com/en/articles/15036540): «when you're signed in with your Claude plan, the Claude Agent SDK and `claude -p` still draw from your subscription limits». Aviso del 15-06-2026: «We've paused the previously-announced changes to Claude Agent SDK usage». Actualización del 07-10-2026: los créditos API mensuales (solo Max/Ultra/Team) aplican a `claude -p` **solo** con API key de una organización Console vinculada. El dueño tiene **Pro**: no hay crédito programático aparte.
- Plan Pro: «Pro and Max plans have a five-hour session limit and a weekly limit» (support.claude.com/en/articles/11145838). Al llegar al límite: esperar, créditos de uso o API Console. **La fábrica solo espera o rerutea.**
- `claude --bare` **no** lee OAuth (docs `code.claude.com/docs/en/headless`): no sirve para usar la suscripción y no se usa.
- **Codex / ChatGPT Plus** (learn.chatgpt.com/docs/pricing): ventana de 5 h + «Weekly limits may also apply»; «Local messages and cloud chats share your plan's usage allowance». Estimaciones Plus por 5 h: GPT-6.1 Sol 15-160, GPT-6.1 Terra 35-285, GPT-6 Luna 350-3.000. La página lista `codex exec` como superficie pero **no** dice que tenga un cupo aparte → se asume el mismo cupo.
- **Conclusión:** ambos modos headless son técnicamente posibles con la suscripción oficial y gastan la misma ventana que el uso interactivo. Se implementan **apagados por defecto** (opt-in por `FACTORY_HEADLESS_CLAUDE=1` / `FACTORY_HEADLESS_CODEX=1`).

### 1.3 Prohibiciones (reglas duras)

Solo binarios oficiales `claude` y `codex`. La fábrica **no** lee `~/.claude`, `~/.codex/auth.json` ni tokens OAuth; no autentica OpenCode con la suscripción de Claude; no rota cuentas ni intenta saltarse ventanas. El adaptador limpia `ANTHROPIC_API_KEY` del entorno del hijo para que `claude -p` no factura a una API key por accidente, y nunca usa `--bare`.

## 2. Decisión

### 2.1 Cerebro compartido

Fuente de verdad, en orden: **(a) git** del proyecto (rama por tarea `factory/rt/<id>`, commits WIP), **(b) PostgreSQL** (cola, claims, estado de runtimes, eventos), **(c) `.factory/`** del repo (espejo legible: `inbox/<runtime>/<id>.md`, `HANDOFF.md` en la rama de la tarea). Ningún agente depende de memoria de conversación: retomar = `git checkout factory/rt/<id>` + `HANDOFF.md` + diff.

### 2.2 Adaptadores

Interfaz común `RuntimeAdapter` (`tools/factory/runtimes/adapter.ts`): `capabilities()`, `health()`, `spawn(task, worktree, role)`, `parseLimitSignal(output, exitCode)`, `quotaState()`.

| Adaptador | Pull (defecto) | Headless (opt-in) |
|---|---|---|
| `opencode` | El agente `factory` usa la CLI `factory next/claim` o la cola desde tools | `opencode run` con `OPENCODE_CONFIG_DIR` explícito (nunca el de producción) |
| `claude-code` | Comando `/factory-next` (`.claude/commands/factory-next.md`) en la terminal interactiva | `claude -p --output-format json --permission-mode acceptEdits` en el worktree; `--model` para degradar |
| `codex` | `AGENTS.md` + prompt guardado `.factory/prompts/codex-next.md` (`factory next --runtime codex`) | `codex exec -C <worktree> -s workspace-write --json -m <modelo>` |
| `fake` | — | Emite señales configurables (429, ventana agotada, exit≠0) para tests |

### 2.3 Estado de cuota por runtime (migración 013)

`factory_runtime_state(runtime, model)` con `status ∈ {available, near_limit, cooling_down, disabled}`, `window_started_at`, `last_limit_hit_at`, `resume_at`, `source ∈ {observed, estimated, manual}`, contadores. Reglas:

1. Señal de límite (429, «usage limit», «rate limit», salida ≠0 con texto de límite) → `cooling_down`.
2. Si el mensaje trae hora de reinicio («resets at 3:15 PM», «try again in 2h 5m», ISO, epoch) → `resume_at` con `source=observed`; si no, `window_started_at + 5 h` (o `now + 5 h` si no hay ventana) con `source=estimated`.
3. `factory runtime set-resume <runtime> <ISO|+2h>` → `source=manual`.
4. `near_limit` = uso local estimado de la ventana ≥ 80 % de un umbral configurable. **Solo pista**: evita empezar tareas largas, nunca bloquea.
5. Al pasar `resume_at`, el estado vuelve a `available` de forma perezosa (en cada lectura) y la ventana se reinicia.
6. **Nada de esto es saldo oficial.** Toda salida lleva `estimate: true` y el texto «estimación local».

### 2.4 Cola, claims y traspaso

- Tarea: `title`, `role`, `difficulty`, `acceptance`, `files_allowed[]`, `runtime_preference[]`, `depends_on[]`.
- Estados: `queued → claimed → ready_for_review → integrated`, con `parked_until_reset`, `blocked`, `cancelled`.
- **Claim atómico:** transacción con `pg_advisory_xact_lock` por proyecto; se rechaza si algún claim activo solapa globs de archivos (`anyGlobsOverlap`, la misma función del planificador). Un worktree por runtime por tarea: `$XDG_DATA_HOME/factory/worktrees/<proyecto>/<id>-<runtime>`.
- **Checkpoint obligatorio:** `factory checkpoint` hace commit WIP; `factory handoff` valida `HANDOFF.md` con secciones fijas (Objetivo, Estado, Decisiones, Archivos tocados, Qué falta, Cómo probar, Bloqueos). `factory done` exige HANDOFF válido y árbol limpio.
- **Integración:** `factory integrate <id>` (orquestador) verifica revisor de otra familia, corre compuertas del proyecto y hace `merge --no-ff` a la rama de integración **solo con `--approve`** (aprobación humana explícita).

### 2.5 Matriz de roles y cadenas de fallback

`tools/factory/runtimes/policy.ts` (`ROLE_MATRIX`). Los modelos gratuitos **no** se escriben: se descubren en `factory_models` con `pricing_kind='free'`, habilitados, autorizados, no prohibidos y con tools.

| Rol | Cadena ordenada |
|---|---|
| `architecture` / planificación | codex `gpt-6.1-sol` → claude-code `opus` → opencode `openai/gpt-6.1-sol#medium` → opencode `opencode-go/kimi-k2.7-code` |
| `review` (crítica) | igual que `architecture`, filtrando la familia del autor |
| `impl_hard` | claude-code `opus` → codex `gpt-6.1-sol` → opencode `opencode-go/deepseek-v4.1-flash` |
| `impl_repetitive` (tests, refactors mecánicos) | opencode `opencode-go/glm-5.3-flash` → opencode `free:*` (catálogo) |
| `security_qa` | opencode `opencode-go/minimax-m3` → opencode `free:*`; **revisión cruzada obligatoria** de otra familia |

Familias: `claude-code` = `claude`, `codex` = `gpt`; en opencode, la familia del modelo (`routing.ts`). El revisor se elige de la cadena `review` excluyendo la familia del autor. Si la única opción viva es de la misma familia, se asigna con `independence: "broken"` explícito y `factory integrate` lo rechaza salvo `--accept-same-family`.

### 2.6 Política de límites

**OpenCode (cambio de modelo automático):** Go agotado → `free:*` del catálogo → `openai/gpt-6.1-sol#medium` (solo rol difícil o `allowSubscriptionFallback`) → Claude vía OpenCode **solo** si `policy.claudeFallbackVerified === true` (hoy falso: 429 «Spend limit exhausted» y `anthropic` sin conectar). Claude se **eliminó del fallback por defecto**. Las revisiones reintentan **una vez** por rol con un modelo de otra familia; se registra `fallback_from`/`fallback_retry` en el execution log y el rol original queda `quota_exhausted` (no hay doble cobro silencioso: el primer intento no produjo revisión).

**Claude Code / Codex (ventanas de 5 h), en orden:**

1. **Degradar** en el mismo runtime si la tarea lo tolera (`impl_repetitive`, `security_qa`, `impl_hard` con dificultad ≠ `hard`): claude `opus → sonnet → haiku`; codex `gpt-6.1-sol → gpt-6.1-terra → gpt-6-luna` (Luna solo `easy`). Estira la ventana; **no la reinicia**. El degradado se aplica por modelo (`factory_runtime_state(runtime, model)`), no a todo el runtime, y solo en headless o como sugerencia (`--model`) en pull.
2. **Rerutear** al siguiente runtime de la cadena: auto-checkpoint WIP, liberar claim, eliminar el worktree viejo (la rama queda), el nuevo runtime crea su worktree sobre la misma rama y lee `HANDOFF.md`.
3. **Aparcar** (`parked_until_reset`, `resume_at` = el menor `resume_at` de la cadena) si no queda alternativa **adecuada**: una tarea `impl_hard`/`architecture`/`review` difícil nunca baja a Go/free.
4. **Reanudar:** `factory resume-due` (y cada `factory next/status`) re-evalúa tareas aparcadas con `resume_at ≤ now`, recalcula el estado del runtime y las devuelve a `queued`. Un timer systemd de usuario opcional (no instalado) lo ejecuta cada 10 min y avisa con `notify-send` al dueño, porque el planificador de la fábrica no puede abrir sesiones interactivas.
5. **Todos agotados:** `factory status` muestra **modo espera** con cada tarea aparcada y su hora de reanudación.

## 3. Alternativas descartadas

| Alternativa | Motivo |
|---|---|
| Headless por defecto | Gasta la misma ventana de 5 h sin que el dueño lo vea; pull deja el control en sus terminales. |
| Autenticar OpenCode con la suscripción de Claude | Prohibido (regla dura); además no es un binario oficial. |
| Cola solo en archivos `.factory/` | Sin atomicidad: dos agentes podrían reclamar los mismos archivos. PostgreSQL da el lock. |
| Reutilizar `plan_tasks`/`subtask_runs` | Están acoplados a sesiones OpenCode (`sessionId`, revisiones por sesión). Las tablas `factory_rt_*` son independientes del runtime y no alteran Fase 0. |
| Bajar tareas difíciles a Go cuando Claude/Codex se agotan | Produce trabajo débil que luego hay que rehacer; se aparca. |

## 4. Riesgos

| Riesgo | Mitigación |
|---|---|
| Formato de los mensajes de límite cambia | Parser tolerante + `source=estimated` + override manual; probado con fixtures, **no** con un límite real. |
| `near_limit` engaña | Es una estimación local etiquetada; nunca bloquea. |
| Pérdida de trabajo al rerutear | Auto-checkpoint WIP antes de liberar el claim; la rama persiste. |
| Agente que ignora el claim y edita fuera | `factory done` rechaza diffs fuera de `files_allowed`; `factory integrate` vuelve a comprobarlo. |
| Pruebas tocan producción | La CLI rechaza `opencode_memory` salvo `FACTORY_ALLOW_PRODUCTION_DB=1`; tests en `factory_rt_test_*`; memoria con `autoCapture:false`. |
| Rutas absolutas del clon | Todo se resuelve relativo al script o vía `XDG_*`; verificado con `grep` (ver informe). |

## 5. Verificación (resumen; detalle en IMPLEMENTACION)

- Suite plugin 96/96 (incluye PostgreSQL real), UI 77/77, `tsc` y build OK, migraciones 001–013 dos veces en base nueva.
- E2E real en un proyecto desechable: Claude Code (`claude -p`, haiku/opus), Codex (`codex exec`, gpt-6-luna/gpt-6.1-sol) y OpenCode aislado (modelo free del catálogo) completaron tareas disjuntas; traspaso real Claude → Codex desde commit WIP + HANDOFF; 4 revisiones cruzadas de otra familia; integración con compuertas y `--approve`.
- Hallazgo real: `codex exec` lee stdin si no es TTY y espera EOF («Reading additional input from stdin…»); los adaptadores cierran stdin (`stdin: "ignore"`).
- **No verificado:** el texto real de los avisos al agotar una ventana (no se agotó ninguna), el modo pull interactivo (paso del dueño), Go/`openai` dentro de OpenCode en el E2E (sin credenciales en el entorno aislado) y el reintento de revisiones de OpenCode ante un 429 real.

Ver §3–4 de [`../IMPLEMENTACION-tres-runtimes.md`](../IMPLEMENTACION-tres-runtimes.md).

## 6. Addendum 2026-11-17 (cierre de la copia y proyectos reales)

- Reverificado hoy en el soporte oficial de Anthropic: `claude -p` con sesión de plan consume los límites de la suscripción (actualizaciones del 15-06 y 07-10-2026). Headless habilitado **solo** para los proyectos reales de la fase 2, vía `FACTORY_HEADLESS_CLAUDE/CODEX=1` en el despachador.
- Guardas de presupuesto: `FACTORY_RESERVE_RATIO` (0,3: la fábrica no gasta el último 30 % de la ventana estimada), `FACTORY_MAX_ATTEMPTS` (2), `FACTORY_TASK_TIMEOUT_MINUTES` (25), sin tareas `hard` en `near_limit`, un despachador por runtime (advisory lock).
- Claude y Codex se reservan para el proyecto de mayor prioridad con trabajo posible; lo mecánico va a modelos free; el trabajo free lo revisa otro free de otra familia antes que Claude/Codex.
- gitleaks bloqueante antes de cada merge; `no_tocar` no se materializa en worktrees.
- Proyectos reales: contrato en la fábrica, integración en worktree propio de `factory/integration`, nunca en la rama base.
- Sigue sin verificar: pull interactivo, OpenCode vivo con Go/openai, ventana real agotada.
