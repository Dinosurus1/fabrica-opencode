# fabrica-opencode

Una fábrica de software para agentes de IA. Varios agentes —**OpenCode,
Claude Code, Codex y Gemini en Antigravity**— trabajan sobre el mismo proyecto
con una cola compartida, compuertas deterministas, revisión cruzada entre
familias de modelos y relevo entre agentes sin perder el hilo.

Licencia **MIT** (ver `LICENSE`). Copyright (c) 2026 Dinosurus.

## Por qué existe

Un agente de código escribe rápido, pero si trabaja solo se aprueba a sí mismo,
se queda sin cupo a mitad de una tarea y olvida lo que pasó en la sesión
anterior. La fábrica pone reglas alrededor del agente:

- **Nada se integra sin evidencia.** Cada entrega pasa compuertas deterministas
  (tipos, pruebas, lint, seguridad) sobre el commit exacto que se revisó y una
  revisión de otra familia de modelos. El autor no aprueba su propio trabajo.
- **Ningún agente es imprescindible.** Si uno se queda sin cupo, la tarea se
  degrada, pasa a otro runtime o se aparca hasta que el cupo se renueva. El
  siguiente agente retoma desde un `HANDOFF.md` y un checkpoint en Git.
- **La memoria se conserva entre sesiones.** PostgreSQL guarda tareas,
  compuertas, revisiones y costes. Una memoria vectorial y un Brain en Markdown
  (por ejemplo, un vault de Obsidian) guardan lo duradero. Lo que comparten
  todos los agentes necesita aprobación humana.
- **Una persona decide lo irreversible:** push, deploy, migraciones
  destructivas y cambios de alcance.

## Cómo funciona

```mermaid
flowchart LR
  subgraph Entrada
    F["fabrica<br/>proyecto → relevo → agente"]
  end
  subgraph Cola["Cola (PostgreSQL)"]
    Q[(tareas con rol,<br/>alcance y criterios)]
  end
  F -->|chat con el relevo cargado| H[Agente interactivo]
  H -->|encola trabajo| Q
  Q --> R1[Claude Code]
  Q --> R2[Codex]
  Q --> R3[OpenCode]
  Q --> R4[Antigravity]
  R1 & R2 & R3 & R4 -->|HANDOFF + commit| G{Compuertas}
  G -->|verde| V[Revisión de otra familia]
  G -->|rojo| Q
  V -->|cambios pedidos| Q
  V -->|aprobada| I[Integración fast-forward]
  H -->|al salir: balance| B[(Brain: memoria por<br/>agente y conjunta)]
```

Hay tres formas de usarla, y se combinan:

1. **Entrada a proyectos (`fabrica`).** Un menú elige el proyecto, muestra el
   relevo (qué se hizo y cuál es el siguiente paso) y abre el agente que tenga
   cupo, con el contexto ya cargado. Al salir, el mismo agente hace un balance
   al estilo de Hermes: lo duradero va a su memoria, mientras que las
   propuestas de memoria conjunta y de skills nuevas esperan aprobación.
   [Guía](docs/factory-brain/GUIA-entrada-proyectos.md).
2. **Cola multi-runtime (`factory`).** Las tareas se encolan con rol,
   dificultad, archivos en alcance y criterios de aceptación. Cada runtime
   reclama una tarea de forma atómica en su propio worktree, la entrega con un
   `HANDOFF.md`, otro modelo la revisa y la integración publica solo el
   candidato probado. Funciona con uno, dos, tres o cuatro runtimes.
   [Guía](docs/factory-brain/GUIA-uso-diario-tres-runtimes.md) ·
   [ADR-002](docs/factory-brain/propuestas/ADR-002-tres-runtimes.md).
