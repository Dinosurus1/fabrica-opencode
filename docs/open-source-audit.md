# Auditoría open source de `fabrica-opencode`

- **Fecha**: 2026-11-16
- **Commit auditado**: `623ae02` (`factory/update-charter-roles`, 1 commit por
  delante de `origin`); los cambios de esta auditoría viven en
  `factory/open-source-professionalization`.
- **Licencia**: MIT (`LICENSE`). Repositorio público en GitHub.
- **Alcance**: documentación, licencia, comunidad, arquitectura real, seguridad
  de la superficie sensible, coherencia entre docs e implementación y
  oportunidades de empaquetado como skills.
- **Método**: lectura del código, ejecución de los comandos de verificación que
  ya existen, `run_gates` en modo baseline y revisión estática de la superficie
  sensible. **No se ejecutaron pruebas de carga ni migraciones**; el E2E se
  ejecutó una vez como efecto de configurar `quality.e2e` y se retiró (ver
  §Pruebas ejecutadas).

## Resumen ejecutivo

El proyecto está en mejor estado del que sugiere su documentación: SQL
parametrizado en todo lo auditado, comandos citados con `shellQuote`, rutas de
worktree validadas, sin `git push` en las tools, escáneres con `--redact` y una
consola con CSP, CSRF, rate limit y comparación de secretos en tiempo constante.

Los problemas no son de implementación descuidada, sino de **garantías sin
barrera** y de **verificación ausente**:

| Prioridad | Hallazgo | Estado |
|---|---|---|
| P0 | El archivo `LICENSE` mezclaba los créditos opcionales con el texto MIT | **Corregido** |
| P1 | `run_gates({mode:"baseline"})` rearma la línea base sin confirmación y desactiva bloqueantes | **Corregido** |
| P1 | Cero pruebas en `tools/factory/` (32 archivos) y en `plugins/factory/` | **Parcial**: 46 pruebas nuevas |
| P1 | Sin CI: ninguna compuerta se ejecuta en el servidor | **Corregido** |
| P1 | El perfil del proyecto era de un proyecto sintético y su comando de test era inválido | **Corregido** |
| P1 | Desinstalación y migraciones documentadas solo en parte | **Documentado**; falta decidir si 010 entra en el runner |
| P1 | La compuerta de seguridad no podía llegar a `pass`: el JSON de Trivy se cortaba a 64 KB | **Corregido** |
| P2 | Sin lint configurado: la compuerta `lint` quedaba `skipped` | **Corregido** (Biome) |
| P2 | Semgrep no instalado: `security` quedaba en `error` | **Corregido**: instalado con `uv` y ejecutado |
| P2 | El escaneo no separaba código publicable de archivos locales | **Implementado y activado** (`report`) con aprobación humana |
| P2 | Semgrep marca `spawn-shell-true` (alto) en `exec.ts` | **Corregido**: migración a `runArgv` y excepción puntual revisada para `runCommand` |
| P2 | 12 hallazgos de refuerzo (waivers, permisos de revisores, RPC, rutas, dependencias, recorte) | Pendiente |
| P3 | 7 mejoras de portabilidad, higiene y documentación | Parcial |

La licencia, los textos de comunidad y la experiencia de instalación se
corrigieron en la primera fase. En la segunda (2026-11-16) se corrigieron
P1-1, P1-3 y P1-6 con pruebas y CI; P1-2 queda parcialmente cubierto. En la
tercera se añadió lint reproducible, se clasificaron los hallazgos de los
escáneres y se reforzó la superficie de la línea base. En la quinta se migró la
ejecución de comandos a `runArgv` sin shell, se cerró el recorte de P2-12 y se
activó `report` con aprobación humana.

## P0 — Licencia

### P0-1 · Créditos opcionales dentro de `LICENSE` (corregido)

**Evidencia**: `LICENSE` (versión previa) terminaba el texto MIT y añadía:

```text
## Credits extra (optional:)

If you use this project in your own software,
a mention or link to the original repository
would be greatly appreciated.
```

**Riesgo**: GitHub detectaba la licencia como MIT (la primera parte es
literal), pero un lector jurídico ve una condición adicional al final del
archivo de licencia. Aunque el texto se declara «optional», mezclar una
petición de atribución con el texto de MIT genera dudas sobre si la atribución
es exigible y sobre qué versión del texto aplica.

**Corrección aplicada**: `LICENSE` contiene únicamente el texto canónico de MIT
y el aviso de copyright original. Los créditos se movieron a
`README.md` §*Créditos opcionales*, con el enlace al repositorio y la frase
explícita «es una cortesía, no una condición de la licencia MIT».

**Verificación**: el archivo resultante tiene 21 líneas y termina en
`SOFTWARE.`; no hay secciones añadidas.

## P1 — Garantías y verificación

### P1-1 · `run_gates` en modo baseline sin confirmación humana

**Evidencia**:

- `tools/factory/gates.ts:901` — `const mode = input.mode === "baseline" ? "baseline" : "check";`
  Sin `confirmed`, sin acción de permiso, sin comprobación de agente.
- `tools/factory/gates.ts:939` — en baseline, toda compuerta se guarda con
  `blocking: false`.
- `tools/factory/gates.ts:954-986` — el baseline se persiste y el `gate_run` se
  registra con `status: "pass"` y `blockingFailures: []`.
- `tools/factory/gates.ts:835-845` — en modo check, `debtOnly` pone
  `blocking: false` cuando el fallo coincide con el baseline y no hay hallazgos
  nuevos.

**Impacto**: un agente puede convertir los fallos actuales (lint, test,
seguridad) en «deuda de baseline» sin aprobación y hacer que las compuertas
posteriores reporten `pass`. `task_close` y `subtask_integrate` consumen ese
estado, así que el cierre quedaría en verde. **No es teórico**: en la sesión de
auditoría, `run_gates({mode:"baseline"})` guardó un `test` en `fail` como deuda.

**Corrección aplicada (2026-11-16)**:

- Se auditó la superficie: la única ruta que escribe `baseline` es
  `run_gates` → `db.setBaseline` (`tools/factory/gates.ts`). La UI, el RPC y
  `project_profile_set` no la tocan.
- `run_gates({mode:"baseline"})` exige ahora `confirmed: true`
  (`tools/factory/baseline-policy.ts`, `baselineRequestGuard`). Sin él falla con
  instrucciones y **no** llama a ninguna compuerta.
- Además pide una autorización humana al runtime de permisos
  (`action: "factory.baseline"`, sin `save` para que vuelva a preguntar). Si se
  rechaza o no hay cliente interactivo, la baseline no se escribe. El agente no
  puede conceder ese permiso; `agents/factory.md` lo declara `ask`.
