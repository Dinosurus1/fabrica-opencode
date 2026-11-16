# Auditoría de seguridad del repositorio

Fecha de la auditoría base: 2026-11-06. Ampliación del modo por fases:
2026-11-09. Alcance: archivos versionados, archivos nuevos del modo por fases e
historial git completo.

## Resultado

- `git ls-files`: solo configuración, agentes, skills, tools, migraciones y el
  plugin `factory`. No incluye `secrets/`, `service.json`, backups, packs de
  Semgrep, `node_modules` ni `plugins/opencode-memory`.
- `gitleaks git . --redact`: **sin hallazgos** en el historial completo.
- `gitleaks dir` sobre un `git archive HEAD`: **sin hallazgos** en el snapshot
  exacto que se publica.
- `gitleaks dir . --redact`: 3 hallazgos en archivos **no versionados**:
  - `service.json`: contraseña local (`generic-api-key`). Excluido por `.gitignore`.
  - `plugins/factory/rules/packs/default.yml`: dos fixtures de reglas
    (`private-key` y `slack-webhook-url`). Packs excluidos y descargados aparte.

## Revisión manual de configuración

- `opencode.json`: es local y está excluido. La plantilla versionada
  `opencode.example.json` no contiene claves ni rutas personales: usa
  `{env:ROCM_MCP_DIR}` y `{env:CONTEXT7_TOKEN}`. Si prefieres un archivo para el
  token, cambia el header a `Bearer {file:./secrets/context7-token}`; ese
  archivo está fuera del repositorio. Los MCP `rocminfo` y `amd-smi` son
  comandos locales sin credenciales.