3. **OpenCode con el agente `factory`.** Es el flujo original: onboarding,
   tareas verificables, modo por fases con subagentes en paralelo y worktrees,
   revisores LLM y cierre con evidencia, todo con tools y skills de OpenCode.
   Se describe en [Flujo de uso](#flujo-de-uso) y [Modo por fases](#modo-por-fases).

La [consola web](#consola-web) (PWA, instalable en el móvil) es opcional y lee
el mismo estado: no es otra fuente de verdad.

## Qué incluye

La fábrica vive en `~/.config/opencode/` y se compone de:

- `scripts/fabrica` y `scripts/factory`: la entrada a proyectos y la CLI de la
  cola. Ambas compilan `tools/factory` bajo demanda.
- `tools/factory/entrada/`: registro de proyectos (fuera de git), detección del
  relevo, chats de los cuatro agentes, elección de agente por cupo, skills por
  proyecto y cierre con Brain.
- `tools/factory/runtimes/`: adaptadores de Claude Code, Codex, OpenCode y
  Antigravity; cuota por runtime, política de roles y límites, orquestador,
  claims y `HANDOFF.md`.
- `tools/factory/`: tools de perfil, tareas, checks, compuertas, seguridad, git,
  revisiones, plan, worktrees, fases, reanudación y diagnóstico.
- `plugins/factory/`: registro de tools, migraciones SQL, RPC de la fábrica y
  reglas locales de Semgrep.
- `agents/`: orquestador (`factory`), subagentes de revisión, ayuda e
  investigación, los agentes del modo por fases (`implementer` y
  `plan-reviewer`), los roles bajo demanda (`product-analyst`, `architect`,
  `tech-writer` y `devops-engineer`) y el consolidador de memoria
  (`memory-consolidator`).
- `skills/`: procedimientos de onboarding, ingesta, triaje, tareas, compuertas,
  revisión, seguridad, git, orquestación por fases, pipeline, despliegue y
  cierre. Solo se versionan las skills propias `factory-*`; las de
  `anthropics/skills` quedan en local y no se redistribuyen (ver
  `docs/skills-import.md`).
- `templates/runtimes/`: lo que `factory init` instala en un proyecto
  (`/factory-next` para Claude Code, el prompt de Codex y la sección de
  `AGENTS.md`).
- `ui/`: consola web React/Vite para gestionar sesiones, trabajo, agentes,
  modelos, memoria y analítica. Se sirve en `127.0.0.1:4173` con proxy
  autenticado; ver `ui/README.md`.
- `opencode.example.json`: plantilla de configuración sin claves ni rutas
  personales.
- `.github/workflows/ci.yml`: tipos, pruebas unitarias del plugin, lint y build
  de la consola en GitHub Actions, sin PostgreSQL ni OpenCode.
- `biome.json` y `package.json` en la raíz: lint de desarrollo (Biome); no son
  necesarios para ejecutar la fábrica.

## Arquitectura

```text
fabrica / factory (CLI)
  ├── tools/factory/entrada/   proyectos, relevo, chats, skills, cierre y Brain
  └── tools/factory/runtimes/  adaptadores, cuota, política, cola y orquestador
OpenCode V2
  ├── agents/                  roles y permisos (orquestador, revisores, roles bajo demanda)
  ├── skills/factory-*         procedimientos: onboarding, tareas, compuertas, fases, cierre
  └── plugins/factory/         registra las tools, aplica migraciones y expone el RPC
        └── tools/factory/     lógica: perfil, git, gates, seguridad, plan, MAM, memoria
PostgreSQL                     fuente de verdad: tareas, cola, compuertas, revisiones, coste
Brain (Markdown, opcional)     memoria por agente, memoria conjunta y relevo por proyecto
ui/                            consola opcional (React/Vite + proxy autenticado, PWA)
```

La separación por capas (estado, procedimientos, roles, conocimiento, perfil y
evidencia) está en `docs/factory-charter.md` §3. Hay una sola fuente de verdad
en PostgreSQL: la CLI, la UI y los agentes leen y escriben ahí, no en un tablero
paralelo. Los datos de cada persona (registro de proyectos, Brain, cupos,
contraseñas) viven fuera del repositorio.

## Requisitos

- **OpenCode V2** (probado con `2.2.5`).
- Opcional, para la cola y la entrada multi-agente: los CLI `claude` (Claude
  Code), `codex` y `agy` (Antigravity). La fábrica usa los que encuentre en el
  `PATH`; `factory doctor` muestra cuáles quedaron habilitados.
- **PostgreSQL + pgvector** para la memoria y las tablas de la fábrica.
- **Node.js 20+** y `npm` para las dependencias del plugin.
- Escáneres: **Gitleaks**, **OSV-Scanner** y **Trivy**; **Semgrep** es necesario
  para que la compuerta `security` pueda llegar a `pass`. Se instalan aparte, sin
  `sudo`; el detalle está en [Instalación](#instalación).
- **Biome** solo para contribuir: es una dependencia de desarrollo de la raíz
  (`npm ci && npm run lint`), no se usa al ejecutar la fábrica.
- Opcional: PHP/Composer si vas a trabajar con repos PHP.
- Para cerrar tareas: `opencode-memory` o tablas `memories`/`capture_state`
  compatibles. No se incluye en este repositorio; ver `THIRD-PARTY.md`. Sin
  memoria, `factory_doctor` avisa y `task_close` no puede cerrar.

## Inicio rápido

Resumen para quien ya tiene OpenCode y PostgreSQL funcionando. El detalle, las
alternativas y los pasos opcionales están en [Instalación](#instalación).

¿Prefieres que la monte tu agente (Claude Code, Codex, Antigravity, OpenCode)?
Pídele que siga [INSTALAR-CON-TU-AGENTE.md](INSTALAR-CON-TU-AGENTE.md): detecta
el sistema (Linux, macOS o Windows con WSL2), instala, verifica cada paso y
registra tus proyectos contigo.

```bash
# 1. Clonar sobre la configuración de OpenCode (haz backup si ya existe)
mv ~/.config/opencode ~/.config/opencode.backup   # solo si existe
git clone https://github.com/Dinosurus1/fabrica-opencode.git ~/.config/opencode

# 2. Configuración local (el repo no versiona opencode.json)
cd ~/.config/opencode
cp opencode.example.json opencode.json

# 3. Dependencias del plugin
cd plugins/factory && npm ci && cd ../..

# 4. Reiniciar OpenCode (no basta con abrir otra ventana) y comprobar
factory_doctor
```

`factory_doctor` debe devolver `0 error`. Sin `opencode-memory` verás `warn` de
memoria: las compuertas funcionan, pero `task_close` no puede cerrar. La consola
web es opcional; si la quieres, sigue [Consola web](#consola-web).

Si algo falla, mira [Solución de problemas](#solución-de-problemas) antes de
abrir un issue.

## Instalación

### 1. Copiar la configuración

Si ya tienes `~/.config/opencode`, muévelo a un backup antes de clonar (si solo
lo copias, el directorio sigue existiendo y `git clone` falla). Sustituye
`<owner>` por el propietario del repositorio:

```bash
mv ~/.config/opencode ~/.config/opencode.backup
git clone https://github.com/<owner>/fabrica-opencode.git ~/.config/opencode
```

Si prefieres otro directorio, usa `OPENCODE_CONFIG_DIR` o copia los archivos a
`~/.config/opencode/`.

Para probar sin tocar tu configuración actual, clona en una carpeta temporal y
arranca con esa configuración y una base de prueba:

```bash
git clone https://github.com/<owner>/fabrica-opencode.git /tmp/fabrica-opencode
cd /tmp/fabrica-opencode
cp opencode.example.json opencode.json
OPENCODE_CONFIG_DIR=/tmp/fabrica-opencode \
FACTORY_DATABASE_URL='postgres://opencode@127.0.0.1:5433/fabrica_install_test' \
opencode --standalone run --agent build "Llama a factory_doctor"
```

### 2. Configuración local

El repo no versiona `opencode.json` porque cada equipo tiene rutas y secretos
distintos. Crea el tuyo desde la plantilla:

```bash
cd ~/.config/opencode
cp opencode.example.json opencode.json
```

Edita `opencode.json`:

- `ROCM_MCP_DIR`: ruta del proyecto de MCP de ROCm. Si no usas `rocminfo` ni
  `amd-smi`, borra esos dos servidores.
- `CONTEXT7_TOKEN`: token de Context7. También puedes cambiar el header a
  `"Bearer {file:./secrets/context7-token}"` y guardar el token en ese archivo
  con permisos `600`.

`opencode.json` está en `.gitignore`; no se publica.

### 3. Dependencias del plugin

```bash
cd ~/.config/opencode/plugins/factory
npm ci
```

### 4. Semgrep y sus packs

El binario de Semgrep no se instala solo y la compuerta `security` queda en
`error` si falta. Instálalo de forma aislada, sin `sudo`:

```bash
# opción A: uv (recomendada si ya usas uv)
uv tool install semgrep

# opción B: pipx
pipx install semgrep

# opción C: entorno virtual propio
python3 -m venv ~/.local/share/semgrep-venv
~/.local/share/semgrep-venv/bin/pip install semgrep
```

Comprueba que `semgrep --version` funciona en la misma sesión que arranca
OpenCode (si usas la opción C, añade `~/.local/share/semgrep-venv/bin` al
`PATH`). La fábrica busca el binario en `PATH` y también en `~/.local/bin` y
`~/bin`, que es donde lo dejan `uv` y `pipx`. Después descarga los packs, que no
se versionan por su licencia:

```bash
cd ~/.config/opencode
scripts/fetch-semgrep-packs.sh
```

Requiere red. Los guarda en `plugins/factory/rules/packs/`, ruta ignorada por
git.

### 5. Cachés offline de seguridad

`security_scan` usa modo `offline` por defecto. Prepara las cachés una vez
(requiere red):

```bash
# OSV: ejecuta dentro de un repo con lockfile/manifiesto
osv-scanner scan source --offline --offline-vulnerabilities \
  --download-offline-databases -r /ruta/al/repo

# Trivy: descarga la base local
trivy fs --download-db-only
```

Gitleaks no necesita caché. Semgrep usa los packs del paso anterior. En modo
`online`, `security_scan` consulta la red y lo declara en `network`.

### 6. Arranque y diagnóstico

Arranca o reinicia OpenCode (si ya había un servicio corriendo, no basta con
abrir otra ventana: reinícialo para que lea la configuración nueva). Al
registrar las tools, el plugin aplica las migraciones de
`plugins/factory/migrations/`. Comprueba:

```text
factory_doctor
```

Debe devolver `0 error`. Sin `opencode-memory` verás warnings por las tablas de
memoria y el plugin; no son errores de instalación. Si faltan escáneres, los
marca como ausentes; no los instala.

### 7. Base de datos

La fábrica reutiliza PostgreSQL/pgvector:

- `FACTORY_DATABASE_URL` o `OPENCODE_MEMORY_DATABASE_URL` si están definidas.
- Si no, usa el DSN local de desarrollo
  `postgres://opencode@127.0.0.1:5433/opencode_memory` (sin contraseña).

No modifica la tabla `memories` ni el esquema de `opencode-memory`; crea
`factory_projects`, `tasks`, `gate_runs`, `review_runs`, `plans`, `plan_tasks`,
`plan_reviews`, `plan_validations`, `subtask_runs`, `phase_closures`,
`factory_meta`, `factory_models`, `factory_agent_catalog`,
`factory_execution_profiles`, `factory_profile_assignments`,
`factory_audit_events`, `factory_execution_log`, `factory_budgets`,
`factory_budget_reservations`, `factory_model_prices`, `memory_backups`. Las
migraciones 004, 005, 006, 007, 008 y 009 son aditivas y dejan
`schema_version=9`; la 005 añade `review_exhausted`, `residual_findings`,
`approval_waiver` y las métricas por ronda del plan-reviewer; la 006 añade el
catálogo MAM, perfiles, asignaciones, auditoría y registro de ejecución; la 007
añade presupuestos con reservas atómicas y precios versionados; la 008 renombra
`max_tokens` a `token_budget`, separa tokens ponderados y registra sobreconsumo;
la 009 añade entidad, documento, historial, soft delete y backups de memoria.

`factory_doctor` da `warn` si faltan `memories` o `capture_state`. Sin memoria,
las compuertas y las revisiones funcionan, pero `task_close` no puede cerrar.
Instala `opencode-memory` o crea tablas compatibles antes de usar el flujo de
cierre.

La migración **010** (`scripts/sql/010_session_handoffs.sql`, linaje y traspasos
de sesiones) es manual: no está en `plugins/factory/migrations/` y el runner no
la aplica. Aplícala solo tras un backup verificado; el procedimiento y su
rollback están en `docs/orchestration.md` §8.4.

## Flujo de uso

1. Abre un repositorio con OpenCode. `factory` es el agente por defecto.
2. En la primera sesión, `factory` hace onboarding: detecta stack, verifica
   comandos, guarda el perfil y ejecuta un baseline de compuertas.
3. Para una tarea:
   - `task_create` con criterios verificables.
   - `git_branch` para crear `factory/<slug>`.
   - Implementa el cambio.
   - `run_gates` en modo `check` con `task_id` e `iteration`.
   - Corrige bloqueantes y repite.
   - Pasa `@code-reviewer` y `@qa-engineer`, y `@security-reviewer` si el diff
     toca superficie sensible. Cada revisor llama a `review_submit`.
   - `git_commit` en rama no protegida.
   - Guarda memoria y cierra con `task_close`.
4. `task_close` calcula si aplica seguridad desde el diff. Si el diff toca SQL,
   entradas, auth, archivos, red, secretos o dependencias y decides no pedir
   revisión, debes pasar `security_justification`; queda guardada.
5. El push y el deploy no son automáticos. La fábrica commitea en local; el
   push lo decides tú.

## Roles bajo demanda

La fábrica no ejecuta todos los roles en cada proyecto. El orquestador activa
solo el que la etapa necesita, con un entregable verificable:

| Señal | Rol | Entregable | Límite |
|---|---|---|---|
| Alcance ambiguo o requisitos incompletos | `product-analyst` | `docs/requirements.md` con criterios verificables | No decide arquitectura ni implementa |
| El cambio cruza módulos, contratos, datos o infraestructura | `architect` | `docs/architecture.md` + ADR en `docs/decisions/` | No implementa ni cambia requisitos |
| Entrega, handoff o documentación desactualizada | `tech-writer` | README, CHANGELOG, guías y runbooks | No cambia especificaciones ni inventa comportamiento |
| Release, Docker/CI, health checks o rollback | `devops-engineer` | Cambios de infra/CI, runbook con health check y rollback probado | No despliega a producción sin aprobación humana |

El procedimiento y las compuertas están en la skill `factory-pipeline`. La carta
de gobierno completa está en `docs/factory-charter.md`. Si un rol no puede
escribir su archivo por permisos, devuelve el contenido y el orquestador decide
dónde guardarlo; no se simula el artefacto.

## Consola web

La consola de `ui/` gestiona la fábrica desde el navegador sin duplicar el
estado: lee el API de OpenCode y el RPC del plugin, y escribe en PostgreSQL.
**La UI es opcional**: la fábrica funciona solo con las tools y PostgreSQL. Se
recomienda para revisar sesiones, presupuestos, execution log, memoria y
analítica sin escribir SQL.

```bash
cd ~/.config/opencode/ui
npm ci
npm run build
npm run start
```

O desde la raíz del repo:

```bash
./scripts/factory-ui.sh
```

Abre <http://127.0.0.1:4173>. El servidor Node sirve `dist/` y proxya `/api` con
Basic auth leída de `~/.config/opencode/service.json` o `OPENCODE_PASSWORD`; la
contraseña de OpenCode nunca llega al navegador. La consola tiene login propio
con cookie HttpOnly (`FACTORY_UI_PASSWORD` o `service.json`), rate limit y
cabeceras CSP. Escucha solo en `127.0.0.1` por defecto. El botón «Encender» y el
arranque del servicio levantan PostgreSQL (`opencode-memory-db`) y OpenCode si
falta alguno.

Arranque automático (systemd de usuario + apertura al iniciar sesión):

```bash
./scripts/install-factory-autostart.sh
./scripts/factory-set-password.sh   # guarda la contraseña en ui/.env.local
cat ui/.env.local                   # consulta la contraseña generada
```

Es una PWA instalable con pantalla offline. Para acceso desde el móvil, se
publica solo en la tailnet en `https://<equipo>.<tailnet>.ts.net:8443/`; el 443
sigue siendo el Funnel del host principal. Gestión:
`./scripts/factory-tailscale.sh status|enable|disable`. Ver
`docs/factory-console.md`.

Módulos: Overview, Sessions, Work, Agents, Models, Memory, Projects, Skills,
Analytics y Settings. La UI envía `location[directory]` del proyecto
seleccionado para que los modelos y permisos se apliquen a la location correcta.

En esta etapa la UI puede crear chats nuevos, filtrar sesiones raíz relevantes y
avisar cuando una sesión es muy larga con un traspaso editable a una sesión
nueva. También puede crear/aplicar perfiles de modelo, editar la política
(permitidos, prohibidos, contexto mínimo, tools), fijar presupuestos, seleccionar
agentes y aplicarlos a la sesión, cambiar el agente/modelo de una sesión, enviar
prompts, interrumpir, ver el execution log y gestionar memoria. La pestaña Memory
incluye consolidación dry-run: muestra el plan, exige aprobación si hay
conflictos o confianza baja, crea backup, aplica el soft delete y verifica con
consultas reales. Configuración, permisos de archivos y proveedores se muestran
en solo lectura. El detalle está en `ui/README.md`.

## Memoria viva

La memoria no es un diario. Antes de escribir, el agente busca la entidad y
decide **NOOP**, **UPDATE** o **CREATE**; una entidad conocida nunca se duplica.

| Entidad | Cardinalidad | Contenido |
|---|---|---|
| `project:<slug>` | Una por proyecto | Resumen, Stack, Estado actual, Decisiones, Pendientes, Historial de cambios |
| `preference:<tema>` | Una por tema | Idioma, estilo, herramientas, entorno |
| `decision:<slug>` | Una por decisión | Contexto, decisión, alternativas, consecuencias |
| `lesson:<slug>` | Una por aprendizaje | Error, causa, solución reutilizable |

`memory_upsert` conserva las secciones no tocadas, añade el historial con fecha y
motivo y regenera el embedding. No se guardan secretos, código del repo, salidas
de comandos ni contenido efímero.

Para consolidar hay un flujo seguro:

1. `memory_backup` guarda un JSON en `~/.config/opencode/backups/` y una fila en
   `memory_backups`.
2. `memory_consolidation_plan` genera un dry-run con `merged_content`,
   `dropped_facts`, `conflicts` y `confidence`; no escribe nada.
3. Los clusters con conflictos o `confidence < 0.7` requieren aprobación humana.
4. `memory_consolidation_apply` con `confirmed=true` hace backup, upsert, soft
   delete de los originales con `merged_into`, fila en el execution log y
   verificación.
5. `memory_consolidation_verify` comprueba 5-10 consultas reales.

El agente `memory-consolidator` solo propone JSON; no edita, no borra y no
ejecuta cambios. La política completa está en `skills/factory-memory/SKILL.md`.

## Modo por fases

Para proyectos existentes con un documento de fases, la fábrica puede planificar
antes de tocar código y repartir el trabajo en subagentes paralelos. La guía
completa está en `docs/orchestration.md`; este es el resumen:

1. **Ingesta** (`factory-intake`): lee documentos y código, ejecuta baseline de
   compuertas, evalúa la postura de seguridad y propone un diff de fases. No
   cambia el alcance sin aprobación.
2. **Plan** (`plan_create`): fases → tareas con dependencias, dificultad,
   `files_owned`, criterios de aceptación y modelo.
3. **Revisión y validación** (`plan_review`, `plan_validate`): un
   `plan-reviewer` de familia distinta revisa el plan. Dos rondas normales;
   `CRÍTICO`/`ALTO` bloquean, `MEDIO`/`BAJO` son deuda con `confirmed=true`.
   Si se agota la revisión, `plan_review` devuelve `exhausted` con las opciones
   `approve_with_waiver`, `fix_and_revalidate` o `cancel`; una tercera ronda
   exige `confirmed=true`. La validación determinista comprueba ciclos,
   archivos, solapamientos y tareas sensibles.
4. **Aprobación humana**: `plan_update` con `status=approved` y
   `confirmed=true`. No se omite.
5. **Ejecución** (`subtask_run`): una sesión `implementer` y un `git worktree`
   por tarea, en `~/.local/share/opencode/worktrees/<proyecto>/`. El
   implementer solo edita `files_owned`; el diff se valida y el commit lo hace
   la tool de forma controlada. Los subagentes nativos no heredan tools de
   edición, así que la ejecución paralela real usa `subtask_run` con worktrees,
   no el tool `subagent` directo.
6. **Compuertas y revisión** (`run_gates` con `worktree`, `review_run`):
   code/security/qa con modelos de familia distinta al autor.
7. **Integración** (`subtask_integrate`): solo en
   `factory/integration/<proyecto>`; nunca en `main`, `master` ni `develop`.
8. **Cierre de fase** (`phase_close`): exige tareas integradas, gate verde en la
   rama de integración, revisiones aprobadas, memoria e informe de coste/tiempo.
   En autonomía `supervised` exige `confirmed=true`.
9. **Reanudación** (`plan_resume`, `factory_doctor`): reconcilia sesiones y
   worktrees, detecta huérfanos y tareas colgadas.

Autonomía por defecto: `supervised`. La concurrencia por defecto es 3 y se
configura por plan. El estado vive en PostgreSQL (migraciones 004 a 009), así
que una sesión interrumpida no pierde el plan. Los worktrees viven fuera de
`/tmp`, en `~/.local/share/opencode/worktrees/<proyecto>/`.

## Model & Agent Management

La fábrica separa la **definición del agente** (rol, permisos, prompt) de la
**asignación de modelo**. Los perfiles de ejecución viven en PostgreSQL y se
aplican por location de OpenCode:

- `factory_models`: catálogo real sincronizado desde OpenCode (contexto, coste,
  capacidades, autorización y prohibición).
- `factory_agent_catalog`: agentes conocidos, rol, modelo configurado y permisos.
- `factory_execution_profiles` y `factory_profile_assignments`: perfiles
  reutilizables con una asignación bloqueada por agente.
- `factory_audit_events`: cambios de perfiles y acciones destructivas.
- `factory_execution_log`: registro de ejecuciones por agente/modelo.

Tools: `model_catalog_sync`, `model_catalog_list`, `agent_catalog_list`,
`model_profile_list`, `model_profile_get`, `model_profile_validate`,
`model_profile_set`, `model_profile_delete`, `model_profile_apply`, `mam_status`,
`factory_agents_*`, `budget_list`, `budget_set`, `executions_list` y
`model_history`.

**Modos de modelo:** `manual` usa el modelo asignado por rol; `auto` elige en
código combinando política, factibilidad, presupuesto e historial de éxito/coste;
`hybrid` es auto con aprobación en tareas sensibles, modelos más caros o
reintentos. El LLM solo aporta la clasificación de dificultad.

**Presupuesto:** `subtask_run` y `review_run` reservan de forma atómica antes de
crear la sesión y liquidan el uso real al terminar. La unidad es **coste** cuando
hay precio versionado y **tokens ponderados** cuando no lo hay (Ollama, tarifa
plana). La jerarquía es global, fase y tarea. Si hay al menos 5 ejecuciones
históricas del rol+dificultad, se reserva el percentil 90; hasta entonces se usan
100k/300k/600k tokens ponderados o el `token_budget` de la asignación. El
`token_budget` no es el límite de salida de la API: no se envía al modelo. Aviso
al 80 %; si no cabe, la tarea queda pendiente/en review y se pide ampliar, no se
mata. Un sobreconsumo repetido (>1,5x la reserva) lo avisa `factory_doctor` y la
calibración se recalibra con el histórico.

**Execution log:** cada ejecución escribe una fila al empezar y otra al terminar,
con proyecto, fase, tarea, agente, ejecución padre, modelo, modo, motivo de
selección, tokens de entrada frescos, caché leída/escrita, salida, razonamiento,
tokens ponderados, coste, estado, intento, error, versiones, precio versionado y
referencia al gate. Alimenta `executions_list`, `model_history` y Analytics.
Analytics separa el coste de fábrica (execution log) del coste estimado de todas
las sesiones de OpenCode; este último se calcula con la tabla de precios
versionada y puede diferir del panel de facturación del proveedor. Las variantes
con sufijo de versión de 4 dígitos (por ejemplo `-1017`) se agrupan por el ID
base para atribuir todo el uso al mismo modelo.

RPC para la consola web: `/api/rpc/opencode.factory/*` (`models.*`, `agents.list`,
`profiles.*`, `work.*`, `memory.*`, `analytics.summary`, `health`).

Reglas:

- Cada agente usa el modelo de su asignación; no hay fallback silencioso.
- `model_profile_apply` valida disponibilidad, tools, contexto, listas de
  permitidos/prohibidos y presupuesto antes de tocar nada.
- Aplicar un perfil exige `confirmed=true`; el ID aplicado se guarda por
  location en `factory_meta` y se restaura al recargar el plugin.
- **Default ≠ aplicado**: el perfil por defecto es la propuesta; el aplicado es
  el que está en uso. La consola muestra ambos.
- Cambiar el modelo no altera permisos, prompts ni skills.

La UI de `ui/` permite sincronizar el catálogo, editar perfiles, asignar modelos
por rol, aplicar con confirmación y ver el modelo activo y el del perfil. La
lógica de negocio está en `tools/factory/mam-db.ts` y `tools/factory/mam.ts`.

## Skills por agente

Cada agente declara reglas `skill` en su frontmatter: `*` denegado y solo se
permiten las skills de su rol. Los agentes de la fábrica permiten `factory-*` y
`context7-mcp`; `tech-writer` añade `docx`, `pdf`, `pptx` y `xlsx`; el resto no
carga skills que no necesita. Las skills globales no permitidas no se listan en
la sesión del agente y no gastan contexto.

## Modelos por rol y cómo cambiarlos

| Agente | Rol | Modelo por defecto |
|---|---|---|
| `factory` | Orquestador y programador | `opencode-go/deepseek-v4.1-flash` |
| `security-reviewer` | Revisión de seguridad | `opencode-go/glm-5.3-flash` |
| `code-reviewer` | Diseño, errores y mantenibilidad | `opencode-go/claude-haiku-5-5` |
| `qa-engineer` | QA adversarial y tests | `opencode-go/minimax-m3` |
| `helper` | Segunda opinión y documentación | `opencode-go/glm-5.3-flash` |
| `researcher` | Información cambiante fuera de docs | `opencode-go/deepseek-v4.1-flash` |
| `plan-reviewer` | Revisión del plan por fases (solo lectura) | `opencode-go/claude-haiku-5-5` |
| `implementer` | Tarea pequeña aislada en su worktree | `opencode-go/glm-5.3-flash` |
| `product-analyst` | Requisitos y criterios verificables | `opencode-go/glm-5.3` |
| `architect` | Diseño, contratos y ADR | `opencode-go/glm-5.3` |
| `tech-writer` | Documentación y runbooks | `opencode-go/glm-5.3-flash` |
| `devops-engineer` | Docker, CI/CD y rollback | `opencode-go/glm-5.3` |

En el modo por fases, `subtask_run` puede fijar otro modelo por tarea y
`review_run`/`phase_close` eligen el revisor por familia: un revisor nunca usa
la misma familia que el autor. El ruteo vive en `tools/factory/routing.ts`.
Kimi K2.7 no está en el ruteo normal; solo se usa como escalado manual para bugs
o arquitectura compleja.

Para cambiar un modelo, edita `model:` en el frontmatter del agente:

```yaml
---
description: Revisor de seguridad...
mode: subagent
model: tu-proveedor/tu-modelo
---
```

`factory_doctor` compara los modelos con `EXPECTED_AGENTS` en
`tools/factory/doctor.ts`. Si cambias un modelo y no actualizas esa lista,
verás un `warn` (no un error). Actualízala o acepta el aviso.

Los modelos deben existir en tu configuración de OpenCode. Los revisores son de
solo lectura y solo tienen permiso para `read` y `review_submit`; el orquestador
tiene `review_submit` denegado. En el modo por fases, `implementer` solo puede
leer y editar dentro de su worktree: no tiene shell, no lanza subagentes y no
puede commitear; `subtask_run` hace el commit controlado y rechaza cualquier
archivo fuera de `files_owned`.

## Qué ejecuta y qué permisos usa

| Tool | Qué ejecuta | Permiso / efecto |
|---|---|---|
| `project_detect` | Comandos de versión y lectura de manifiestos. | Sin escritura. |
| `run_checks` | `install`, `lint`, `typecheck`, `test`, `build` del perfil. | `shell`; pide permiso y aplica timeout. |
| `run_gates` | Las mismas compuertas más cobertura, seguridad, dependencias, etc. | `shell`; registra evidencia en `gate_runs`. En `baseline` exige `confirmed` y la autorización `factory.baseline`. |
| `security_scan` | `semgrep`, `gitleaks`, `osv-scanner`, `trivy`. | `shell`; offline por defecto; resultados en archivo temporal privado; online solo si se pide. |
| `git_branch` | `git switch` / `git switch -c`. | `shell`; rechaza ramas protegidas. |
| `git_commit` | `git add` y `git commit`. | Acción `git.commit`; solo rama no protegida; sin push. |
| `review_submit` | Escritura en `review_runs`. | Solo revisores; el orquestador no puede. |
| `task_close` | Lectura git, escritura en `tasks` y `closure_report`. | Sin push; exige gates, revisiones, memoria y evidencia. |
| `plan_create`, `plan_update`, `plan_status` | Plan por fases en PostgreSQL. | Sin shell; valida el grafo antes de insertar. |
| `plan_validate`, `plan_review` | Validación determinista y revisión del plan por severidad. | `plan_review` lanza un subagente de solo lectura; `exhausted` pide decisión humana. |
| `plan_update` | Aprueba con deuda o waiver, corrige/revalida o cancela. | `confirmed=true`; `CRÍTICO` no se puede waivear. |
| `subtask_run` | Crea worktree en `~/.local/share/opencode/worktrees/<proyecto>/`, rama y sesión `implementer`. | `git.worktree`; valida el diff contra `files_owned`. |
| `review_run` | Lanza revisores y exige `review_submit`. | Sesiones de solo lectura; modelos de otra familia. |
| `subtask_integrate` | `git merge --no-ff` en la rama de integración. | Solo `factory/integration/<proyecto>`; aborta conflictos. |
| `phase_close`, `plan_resume` | Cierre de fase y reconciliación de sesiones/worktrees. | `phase_close` exige gate, revisiones, memoria y `confirmed` en `supervised`. |
| `model_catalog_sync`, `model_catalog_list`, `agent_catalog_list` | Sincronización y lectura del catálogo MAM. | Sin shell; escribe `factory_models` y `factory_agent_catalog`. |
| `model_profile_*`, `mam_status` | Perfiles, validación, aplicación y resumen. | `model_profile_apply` transforma agentes por location; exige `confirmed=true`; audita en `factory_audit_events`. |
| `factory_agents_*` | Selección de agentes manual/híbrida/auto y recomendación determinística. | `factory_agents_apply` actualiza las reglas `subagent` de la sesión; exige `confirmed=true`. |
| `budget_list`, `budget_set`, `executions_list`, `model_history` | Presupuestos, execution log y evaluación de modelos. | `budget_set` exige `confirmed=true`; las reservas/liquidaciones de `subtask_run`/`review_run` son atómicas en PostgreSQL. |
| `factory_doctor` | `--version` de escáneres, consultas a PostgreSQL y worktrees. | Sin escritura. |
| `memory_*` | PostgreSQL + Ollama, si `opencode-memory` está instalado. | `memory_upsert` decide NOOP/UPDATE/CREATE; `memory_consolidation_apply` exige `confirmed=true` y aprobación si hay conflictos o baja confianza. |

Detalles:

- **Shell:** las tools que ejecutan comandos llaman a `ctx.permission.assert`
  antes de lanzarlos. Los comandos quedan en la evidencia de la compuerta.
- **Git:** la fábrica lee rama, diff, estado y archivos. `git_commit` es el único
  camino para stagear/commitear y no funciona en `main`, `master`, `develop` ni
  en las ramas protegidas del perfil. No hace push, deploy ni operaciones
  destructivas.
- **Escáneres:** no se instalan solos. Si faltan, la compuerta lo reporta como
  `missing`, `skipped` o `error`; nunca como `pass`.
- **Red:** el modo `offline` no consulta red (Semgrep con `--metrics=off`,
  Gitleaks local, OSV offline, Trivy sin actualizar DB). El modo `online` sí
  consulta la red y lo declara. `npm ci` y el script de packs también usan red.
- **Archivos:** las tools leen el proyecto; las compuertas pueden escribir si el
  comando del perfil lo hace. `git_commit` valida que las rutas estén dentro del
  repo. Los informes se guardan en PostgreSQL.

## Compuertas

`run_gates` ejecuta, en orden de coste: `format`, `lint`, `typecheck`, `build`,
`test`, `coverage`, `security`, `dependencies`, `static`, `e2e`, `accessibility`,
`api`, `migrations` y, solo bajo petición, `mutation`/`performance`.

- `pass | fail | skipped | error`; un `skipped` siempre lleva razón y no cuenta
  como `pass`.
- `baseline` en onboarding; solo los hallazgos nuevos bloquean. La deuda previa
  se reporta aparte.
- **Una baseline solo se guarda con aprobación humana.** `run_gates` exige
  `mode: "baseline"` + `confirmed: true` y, además, pide la autorización
  `factory.baseline` en el runtime: el agente no puede concedérsela. Si se
  rechaza o no hay cliente interactivo, la baseline no se toca.
- **Sin aprobación no hay enmascaramiento.** Una línea base antigua o escrita
  sin aprobación no convierte fallos en deuda: siguen bloqueando. Para
  aceptar deuda existente, el humano aprueba una baseline nueva.
- **Al actualizar desde una versión anterior**, la baseline guardada no tiene
  aprobación: los fallos y skips previos vuelven a bloquear hasta que una
  persona apruebe una baseline. Es intencionado; no se migra sola.
- El `gate_run` de una baseline que registra fallos se guarda como `fail`, no
  como `pass`, aunque el baseline se haya guardado.
- Política por defecto: `build`, `lint`, `typecheck`, `test`, secretos y
  vulnerabilidades críticas/altas bloquean; cobertura avisa. Se puede cambiar
  por proyecto con `quality_policy_set` y confirmación explícita.
- PHP sin Xdebug/PCOV: cobertura `skipped` con razón.
- Si un escáner falla, la compuerta de seguridad es `error`, no `pass`. Los
  resultados JSON de Semgrep, OSV y Trivy se escriben en un archivo temporal
  privado (0700/0600, tope de 64 MB, borrado al terminar): nunca se parsea una
  captura recortada y un archivo ausente o ilegible cuenta como `error`.
- La compuerta `lint` usa el comando del perfil. En este repositorio es
  `npm run lint` (Biome sobre `tools/`, `plugins/factory/` y `ui/`); Biome es una
  dependencia de desarrollo de la raíz y no se usa al ejecutar la fábrica.
- La compuerta de seguridad separa hallazgos **publicables** (índice y cambios
  pendientes) de **locales** (ignorados por git). Por defecto ambos bloquean;
  `quality.security.local_findings: "report"` hace que los locales solo se
  reporten, y cambiarlo exige aprobación humana (`factory.scan_scope`). En este
  repositorio está activado `report`; el valor global por defecto sigue en
  `block`. Ver `SECURITY.md` §Alcance del escaneo.
- Los comandos internos (git, escáneres, doctor) se ejecutan con `runArgv`, sin
  shell. `runCommand` conserva el shell solo para comandos configurados por el
  humano en el perfil o los overrides de `run_checks` (que pasan por
  `looksLikeSecret` + `permission.assert`); ver `SECURITY.md` §Ejecución de
  comandos.
- Si un repo no define `lint` y la política lo marca bloqueante, el `skipped`
  bloquea el cierre: se aprueba una baseline o se ajusta la política con
  `quality_policy_set`. No se usa la baseline para fingir que existe lint.

## Informe de cierre, tokens y coste

`task_close` guarda en `tasks.closure_report`:

- compuertas con estado, evidencia y razón de skip;
- criterios de aceptación con evidencia;
- revisiones con modelo, veredicto y bloqueantes;
- aplicabilidad de seguridad calculada del diff y justificación si la hay;
- memoria, riesgos residuales y waivers;
- uso de tokens y coste por modelo.

El uso sale de la sesión de OpenCode. Si el proveedor reporta coste > 0 se usa
tal cual; si no, se estima con el catálogo de modelos en USD por millón de
tokens. El coste del orquestador es acumulado y puede incluir otras tareas. No
es una factura. La fórmula está en `plugins/factory/README.md`.

## Limitaciones conocidas

- **Variabilidad de los revisores.** El mismo benchmark y el mismo prompt pueden
  dar resultados distintos entre ejecuciones. En el benchmark externo de 8
  módulos, GLM dio 6/8 en una pasada y 8/8 en otra; Kimi 7/8 y GPT 4/8 + una
  sospecha. No son resultados deterministas.
- **Benchmark pequeño.** Ocho módulos, un solo repo y pocas ejecuciones por
  modelo, sin repetición sistemática. Sirve para comparar tendencias, no como
  estudio estadístico.
- **E2E, accesibilidad y migraciones** están implementadas pero no se han
  probado a fondo en proyectos reales. Sin comando configurado quedan
  `skipped`; no equivalen a una validación completa.
- **Cobertura PHP** sin Xdebug/PCOV queda `skipped` con razón. El resto de
  compuertas sigue funcionando; la cobertura no se inventa.
- **Seguridad desde el diff** es heurística: puede marcar de más (falso
  positivo) o de menos (falso negativo). Si el diff toca superficie sensible y
  se omite la revisión, queda una justificación guardada, pero la decisión
  sigue siendo humana.
- **Coste estimado:** precios de catálogo, sin descuentos horarios ni
  promociones; los tokens de razonamiento se facturan a precio de salida.
- **`opencode-memory` no incluido:** sin ese plugin no existen las tools de
  memoria. `factory_doctor` avisa (dos tablas y el plugin) y `task_close` no
  puede cerrar; las compuertas y revisiones sí funcionan. Instálalo aparte o
  adapta el cierre.
- **Modo por fases validado en un proyecto sintético**, no en proyectos reales
  grandes: dos tareas paralelas, gates, revisiones, integración y cierre de fase.
  Los casos de edición fuera de `files_owned`, doble fallo del implementer,
  ciclos de dependencias y sesión interrumpida están cubiertos por la validación
  determinista y `plan_resume`, pero no sustituyen una prueba de campo.
- **Plan reviewer con dos rondas normales.** Si no converge, `plan_review`
  devuelve `exhausted` y el usuario decide (`approve_with_waiver`,
  `fix_and_revalidate` o `cancel`); una tercera ronda exige `confirmed=true`.
- **Worktrees en disco.** Cada tarea crea un `git worktree` en
  `~/.local/share/opencode/worktrees/<proyecto>/`; si se interrumpe,
  `plan_resume` y `factory_doctor` detectan worktrees huérfanos, ausentes o con
  `.git` roto, pero la limpieza final es manual.
- **Coste por fase estimado.** `phase_close` agrega tokens y coste de las
  sesiones registradas; si el proveedor no reporta precio, la cifra es una
  estimación de catálogo, no una factura.
- **Probado en Linux** (CachyOS/Arch). No se ha validado en macOS ni Windows.
- **El push no es automático.** La fábrica commitea en local; publicar es una
  decisión explícita.

## Solución de problemas

Síntomas reales observados al instalar y usar la fábrica, con la causa habitual.
Si el problema no está aquí, abre un issue con el resultado de `factory_doctor`
**sin secretos ni rutas personales** (ver `CONTRIBUTING.md`).

| Síntoma | Causa probable | Qué hacer |
|---|---|---|
| `git clone` falla porque el destino ya existe | `~/.config/opencode` ya estaba creado | Mover el directorio a un backup y volver a clonar. Copiar encima no basta. |
| OpenCode no ve las tools ni los cambios | El servicio seguía corriendo con la configuración anterior | Reiniciar el servicio de OpenCode, no solo abrir otra ventana. |
| `factory_doctor` avisa de `memories`, `capture_state` o `opencode-memory` | El plugin de memoria no está instalado | Instalarlo aparte o crear tablas compatibles. Las compuertas funcionan igual; `task_close` no cierra. |
| `task_close` rechaza el cierre | Compuertas no verdes, revisiones sin `review_submit`, memoria ausente o evidencia incompleta | Revisar el informe de cierre que devuelve la tool; un `skipped` bloqueante necesita waiver explícito. |
| La consola devuelve `401` | Falta `OPENCODE_PASSWORD` o `service.json`, o la contraseña no es la del servidor de OpenCode | Configurar la contraseña del servidor; la del login de la consola es otra variable. |
| La consola no pide login | No hay contraseña configurada | Definir `FACTORY_UI_PASSWORD` o `FACTORY_UI_REQUIRE_AUTH=1`. |
| La consola no arranca en `4173` | El puerto ya está ocupado (dev y producción usan el mismo) | Parar el otro proceso o cambiar `FACTORY_UI_PORT`. |
| Semgrep aparece como `missing` | El binario no está en `PATH`; los packs tampoco se descargan solos | Instalarlo aislado (`uv tool install semgrep` o `pipx install semgrep`, sin `sudo`), comprobar `semgrep --version` en la sesión que arranca OpenCode y ejecutar `scripts/fetch-semgrep-packs.sh`. |
| `lint` queda `skipped` y bloquea el cierre | El perfil del proyecto no define comando de lint y la política lo considera bloqueante | Definir el comando con `project_profile_set`; en este repo es `npm run lint`. No se aprueba una baseline para ocultar la ausencia de lint. |
| `run_gates` rechaza `mode: "baseline"` | Falta `confirmed: true` o el humano rechazó la autorización `factory.baseline` | Pedir aprobación explícita. La línea base no se modifica sin ella y la deuda previa no se enmascara. |
| La compuerta de seguridad da `error` con `sin resultado estructurado legible` | El escáner no escribió su JSON, superó el tope de 64 MB, faltó espacio en el temporal o murió por timeout | Un resultado ausente o ilegible es `error`, nunca `pass`. Ejecutar el escáner a mano y revisar `/tmp` y los permisos. |
| La compuerta de seguridad marca secretos que no están versionados | `gitleaks` escanea el árbol de trabajo, no el índice, y encuentra copias locales ignoradas | Comportamiento actual (P2-10): limpia o mueve esas copias. La política para separar snapshot publicable y archivos locales está en `SECURITY.md` y requiere autorización. |
| `run_gates` falla en `test` con `Vitest failed to find the current suite` | El perfil del proyecto apunta a un comando de test que no es el del repo | En este repo: `npm --prefix ui run test`. Corregir el comando con `project_profile_set`. |
| Worktrees huérfanos o con `.git` roto | Una tarea se interrumpió | `plan_resume` y `factory_doctor` los detectan; la limpieza final es manual. |
| Cobertura en PHP aparece como `skipped` | No hay Xdebug ni PCOV | Instalar la extensión o aceptar el skip documentado. |

## Desinstalación

La fábrica base y el modo por fases se desinstalan restaurando el backup previo
y, solo si no necesitas los datos, revirtiendo las migraciones en orden inverso.
Los pasos completos —incluido el SQL de reversión de la 005 y la 004, el borrado
de las tablas de la 006-009, la migración manual 010 y la limpieza de
worktrees— están en `docs/orchestration.md` §8 y en
`plugins/factory/README.md`. Haz un backup verificado antes de borrar datos.

## Seguridad y datos

- No se versionan `secrets/`, `service.json`, `.env`, claves, backups,
  `node_modules`, packs de Semgrep ni `plugins/opencode-memory/`.
- `opencode.json` es local y está en `.gitignore`; la plantilla versionada es
  `opencode.example.json`.
- Antes de publicar se ejecuta `gitleaks` sobre el historial completo y sobre el
  árbol exacto. Los resultados están en `SECURITY.md`.
- Si haces público el repo, revisa las rutas locales y rota cualquier credencial
  que hayas usado en pruebas.

## Documentación

| Documento | Contenido |
|---|---|
| `docs/factory-charter.md` | Carta de gobierno: misión, pipeline, roles, evidencias, aprobación humana. |
| `docs/factory-brain/GUIA-entrada-proyectos.md` | Entrada a proyectos (`fabrica`): agentes por cupo, chats, skills, Brain y cierre. |
| `docs/factory-brain/GUIA-uso-diario-tres-runtimes.md` | Cola multi-runtime: encolar, reclamar, entregar, revisar e integrar. |
| `docs/factory-brain/GUIA-servicio-cola.md` | Servicio persistente de la cola (`factory servicio`, systemd): pausa, prioridad, permisos de integración, recuperación tras reinicio y métricas. |
| `docs/factory-brain/propuestas/ADR-002-tres-runtimes.md` | Decisión: varios runtimes sobre un cerebro compartido, cuota y relevo. |
| `docs/factory-brain/propuestas/ADR-001-ruteo-hibrido-chatgpt-go.md` | Decisión: ruteo de modelos entre suscripciones y proveedores. |
| `docs/factory-brain/IMPLEMENTACION-*.md` | Evidencia de implementación: pruebas, E2E reales y límites conocidos. |
| `docs/factory-brain/DEEPSEEK-offpeak.md` | DeepSeek directo solo en horas valle. |
| `docs/orchestration.md` | Modo por fases: esquema, worktrees, coste y desinstalación. |
| `docs/factory-console.md` | Consola web: arranque, acceso, seguridad y operación. |
| `docs/factory-console-roadmap.md` | Hoja de ruta de la consola. |
| `docs/plan-review-rules.md` | Severidades y rondas del `plan-reviewer`. |
| `docs/validation-stage-d.md` | Validación de casos de borde, paralelismo y fusión. |
| `docs/skills-import.md` | Origen y licencias de las skills importadas (locales). |
| `docs/skills-opportunities.md` | Qué partes podrían publicarse como skills reutilizables y con qué límites. |
| `docs/factory-update-review.md` | Auditoría del paquete `Factory-update` y qué se absorbió. |
| `docs/open-source-audit.md` | Auditoría técnica del repositorio: hallazgos P0-P3 y evidencia. |
| `CONTRIBUTING.md` | Issues, pull requests, pruebas, estilo y licencia de las aportaciones. |
| `COMMERCIAL.md` | Modelo open source y servicios profesionales opcionales. |
| `SECURITY.md` | Auditoría de seguridad del repositorio y reporte responsable. |
| `scripts/factory-check-publico` | Comprueba un árbol antes de publicarlo: secretos, nombres privados de una lista local, rutas del home y symlinks. |
| `THIRD-PARTY.md` | Dependencias, licencias y restricciones de redistribución. |

## Servicios profesionales

El software es libre y gratuito, y MIT ya permite usarlo comercialmente. Si
prefieres delegar la puesta en marcha o la adaptación, hay servicios opcionales
de instalación, integración, personalización, formación, mantenimiento y soporte.
No son necesarios para usar el proyecto y no añaden restricciones a la licencia:
ver [`COMMERCIAL.md`](COMMERCIAL.md).

## Contribuir

Las reglas están en [`CONTRIBUTING.md`](CONTRIBUTING.md): un PR por asunto, rama
`factory/<slug>`, pruebas ejecutadas y Conventional Commits. Las aportaciones
aceptadas se publican bajo MIT; no se pide cesión de copyright. Para
vulnerabilidades, sigue [`SECURITY.md`](SECURITY.md) y no abras un issue público.

## Atribuciones

Ver `THIRD-PARTY.md`. No se redistribuyen packs de Semgrep (Semgrep Rules
License v1.0) ni plugins de terceros sin licencia clara.

### Créditos opcionales

Si usas este proyecto en tu propio software, se agradece una mención o un enlace
al repositorio original. **Es una cortesía, no una condición de la licencia
MIT**: no crea obligaciones adicionales.

- Proyecto original: <https://github.com/Dinosurus1/fabrica-opencode>

Gracias por usarlo.

## Licencia

MIT. Copyright (c) 2026 Dinosurus. Ver `LICENSE`.
