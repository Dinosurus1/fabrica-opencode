# ADR-001 — Ruteo híbrido ChatGPT Plus / OpenCode Go

- **Estado:** implementado; en `main` desde el 2026-11-19.
- **Fecha:** 2026-11-17.
- **Decisor:** el dueño del proyecto.
- **Implementación y activación:** [`../IMPLEMENTACION-ruteo-hibrido.md`](../IMPLEMENTACION-ruteo-hibrido.md).

## Contexto

La fábrica usa hoy `opencode-go` para todo el ruteo. ChatGPT está conectado como proveedor `openai` en la instalación original, pero el catálogo MAM consultado no lo incluía y el factory no puede asignarlo. El dueño tiene **ChatGPT Plus** y **OpenCode Go**; el consumo mensual de Go está al 99 % y no se renovará, así que Claude pasa a ser el fallback operativo. Quiere usar ChatGPT de forma inteligente para no consumir la cuota de Go, sin agotar la cuota de ChatGPT ni romper la independencia de revisión.

Restricciones vigentes:

- Fase 0 de Factory Brain está pendiente de cierre; solo Fase 0 está autorizada.
- No tocar `~/.config/opencode` ni `opencode_memory`; Fase 0 trabaja en el clon y `opencode_memory_dev`, y la canaria usa servidor y base aislados.
- No sincronizar catálogo, no aplicar perfiles, no cambiar ruteo ni crear migraciones en esta fase.
- `scripts/sql/010_session_handoffs.sql` ya existe: **010 está ocupado**.
- Los modelos ChatGPT no reportan coste en OpenCode; no son “gratis”.
- La cuota de ChatGPT no se expone por API; solo se puede estimar.
- No se puede prometer ZDR sin verificar la política efectiva.

### Alcance real de MAM y del perfil aplicado

Verificado en código:

- `mam.location` es el directorio de arranque del servidor OpenCode, no el proyecto de la sesión.
- El perfil aplicado se guarda como `factory_meta['applied_profile:<location>']`: marca por location.
- `factory_models`, `factory_agent_catalog`, `factory_execution_profiles` y `factory_profile_assignments` son tablas globales de la base.
- `applyProfileFromStore()` registra `runtime.agent.transform(...)`: transform del plugin/servidor, no de sesión. El `session_id` solo cambia el modelo de esa sesión después del transform global.
- `model_profile_apply` y el RPC `profiles.apply` usan `mam.location`, no la location de la sesión.

**Consecuencia:** un proyecto desechable **no aísla** la canaria si comparte servidor y base. Se necesita un servidor OpenCode separado (config/data/state/cache aislados) y una base PostgreSQL separada creada desde backup verificado; nunca la dev compartida ni `opencode_memory`.

## Decisión

Adoptar la opción **B, híbrido por rol, con arranque manual**:

1. **`opencode-go/deepseek-v4.1-flash` es el orquestador único.** No se mantiene GPT como orquestador durante toda la ejecución.
2. **`openai/gpt-6.1-sol` se usa como consultor acotado** para arquitectura, revisión de plan, seguridad de diffs sensibles y revisión de código importante, con variante `medium` inicial.
3. **Go se usa para implementación y volumen** (`deepseek-v4.1-flash`, `glm-5.3-flash`) y para QA (`minimax-m3`).
4. **La independencia de revisión se calcula por familia real del modelo**, no por proveedor. `opencode-go/gpt-6-luna` sigue siendo GPT y no puede revisar a `openai/gpt-6.1-sol`.
5. **Se separan cuatro conceptos:** presupuesto interno USD (catálogo), cuota efectiva de Go (proveedor/consola), tokens medidos y cuota ChatGPT estimada. Los tokens ponderados son solo un límite interno.
6. **Un modelo sin precio no es gratis.** No entra al ruteo automático por tener coste 0.
7. **No se promete ZDR.** Se verifica la política efectiva antes de enviar tareas sensibles.
8. **La primera canaria fue mínima:** `factory` Go, `implementer` Go y `code-reviewer` GPT-6.1 Sol `medium`; una tarea Go y una revisión GPT. La implementación entrega la matriz completa de 17 agentes y conserva la canaria como prueba de aceptación.
9. **La canaria se ejecuta en servidor y base aislados**, no en un proyecto desechable sobre el servidor/BD compartidos.
10. **`confirmed=true` no es aprobación humana.** El apply/rollback automatizado usa `permission.assert` o un `approval_id` de un solo uso, ligado a acción/recurso/proyecto/revisión.
11. **Fallback a Claude cuando Go se agota.** La cadena configurada es `opencode/claude-sonnet-5-5`, `anthropic/claude-sonnet-5-5`, `opencode/claude-haiku-5-5`. El implementer reintenta una vez; las revisiones devuelven modelos de fallback explícitos. Requiere que Claude esté conectado o que el spend limit de OpenCode Console esté disponible.

