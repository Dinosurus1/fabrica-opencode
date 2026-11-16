# Oportunidades: componentes reutilizables como skills

Fecha: 2026-11-16. Alcance: analizar qué partes propias de `fabrica-opencode`
podrían publicarse como **skills reutilizables** en otros agentes (Claude Code,
Codex, Cursor y similares), con qué dependencias y con qué límites.

Este documento es un análisis. **No se ha publicado, empaquetado ni vendido
nada.** No hay datos de demanda, ventas ni compatibilidad probada fuera de
OpenCode.

## Método

Para cada componente se evaluó:

1. **Contenido**: si es procedimiento (texto) o depende de código ejecutable.
2. **Dependencias**: tools de la fábrica, PostgreSQL, worktrees, UI o binarios.
3. **Portabilidad**: qué habría que reescribir para otro agente.
4. **Seguridad**: si la skill puede ejecutar comandos, tocar archivos o filtrar
   datos.
5. **Mantenimiento**: coste de mantener dos versiones del mismo procedimiento.
6. **Licencia**: MIT del repositorio; terceros fuera.

Criterio de portabilidad usado: **una skill es portable si su valor está en el
procedimiento y no en las tools que invoca.** Si el texto dice «llama a
`run_gates`», no sirve fuera de OpenCode sin reescritura.

## Inventario

| Skill actual | Valor reutilizable | Dependencias | Portabilidad | Esfuerzo |
|---|---|---|---|---|
| `factory-onboarding` | Verificar el stack y los comandos reales antes de tocar código; perfil con comandos comprobados. | `project_detect`, `project_profile_*`, `run_checks` | **Alta** con reescritura: el procedimiento es agnóstico, las tools no. | Bajo |
| `factory-quality-gates` | Semántica de compuertas: `pass/fail/skipped/error`, baseline, un skip no es un pase, un fallo de escáner no es verde. | `run_gates`, `quality_policy_set` | **Alta** como doctrina; **media** como ejecución (necesita un runner). | Bajo |
| `factory-review-loop` | Separación autor/revisor, revisión independiente, veredicto estructurado, no autoaprobarse. | `review_run`, `review_submit`, `task_close` | **Alta** como proceso; requiere un almacén de veredictos. | Medio |
| `factory-task-loop` | Tareas pequeñas con criterios verificables, rama por tarea, 3 iteraciones máximo, cierre con evidencia. | `task_create`, `git_branch`, `run_gates` | **Alta** como proceso; la persistencia es la parte acoplada. | Bajo |
| `factory-security-review` | Lista de superficie sensible (auth, entradas, SQL, archivos, red, secretos, dependencias) y cómo evaluar hallazgos sin obedecerlos. | `security_scan` (opcional), `@security-reviewer` | **Muy alta**: es casi todo criterio, no herramienta. | Muy bajo |
| `factory-git-safety` | Ramas protegidas, rama por tarea, commits convencionales, prohibición de push sin confirmación. | `git_branch`, `git_commit` | **Alta**: se puede expresar como reglas de permisos de cada agente. | Bajo |
| `factory-closure-report` | Plantilla de informe: criterios → evidencia, compuertas, riesgos residuales, distinción verificado/esperado. | Ninguna (texto) | **Muy alta**. | Muy bajo |
| `factory-intake` | Lectura de documentos y código, baseline, postura de seguridad, propuesta de fases sin cambiar alcance. | `run_gates`, memoria | **Media**: el baseline depende del runner. | Medio |
| `factory-task-triage` | Decidir qué se delega y con qué modelo según dificultad, archivos y riesgo. | `plan_status`, `subtask_run`, presupuestos | **Baja**: atado al plan y al ruteo. | Alto |
| `factory-pipeline` | Activación de roles bajo demanda y entregables verificables. | Tools de plan y revisión | **Media**: el contrato de roles es portable, la ejecución no. | Medio |
| `factory-phase-orchestration` | Fases, worktrees, concurrencia, integración, cierre de fase. | PostgreSQL, `subtask_*`, `phase_close`, git worktrees | **Muy baja**: es una implementación, no un procedimiento. | Muy alto |
| `factory-memory` | Entidades (`project:`, `preference:`, `decision:`, `lesson:`), NOOP/UPDATE/CREATE, consolidación con backup. | PostgreSQL + pgvector, `memory_*` | **Baja**: depende del motor de memoria. | Alto |
| `factory-deployment` | Preparación de release, health checks, rollback y aprobación humana. | `run_gates`, `security_scan` | **Media**: el runbook es portable; la verificación no. | Medio |

## Qué no es portable (y no debería intentarse)

- **`tools/factory/`**: la lógica de compuertas, presupuestos, MAM, planes y
  memoria vive en TypeScript acoplada a la API de plugins de OpenCode. Reescribir
  eso para otro agente no es una skill: es un producto distinto.
- **Worktrees y modo por fases**: dependen de sesiones de OpenCode, `git
  worktree` y estado en PostgreSQL. Fuera de aquí solo tiene sentido como
  metodología, no como skill ejecutable.