- **Fail-closed**: `applyBaseline` solo enmascara deuda si la baseline guarda
  `approval.via === "permission"`. Cualquier baseline anterior o manipulada deja
  de enmascarar. En la primera ejecución real, `lint` (skipped y bloqueante)
  volvió a `blocking: true` con la nota «deuda de baseline sin aprobación
  humana; no se enmascara». `coverageGate` también ignora la cobertura de una
  baseline no aprobada (hallazgo bajo de la revisión de seguridad).
- El `gate_run` de una baseline que registra fallos se guarda como `fail` (no
  `pass`) con la lista de fallos, y la baseline conserva el resumen anterior.
- Pruebas: `tools/factory/baseline-policy.test.ts` (6 casos: check no exige,
  baseline sin/con confirmación, tipos estrictos, aprobación manipulada,
  estado que no oculta fallos y rechazo en la capa de datos) y
  `baseline-surface.test.ts` (solo `run_gates` expone `baseline`; el contrato
  incluye `confirmed`; `project_profile_set` no acepta baseline).
- Defensa en profundidad: `db.setBaseline` valida `assertBaselineApproval`, así
  que una tool futura no puede escribir una baseline sin aprobación.

**Límite conocido**: este repositorio declara la regla de permiso y confía en
que el motor de OpenCode la evalúe; su semántica no vive aquí y no se pudo
verificar de extremo a extremo. La segunda capa (fail-closed sin aprobación)
protege incluso si el motor no preguntara.

### P1-2 · Sin pruebas para el núcleo de la fábrica

**Evidencia**:

- `tools/factory/`: 32 archivos, 15.853 líneas, sin ningún `*.test.ts` propio.
- `plugins/factory/`: 4 archivos TypeScript (1.539 líneas), sin pruebas.
- Solo `ui/` tiene pruebas: 14 archivos y 77 casos con Vitest, más 3 E2E de
  Playwright.
- No hay `package.json` en la raíz: `node --test` no encuentra un proyecto.

**Impacto**: las garantías centrales (severidad, ruteo, validación de
`files_owned`, presupuestos, normalización de rutas) no tienen regresión
automatizada. Cualquier cambio en ellas se valida solo con revisión manual y una
ejecución real.

**Recomendación**: empezar por funciones puras y baratas de probar:
`paths.ts` (`slugify`, `inside`, `isSafeBranchName`), `review-severity.ts`,
`routing.ts`, `usage.ts` (cálculo de coste) y `profile-recommend.ts`.

**Estado 2026-11-16 (parcial)**: se añadió un runner sin dependencias nuevas
(`tsc -p plugins/factory/tsconfig.tests.json` + `node --test`), un script
`npm test` y 23 pruebas (`exec`, `temp`, `baseline-policy` y superficie de
escritura de la baseline). El resto del núcleo sigue sin cobertura.

### P1-3 · Sin integración continua

**Evidencia**: `.github/` solo contiene `pull_request_template.md`; no hay
`.github/workflows/`. `project_detect` informa `ci: "GitHub Actions"` porque
infiere la plataforma por la existencia del directorio, no porque exista un
workflow.

**Impacto**: la plantilla de PR pide ejecutar `tsc` y `npm run check`, pero nada
lo comprueba. En un repositorio público, el primer PR externo puede romper el
build sin que nadie lo vea hasta el merge.

**Corrección aplicada (2026-11-16)**: `.github/workflows/ci.yml` con dos jobs
sin servicios ni secretos: `plugin` (npm ci, `tsc`, `npm test`) y `console`
(npm ci, `npm run check`). Permisos `contents: read`. El E2E y todo lo que
necesita PostgreSQL u OpenCode queda fuera a propósito y documentado en
`CONTRIBUTING.md`.

### P1-4 · Perfil del proyecto desactualizado (corregido)

**Evidencia**: antes de esta auditoría, `project_profile_get` devolvía
`name: "fabrica-v2-synth"`, `notes: "Proyecto sintético de validación de la
fábrica v2…"` y `commands.test: "node --test"`. Ese comando ejecutaba las
pruebas de Vitest fuera de su runner y producía:

```text
Error: Vitest failed to find the current suite
Error [ERR_MODULE_NOT_FOUND]: Cannot find module '.../ui/src/lib/commands'
```

**Corrección aplicada**: perfil guardado con `verified: true` y comandos
comprobados (ver §Pruebas ejecutadas). El nuevo `test` es
`npm --prefix ui run test`.

**Riesgo residual**: la línea base guardada durante la sesión de auditoría no
tiene aprobación humana, así que ya **no** enmascara deuda (P1-1). Con el lint
implementado y `test`/`typecheck`/`build` en verde no queda deuda bloqueante que
aceptar: **no es necesaria una baseline nueva**. La única compuerta roja es
`security`, y una baseline no debe usarse para ocultar un hallazgo publicable.

### P1-5 · Desinstalación y migraciones documentadas a medias

**Evidencia**:

- `README.md` §*Desinstalación*: «revirtiendo las migraciones 005 y 004 en ese
  orden», pero 006, 007, 008 y 009 crean tablas propias
  (`factory_models`, `factory_budgets`, `memory_backups`, …).
- `README.md` §*Modo por fases*: «migraciones 004, 005, 006 y 007», sin 008 ni
  009.
- `scripts/sql/010_session_handoffs.sql` y su `.down.sql` existen desde el
  commit `623ae02` y **no se mencionan** en README, `docs/orchestration.md` ni
  `plugins/factory/README.md`. Tampoco los aplica el runner de migraciones
  (`plugins/factory/migrations/` termina en 009).

**Impacto**: quien desinstale siguiendo el README deja tablas y datos en la
base; quien lea el README no sabe que existe una migración manual pendiente.
Para datos, una documentación incompleta es un riesgo real.

**Recomendación**: documentar el orden de reversión 009 → 004 (o el criterio
para conservar datos), añadir un apartado «Migración 010 (manual)» con el
comando de aplicación, el respaldo previo y el rollback, y enlazarlo desde
README y `docs/orchestration.md`.

**Corrección aplicada (documental)**: `docs/orchestration.md` §8.4 documenta
el borrado de las tablas de 006-009 con backup previo y la aplicación/rollback
manual de la 010; `README.md` §*Base de datos* y §*Desinstalación* enlazan a ese
apartado. **No se decidió** si la 010 debe entrar en el runner ni se ejecutó
ninguna migración.

### P1-6 · La compuerta de seguridad falla por truncado de la salida JSON

**Evidencia**:

- `tools/factory/exec.ts:25-32`: la salida de cualquier comando se corta a
  64 KB (`MAX_CAPTURE`) insertando `…[salida recortada]…` en el centro.
- `tools/factory/security.ts:341` ejecuta
  `trivy fs --format json …` y `security.ts:502-503` parsea el resultado como
  JSON.
