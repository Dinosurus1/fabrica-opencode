# Cómo contribuir

Gracias por el interés. Este repositorio es pequeño y se mantiene con criterio
de mínima complejidad: se agradecen los cambios acotados, verificables y
documentados.

Antes de empezar, ten en cuenta qué es el proyecto: una **configuración global de
OpenCode V2** (agentes, skills, tools, plugin, migraciones y una consola web),
no una aplicación aislada. El código vive en `tools/factory/`, `plugins/factory/`
y `ui/`; el resto son procedimientos y documentación.

## Antes de abrir un issue

1. Busca issues abiertos y cerrados: puede estar resuelto o descartado.
2. Reproduce el problema con la versión actual: `git log -1`.
3. Ejecuta `factory_doctor` y revisa la salida **antes de pegarla en un issue**.
   Quita rutas personales, hosts internos, cadenas de conexión y cualquier
   credencial.
4. No publiques secretos, tokens ni datos de tu base de datos. Un issue público
   es permanente.

Un buen issue incluye:

- versión de OpenCode (`opencode --version`), de Node (`node --version`) y del
  sistema operativo;
- qué hiciste, qué esperabas y qué pasó;
- el mensaje de error literal, sin secretos;
- si aplica, el fragmento mínimo de configuración que reproduce el fallo.

## Pull requests

- Un PR, un asunto. Los cambios de alcance se discuten antes en un issue.
- Crea una rama `factory/<slug>` o `fix/<slug>`; **no** abras PR desde `main`.
- No incluyas cambios de formato masivos ni refactors no relacionados: hacen el
  diff imposible de revisar.
- Si el cambio altera el comportamiento, añade o ajusta pruebas en el mismo PR.
- Si el cambio afecta a la instalación, actualiza `README.md` y/o `docs/`.
- No cambies la licencia ni el aviso de copyright. No incorpores código de
  terceros sin licencia compatible y sin actualizar `THIRD-PARTY.md`.

## Verificación antes de pedir revisión

No hay lint ni formateador configurados. Lo que sí se ejecuta:

```bash
# Lint de todo el repo (Biome; cubre tools/, plugins/factory y ui/)
npm ci
npm run lint

# Plugin y tools de la fábrica (TypeScript)
cd plugins/factory
npm ci
./node_modules/.bin/tsc -p tsconfig.json --noEmit

# Pruebas unitarias del plugin y las tools (node --test, sin base de datos)
cd plugins/factory
npm test

# Consola web: tipos + Vitest + build
cd ui
npm ci
npm run check

# E2E de la consola (requiere build previo y navegadores de Playwright)
cd ui
npm run test:e2e
```

Estado conocido a la fecha de este documento: `tsc` del plugin termina con
exit 0, `npm --prefix plugins/factory test` pasa 23 pruebas, Vitest pasa 14
archivos y 77 pruebas, el build de `ui/` genera `dist/` y `npm run lint`
termina con 0 errores y 32 avisos (hooks, claves de lista y non-null). Si una
compuerta no se puede ejecutar en tu entorno, dilo en el PR: un skip no es un
pase.

### Reglas de lint

`biome.json` activa el conjunto recomendado con tres ajustes deliberados:

- `style/noNonNullAssertion` desactivado: el código usa `!` tras comprobaciones
  explícitas y cambiarlo sería ruido sin ganancia.
- `suspicious/noExplicitAny` desactivado: la frontera con el runtime de OpenCode
  se tipa como `any` a propósito.
- `suspicious/noArrayIndexKey` y `correctness/useExhaustiveDependencies` en
  `warn`: requieren revisión caso por caso y no deben romper el build.

No se usa el formateador de Biome: el repo no tiene formato impuesto y
reformatear 17k líneas mezclaría cambios. No añadas reglas nuevas en `off` sin
justificarlo en el PR.

La integración continua (`.github/workflows/ci.yml`) ejecuta los tipos y las
pruebas del plugin y `npm run check` de la consola en cada push y pull request.
**No** ejecuta E2E ni pruebas que necesiten PostgreSQL u OpenCode: eso se queda
como verificación local y no debe simularse en CI.

Los E2E abren un navegador real y necesitan la configuración descrita en
[`ui/README.md`](ui/README.md). No los ejecutes contra una base de datos
productiva.

## Convenciones de código

- TypeScript con módulos ESM y extensiones `.js` en los imports de `tools/`
  (así los resuelve el runtime de OpenCode).
- Comentarios de cabecera en cada módulo: qué hace, qué accede y qué escribe.
- Funciones pequeñas y nombres explícitos; sin dependencias nuevas si la
  biblioteca estándar basta.
- Errores con contexto accionable; no silencies fallos de un escáner ni los
  conviertas en `pass`.
- Nada de secretos en código, pruebas, fixtures, logs ni capturas.

