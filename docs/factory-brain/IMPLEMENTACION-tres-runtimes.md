# Implementación — Tres runtimes (OpenCode · Claude Code · Codex)

- **Estado:** implementado; en `main` desde el 2026-11-19. Este documento recoge la evidencia de la implementación (2026-11-17); Antigravity se añadió como cuarto runtime el 2026-12-08 (ver [entrada a proyectos](./GUIA-entrada-proyectos.md#antigravity-en-la-cola)).
- **Fecha:** 2026-11-17.
- **Diseño:** [ADR-002](./propuestas/ADR-002-tres-runtimes.md). **Uso diario:** [GUIA-uso-diario-tres-runtimes.md](./GUIA-uso-diario-tres-runtimes.md).
- **Versiones probadas:** `claude` 2.1.326 (plan Pro), `codex-cli` 0.169.0 (ChatGPT Plus), `opencode` v2.2.5, Node 26.2.0, PostgreSQL local `127.0.0.1:5433`.

## 1. Qué se implementó

| Área | Cambio | Archivos |
|---|---|---|
| Adaptadores | Interfaz `RuntimeAdapter` (`capabilities/health/spawn/parseLimitSignal/quotaState`) para `opencode`, `claude-code`, `codex` y `fake`. Pull por defecto; headless opt-in (`FACTORY_HEADLESS_CLAUDE/CODEX/OPENCODE=1`). `claude -p` sin `--bare` y sin `ANTHROPIC_API_KEY` en el hijo; `codex exec -C <wt> -s workspace-write --json`; `opencode run` solo con `--standalone`+config aislada o `--server` explícito. | `tools/factory/runtimes/adapters.ts` |
| Señales de límite | 429, rate/usage/weekly/spend limit; hora de reinicio por epoch (`…|1763402400`), ISO, `retry-after`, «try again in 2h 5m», «resets 3pm». | `runtimes/limits.ts` |
| Cuota por runtime | `available/near_limit/cooling_down/disabled`, `source observed/estimated/manual`, ventana 5 h, override manual, liberación perezosa al pasar `resume_at`. Todo etiquetado como estimación. | `runtimes/quota.ts`, migración `013` |
| Matriz de roles | 5 roles con cadenas ordenadas; free descubiertos del catálogo (`pricing_kind='free'`); degradado claude `opus→sonnet→haiku`, codex `gpt-6.1-sol→gpt-6.1-terra→gpt-6-luna`; trabajo difícil nunca baja a Go/free; revisor de otra familia o `independence: broken` explícito. | `runtimes/policy.ts` |
| Cola y claims | `factory_rt_tasks/claims/events`; claim atómico con `pg_advisory_xact_lock` + solapamiento de globs; worktree por runtime por tarea sobre `factory/rt/<id>`. | `runtimes/store.ts`, `runtimes/orchestrator.ts` |
| Traspaso | `HANDOFF.md` con 7 secciones obligatorias; `checkpoint` (WIP, rechaza archivos fuera de alcance); `done`; reruteo con auto-checkpoint; notas de «cambios solicitados» viajan en la rama. | `runtimes/handoff.ts`, `orchestrator.ts` |
| Política de límites | Degradar → rerutear → aparcar (`parked_until_reset`) → reanudar (`resume-due`, perezoso en `next/status`) → modo espera. | `orchestrator.ts`, `policy.ts` |
| CLI | `scripts/factory` (compila a `plugins/factory/.cli-build` si hace falta). Rechaza `opencode_memory` salvo `FACTORY_ALLOW_PRODUCTION_DB=1`. | `runtimes/cli.ts`, `scripts/factory` |
| Modo pull | `factory init` instala `/factory-next` (Claude Code), `.factory/prompts/codex-next.md` y la sección de `AGENTS.md`. | `templates/runtimes/*` |
| Fallback OpenCode | Go agotado → free del catálogo → `openai/gpt-6.1-sol#medium` (solo tarea `hard` o `allowSubscriptionFallback`) → Claude vía OpenCode **solo** con `claudeFallbackVerified`. Perfil híbrido sin Claude en `fallbackModels`. Política normaliza las nuevas claves. | `model-selection.ts`, `subtasks.ts`, `profile-templates.ts`, `mam.ts`, `mam-db.ts` |
| Reintento de revisiones | 1 reintento por rol ante cuota, con otra familia; intento original `quota_exhausted`, reintento con su propia reserva de presupuesto y `metadata.fallback_from/fallback_retry`. | `subtasks.ts` |
| RPC | `runtime.status` (solo lectura): runtimes, cuota estimada, activas, aparcadas, modo espera. | `plugins/factory/rpc.ts`, `rpc-handlers.ts` |
| Ejecución | `runArgv/runCommand` aceptan `env` y `stdin: "ignore"` (necesario para `codex exec`). | `tools/factory/exec.ts` |

### Commits (rama `factory/three-runtimes`)

`2acddd5` adaptadores/cuota/013 · `9744e57` cola/claims/traspaso/pull · `87ef6a9` fallback OpenCode + reintento revisiones · `46e127a` stdin/claims propios/texto del agente · `e633529` RPC `runtime.status` · (este documento y guías en el commit de docs).

## 2. Migración 013

`plugins/factory/migrations/013_three_runtimes.sql`: aditiva e idempotente (`CREATE … IF NOT EXISTS`), no altera tablas existentes, `schema_version=13`. Sin `.down.sql`: el rollback de esquema es el backup verificado (igual que 011/012). `010` sigue siendo manual en `scripts/sql/` y no se reutilizó.

## 3. Evidencia

### 3.1 Tests

| Comprobación | Resultado |
|---|---|
| Suite plugin (`npm test`, con `FACTORY_TEST_DATABASE_URL` de pruebas) | **96/96**: 51 previos sin cambios + 43 nuevos de `runtimes/` (28 unitarios, 14 de orquestador con git real, 1 PostgreSQL) + 2 que reemplazan al test de ADR-001 «cuando Go se agota propone Claude antes que ChatGPT», porque codificaba el fallback a Claude no operativo que se pidió eliminar. Sin `FACTORY_TEST_DATABASE_URL`, el test PG se salta (95 + 1 skip). |
| `tsc` plugin / `tsc` UI | OK / OK |
| Tests UI (`vitest`) | **77/77** |
| Build UI (`vite build`) | OK |
| Cadena de migraciones en base nueva `factory_rt_test_migrations_20261117` | 001–013 aplicadas **dos veces** (idempotencia), `schema_version=13` |
| Adaptador falso | 429, ventana de 5 h con hora, exit≠0 sin límite → `cooling_down` observado/estimado, reruteo, aparcado, reanudación, modo espera |
| Concurrencia (memoria) | dos tareas solapadas → 1 claim; misma tarea desde dos runtimes → 1 claim |
| Concurrencia (PostgreSQL real, 2 pools) | 20 rondas: siempre exactamente 1 claim gana; misma tarea → 1 claim |
| Concurrencia (2 procesos CLI reales) | `factory claim` simultáneos sobre `shared/**` y `shared/y.txt`: uno `exit 0`, otro `exit 1` «Archivos en uso…», evento `claim_rejected` |

### 3.2 End-to-end real con los tres runtimes

Proyecto desechable `…/scratchpad/e2e/demo` (git local, sin remoto), base `factory_rt_e2e_20261117`, OpenCode con `OPENCODE_CONFIG_DIR`/`XDG_*` aislados (sin credenciales: Go y `openai` marcados `disabled`; free sembrados en el catálogo de la base de pruebas desde `opencode models --standalone`).

| Paso | Runtime · modelo | Resultado | Duración |
|---|---|---|---|
| A `claude.txt` | claude-code · haiku | HANDOFF escrito por el propio agente, `ready_for_review` | 11,4 s |
| B `codex.txt` (1.º intento) | codex · gpt-6-luna | **falló**: `codex exec` esperaba EOF en stdin («Reading additional input from stdin…») → timeout 600 s; checkpoint automático | 600 s |
| B (tras el arreglo `stdin: ignore`) | codex · gpt-6-luna | `factory run` retomó su propio claim; `ready_for_review` | 28,1 s |
| C `opencode.txt` | opencode · `opencode/deepseek-v4.1-flash-free` (descubierto del catálogo) | `ready_for_review` | 15,4 s |
| D paso 1 (`--no-done`) | claude-code · haiku | escribió `uno`, HANDOFF «Qué falta: añadir `dos`», checkpoint WIP | 8,8 s |
| D reruteo | `factory reroute` | claim liberado, worktree eliminado, rama conservada → codex | — |
| D paso 2 | codex · gpt-6-luna | leyó rama + HANDOFF, añadió `dos`; historia: commit WIP de claude-code → commit de codex | 34,4 s |
| Revisiones A, C | codex · gpt-6.1-sol (autor claude / deepseek) | `approved`, independencia `ok` | 16,8 s / 15,6 s |
| Revisiones B, D | claude-code · opus (autor codex) | `approved`, independencia `ok` | 8,3 s / 10,4 s |
| Integración | orquestador | dry-run → 4× `--approve`, compuerta `check` verde, 4 merges `--no-ff` en `main`, worktrees limpiados | — |

### 3.3 No interferencia

- `find ~/.config/opencode -newer <marca del e2e>` → vacío.
- `opencode_memory.memories`: 496 filas y misma `max(updated_at)` antes y después (solo lectura).
- `opencode_memory` no contiene `factory_rt_tasks` (013 no se aplicó a producción).
- Los CLIs se usaron solo como binarios oficiales con su propia sesión; ningún archivo de credenciales se leyó ni copió.
- `plugins/opencode-memory/config.json` del worktree (ignorado por git) apunta a la base de pruebas con `autoCapture:false`.

## 4. Límites reales (no verificados o parciales)

- **Ningún límite real se agotó.** El comportamiento ante límites se verificó con fixtures y el adaptador falso; los textos reales de Claude Code/Codex al agotar la ventana pueden diferir. Mitigación: parser tolerante, `source=estimated` y `factory runtime set-resume`.
- **Modo pull interactivo no ejecutado por mí:** las plantillas `/factory-next` y `codex-next.md` se instalaron y su contenido es el mismo brief que se probó en headless, pero abrir las terminales es un paso tuyo (ver guía diaria).
- **Reintento de revisiones en OpenCode:** cubierto por `tsc` y revisión de código; **no** hay test automático (el flujo `review_run` depende del runtime de OpenCode) y forzar un 429 real exigiría agotar cuota.
- **OpenCode Go y `openai` dentro de OpenCode no se probaron** en el E2E: el entorno aislado no tiene credenciales y no copié archivos de autenticación. La rama OpenCode se probó con un modelo free.
- **Notas de las 4 revisiones del E2E** quedaron con la salida JSON cruda (se grabaron antes del commit `46e127a`, que extrae el texto del agente; ese parser tiene test con las formas observadas).
- **`near_limit`** usa umbrales locales conservadores (30 peticiones/5 h para Claude y Codex), no el saldo real; ajustables con `FACTORY_SOFT_LIMIT_CLAUDE_CODE`, `FACTORY_SOFT_LIMIT_CODEX`, `FACTORY_SOFT_LIMIT_OPENCODE_OPENAI`.
- **Reanudación automática:** perezosa en cada `factory next/status` y con `factory resume-due`. El timer systemd opcional **no** se instaló; el planificador no abre sesiones interactivas.
- **Plugin cargado en un servidor OpenCode vivo:** no se arrancó en esta sesión (el RPC `runtime.status` se verificó llamando al mismo código contra la base E2E). Motivo: en un worktree nuevo `plugins/opencode-memory/config.json` no existe y el plugin de memoria cae por defecto a `opencode_memory` con `autoCapture:true`. Ver §7.
- **Claude vía OpenCode** sigue fuera del fallback hasta que verifiques credencial o spend limit y pongas `claudeFallbackVerified: true` en el perfil.

## 5. Activación en el clon (base de pruebas o de desarrollo)

> Nada de esto toca `~/.config/opencode` ni `opencode_memory`.

```bash
cd ~/Projects/fabrica-brain
git worktree list | grep three-runtimes        # rama factory/three-runtimes
W=~/.local/share/opencode/worktrees/fabrica-brain/three-runtimes

# 1. Backup verificado de la base destino ANTES de migrar (no aplica a opencode_memory).
FACTORY_SOURCE_DATABASE_URL="postgres://opencode@127.0.0.1:5433/opencode_memory_dev" \
  "$W/scripts/backup-db.sh"
"$W/scripts/restore-check.sh" ~/backups/fabrica-brain/<archivo>.dump   # debe terminar OK

# 2. Migrar (013 es idempotente) y verificar.
export FACTORY_DATABASE_URL="postgres://opencode@127.0.0.1:5433/opencode_memory_dev"
"$W/scripts/factory" db migrate
psql "$FACTORY_DATABASE_URL" -Atc "select value from factory_meta where key='schema_version'"   # 13

# 3. Tests.
cd "$W/plugins/factory" && npm test && ./node_modules/.bin/tsc -p tsconfig.json
cd "$W/ui" && ./node_modules/.bin/vitest run && ./node_modules/.bin/vite build

# 4. CLI en el PATH (paso tuyo; el symlink se repunta al promover).
ln -s "$W/scripts/factory" ~/.local/bin/factory
factory doctor
```

## 6. Rollback

1. Parar terminales que usen `factory` y cualquier `factory run`.
2. Integración pendiente: `factory status`; para cada tarea `claimed`, `factory reroute`/`cancel` (hacen checkpoint WIP; las ramas `factory/rt/*` quedan).
3. Código: volver el clon a `factory/chatgpt-go-routing` (`git worktree remove` del worktree `three-runtimes` solo cuando no lo necesites; la rama se conserva).
4. Datos: las tablas 013 son nuevas y no las lee el código anterior; dejarlas no rompe nada. Si quieres el esquema exacto previo, **restaura el backup verificado del paso 1** (no borres filas a mano).
5. Perfil híbrido: el cambio de `fallbackModels` solo afecta a perfiles sembrados de nuevo; los ya guardados mantienen su política (y el filtro de Claude no verificado aplica igual en código). Para volver a la conducta anterior: checkout de la rama anterior.
6. Verificar: `factory_doctor`, `profiles.list`, `quota.status`, `git status`.

## 7. Riesgo detectado fuera del alcance

`plugins/opencode-memory/memory.ts` usa por defecto `databaseUrl=…/opencode_memory` y `autoCapture=true` si falta `config.json`. Como `config.json` está en `.gitignore`, **cualquier worktree o clon nuevo** que arranque OpenCode con `OPENCODE_CONFIG_DIR` apuntando a él escribe en la base real. En este worktree lo neutralicé con un `config.json` local de pruebas. Recomendación (no aplicada, requiere tu decisión): por defecto `autoCapture=false` y sin DSN implícito.

## 8. Cierre de la copia (2026-11-17, segunda sesión)

| Punto | Estado | Evidencia |
|---|---|---|
| Merge local `factory/three-runtimes` → `factory/integration/fabrica-brain` | **Hecho** (`186218a`), tag `pre-three-runtimes-merge`, sin push | Suite 96/96, UI 77/77, tsc y build antes del merge. Borradores sin trackear de `docs/factory-brain/propuestas/` (versiones previas a la implementación) movidos a `~/backups/fabrica-brain-untracked-20261117/` |
| Riesgo de memoria | **Cerrado** | `plugins/factory/memory-config-guard.ts`: sin `databaseUrl` explícito no arranca; `opencode_memory` exige `allowProductionDatabase: true`; `autoCapture` por defecto `false`. Test con un worktree git nuevo real (`memory-config-guard.test.ts`). **Promoción:** el `config.json` de la original debe añadir `"allowProductionDatabase": true` o el plugin no arrancará |
| Test del reintento de revisiones | **Cerrado** | `review-retry.test.ts`: un 429 → exactamente 1 reintento con un free de otra familia, `fallback_from/fallback_retry/fallback_reason` en el execution log, intento original `quota_exhausted` con liquidación 0, reserva propia; si el reintento también falla, no hay tercero |
| Go agotado hasta el 1-dic | **Hecho** en `factory_brain_work`: `opencode/opencode-go` `cooling_down`, `resume_at=2026-12-01T00:00-05:00`, `source=manual` | `factory runtime status` |
| Modelos free | Descubiertos con `models.sync` del plugin real en un servidor aislado de la copia: 8 `opencode/*` con `pricing_kind=free` y tools. Los de familia conocida van primero |
| OpenCode en modo real contra la copia | **Preparado y probado**: `scripts/opencode-copy.sh` (config de la copia, XDG en `~/.local/share/factory/opencode-copy`, base `factory_brain_work`, memoria `factory_brain_memory` con `autoCapture:false`). Ambos plugins cargan; `~/.config/opencode` y las 496 memorias reales sin cambios | Sin credenciales en ese entorno: `opencode/openai` **deshabilitado** hasta tu `/connect` |
| Despachador con guardas | **Hecho** | `factory dispatch`; test con prioridad, reserva, `near_limit` y tope de intentos |
| gitleaks antes de cada merge | **Hecho** | Bloquea; salida redactada; test con token falso |
| `no_tocar` fuera de los worktrees | **Hecho** | sparse-checkout por worktree; efecto lateral: git activa `extensions.worktreeConfig=true` en el `.git/config` del proyecto |
| Proyectos reales sin escribir en su checkout | **Hecho** | Contratos en `projects/<slug>.json`, bandeja junto a los worktrees, merge en `<worktrees>/_integration` sobre la rama de integración |

### Sigue sin verificar

- **Pull interactivo** (`/factory-next`, prompt de Codex) en una terminal tuya.
- **Servidor OpenCode vivo con Go/openai**: no hay credenciales en el entorno aislado (no se copiaron); Go además está fuera hasta el 1-dic.
- **Ventana real agotada**: ver el informe de proyectos; si se observa, se registra en `factory_rt_events` (`limit_hit`) con el mensaje literal.