- En este repositorio, el JSON de Trivy mide **613.463 bytes** (medido con
  `trivy fs --format json … | wc -c`), muy por encima del límite. El parser
  recibe el JSON cortado y responde
  `no se pudo parsear la salida JSON: Unrecognized token '…'`.
- La compuerta queda en `error` (correcto: un error no es `pass`), pero **no
  puede llegar a verde** en ningún repositorio cuyo JSON supere 64 KB.

**Impacto**: en proyectos reales, `security` bloquea el cierre de forma
permanente. El mensaje habla de «no se pudo parsear» y apunta a Trivy, no al
límite de captura, así que la causa se diagnostica mal (yo mismo la atribuí a
la versión de Trivy en la primera pasada).

**Recomendación**: para escáneres que devuelven JSON, no usar la captura
recortada: escribir la salida a un archivo temporal y parsearla, o subir el
límite solo para `security_scan` (p. ej. 16 MB) y recortar únicamente la
evidencia legible. Añadir una prueba con un JSON sintético de más de 64 KB.

**Corrección aplicada (2026-11-16)**:

- `runCommand` acepta `stdoutFile`: crea el archivo con `openSync(..., "wx",
  0600)` **antes** de lanzar el proceso (si existe, no se sobrescribe y el
  comando ni se ejecuta), vuelca stdout ahí, no lo acumula en memoria y aplica
  un tope por defecto de 64 MB; al superarlo mata el grupo de procesos y
  devuelve error. La captura en memoria sigue acotada a 64 KB para el resto de
  tools.
- `tools/factory/temp.ts`: directorio temporal `0700`, archivo `0600`, lectura
  con tope, rechazo de symlinks y de no regulares, parseo JSON con error
  explícito («JSON inválido o truncado») y borrado en `finally`.
- `security.ts`: Semgrep, OSV-Scanner y Trivy escriben su JSON en ese archivo;
  el parser lee el archivo completo. Un archivo ausente, truncado, ilegible o
  un JSON inválido se marca `error` y **nunca** `ok` con cero hallazgos. Se
  registra `outputBytes` por escáner.
- Pruebas: `tools/factory/exec.test.ts` (resultado de 200 KB completo, tope,
  timeout, exit ≠ 0, archivo preexistente, comando inexistente, captura en
  memoria) y `tools/factory/temp.test.ts` (JSON > 64 KB, JSON inválido,
  ausente, tope, symlink, permisos y limpieza). 18 casos en total.

**Verificación real**: `run_gates({ gates: ["security"] })` pasó de `error`
con `no se pudo parsear la salida JSON` a ejecutar Trivy correctamente
(`status: findings`) y devolver 23 hallazgos (5 altos de gitleaks en archivos
ignorados, 4 medios de OSV y 14 medios de Trivy en lockfiles). La compuerta
sigue en `error` **solo** porque `semgrep` no está instalado en el `PATH`
(P2-7), no por el parseo.

## P2 — Refuerzo de la superficie sensible

Salvo donde se indica, los hallazgos se confirmaron leyendo el código en esta
auditoría.

### P2-1 · `task_close` acepta waivers sin confirmación

`tools/factory/reviews.ts:447-455`: los `waivers` llegan del modelo y solo se
valida que exista uno por compuerta bloqueante `skipped`, con texto. No hay
`confirmed` ni comprobación de aprobación humana. Está documentado como escape
explícito (`skills/factory-quality-gates`), pero el escape lo puede tomar el
propio agente. **Recomendación**: `confirmed=true` cuando haya cualquier
waiver, y guardar el motivo en el informe (ya se guarda).

### P2-2 · `review_submit` no verifica al llamante en código

`tools/factory/reviews.ts:324-379` no comprueba `context.agent`. La denegación
al orquestador depende de `agents/factory.md` (`action: review_submit`,
`effect: deny`) y del motor de permisos de OpenCode, que es externo a este
repositorio. **Recomendación**: validar en la tool que el agente es uno de los
revisores y que la sesión está registrada en `review_runs` (defensa en
profundidad).

### P2-3 · Sesiones de revisores sin permisos restrictivos explícitos

`tools/factory/subtasks.ts:1086-1093` crea las sesiones de `review_run` sin el
parámetro `permissions`, mientras el implementer sí recibe un set deny-all en
`subtasks.ts:142-152`. El aislamiento de los revisores depende solo de su
frontmatter y del prompt. **Recomendación**: aplicar a los revisores un set
equivalente (`edit: deny`, `shell: deny`, `external_directory: deny`).

### P2-4 · RPC `profiles.upsert` des-aplica el perfil activo sin `confirmed`

`plugins/factory/rpc-handlers.ts:267-287`: guardar un perfil que está aplicado
lo des-aplica y audita `profile.unapply`, sin confirmación. Es coherente
invalidar el perfil al editarlo, pero rompe la invariante «mutación sensible ⇒
confirmed» que sí cumplen `profiles.apply` y `profiles.delete`.

### P2-5 · `/api/repo/status` acepta cualquier ruta absoluta

`ui/server/index.mjs:370-389`: valida que la ruta sea absoluta y exista, y
ejecuta git con `spawnSync` (sin shell, con timeout y `maxBuffer`). Está detrás
de autenticación, pero permite leer rama, último commit y archivos modificados
de cualquier repositorio del host. **Recomendación**: limitar a raíces
permitidas (proyecto seleccionado y worktrees registrados).

### P2-6 · Dependencias transitivas con avisos moderados

`osv-scanner` (offline) reportó, vía `@opencode/plugin@2.2.5`:

- `glob@10.5.0` y `glob@13.0.5` — GHSA-3g3m-2fjr-6pw4 (bypass de cancelación).
- `minimatch@9.0.9` y `minimatch@10.2.5` — GHSA-g3hv-75wg-m249 (DoS por
  amplificación).

No son dependencias directas y no se corrigen sin cambiar la versión de
`@opencode/plugin`. **Recomendación**: revisar en cada actualización de
OpenCode y no añadir `glob`/`minimatch` propios.

### P2-7 · Semgrep no instalado (corregido)

`factory_doctor` confirmaba que los 10 packs estaban vendorizados pero
`semgrep` no estaba en el `PATH`; la compuerta quedaba en `error`.

**Corrección aplicada (2026-11-16)**: instalado con `uv tool install semgrep`
(1.185.0, aislado, sin `sudo`). El shim queda en `~/.local/bin`, que no está en
el `PATH` del servicio: `security.ts` ahora busca también en `~/.local/bin` y
`~/bin` y construye el comando con la **ruta absoluta** del binario. Añadido
`security-path.test.ts` (3 casos).