### Migraciones SQL

- Viven en `plugins/factory/migrations/`, numeradas y **aditivas e idempotentes**.
- No modifiques `memories` ni `capture_state`: son del plugin de memoria.
- Cada migración nueva sube `schema_version` y documenta el cambio en
  `README.md` (sección de base de datos) y, si aplica, en `docs/`.
- Las migraciones destructivas o que tocan datos existentes requieren aprobación
  explícita y respaldo verificado antes de ejecutarse. No las añadas en un PR
  sin discutirlo.

## Commits

Usamos [Conventional Commits](https://www.conventionalcommits.org/):

```text
feat(ui): añadir filtro por agente en la lista de sesiones
fix(gates): no contar un skip como pase
docs: documentar la migración 010
test(ui): cubrir el reintento del stream SSE
```

Tipos habituales: `feat`, `fix`, `refactor`, `test`, `docs`, `chore`. En
imperativo y con alcance cuando aporte. Un commit debe explicar el *porqué*, no
repetir el diff.

## Contribuir con agentes

Los agentes son Markdown con frontmatter en `agents/`.

- `mode: subagent` para los que ejecuta el orquestador; `mode: primary` solo
  para el orquestador.
- Declara `model` de forma explícita. Si cambias modelos por defecto, actualiza
  la tabla del `README.md` y `EXPECTED_AGENTS` en `tools/factory/doctor.ts`.
- Los revisores son de solo lectura: no les des permiso de edición ni de shell.
  Si tu agente necesita escribir, justifica por qué y limita la ruta.
- Los permisos se declaran en el frontmatter; no los relajes para "que funcione".
- Actualiza `docs/factory-charter.md` si el rol cambia de responsabilidad.

## Contribuir con skills

Cada skill es `skills/<id>/SKILL.md` con frontmatter (`name`, `description`).

- Una skill es un procedimiento, no una librería: pasos, criterios de salida y
  qué no hace.
- Escribe en español, en imperativo y sin duplicar lo que ya dice otra skill.
  Enlaza en lugar de copiar.
- Si la skill depende de tools de la fábrica, dilo al principio; si es
  agnóstica, mejor.
- No incluyas skills de terceros en el repositorio. La política y las licencias
  están en [`THIRD-PARTY.md`](THIRD-PARTY.md) y `docs/skills-import.md`.
- Si añades una skill, revisa qué agentes deben poder cargarla (reglas `skill`
  de su frontmatter).

## Contribuir con tools

Las tools viven en `tools/factory/*.ts` y se registran en `tools/factory/index.ts`.

- Cada tool declara qué ejecuta, qué lee y qué escribe.
- Cualquier comando de shell pasa por `ctx.permission.assert` antes de
  ejecutarse; sin eso, el PR no se acepta.
- Las operaciones destructivas, el push y el deploy no son responsabilidad de
  una tool: se piden al humano.
- Los valores que vienen del usuario van **parametrizados** en SQL. No
  interpoles identificadores ni fragmentos de SQL con entrada externa.
- Una tool que escribe en PostgreSQL debe ser idempotente o registrar su efecto
  de forma auditable.
- Añade pruebas cuando puedas. `tools/factory/*.test.ts` se ejecuta con
  `node --test` (sin base de datos) y es el sitio natural para funciones puras
  como severidad, ruteo, rutas o política de baseline.

## Contribuir con pruebas

- `node --test` para las tools y utilidades de la fábrica
  (`tools/factory/*.test.ts`); no necesita PostgreSQL ni OpenCode.
- Vitest para utilidades y componentes de la consola (`ui/src/**/*.test.ts[x]`).
- Playwright para flujos de consola (`ui/e2e/*.spec.ts`).
- Prioriza casos de borde y entradas inválidas sobre repetir el camino feliz.
- No inventes resultados: si una prueba queda `skipped`, explica por qué.

## Licencia de las contribuciones

Al enviar una contribución aceptas que se publique bajo la licencia **MIT** de
este repositorio, conservando los avisos de copyright y licencia que
correspondan. **No se exige cesión de copyright ni firma de un CLA.** Conservas
la autoría de tu aportación; el proyecto solo pide poder distribuirla con el
resto.

Si tu contribución incorpora código de terceros, indica su origen y licencia y
actualiza [`THIRD-PARTY.md`](THIRD-PARTY.md). No se aceptan aportaciones con
licencias incompatibles con MIT o sin licencia verificable.

## Seguridad

**No abras un issue público para reportar una vulnerabilidad.** El procedimiento
está en [`SECURITY.md`](SECURITY.md). Incluye una descripción del impacto, los
pasos para reproducirlo y, si puedes, una propuesta de mitigación.

## Conducta

La guía de convivencia está en [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md). En
resumen: sé respetuoso, critica ideas y no personas, y asume buena fe.
