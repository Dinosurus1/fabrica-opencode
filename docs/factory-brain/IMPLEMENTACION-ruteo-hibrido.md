# Implementación — Ruteo híbrido ChatGPT Plus / OpenCode Go / Claude

- **Estado:** implementado; en `main` desde el 2026-11-19. Este documento recoge la evidencia de la implementación (2026-11-17).
- **Fecha:** 2026-11-17.
- **Base de prueba:** PostgreSQL `opencode_memory_hybrid_20261117`, servidor OpenCode aislado en `127.0.0.1:49777`.
- **Documento de diseño:** [ADR-001](./propuestas/ADR-001-ruteo-hibrido-chatgpt-go.md).

## 1. Qué se implementó

| Área | Cambio |
|---|---|
| Catálogo MAM | `pricing_kind` explícito: `metered`, `free`, `subscription`, `local`, `unknown`. OpenAI ChatGPT se importa como `subscription`, nunca como gratis. |
| Modelos | `openai/*` y `opencode-go/*` se sincronizan desde runtime; se deduplican por `provider/model` (los `-fast` comparten `modelID` upstream). |
| Perfiles | Nuevo perfil `Híbrido ChatGPT/Go` en modo `manual`, con matriz completa y política de fallback. |
| Scoping | El perfil se aplica por **proyecto**. Un hook `session.prompt` cambia el modelo de la sesión según el proyecto; no hay `agent.transform` global. |
| Variantes | `ModelSelection`, `parseModel`, `session.create` y el execution log propagan `medium/high`. El informe usa el modelo/variante real de la sesión. |
| Familia | `sameFamily` usa la familia del modelo, no el proveedor. `opencode-go/gpt-6-luna` es GPT. Una familia `other` no acredita independencia. |
| Auto | Los modelos de suscripción quedan fuera de `auto` salvo `allowSubscription` explícito en el perfil. |
| Coste | USD interno, tokens medidos, tokens ponderados, allowance observado y cuota ChatGPT estimada se separan. |
| Cuota | Ventanas `5h`/`week`/`month`; 429 observados; `quota.status` devuelve estimaciones, no saldo oficial. |
| Fallback | Al agotar Go, el implementer reintenta una vez con Claude si el perfil lo permite. Las revisiones devuelven modelos de fallback explícitos. |
| Aprobación | Aplicar/cambiar/revertir perfil exige `permission.assert` o un `approval_id` de un solo uso, ligado a acción, recurso, proyecto y revisión. |
| UI | Models muestra `suscripción · sin precio`; Work muestra variante, pricing kind, coste/origen y cuota estimada. |
| Migraciones | `011_hybrid_routing.sql`, `012_cost_source_values.sql`; se ampliaron los CHECK de `003`/`004` para que el runner sea idempotente. |

## 2. Migraciones y numeración

- `010` sigue siendo `scripts/sql/010_session_handoffs.sql`, manual. **No se reutilizó.**
- `011_hybrid_routing.sql`: pricing kind, variante/pricing/fallback/cuota en execution log, aplicaciones por proyecto, aprobaciones y ventanas de cuota.
- `012_cost_source_values.sql`: amplía los CHECK históricos de `cost_source` para `subscription/free/local`. Necesaria para instalaciones que ya aplicaron 011 y tenían filas de suscripción.
- `003_usage.sql` y `004_orchestration.sql`: CHECK ampliado; el runner ejecuta todas las migraciones en cada inicio, y con el CHECK antiguo una fila `subscription` impedía arrancar.
- No hay `.down.sql` para 011/012. El rollback de datos es backup verificado; el rollback de aplicación es reaplicar el perfil anterior.

## 3. Evidencia de integración real

Servidor aislado, configuración/datos/estado/caché separados y base nueva. No se usó `~/.config/opencode`, `opencode_memory` ni el servidor compartido de Fase 0 para mutar.

| Comprobación | Resultado |
|---|---|
| Catálogo sincronizado | 115 modelos: `openai 18`, `opencode-go 34`, `opencode 51`, `ollama 12` |
| Precio ChatGPT | `gpt-*.pricingKind = subscription`, `costInput/costOutput = null` |
| Perfil híbrido | `Híbrido ChatGPT/Go`, modo `manual`, GPT-6.1 Sol `#medium` en architect/code/security/plan-review |
| Aplicación por proyecto | Perfil aplicado al proyecto `e5256cb0…`; segundo proyecto `1e62dc15…` con perfil Linux |
| Dos proyectos concurrentes | Proyecto A: `openai/gpt-6.1-sol#medium`; proyecto B: `opencode-go/claude-haiku-5-5#default` |
| Tarea Go | `subtask_run` completado; `canary.txt` en worktree; execution log `opencode-go/deepseek-v4.1-flash`, `metered`, 6.930 tokens ponderados, USD interno 0,000797 |
| Revisión GPT | `code-reviewer` GPT-6.1 Sol `#medium`, `subscription`, 6.669 tokens ponderados, coste 0, veredicto `approved` |
| Gate | `79919f92…` pass con gates `lint/typecheck/test/build` (fixture con comandos `true`) |
| Cuota ChatGPT | 3 ventanas estimadas, 12.885 tokens ponderados, 0 × 429 |
| Fallback Claude | La cadena devuelve `opencode/claude-*` y `anthropic/claude-*`; la llamada real a `opencode/claude-haiku-5-5` devolvió **429 spend limit exhausted** |
| Aprobación reutilizada | El segundo `profiles.apply` con el mismo `approval_id` fue rechazado |
| Tests plugin | 52/52 en verde |
| Tests UI | 77/77 en verde |
| Build UI | Vite build correcto |
| Cadena de migraciones | Base nueva `opencode_memory_hybrid_migrations_test`: `001`–`012` aplicadas, `schema_version=12` |