**Resultado real**: Semgrep ejecuta los 10 packs + `rules/semgrep.yml` en ~20 s
y devuelve 4 hallazgos medios (`detect-non-literal-regexp` en `paths.ts`,
`handoff.ts` y `Forms.tsx`, y `raw-html-format` sobre JSX en `Memory.tsx`).
Triaje detallado en `SECURITY.md`.

**Alto `spawn-shell-true` (resuelto en la quinta entrega)**: se migraron git,
los escáneres, las compuertas internas y el doctor a `runArgv` (sin shell).
`runCommand` conserva `shell: true` solo para comandos que configura un humano
(`run_gates`, `run_checks`) y la cadena interna de `php -l`. Tras revisar los
puntos de entrada se añadió **una** excepción `nosemgrep` en esa línea, con
riesgo residual documentado en `SECURITY.md`; no se desactivó ninguna regla.

### P2-8 · Sin versionado ni changelog

No hay tags, releases ni `CHANGELOG.md`; `plugins/factory/package.json` y
`ui/package.json` están en `0.1.0` y son `private`. Para un proyecto que invita
a forks y ofrece soporte, no hay forma de decir «esta configuración es la 0.2.0»
ni qué cambió.

**Recomendación**: etiquetar hitos (`v0.1.0` al estado actual) y un
`CHANGELOG.md` con Keep a Changelog. No requiere publicar en npm.

### P2-9 · Los comandos del perfil se reutilizan sin revisión

`tools/factory/project.ts:1004-1031` guarda los comandos con solo
`looksLikeSecret` como filtro; `checks.ts:316-330` y `gates.ts:204-217` los
ejecutan con `spawn` y `shell: true` tras `permission.assert`. El usuario
aprueba el comando la primera vez; después se ejecuta en cada compuerta.
**Recomendación**: marcar `verified: false` al cambiar un comando y mostrar el
diff en la aprobación.

### P2-10 · El escaneo de seguridad no respeta `.gitignore` (separación implementada)

**Evidencia**: `securityGate` escanea `.` y `gitleaks` recorre el árbol de
trabajo, no el índice. En este repositorio devuelve 5 hallazgos **altos** que
son locales y están ignorados por git (`service.json`, los packs y un backup).
Con la política de severidad por defecto, la compuerta queda bloqueante.

**Impacto**: un repositorio con copias locales de secretos no puede cerrar
tareas aunque el árbol versionado esté limpio, y el ruido empuja a ignorar la
compuerta.

**Implementado (2026-11-16)**: cada hallazgo se clasifica como **publicable**
(índice de git + cambios pendientes, incluidos los archivos nuevos sin
`git add`) o **local** (ignorado). La compuerta escanea una sola vez y filtra la
decisión **sobre el conjunto completo**: el recorte a 50 solo afecta a lo que se
guarda y se muestra. Si no puede construir el conjunto publicable, trata todo
como publicable: bloquea de más, nunca de menos.

**Política exacta** (`quality.security.local_findings`):

- `block` (por defecto): todos los hallazgos cuentan; un alto local bloquea.
- `report`: solo los publicables deciden el bloqueo; los locales se cuentan y
  listan por archivo y regla en la evidencia, sin contenido.

Cambiarla exige `confirmed: true` y el permiso humano `factory.scan_scope`; sin
él, el perfil no se modifica. **Activada en este proyecto el 2026-11-16** con
aprobación humana explícita; el valor por defecto global sigue siendo `block`.
Pruebas: `scan-scope.test.ts` (7 casos).

**Efecto real** (27 hallazgos: 12 publicables, 15 locales): los 15 locales
dejan de bloquear y siguen visibles; los 12 publicables son medios y no
bloquean por severidad. El alto de `runCommand` quedó en la excepción revisada.

### P2-11 · Sin lint configurado (corregido)

**Evidencia**: no había linter ni formateador; la compuerta `lint` del perfil
quedaba `skipped` y, con la política por defecto, bloqueaba el cierre hasta
aprobar una baseline.

**Corrección aplicada (2026-11-16)**:

- `package.json` en la raíz con `@biomejs/biome@2.6.8` fijado y scripts
  `lint`/`lint:fix`; `biome.json` con el conjunto recomendado, el árbol de git
  como ignore y el formateador desactivado (no se reformatea el repo).
- Reglas desactivadas a propósito y documentadas en `CONTRIBUTING.md`:
  `noNonNullAssertion` (89 usos tras comprobaciones) y `noExplicitAny`
  (frontera con el runtime). En `warn`: `noArrayIndexKey` y
  `useExhaustiveDependencies`, que exigen revisión caso por caso.
- 36 errores corregidos: 22 `type="button"`, 6 variables sin tipo, 4 etiquetas
  asociadas (`htmlFor`/`id`), 2 regex ANSI con supresión puntual justificada,
  1 asignación en expresión y 4 mejoras de accesibilidad con supresión
  localizada donde el cambio semántico no era seguro.
- Sin exclusiones masivas: 0 errores y 32 avisos conocidos (hooks, claves de
  lista); no hay archivos excluidos del lint salvo los generados.

**Triaje de los 32 avisos** (prioridad para React):

- **19 `noArrayIndexKey`**: índices en listas de transcripción, adjuntos,
  permisos, memoria y trabajo. Son listas de solo añadir o virtualizadas, sin
  reordenación, y las claves estables exigirían cambiar el modelo de datos. No
  se observó un fallo de render; queda en `warn`.
- **13 `useExhaustiveDependencies`**: 2 son «más dependencias de las necesarias»
  (`Transcript.tsx:123,129`), que solo provocan ejecuciones extra del efecto,
  protegidas por `restored.current`; 11 son dependencias granulares
  (`Sessions.tsx:609,1298`, `Transcript`). Revisados: usan actualizadores
  funcionales (`setNewChat(current => ...)`) y dependencias escalares que
  cubren los campos leídos; **no se encontró un camino de estado obsoleto**.
  Añadir el objeto completo podría provocar bucles. Se mantienen en `warn` y
  documentados en vez de silenciarlos.
- Los 13 avisos de hooks son los únicos con impacto potencial en React; el
  resto (claves de lista) no cambia el comportamiento observable.

### P2-12 · Recorte de hallazgos en compuertas no-security (corregido)

**Evidencia original**: `checks.ts:175` y `mapExtracted` (`gates.ts:200`)
recortaban a 20 los hallazgos de las compuertas shell, y esas compuertas no
tenían `blockingCount`. Con una baseline aprobada, `debtOnly` se calculaba sobre
ese recorte: un fallo **nuevo** más allá de los 20 podía quedar enmascarado.