- **La consola web**: no es reutilizable como skill; es un cliente.
- **Memoria viva**: sin pgvector y el plugin de memoria no hay nada que
  reutilizar salvo el modelo de entidades.

## Qué ya es gratis en GitHub

Todo el repositorio, incluidos los procedimientos, bajo MIT. Cualquiera puede
copiar `skills/factory-*`, adaptarlas y redistribuirlas conservando el aviso de
copyright y la licencia. **No hay una versión «de pago» de estas skills.**

Lo que podría justificar un pago no es el texto, sino el trabajo alrededor:

| Necesidad | Por qué alguien pagaría | Estado |
|---|---|---|
| Instalación y puesta en marcha en su entorno (OpenCode, PostgreSQL, escáneres, CI) | Ahorra horas de configuración y errores de versiones. | Servicio descrito en `COMMERCIAL.md`; sin precios ni plazos definidos. |
| Adaptación de skills y agentes a un stack concreto | Requiere leer su código y sus convenciones. | Servicio. |
| Formación del equipo | Transferir el proceso de compuertas y revisión. | Servicio. |
| Mantenimiento y compatibilidad con nuevas versiones | El proyecto cambia. | Servicio. |
| Soporte con prioridad | Atención dedicada. | Servicio; sin SLA publicado. |

Nada de esto implica que exista demanda: **no hay datos de ventas ni de
solicitudes**. Es una hipótesis de trabajo.

## Paquete mínimo razonable (propuesta, no ejecutada)

Si en algún momento se decide publicar algo fuera de OpenCode, el paquete con
mejor relación valor/esfuerzo sería de **tres skills de texto**, sin scripts:

1. **`verifiable-onboarding`** — detectar stack, verificar comandos de
   install/lint/typecheck/test/build y registrar qué se comprobó y qué no.
2. **`gate-semantics`** — `pass/fail/skipped/error`, baseline, skip ≠ pass,
   error de escáner ≠ verde, política mínima por defecto.
3. **`review-loop`** — autor ≠ revisor, veredicto estructurado, evidencia por
   criterio, cierre con riesgos residuales y distinción verificado/esperado.

Cada una podría ser un `SKILL.md` con frontmatter (`name`, `description`) y
texto en español, sin dependencias. `factory-security-review` y
`factory-closure-report` son candidatas inmediatas por el mismo motivo: son
listas de comprobación, no integraciones.

### Compatibilidad: qué está verificado y qué no

- **Claude Code**: documenta skills como `<ruta>/.claude/skills/<nombre>/SKILL.md`
  con frontmatter, y sigue el estándar abierto Agent Skills
  (<https://code.claude.com/docs/en/skills>). Un `SKILL.md` bien formado encaja
  en ese formato. **No probado** en este repositorio.
- **Codex**: usa archivos de instrucciones del repositorio, típicamente
  `AGENTS.md`. Una skill de texto se puede convertir en sección de ese archivo,
  pero pierde la carga bajo demanda. **No probado**.
- **Cursor**: usa reglas de proyecto; el contenido se puede trasladar, el
  mecanismo es distinto. **No probado**.

Conclusión honesta: el **contenido** es portable; el **formato y la carga bajo
demanda** dependen de cada herramienta y hay que verificarlos con su
documentación vigente antes de afirmar compatibilidad.

## Riesgos de publicar skills

| Riesgo | Detalle | Mitigación |
|---|---|---|
| Instrucciones peligrosas | Una skill que dice «ejecuta este comando» puede ser destructiva o exfiltrar datos. | Sin scripts embebidos, sin `curl \| sh`, sin credenciales; comandos explícitos y reversibles. |
| Promesas falsas de compatibilidad | «Funciona en X» sin probarlo erosiona la confianza. | Declarar «probado en OpenCode; adaptado, no probado en X». |
| Duplicación y deriva | Dos copias del mismo procedimiento se desincronizan. | Una fuente (este repo) y un script de exportación, o no publicar. |
| Licencias de terceros | Copiar skills ajenas al empaquetar. | Solo contenido propio; ver `THIRD-PARTY.md`. |
| Soporte implícito | Publicar crea expectativa de mantenimiento. | Dejarlo claro en el README del paquete y en `COMMERCIAL.md`. |

## Fuera de alcance

- Publicar o empaquetar para venta.
- Subir nada a Agensi u otro marketplace.
- Cambiar la licencia o crear una edición «premium» del mismo contenido.
- Anunciar compatibilidad con herramientas que no se han probado.

## Recomendación

1. **No publicar nada todavía.** El valor actual está en el repositorio y en los
   servicios, no en un paquete separado.
2. Si se publica, empezar por `factory-security-review` y
   `factory-closure-report`: son texto puro, sin dependencias y con valor
   evidente.
3. Medir interés real (issues, preguntas, forks) antes de invertir en mantener
   un paquete paralelo.
4. Cualquier publicación futura conserva MIT y el aviso de copyright.