## Alternativas consideradas

| Alternativa | Por qué se descarta |
|---|---|
| **A. ChatGPT-first** | Agota la ventana de 5 h/semanal de Plus; el orquestador GPT reenvía contexto en cada turno y bloquea la ejecución. |
| **C. Go-first con GPT solo como revisor** | Ahorra poca cuota de Go y desaprovecha GPT en arquitectura/planificación. |
| **D. Solo manual, sin diseño** | Sirve para probar, pero no define cuota, familia, presupuesto, aceptación ni rollback. |
| **Sincronizar catálogo y usar `auto`** | El scorer actual (`priceOf = 0`) mandaría casi todo a ChatGPT; no es seguro. |
| **Canaria en un proyecto desechable** | No aísla: el transform de agentes y el catálogo son globales del servidor/base. |

## Consecuencias

### Positivas

- Reduce el consumo de Go sin convertir a ChatGPT en cuello de botella permanente.
- Usa GPT donde su calidad aporta más: arquitectura, plan y revisión importante.
- Mantiene la independencia de revisión con una regla explícita y testeable.
- Deja evidencia separada de USD interno, cuota Go efectiva, tokens y cuota ChatGPT estimada.
- La canaria mínima es pequeña y medible: 3 agentes, 1 tarea, 1 revisión.
- No requiere migración para el diseño ni para el perfil mínimo.

### Negativas y límites

- Hay tres medidas que explicar: USD interno, allowance Go y cuota ChatGPT estimada.
- La cuota de ChatGPT y la reserva del 30 % son estimaciones, no límites garantizados.
- El USD interno no es la cuota efectiva de Go; el factory no captura hoy `opencode.allowance`.
- El modo manual exige operación cuidadosa y un perfil por escenario.
- Un perfil manual con revisor GPT falla si el autor también es GPT; la canaria se limita a autores Go.
- La variante `medium` no está garantizada hasta verificar su propagación a la sesión hija.
- `high` bajo demanda requiere un cambio posterior aprobado (fase 3).
- `other`, la clasificación formal de suscripción y la protección de `auto` requieren código.
- La canaria exige servidor y base separados; no basta un proyecto desechable.
- La política de datos de ChatGPT/Go debe verificarse; no hay ZDR por defecto.
- Las revisiones GPT en paralelo pueden agotar la cuota; se limita la concurrencia.

## Qué se puede probar hoy y qué exige código

| Criterio | Manual hoy | Requiere código | Fase | ¿Bloquea canaria mínima? |
|---|---|---|---|---|
| Modo manual y modelo fijado | Sí | No | — | No |
| Familia conocida | Sí | No | — | No |
| Bloquear `other` | No | Sí | 3 | No para canaria mínima |
| Clasificación de suscripción | No | Sí | 3/6 | No para ejecutar; sí para informar cuota |
| Propagación de `variant` | No verificado | Sí | 3 | **Sí**, si se exige `medium` |
| Protección de `auto` | No | Sí | 3 | No; canaria manual |
| Aprobación humana real | No | Sí | 1A (P0-3) | **Sí** para apply/rollback automatizados |
| Aislamiento por proyecto | No | Sí | 3 | **Sí** si se comparte servidor/BD; usar servidor/BD separados |
| Cuota efectiva Go | No | Sí (`opencode.allowance`) | 6 | No; no presentar USD interno como cuota |

## Requisitos previos a la canaria mínima

1. Fase 0 cerrada y aprobada.
2. Servidor OpenCode y base PostgreSQL aislados, creados desde backup verificado.
3. Catálogo `openai/*` sincronizado **solo** en la base aislada, con autorización explícita.
4. Perfil mínimo validado con `model_profile_validate` (3 agentes).
5. Verificación de que `variant: "medium"` llega a la sesión; si no, bloquear hasta fase 3.
6. Prueba seca de presupuesto: Go en USD interno, ChatGPT en tokens ponderados internos.
7. Matriz de familia conocida en verde; `other` no se usa.
8. Política de privacidad verificada y tarea canaria sin datos sensibles.
9. Aprobación efectiva de `profile.apply` (P0-3 o autorización escrita interina registrada).
10. Rollback preparado y autorizado; `confirmed=true` no cuenta como aprobación.