**Corrección aplicada (2026-11-16)**: `extractFindingsDetailed` devuelve el
total real y una marca `truncated`; `shellGate` la propaga como
`truncatedFindings` y `baselineMasksDebt` **no enmascara** cuando hubo recorte.
Las compuertas no-security conservan el recorte de presentación, pero la
decisión de baseline es fail-closed. `security` mantiene su `blockingCount`
sobre el conjunto completo.

**Pruebas**: `findings.test.ts` (3 casos: 20 exactos, 25 truncados,
compatibilidad de `extractFindings`), `baseline-policy.test.ts` (+3: fallo
nuevo más allá de 20, truncado con baseline aprobada y fallo sin hallazgos de
deuda) y `exec.test.ts` (marca `captureTruncated`). No se modificó ni aprobó
ninguna baseline.

**Límite conocido (no bloqueante)**: si una compuerta mezcla al menos un
hallazgo de deuda con un fallo nuevo que no se puede parsear, el conteo actual
no distingue ambos y la baseline podría enmascararlo. Cerrarlo exige guardar un
recuento de fallos o el código de salida por compuerta en la baseline; se deja
documentado para no ampliar el alcance de esta entrega.

## P3 — Higiene y portabilidad

- **P3-1 · Modelos atados a un proveedor.** Los 13 agentes fijan
  `opencode-go/*` con IDs concretos. Es coherente con el README, pero un usuario
  nuevo debe editar 13 archivos (o usar los perfiles MAM) antes de arrancar. Un
  `README` con un perfil de ejemplo neutro reduciría fricción.
- **P3-2 · `runCommand` hereda `process.env` completo** (`tools/factory/exec.ts`),
  igual que `runArgv`, así que un comando aprobado puede leer `*_DATABASE_URL`,
  `*_TOKEN` o `*_KEY`. Es una decisión razonable para escáneres y git; conviene
  documentarla o filtrar variables.
- **P3-3 · La contraseña de la consola se usa como clave HMAC directa**
  (`ui/server/index.mjs:180-183`) y la sesión dura 7 días por defecto. Con rate
  limit (10 intentos / 5 min) y comparación en tiempo constante, el riesgo es
  bajo; derivar con KDF y bajar el TTL lo reduce.
- **P3-4 · Rate limit en memoria** (`ui/server/index.mjs:138-156`): un reinicio
  lo resetea. Aceptable para uso personal o tailnet.
- **P3-5 · README de 700+ líneas** con instalación, arquitectura, modelo de
  datos y referencia de tools en el mismo archivo. Se añadió un índice de
  documentación y un inicio rápido; una división posterior en `docs/` sería
  más mantenible.
- **P3-6 · Restos locales en el workspace** (`agents-archive/`,
  `plugins-archive/`, `*.bak`, `.playwright-mcp/`): están ignorados por git y no
  se publican, pero conviene limpiarlos antes de una demo o una captura.
- **P3-7 · Memoria del agente contradictoria.** Hay memorias que afirman que el
  repositorio es privado y otras que lo tratan como público; el repositorio es
  público hoy (verificado en GitHub). No se editó la memoria: borrar o
  reescribir entradas requiere aprobación del usuario.
- **P3-8 · Acciones de CI fijadas a tags mayores (corregido).** Semgrep lo marcó
  como medio en 6 pasos (`github-actions-mutable-action-tag`). Se fijaron
  `actions/checkout` y `actions/setup-node` al commit SHA de v4.4.0; el hallazgo
  desapareció de la siguiente ejecución.

## Evidencia positiva (verificado en código)

No todo son hallazgos. Lo siguiente se leyó y se confirma:

- **SQL parametrizado.** Las interpolaciones en `db.ts`, `plan-db.ts`,
  `mam-db.ts` y `memory.ts` construyen fragmentos con literales fijos
  (`sets.push("status = $n")`); los valores van en `values[]`. `LIMIT` se
  clampea a 1-100 (`db.ts:568`). Los UUID se validan antes de `ANY($1::uuid[])`.
  No se encontró ningún identificador de tabla/columna/ORDER BY proveniente de
  entrada externa.
- **Comandos citados.** El único `shell: true` está en `exec.ts:72`, y todos los
  puntos que interpolan rutas usan `shellQuote`. Hay timeout con SIGKILL al
  grupo, salida acotada a 64 KB y `redact()` de DSN, bearer, `sk-`, `ghp_` y
  `AKIA` antes de devolver la salida al modelo (`exec.ts:25-52`).
- **Rutas y worktrees.** `slugify` elimina todo lo que no sea `[a-z0-9-]`;
  `inside()` valida que el worktree quede bajo
  `~/.local/share/opencode/worktrees/<proyecto>` en `subtask_run`,
  `review_run`, `subtask_integrate`, `plan_update` y `run_gates`. El diff se
  compara con `files_owned` y se rechaza si toca algo fuera
  (`subtasks.ts:562-597`).
- **Git.** Ramas protegidas por defecto `main`, `master`, `develop` más las del
  perfil; `git_commit` rechaza commitear en ellas; la integración solo va a
  `factory/integration/<slug>`; `isSafeBranchName` excluye `HEAD`, `refs/`,
  `origin/` e `factory/integration/`. **No existe `git push` en
  `tools/factory`** (grep literal sin resultados).
- **Aprobaciones.** `quality_policy_set`, `plan_update` (aprobación, autonomía
  total y waiver de ALTO), `phase_close` en supervisada, `model_profile_apply`,
  `model_profile_delete`, `budget_set`, `memory_consolidation_apply`,
  `factory_agents_select/apply` y las mutaciones por RPC exigen `confirmed`.
- **Consola.** `timingSafeEqual` con comprobación de longitud, rate limit en
  login y mutaciones, CSP sin `unsafe-eval`, verificación de `Host` y de
  `Origin` + `x-factory-ui` para mutaciones, cookies `HttpOnly`/`SameSite=Lax`,
  body limit de 8 KB y el proxy **elimina** cookies y `Authorization` entrantes
  e inyecta las credenciales en servidor. La contraseña no llega al navegador.
- **Secretos.** Sin `console.log` en `tools/factory`; los logs del plugin pasan
  por `redact()`; los backups de memoria se escriben con modo `0600`;
  `gitleaks` corre con `--redact`; `looksLikeSecret` bloquea secretos en
  mensajes de commit, hallazgos, perfiles y memorias.
- **Repositorio limpio.** `git status` limpio al empezar; `gitleaks dir` solo
  señala archivos ignorados y ya documentados en `SECURITY.md`; no hay DSN con
  contraseña en el árbol versionado (grep sin resultados).

## Pruebas ejecutadas

Todas se ejecutaron en esta máquina. La primera tanda, sobre `623ae02` + los
cambios documentales; la segunda, sobre la corrección de P1-1/P1-6; la tercera,
sobre el lint; la cuarta, con Semgrep instalado y el alcance publicable/local.
El único cambio en la base es el baseline de `run_gates` de la primera tanda
(sin aprobación, ya no enmascara nada) y el perfil del proyecto.