### Límites reales de la prueba

- **Claude no está operativo todavía:** `opencode/claude-*` está bloqueado por el spend limit de OpenCode Console; `anthropic` no está conectado. El código ya enruta el fallback, pero la credencial/plan es un paso humano.
- **Go no reportó `opencode.allowance`** en las respuestas observadas; `quota.status` solo tiene ventanas de ChatGPT. El USD interno de Go no es su allowance real.
- **La cuota de ChatGPT es estimada:** no hay saldo oficial. Las ventanas son un contador interno de tokens ponderados.
- **Fallback automático solo para implementer:** las revisiones devuelven `fallback_models` explícitos; no se reintentan solas para no duplicar coste ni revisar dos veces sin decisión.
- **El fixture de gates usa comandos `true`:** demuestra el circuito de gate/review, no la calidad de un proyecto real.
- **El permiso `git.worktree`** se separó de `shell` para que `subtask_run` pueda crear worktrees sin chocar con el deny de `git *add*` del agente factory. Debe revisarse en la política de la instalación habitual.

## 4. Activación en la instalación habitual

> Requiere aprobación específica. No hagas push ni despliegues desde esta rama.

1. **Backup verificable** de `opencode_memory` y del repo original; conservar SHA.
2. **Revisar y mergear** `factory/chatgpt-go-routing` en la rama de integración del clon; ejecutar `npm test`, `tsc`, tests UI y build.
3. **Parar el servidor original** y arrancarlo con el código nuevo. El runner aplicará `011` y `012`; el `003/004` ampliado evita el fallo de CHECK con filas `subscription`.
4. **Sincronizar catálogo** (`models.sync`/`model_catalog_sync`) tras el backup. Verificar 115 modelos y `pricingKind` de OpenAI.
5. **Conectar Claude** (paso interactivo del dueño):
   - Opción A: `/connect` → Anthropic/Claude con la cuenta o API key que corresponda.
   - Opción B: subir el spend limit de OpenCode Console para `opencode/claude-*`.
   - Sin una de las dos, el fallback devuelve modelos pero fallará con 429.
6. **Aplicar el perfil híbrido por proyecto** desde Models o con `profiles.approval_request` + `profiles.apply(approval_id=…)`. No uses `confirmed=true` como única autorización.
7. **Verificar:** `profiles.list` (`active_applications`), `factory_doctor`, `executions.list` (provider/model/variant/pricingKind), `quota.status`, y una tarea Go + revisión GPT pequeña.
8. **No aplicar** el perfil a todos los proyectos por defecto. La semántica es por proyecto; los marcadores antiguos `applied_profile:<location>` solo se usan como transición para el proyecto que coincide con la location del servidor.

## 5. Rollback

1. Detener sesiones nuevas.
2. Reaplicar `Factory Brain · Segura` al proyecto con `profiles.approval_request` + `profiles.apply` y un `approval_id` nuevo; verificar `applied: true`/`active_applications`.
3. Si el perfil híbrido ya no está aplicado, eliminarlo con `profiles.delete` y aprobación explícita.
4. Restaurar presupuestos previos con `budget_set`; verificar `budget_list`.
5. Si hace falta revertir datos, restaurar el backup verificado de `opencode_memory`. No borrar filas de migración a mano.
6. Reiniciar el servidor original y verificar `factory_doctor`, `health`, `profiles.list`, `executions.list`.
7. Las migraciones 011/012 no tienen down; la restauración del backup es el rollback de esquema.

## 6. Archivos principales cambiados

- `tools/factory/routing.ts`: familias, variantes, ruteo GPT/Go, Claude fallback.
- `tools/factory/model-selection.ts`: scoping por proyecto, suscripción fuera de auto, variante, fallback, 429.
- `tools/factory/mam.ts`, `mam-db.ts`: pricing kind, aplicaciones por proyecto, aprobaciones, cuota, execution log.
- `tools/factory/profile-templates.ts`: perfil `Híbrido ChatGPT/Go`.
- `tools/factory/subtasks.ts`: variante, modelo real, fallback Claude, `git.worktree`.
- `tools/factory/reviews.ts`, `plan-review.ts`, `usage.ts`, `budget.ts`, `db.ts`, `plan-db.ts`.
- `plugins/factory/index.ts`: hook `session.prompt`, hook `http.response` para allowance, sin transform global.
- `plugins/factory/rpc-handlers.ts`, `rpc.ts`: aprobación, cuota, perfiles por proyecto.
- `ui/src/pages/Models.tsx`, `Work.tsx`, `Sessions.tsx`, `ui/src/lib/types.ts`.
- Migraciones `011`, `012`; `003`, `004`.

## 7. Comandos de verificación usados

```bash
cd plugins/factory
./node_modules/.bin/tsc -p tsconfig.json
./node_modules/.bin/tsc -p tsconfig.tests.json
node --test .test-build/tools/factory/*.test.js

cd ui
./node_modules/.bin/tsc --noEmit
./node_modules/.bin/vitest run
./node_modules/.bin/vite build
```

La integración se ejecutó con `opencode serve --hostname 127.0.0.1 --port 49777`, `OPENCODE_CONFIG_DIR`/`XDG_*` aislados y `FACTORY_DATABASE_URL` apuntando a `opencode_memory_hybrid_20261117`.