## Cumplimiento y no interferencia

- Este ADR **no autoriza** implementación, sincronización, aplicación de perfiles, cambios de ruteo ni migraciones.
- No modifica el plan `22a98522-4368-4467-b8ae-5d0e3aa11ad9`, sus tareas, el perfil `Factory Brain · Segura`, los presupuestos ni los worktrees de Fase 0.
- No toca `~/.config/opencode` ni `opencode_memory`.
- No crea la migración 010; 010 ya existe en `scripts/sql/010_session_handoffs.sql`.
- Cualquier cambio de esquema futuro requiere inventario y aprobación; el siguiente número no se decide aquí.

## Criterios de aceptación del ADR

### Para autorizar la canaria mínima

- [ ] El dueño aprueba explícitamente este ADR y el documento de diseño.
- [ ] Fase 0 permanece sin cambios verificables.
- [ ] Servidor y base aislados; `mam.location` identificado; el transform no alcanza Fase 0.
- [ ] Catálogo `openai/*` solo en la base aislada; perfil mínimo válido.
- [ ] Autor: Go. Revisor: GPT-6.1 Sol `medium`, familia distinta.
- [ ] Aprobación efectiva de apply/rollback (P0-3) o autorización escrita interina del dueño, registrada.

### Para aceptar el resultado

- [ ] Modo `manual`; 0 selecciones automáticas por precio.
- [ ] Una tarea, una revisión GPT (`roles: ["code"]`), sin QA/seguridad/plan review.
- [ ] ChatGPT contabilizado como tokens + cuota **estimada**; Go como USD **interno**; no se suman.
- [ ] El USD interno no se presenta como cuota efectiva de Go.
- [ ] La reserva del 30 % se etiqueta como estimación, no como garantía.
- [ ] `costUsd=0` de ChatGPT se etiqueta como “sin precio/suscripción”, no como “gratis”.
- [ ] La variante `medium` se observó en la sesión; si no, no se acepta como prueba de `medium`.
- [ ] El revisor es de familia distinta al autor en el 100 % de los casos.
- [ ] El informe distingue hechos observados, estimaciones y límites.

### Objetivos posteriores

- [ ] Bloquear `other` (fase 3).
- [ ] Clasificación `unpriced_subscription` (fases 3/6).
- [ ] Protección de `auto` (fase 3).
- [ ] `high` bajo demanda (fase 3).
- [ ] Matriz completa de roles (fases 3/6).
- [ ] Aislamiento por proyecto sin servidor separado (fase 3).
- [ ] Captura de `opencode.allowance` (fase 6).

## Rollback

1. Detener sesiones GPT; no lanzar nuevas.
2. Registrar estado actual (perfil aplicado, modelos, presupuestos, git) en solo lectura.
3. Obtener autorización efectiva de P0-3 (o autorización escrita interina del dueño) para `profile.rollback`; **`confirmed=true` no es prueba de aprobación**.
4. Vista previa con `confirmed=false`; conservar evidencia.
5. Reaplicar `Factory Brain · Segura` con la autorización; verificar `applied: true` y modelos de agentes.
6. Eliminar el perfil canaria solo si no está aplicado y con la misma autorización.
7. Restaurar presupuestos previos y verificar con `budget_list`.
8. Destruir el servidor/base aislados; verificar que Fase 0, `opencode_memory` y `~/.config/opencode` no se tocaron.
9. Si se sincronizó por error en una base compartida, no borrar filas a mano: excluir modelos con política, registrar el incidente y restaurar desde backup verificado si hace falta.
10. Verificar `factory_doctor`, `model_profile_get`, `budget_list`, `git status` y `plan_status` de Fase 0.
11. Registrar si el rollback fue verificado con aprobación efectiva o solo manual interino. Sin P0-3, no se marca como verificado.

## Aprobación

| Rol | Nombre | Decisión | Fecha |
|---|---|---|---|
| Dueño | — | Aprobado al integrarlo | 2026-11-19 |
| Arquitectura | — | Pendiente | — |
| Seguridad | — | Pendiente | — |