| Comando | Resultado | Limitación |
|---|---|---|
| `git status --porcelain` | Limpio al empezar y al terminar | — |
| `npm ci && npm run lint` (Biome) | 0 errores, 32 avisos; 109 archivos; 53 ms | Avisos: 19 claves de lista y 13 dependencias de hooks. |
| `plugins/factory/node_modules/.bin/tsc -p plugins/factory/tsconfig.json --noEmit` | exit 0 | Solo tipos. |
| `npm --prefix plugins/factory test` (`tsc -p tsconfig.tests.json` + `node --test`) | 46/46 pruebas; ~1,0 s | Cubre `exec` (shell y argv), `temp`, `baseline-policy`, recorte de hallazgos, superficie, rutas de binarios y alcance; no el resto del núcleo. |
| `npm --prefix ui run check` (`tsc --noEmit` + `vitest run` + `vite build`) | OK: 14 archivos, 77 pruebas, build en ~350 ms; bundle principal 287,77 kB | No cubre `tools/factory`. |
| `security_scan({scanners:["semgrep"]})` | 4 hallazgos medios, 18 s, packs vendorizados; 1 alto en excepción `nosemgrep` revisada | El alto `spawn-shell-true` queda solo en el camino shell aprobado por humano. |
| `run_gates({ gates: ["security"] })` antes de la corrección | `error`: `no se pudo parsear la salida JSON` | Trivy con 613 KB de JSON recortado a 64 KB. |
| `run_gates({ gates: ["security"] })` tras corregir P1-6 | Trivy `findings`; 23 hallazgos; `error` solo por Semgrep ausente | Los altos de gitleaks están en archivos ignorados. |
| `run_gates` check completo (`e9ded56e`, iteración 3) | **4 pass** (lint, typecheck, build, test), 8 skipped, **1 fail no bloqueante** (`security`); 27 hallazgos: 12 publicables, 15 locales; `blocking: 0` | Con `local_findings: report` y la excepción revisada, `security` no bloquea; los 12 publicables son medios. |
| `run_gates` check con baseline no aprobada (`cc8a98ad`) | `lint` recuperó `blocking: true` con «deuda de baseline sin aprobación humana; no se enmascara» | Evidencia en vivo del fail-closed de P1-1. |
| `run_gates({mode:"baseline"})` sin `confirmed` | Rechazado antes de ejecutar compuertas | Prueba unitaria + mensaje de la tool. |
| `factory_doctor` | **110 `ok`, 0 `warn`, 0 `error`**; Semgrep 1.185.0 resuelto (también fuera del `PATH`) | El doctor usa ahora la misma resolución de binarios que la compuerta. |
| `gitleaks` (vía `run_gates`) | 5 hallazgos, todos locales (ignorados) | 0 en el árbol versionado. |
| `osv-scanner` offline | 4 avisos medios transitivos | Solo `plugins/factory/package-lock.json`. |
| `trivy` offline | 14 medios: 12 CVEs (`glob`/`minimatch`) + 2 fixtures; 0 críticos/altos | 4 publicables, 10 locales. |
| `npm --prefix ui run test:e2e` (se ejecutó al configurar `quality.e2e` y se retiró después) | 6/6 pruebas en 37,7 s, con build previo | Usa Chromium del sistema y crea/borra sesiones `E2E …`; no se repite mientras `quality.e2e` esté vacío. |
| Cobertura | **No ejecutada** | No hay comando de cobertura en el perfil. |
| Migraciones 010 | **No ejecutadas** | Requieren PostgreSQL real y aprobación; no se tocó la base. |

**Lo que no se pudo verificar**: que el motor de permisos de OpenCode evalúe de
forma efectiva `factory.baseline`, `factory.scan_scope`, `review_submit`,
`shell`, `git.commit` y `edit` antes de ejecutar las tools (es core externo); el
comportamiento bloqueante de `permission.asked`; y los permisos de archivo de
`service.json`. La activación de `report` y la excepción `nosemgrep` se
aprobaron explícitamente por el mantenedor; el permiso `factory.scan_scope` lo
concedió el runtime, no el agente. No se aprobó ninguna baseline.

## Revisión independiente

Sobre el `gate_run` `cc8a98ad` (iteración 3):

- **code-reviewer: APROBADO** tras una primera ronda con dos hallazgos medios,
  ambos corregidos en `0c83ea5`:
  1. `gitleaks` caía a stdout si faltaba el informe y podía devolver `ok` con
     salida vacía. Ahora el informe ausente/ilegible es `error` y
     `requireStructuredText` rechaza resultados vacíos.
  2. `setBaseline` y `createGateRun` se escribían en orden que podía dejar una
     baseline sin evidencia. Ahora se registra el `gate_run` primero.
- **security-reviewer: APROBADO** con dos hallazgos bajos:
  1. `coverageGate` usaba la cobertura de una baseline no aprobada; corregido en
     `1d32530`.
  2. Acciones de CI en tags mayores mutables; aceptado y documentado (P3-8).

Tras el último commit de esa fase (`1d32530`), `tsc` y las 19 pruebas se
volvieron a ejecutar en verde. No se repitió la compuerta completa: el resultado
esperado es idéntico (pass en tipos/build/test; `error` en seguridad por Semgrep
ausente). En la tercera fase se ejecutaron lint, 23 pruebas y `ui check` sobre
el árbol final.

### Semgrep y alcance (`b4262ac9`, iteración 2 → `51b05d47`, iteración 3)

**code-reviewer: CAMBIOS REQUERIDOS** con dos altos y dos medios; corregidos en
`84a028a`:

1. **Alto — recorte de 50 antes de decidir.** `security.ts` cortaba la lista de
   hallazgos a 50 y la compuerta filtraba después, así que un hallazgo alto
   publicable podía quedar fuera de la decisión si había 50 locales peores. Ahora
   `securityGate` pide el conjunto completo (`fullFindings`), calcula los
   bloqueantes sobre todo el conjunto y solo recorta lo que se guarda.
2. **Alto — `executableIn` aceptaba directorios.** `accessSync(..., X_OK)`
   devuelve éxito en un directorio. Ahora exige `statSync(...).isFile()` y
   descarta entradas relativas del `PATH`.
3. **Medio — `blockingFindings` no se usaba en la compuerta.** Ahora
   `securityGate` lo usa para calcular `blockingCount` y `applyPolicy` decide con
   ese número, no con el recorte.
4. **Refutado con evidencia — anclaje de rutas.** El revisor sostenía que
   `git status` devuelve rutas desde la raíz del repo. Comprobado en un
   subdirectorio real (`plugins/factory`): `git ls-files` y `git status` devuelven
   rutas relativas al directorio actual (`README.md`, no
   `plugins/factory/README.md`), igual que los escáneres. No requiere cambio.