- `cli.json`: preferencias de interfaz, sin secretos.
- `service.json`: contiene una contraseña local; nunca se versiona.
- `secrets/context7-token`: token local; nunca se versiona.
- `plugins/opencode-memory/`: excluido. La copia local no declara autor ni
  licencia verificable. El paquete npm homónimo es MIT
  (<https://github.com/shuans/opencode-memory>), pero no se pudo confirmar que
  esta copia sea esa distribución.
- `tools/factory/db.ts` y `plugins/factory/index.ts`: DSN local de desarrollo sin
  contraseña (`postgres://opencode@127.0.0.1:5433/opencode_memory`),
  sobreescribible con `FACTORY_DATABASE_URL` o `OPENCODE_MEMORY_DATABASE_URL`.
- `package-lock.json`: solo URLs del registry de npm.
- Packs de Semgrep: cabecera `Semgrep Rules License v1.0`
  (<https://semgrep.dev/legal/rules-license>); no se redistribuyen. Se descargan
  con `scripts/fetch-semgrep-packs.sh`.

## Modo por fases (2026-11-09)

Archivos nuevos revisados: `agents/implementer.md`, `agents/plan-reviewer.md`,
`tools/factory/{plan,plan-db,plan-review,subtasks,phase,scheduler,routing,paths}.ts`,
`plugins/factory/migrations/004_orchestration.sql` y `docs/orchestration.md`.

- `gitleaks dir . --redact` sobre el árbol de trabajo (incluye los archivos
  nuevos): **5 hallazgos, todos en archivos no versionados y ya conocidos**:
  `service.json`, dos fixtures de `plugins/factory/rules/packs/default.yml` y las
  dos copias del backup `backups/orchestration-20261109-220346/`. Ninguno está
  en el código de la fábrica ni se publica.
- `grep` manual de DSN con contraseña, claves privadas y tokens: **sin
  hallazgos** en agentes, tools, plugin, docs, skills y README.
- Las migraciones 004 y 005 son aditivas: crean tablas de plan, añaden
  `tasks.author_model`, la severidad por ronda y el estado `exhausted`; no
  modifican `memories` ni `capture_state`.
- No se guardan secretos en `plans`, `plan_tasks`, `subtask_runs` ni
  `phase_closures`. Los prompts pasan rutas y diffs, no credenciales.

### Aislamiento de subagentes

- `implementer` arranca con una política de sesión que solo permite `edit`
  dentro de `${worktree}/**` y `external_directory` sobre ese worktree; shell,
  subagentes y `review_submit` quedan denegados. Además, `subtask_run` compara
  el diff real con `files_owned` y rechaza la tarea si toca algo fuera. Son dos
  capas independientes: aunque una sesión saltara la política, el diff no se
  integra.
- `plan-reviewer`, `code-reviewer`, `security-reviewer` y `qa-engineer` son de
  solo lectura y no reciben permiso de edición. El orquestador tiene
  `review_submit` denegado para que no pueda aprobar su propio trabajo.
- Los worktrees viven fuera del repo, en
  `~/.local/share/opencode/worktrees/<proyecto>/`. `factory_doctor` los audita,
  detecta `.git` roto y `plan_resume` reconcilia los que quedan huérfanos.
- `subtask_integrate` aborta si la rama toca archivos fuera de `files_owned` y
  solo fusiona en `factory/integration/<proyecto>`; nunca en `main`, `master` ni
  `develop`.

### Datos y limpieza

- Los planes, tareas, revisiones y cierres se guardan en PostgreSQL. Al
  desinstalar, revierte las migraciones 005 y 004 en ese orden, solo después de
  hacer backup y de confirmar que no necesitas esos datos; el SQL está en
  `docs/orchestration.md` §8.
- Los worktrees y ramas de tareas se eliminan a mano tras integrar. No borres
  `memories` ni `capture_state`: son datos del plugin de memoria, no de la
  fábrica.

## Endurecimiento de compuertas (2026-11-16)

Dos cambios de comportamiento, con pruebas unitarias:

- **Línea base con aprobación humana.** `run_gates({ mode: "baseline" })` exige
  `confirmed: true` y una autorización `factory.baseline` en el runtime de
  permisos (`agents/factory.md` la declara como `ask`). Sin aprobación no se
  escribe la baseline. Además, una baseline guardada sin `approval.via ===
  "permission"` (incluidas las antiguas) **no enmascara** deuda: los fallos
  siguen bloqueando. Se guarda el resumen anterior y el `gate_run` de baseline
  con fallos se registra como `fail`.
- **Un fallo sin hallazgos de deuda no se enmascara.** Si la compuerta falla y
  no hay ningún hallazgo emparejado con la baseline (por ejemplo, un error de
  salida no parseable), la deuda no tiene evidencia y sigue bloqueando. Tampoco
  se enmascara si la salida se recortó (`truncatedFindings`), porque no se puede
  demostrar que lo de fuera del recorte sea deuda.
- **Resultados de escáneres en archivos privados.** Semgrep, OSV-Scanner y Trivy
  escriben su JSON en un directorio temporal `0700` con archivo `0600`, tope de
  64 MB y borrado en `finally`. El parser lee el archivo completo; nunca la
  captura recortada de 64 KB que se envía al modelo. Un archivo ausente,
  truncado, ilegible o un JSON inválido cuentan como `error`, no como `ok`.

Pruebas: `npm --prefix plugins/factory test` (46 casos: resultado grande,
tope, timeout, código de salida, archivo preexistente, symlink, JSON inválido,
argv sin shell con espacios/comillas/metacaracteres, cancelación, NUL,
aprobación de baseline, recorte de hallazgos, superficie de escritura,
resolución de binarios en `~/.local/bin` y clasificación publicable/local con
su política). La integración continua ejecuta lint, tipos y pruebas sin
PostgreSQL ni OpenCode.

## Hallazgos de escáneres al 2026-11-16

Resultado **sin exponer contenido**: se listan archivos y reglas, no valores.

### Semgrep: 4 hallazgos medios y 1 excepción revisada

Instalado con `uv tool install semgrep` (1.185.0, aislado en
`~/.local/share/uv/tools/semgrep`, sin `sudo`) y ejecutado con los 10 packs
vendorizados y `rules/semgrep.yml`.

| Archivo | Severidad | Regla | Lectura |
|---|---|---|---|
| `tools/factory/paths.ts:151` | media | `detect-non-literal-regexp` | El glob se construye carácter a carácter con `escapeRegExp`; los comodines se traducen a `[^/]*`. Falso positivo. |
| `ui/src/lib/handoff.ts:103` | media | `detect-non-literal-regexp` | El nombre de sección pasa por `escapeRegExp` y viene de una lista fija. Falso positivo. |
| `ui/src/components/sessions/Forms.tsx:105` | media | `detect-non-literal-regexp` | `new RegExp(field.pattern)` valida un formulario del servidor local; el patrón no es del usuario remoto. Riesgo bajo. |
| `ui/src/pages/Memory.tsx:618` | media | `raw-html-format` | Falso positivo sobre JSX: no hay `dangerouslySetInnerHTML` en la consola. |

**Excepción revisada (`nosemgrep`)**: `tools/factory/exec.ts` conserva
`spawn(..., { shell: true })` en `runCommand` porque ejecuta comandos que un
humano configura en el perfil (`run_gates`, `run_checks`). Antes de ejecutarlos
se comprueba `looksLikeSecret` y se pide `permission.assert` con acción
`shell`; los valores que interpola la fábrica pasan por `shellQuote`. El camino
sin shell es `runArgv`, usado por git, los escáneres y el doctor. La supresión
es de una sola línea y está justificada en el código; ver «Ejecución de
comandos».

Los 6 hallazgos medios de `.github/workflows/ci.yml`
(`github-actions-mutable-action-tag`) se corrigieron fijando
`actions/checkout` y `actions/setup-node` al commit SHA de v4.4.0.

Total de la compuerta al 2026-11-16: 27 hallazgos; **12 publicables y 15
locales**. Por severidad: 5 altos, todos locales (Gitleaks), y 22 medios. Los
12 publicables son medios de Semgrep (4), OSV (4) y Trivy (4); ninguno bloquea
por la política de severidades.

### Gitleaks: 5 hallazgos, 0 en archivos versionados

| Archivo | Estado | Regla | Lectura |
|---|---|---|---|
| `service.json` | no versionado, ignorado | `generic-api-key` | Contraseña local del servidor de OpenCode. Es una credencial real, pero no se publica ni está en el historial (`gitleaks git` sin hallazgos). Si ese archivo se compartió alguna vez, hay que rotarla. |
| `plugins/factory/rules/packs/default.yml` | no versionado, ignorado | `private-key`, `slack-webhook-url` | Fixtures de las reglas de Semgrep descargadas por script; no son credenciales. |
| `backups/orchestration-20261109-220346/.../default.yml` | no versionado, ignorado | las mismas dos | Copia de seguridad local de los packs. |

Ninguno está en el índice de git. El escaneo del árbol de trabajo los ve porque
Gitleaks no respeta `.gitignore`.

### Trivy: 14 hallazgos medios, 0 críticos o altos

- **12 = 2 avisos × 3 lockfiles.** `glob@10.5.0`/`13.0.5` (DoS por cancelación
  incompleta) y `minimatch@9.0.9`/`10.2.5` (DoS por expansión de patrones), ambos
  transitivos de `@opencode/plugin`. No son dependencias directas ni reciben
  patrones de un usuario remoto en la fábrica; el impacto práctico es bajo.
  Solo `plugins/factory/package-lock.json` está versionado; los otros dos
  lockfiles son de `plugins/opencode-memory` (ignorado) y del backup.
- **2 = fixture de Slack Webhook** en el pack de Semgrep (mismo caso que
  Gitleaks), en un directorio ignorado.

### OSV-Scanner: 4 hallazgos medios

Los mismos dos avisos (`GHSA-3g3m-2fjr-6pw4` de `glob` y
`GHSA-g3hv-75wg-m249` de `minimatch`) que Trivy, sobre
`plugins/factory/package-lock.json`. Son transitivos de `@opencode/plugin`, no
dependencias directas. Se reportan por duplicado porque dos escáneres miran el
mismo lockfile; no bloquean por severidad.

## Alcance del escaneo: publicable frente a local

La compuerta clasifica cada hallazgo por ruta:

- **Publicable**: está en el índice (`git ls-files`) o es un cambio pendiente
  (`git status --porcelain`, incluidos los archivos nuevos sin `git add`). No
  depende de `HEAD`, así que cubre lo confirmado y lo pendiente.
- **Local**: no aparece en ninguno de los dos; son archivos ignorados por git
  (secretos locales, backups, packs descargados).

Se escanea el árbol de trabajo una sola vez; la clasificación filtra la
decisión. Si no se puede construir el conjunto publicable (git falla, la salida
supera 8 MB o el humano deniega el acceso al índice), **todo se trata como
publicable** y se bloquea de más, nunca de menos.

### Política exacta

`quality.security.local_findings`:

| Valor | Efecto |
|---|---|
| `block` (por defecto) | Todos los hallazgos cuentan. Un alto local bloquea, como hasta ahora. |
| `report` | Solo los publicables deciden el bloqueo. Los locales se cuentan y aparecen en la evidencia; `security_scan` los sigue listando por archivo y regla, sin contenido, y no bloquean. |

Cambiarla es una reducción del alcance bloqueante y **requiere autorización
humana**: `project_profile_set` exige `confirmed: true` y pide el permiso
`factory.scan_scope` (declarado `ask` en `agents/factory.md`). Sin esa
autorización el perfil no se modifica. No se añaden exclusiones generales a
`.gitleaksignore`.

**Estado en este proyecto**: `report` está activado por decisión humana
(2026-11-16). Los 15 hallazgos locales se siguen contando y listando, pero no
bloquean; los publicables sí. El valor por defecto global sigue siendo `block`.
Con `report`, la compuerta `security` queda sin bloqueantes reales: los 4
publicables restantes son medios (que no bloquean por política) y el alto de
`runCommand` está en la excepción revisada.

## Ejecución de comandos

La fábrica tiene dos caminos separados:

- `runArgv(ejecutable, args)`: `spawn` con `shell: false`. Los argumentos
  llegan literales; espacios, comillas y metacaracteres no se reinterpretan.
  Lo usan git, Semgrep/Gitleaks/OSV/Trivy, `factory_doctor` y las compuertas
  internas. Es el camino preferido.
- `runCommand(comando)`: `spawn` con `shell: true`, solo para comandos que un
  humano configura como cadena en el perfil (`run_gates`, `run_checks`) o para
  la cadena interna de `php -l`, donde cada ruta pasa por `shellQuote`.

Ambos caminos conservan timeout con SIGKILL al grupo, captura acotada (con
marca `captureTruncated` para que una compuerta no la confunda con salida
completa), volcado privado (`0600`, `wx`) y cancelación por `AbortSignal`. La
redacción de secretos la aplican los consumidores con `redact()`/`tail()` antes
de devolver texto al modelo. Antes de lanzar un comando de perfil se exige
`permission.assert` con acción `shell`; no hay interpolación de texto del modelo
en `runCommand`.

Riesgo residual de la excepción: si un futuro llamador pasa a `runCommand` una
cadena construida con entrada no confiable sin `shellQuote`, el shell la
interpretaría. La mitigación es de código: los únicos llamadores actuales son
los dos puntos de entrada auditados y la cadena de PHP; cualquier uso nuevo
debe preferir `runArgv`.

`run_checks` permite además overrides de comando enviados por el llamador. Es
un camino preexistente al shell, pero pasa por `looksLikeSecret` y por
`permission.assert` interactivo antes de ejecutarse; no se trata de un comando
de perfil guardado. Si el runtime guarda la aprobación, el comando idéntico
puede reutilizarse, igual que un comando de perfil.

Excepción de rollback: `git merge --abort` se ejecuta sin un `permission.assert`
nuevo. Solo corre tras un `git merge --no-ff` que sí pasó por el helper con
permiso, sobre un checkout principal comprobado limpio; su código de salida se
reporta. Si la aprobación se denegara en ese punto, un prompt no debería dejar
el repositorio en conflicto.

## Semgrep

Instalado en este equipo de forma aislada con `uv tool install semgrep` (sin
`sudo`). El binario queda en `~/.local/bin`, que no siempre está en el `PATH`
del servicio: la fábrica también lo busca en `~/.local/bin` y `~/bin`, y usa la
ruta absoluta al construir el comando. `factory_doctor` comparte esa resolución
y lo reporta `ok` (1.185.0). Los 10 packs se descargan con
`scripts/fetch-semgrep-packs.sh`. Si el binario falta, la compuerta `security`
se queda en `error` y así se reporta.

## Skills de Anthropic (2026-11-10)

Se probaron 19 skills de `anthropics/skills` (commit
`2c5958ecac7cee2b583967a2c4981d0f4a75c579`). **No se versionan**: quedan en
`~/.local/share/opencode/skills-local/anthropic/` y el repo solo conserva las
skills propias `factory-*`.

- `gitleaks dir` sobre el zip extraído: **0 hallazgos**.
- Licencias: 14 Apache-2.0 con `LICENSE.txt`; `docx`, `pdf`, `pptx` y `xlsx`
  son source-available y **no redistribuibles**; `doc-coauthoring` no trae
  licencia. Ver `THIRD-PARTY.md` y `docs/skills-import.md`.
- No se importaron secretos, `.env`, claves ni credenciales.
- Las skills con ID en conflicto con skills integradas (`docx`, `pdf`, `pptx`,
  `xlsx`, `skill-creator`) se renombraron a `anthropic-*` en local; no se
  versionan.
- La importación no instala dependencias. `docs/skills-import.md` lista las que
  cada skill declara.

## Reportar una vulnerabilidad

Este repositorio es público y no tiene un programa de recompensas. Si encuentras
un fallo de seguridad:

1. **No abras un issue público.** Un issue con pasos de explotación deja a
   cualquiera expuesto mientras se corrige.
2. Usa el reporte privado de vulnerabilidades de GitHub (*Security → Report a
   vulnerability*) en
   <https://github.com/Dinosurus1/fabrica-opencode/security/advisories/new>. Si
   no está disponible, escribe en privado al mantenedor desde su perfil:
   <https://github.com/Dinosurus1>.
3. Incluye: componente afectado (`tools/factory`, `plugins/factory`, `ui/`,
   `agents/`, `skills/`, `scripts/`), impacto, pasos para reproducirlo y, si
   puedes, una mitigación.

No hay plazos garantizados de respuesta ni compensación económica. Se agradece
la divulgación coordinada: se avisa cuando hay una corrección o una decisión
documentada.

## Antes de hacer público

Estado a 2026-11-16: el repositorio ya es público y la licencia es MIT.

1. Licencia: decidida (MIT en `LICENSE`); los créditos opcionales se movieron a
   `README.md` para no mezclarlos con el texto de la licencia.
2. Revisar la plantilla `opencode.example.json` y decidir si se publica tal cual
   o con los MCP de ROCm eliminados.
3. Confirmar que `service.json`, `secrets/` y los packs siguen fuera del índice.
4. Volver a ejecutar `gitleaks git . --redact` y `gitleaks dir . --redact` tras
   cualquier cambio; revisa que los únicos hallazgos sigan siendo los archivos
   no versionados conocidos.

## Restos personales en el historial publicado

Estado a 2026-11-16, rama `factory/update-charter-roles`.

- **Ruta home personal en el historial.** El commit `7929de2` añadió en
  `ui/src/lib/format.test.ts` una expectativa con una ruta home absoluta de la
  máquina de desarrollo (`/home/<usuario>/…`). El commit `ef0aadc` la sustituyó
  por `homedir()`, así que no está en el árbol actual, pero sigue siendo
  alcanzable en el historial de la rama publicada. Decisión: **no reescribir
  el historial**; el dato es un nombre de usuario, no una credencial.
- **Ejemplo de host del tailnet.** `docs/opencode-memory-local-changes.md`
  usaba un host concreto como ejemplo del filtro de privacidad. Se sustituyó
  por `mi-host.ejemplo.ts.net`; el valor anterior ya no aparece en el árbol,
  solo en el historial de `3513624`.
- No hay credenciales, tokens, `.env` ni cadenas de conexión en el historial
  publicado: `gitleaks git` sobre `origin/main..origin/factory/update-charter-roles`
  y sobre el historial completo no encuentra fugas.
- Criterio para el futuro: cualquier ruta home, correo, host del tailnet o IP
  privada que se añada a documentación o pruebas debe usar marcadores
  (`/home/<usuario>`, `mi-host.ejemplo.ts.net`, `192.0.2.10`).