Sospechas del revisor no reproducidas: rutas con symlinks (no se probó) y el
valor por defecto de permisos del runtime (externo al repo).

### Cierre del fail-open (`40d3b7e4`, iteración 3)

La segunda ronda bloqueó por un fail-open real: con baseline aprobada,
`applyBaseline` clasificaba new/debt solo sobre los 50 hallazgos recortados, así
que un bloqueante **nuevo** fuera del corte podía quedar enmascarado. Corregido
en `f231f6b`: `baselineMasksDebt` exige que `blockingCount` (conjunto completo)
no supere a los bloqueantes clasificados como deuda en el recorte.
**code-reviewer: APROBADO** con una sospecha preexistente que se documenta como
P2-12 (compuertas no-security recortan a 20 y no tienen `blockingCount`), sin
corregir en esta entrega.

Después de esa aprobación (`40d3b7e4`) se añadió un cambio pequeño y verificado:
`binaries.ts` comparte la resolución de binarios entre `security.ts` y
`doctor.ts` (el doctor ya no avisa de Semgrep si está en `~/.local/bin`) y
`pretest` limpia el build de pruebas. Validado con `tsc`, 34 pruebas y
`factory_doctor` (110 ok, 0 warn). La compuerta final es `de57afa8`; el veredicto
aprobado corresponde a la lógica revisada, no a ese refactor.

## Licencias y terceros

- **Licencia del proyecto**: MIT, con copyright de 2026. Sin restricciones
  adicionales tras mover los créditos.
- **Dependencias directas**: `@opencode/plugin` (MIT), `pg` (MIT),
  `typescript` (Apache-2.0) y tipos (MIT). La consola usa React, Vite,
  Tailwind, Recharts (MIT), lucide (ISC) e Inter (OFL-1.1). Todas permisivas y
  compatibles con MIT.
- **No redistribuido**: packs de Semgrep (Semgrep Rules License v1.0),
  `plugins/opencode-memory/` (licencia no verificable) y 19 skills de
  `anthropics/skills` (4 source-available, 1 sin licencia). La política está en
  `THIRD-PARTY.md` y es correcta.
- **Riesgo**: si se versionara `plugins/opencode-memory/`, se distribuiría código
  sin licencia verificable. Hoy está ignorado; no se tocó.

## Coherencia documentación ↔ implementación

| Afirmación | Evidencia | Estado |
|---|---|---|
| Los agentes usan los modelos de la tabla del README | `agents/*.md` (13 archivos; la tabla lista 12 y `memory-consolidator` usa `glm-5.3-flash`) | Coherente |
| `schema_version=9` tras 009 | `plugins/factory/migrations/009_memory_lifecycle.sql:41` | Coherente |
| Migraciones aplicadas por el plugin | `plugins/factory/index.ts` | Coherente (excepto 010) |
| OpenCode 2.2.5 | `plugins/factory/package.json` | Coherente |
| UI: `npm ci`, `build`, `start` | `ui/package.json` | `build` verificado; `start` no ejecutado |
| `npm run check` = tipos + Vitest + build | `ui/package.json` | Verificado |
| Revisores solo lectura | `agents/*.md` | Declarado; el enforcement es del motor |
| Desinstalación revirtiendo 005 y 004 | `README.md` | **Incompleto** (P1-5) |
| Migraciones 004-007 en modo por fases | `README.md` | **Desactualizado** (P1-5) |
| «Decidir licencia» antes de publicar | `SECURITY.md` | **Corregido** en esta auditoría |

## Cambios implementados

**Fase documental (primera entrega)**:

1. `LICENSE`: texto MIT canónico; créditos movidos a README.
2. `README.md`: inicio rápido, arquitectura, solución de problemas, índice de
   documentación, servicios profesionales, contribuir, créditos opcionales y
   enlaces a `COMMERCIAL.md`/`CONTRIBUTING.md`/`CODE_OF_CONDUCT.md`.
3. `COMMERCIAL.md`: modelo open source y servicios opcionales, sin precios ni
   restricciones adicionales.
4. `CONTRIBUTING.md`: issues, PR, pruebas verificadas, estilo, migraciones,
   agentes, skills, tools, licencia de aportaciones y enlace a `SECURITY.md`.
5. `CODE_OF_CONDUCT.md`: guía breve de convivencia.
6. `.github/ISSUE_TEMPLATE/`: plantillas de bug y propuesta, y enlaces de
   contacto.
7. `SECURITY.md`: procedimiento de reporte responsable y estado de licencia
   actualizado.
8. `docs/orchestration.md` §8.4: reversión de 006-009 y aplicación manual de la
   010.
9. `docs/skills-opportunities.md`: análisis de portabilidad y valor comercial.
10. `docs/open-source-audit.md`: este documento.
11. Perfil del proyecto en PostgreSQL: stack, comandos verificados y notas
    reales (`verified: true`).

**Fase de corrección (segunda entrega, 2026-11-16)**:

12. `tools/factory/baseline-policy.ts` + `gates.ts`: baseline con
    `confirmed` y autorización `factory.baseline`; fail-closed sin aprobación;
    `gate_run` honesto y baseline anterior archivada.
13. `agents/factory.md` y skills `factory-onboarding`, `factory-quality-gates`
    y `factory-intake`: contrato nuevo y prohibición de rearmar la baseline
    para cerrar.
14. `tools/factory/exec.ts` + `tools/factory/temp.ts` + `security.ts`:
    resultados de escáneres en archivos privados con tope, limpieza y error
    explícito; `outputBytes` por escáner.
15. Pruebas: `baseline-policy.test.ts`, `exec.test.ts`, `temp.test.ts` y el
    runner `npm test` (`tsconfig.tests.json`, sin dependencias nuevas).
16. `.github/workflows/ci.yml`: tipos, pruebas del plugin y `npm run check`.
17. `README.md`, `CONTRIBUTING.md` y `SECURITY.md`: semántica nueva, comandos
    de prueba y qué cubre el CI.

**Fase de lint y clasificación (tercera entrega, 2026-11-16)**:

18. `package.json`, `package-lock.json` y `biome.json` en la raíz: Biome 2.6.8
    fijado, reglas acotadas y documentadas, formateador desactivado.
19. 36 errores de lint corregidos sin cambiar comportamiento: `type="button"`
    en 22 botones, 6 variables sin tipo, 4 etiquetas asociadas, bucles y
    accesibilidad; supresiones puntuales justificadas donde el cambio no era
    seguro.
20. Código muerto eliminado (funciones e imports sin uso) y `Object.hasOwn`
    en lugar de `hasOwnProperty`.
21. `tools/factory/db.ts`: `assertBaselineApproval` en la capa de datos; una
    tool futura no puede escribir una baseline sin aprobación.
22. Pruebas nuevas: `baseline-surface.test.ts` (solo `run_gates` expone
    `baseline`) y el caso de rechazo en datos (23 en total).
23. `.github/workflows/ci.yml`: job de lint con `npm ci && npm run lint`.
24. `README.md`, `CONTRIBUTING.md`, `SECURITY.md` y el hint de Semgrep del
    doctor: comandos de instalación aislada, reglas de lint y clasificación de
    los hallazgos de escáneres.

**Fase de Semgrep y alcance (cuarta entrega, 2026-11-16)**:

25. Semgrep 1.185.0 instalado con `uv tool install semgrep` (aislado, sin
    `sudo`); `security.ts` busca binarios en `~/.local/bin` y `~/bin` y usa la
    ruta absoluta; diagnóstico de stderr cuando falta el resultado.
26. `tools/factory/scan-scope.ts`: clasificación publicable/local (índice +
    pendientes, no `HEAD`), política `local_findings` y guarda de cambio con
    `confirmed` + permiso `factory.scan_scope`.
27. `gates.ts` y `security.ts`: evidencia con recuento por alcance, métricas y
    filtrado según la política (por defecto `block`, sin reducción).
28. `.github/workflows/ci.yml`: acciones fijadas al SHA de v4.4.0; los 6
    hallazgos de Semgrep desaparecen.
29. Pruebas nuevas: `security-path.test.ts` (3) y `scan-scope.test.ts` (7),
    hasta 34 en total.
30. `SECURITY.md`, `README.md` y este informe: política exacta, triaje de
    Semgrep, Gitleaks y Trivy, y efecto de activar `report`.
31. Revisión independiente: dos altos y un medio corregidos en `84a028a`
    (decisión sobre el conjunto completo, `executableIn` solo archivos y
    `blockingCount`); un hallazgo refutado con evidencia; el fail-open de
    `applyBaseline` cerrado en `f231f6b` con `baselineMasksDebt`.
32. `tools/factory/binaries.ts`: resolución de binarios compartida por
    `security.ts` y `doctor.ts`; el doctor ya no avisa de Semgrep si está en
    `~/.local/bin`. `pretest` limpia `.test-build` antes de compilar.

No se modificaron migraciones ni datos, ni la configuración global de OpenCode.

**Fase de ejecución sin shell y P2-12 (quinta entrega, 2026-11-16)**:

33. `exec.ts`: nuevo `runArgv(ejecutable, args)` con `spawn` y `shell: false`,
    más `displayArgv` para auditoría y `AbortSignal` para cancelación; se
    conserva `runCommand` para comandos de perfil y la cadena `php -l`.
34. Migrados a `runArgv`: `git.ts`, `subtasks.ts`, `reviews.ts`, `phase.ts`,
    `doctor.ts`, `security.ts` (escáneres y alcance publicable) y las
    compuertas internas de `gates.ts`. Toda autorización `permission.assert`
    sigue recibiendo la representación del comando.
35. `exec.test.ts`: 6 pruebas nuevas para espacios, comillas, metacaracteres,
    inyección, ejecutable inexistente, timeout, cancelación, argv vacío y NUL.
36. P2-12: `extractFindingsDetailed` marca `truncated`; `shellGate` lo propaga
    y `baselineMasksDebt` no enmascara con recorte ni con un `fail` sin
    hallazgos de deuda. `captureTruncated` cubre el recorte de 64 KB.
    `findings.test.ts` (3) y `baseline-policy.test.ts` (+3).
37. Excepción `nosemgrep` puntual en `runCommand` tras auditar los dos puntos
    de entrada; riesgo residual en `SECURITY.md`. `local_findings: "report"`
    activado con aprobación humana y permiso `factory.scan_scope`; el valor
    global sigue en `block`.
38. Verificado: 46 pruebas del plugin, 77 de la consola, tsc plugin/UI, lint
    (0 errores, 32 avisos), build y `run_gates` (`e9ded56e`, 4 pass, security
    fail no bloqueante, 0 bloqueantes). Sin baseline nueva.
39. Rollback de integración: `git merge --abort` se ejecuta sin un
    `permission.assert` nuevo. Solo corre tras un `git merge --no-ff` que sí
    pasó por el helper con permiso, sobre un checkout principal comprobado
    limpio, y su exit code se reporta. Se prioriza no dejar el repositorio en
    conflicto si la aprobación se deniega en ese punto; no es una operación
    nueva ni destructiva.

El único cambio en PostgreSQL es el perfil del proyecto (fase 1).

## Recomendaciones no implementadas (y por qué)

| # | Recomendación | Motivo para no aplicarla ahora |
|---|---|---|
| 1 | Exigir `confirmed` en waivers de `task_close` | Cambia el flujo de cierre documentado. |
| 2 | Verificar el agente en `review_submit` | Requiere conocer la API de contexto y probarlo con sesiones reales. |
| 3 | Permisos restrictivos en sesiones de revisores | Cambio de comportamiento en `review_run`; hay que validar que los revisores sigan pudiendo leer. |
| 4 | Pruebas del resto de `tools/factory` | Hay runner y 46 casos; falta cubrir paths, severidad, ruteo, presupuesto y MAM. |
| 5 | Restringir `/api/repo/status` a raíces permitidas | Cambio funcional en la consola; conviene decidir la lista de raíces. |
| 6 | Automatizar la migración 010 en el runner | Ya está documentada como manual; moverla al runner cambia el arranque del plugin y requiere probarla con una base real. |
| 7 | Tags, releases y `CHANGELOG.md` | Decisión editorial del mantenedor. |
| 8 | Sustituir `opencode-go` en los 13 agentes por un perfil neutro | Cambia la configuración por defecto de todos los agentes. |
| 9 | ~~Decidir sobre `spawn-shell-true` en `exec.ts`~~ | **Resuelto**: migración a `runArgv` y excepción puntual revisada para `runCommand`. |
| 10 | ~~Activar `quality.security.local_findings: "report"`~~ | **Resuelto**: activado con aprobación humana y permiso `factory.scan_scope`; el default global sigue en `block`. |
| 11 | Activar `noArrayIndexKey` y `useExhaustiveDependencies` como error | Requiere revisar 32 casos de hooks y claves de lista, con riesgo de cambios de comportamiento. |
## Fuera de alcance

- Repetir el E2E, cobertura, mutación o rendimiento.
- Aplicar migraciones o tocar la base de datos real.
- Cambiar la licencia, el copyright o la visibilidad del repositorio.
- Publicar, etiquetar o empaquetar nada; sin push y sin deploy.
- Auditar el core de OpenCode, que no vive en este repositorio.
