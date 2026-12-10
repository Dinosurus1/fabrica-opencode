# Guía: entrada a proyectos (`fabrica`)

Un solo punto de entrada para trabajar en cualquier proyecto con cualquiera de
los cuatro agentes, sin perder el hilo entre ellos. No usa la base de datos:
funciona aunque la cola esté parada.

## Uso rápido

```bash
fabrica                       # menú: proyecto → estado → agente / chats / skills / prompt
factory proyectos             # registrados
factory registrar ~/Projects/mi-app --nombre "Mi App" [--cliente] [--alias "app,mi app"]
factory estado mi-app         # relevo, siguiente paso, skills, últimos chats, cupo de Gemini
factory entrar mi-app         # Gemini (Antigravity) con el relevo cargado
factory entrar mi-app --agente codex --continuar
factory chats mi-app [--agente claude] [--cola]
factory skills mi-app [detectar | proponer | aprobar a,b | rechazar a,b | aplicar]
factory prompt-gemini mi-app --tarea "…" [--agente codex|claude|opencode] [--copiar]
```

El proyecto se nombra por slug, nombre, ruta o un trozo que solo encaje en uno.

## Qué hace cada pieza

**Registro.** Un JSON por proyecto en `~/.local/share/factory/proyectos/`
(`FACTORY_HOME`), fuera de todo repositorio: el nombre y la ruta de un
proyecto cliente nunca entran en git. `--cliente` veta OpenCode/DeepSeek y
modelos gratuitos para ese proyecto.

**Agentes.** Orden por defecto: Antigravity (Gemini 4 Neon) → Codex → Claude
Code → OpenCode (`FACTORY_ENTRADA_ORDEN` lo cambia). Antes de abrir Gemini se
lee `agy usage`: si Gemini no tiene cupo pero Antigravity sí lo tiene para
Claude/GPT, se abre Antigravity con `claude-opus-5-5-high`
(`FACTORY_ENTRADA_AGY_RESPALDO`); si tampoco, el siguiente agente del orden.
Un chat nuevo arranca con un mensaje que manda leer el relevo
(`TRASPASO.md`, `HANDOFF.md`, `AGENTS.md`…), respetar las skills aprobadas y
actualizar el relevo antes de cerrar.

**Chats.** Se listan los de los cuatro agentes, del más reciente al más viejo:
los abiertos en la carpeta del proyecto y los abiertos desde `~` cuyo título
contiene un alias del proyecto (marcados «desde ~, por título»). `--cola`
añade las ejecuciones de la cola de la fábrica. Para reanudar, la entrada
vuelve a la carpeta donde se abrió el chat (Claude Code busca por carpeta).
Fuentes, todas en solo lectura: `~/.claude/projects`, `~/.codex/sessions`,
`opencode session list` y `~/.gemini/antigravity-cli/conversation_summaries.db`.

**Skills.** `detectar` propone paquetes de `agent-skills` según el stack
(motor de juego → `gamedev`, React → `react`, `.blend` → `blender`…).
`proponer` pide además a un agente (por defecto el primero disponible; con
`--agente opencode`, DeepSeek en horas valle) que lea el repo y proponga
paquetes del catálogo o, como mucho, dos repos nuevos (`nuevo:dueño/repo`).
Nada se activa sin aprobación: `aprobar`/`rechazar` y luego `aplicar`
(`agent-skills on|off <pack> --project <ruta>`). Los paquetes globales no se
proponen. Un repo nuevo aprobado queda anotado para añadirlo a `packs.conf` a
mano.

**Plan B de Gemini.** `prompt-gemini` pide a Codex, Claude u OpenCode (solo
lectura) un prompt autocontenido para Gemini: contexto, alcance, prohibido
tocar (contrato del proyecto), criterios, compuertas y cierre con relevo. Se
guarda en `~/.local/share/factory/prompts/<slug>/` para pegarlo en Antigravity
cuando vuelva el cupo o en la app de Gemini.

## Antigravity en la cola

`antigravity` es el cuarto runtime de la cola (`agy -p --output-format json
--mode accept-edits` en el worktree de la tarea). Es opt-in:

- `FACTORY_HEADLESS_ANTIGRAVITY=1` lo habilita en headless y en la detección
  por PATH; también `FACTORY_RUNTIMES=antigravity,codex` o `"runtimes"` en el
  contrato. Sin eso la cola se comporta como antes.
- Habilitado, va primero en `architecture`, `impl_hard` (Gemini 4 Neon High) e
  `impl_repetitive` (Medium); en `review` va detrás de Codex y Claude, para que
  una entrega de Gemini la revise otra familia.
- El cupo es oficial: `factory runtime sync antigravity` (y cada iteración de
  `dispatch --runtime antigravity`) vuelca `agy usage` en el estado. Con poco
  cupo (`near_limit`, < 15 %) lo difícil pasa al siguiente runtime y lo
  repetitivo baja a Neon Low; sin cupo, `cooling_down` hasta la renovación.
- Migración `014_antigravity_runtime.sql`: amplía el CHECK de
  `factory_runtime_state`. Idempotente.

## Brain (Obsidian): memoria por agente, conjunta y cierre estilo Hermes

- **Al entrar**, el agente recibe las rutas de `01-me/` (perfil, reglas, ahora),
  su memoria (`agents/<agente>/memory.md`; OpenCode usa `deepseek`) y la
  memoria conjunta (`shared/memory.md`). `FACTORY_BRAIN_DIR` cambia la raíz.
- **Al salir** del agente, la entrada pregunta si hacer el cierre (o
  `factory cerrar [<proyecto>] --agente <a> [--chat <id>] [--modelo <m>]`; sin
  proyecto, el último chat abierto desde `~`). El mismo agente que trabajó (el
  orquestador de la sesión, con sus subagentes, swarm incluido) reanuda su chat
  en solo lectura y devuelve un balance en JSON:
  - `memoria_propia` → se escribe sola en su memoria (tope 60 líneas; lo que
    nombra clientes o proyectos privados va a `memory.local.md`, fuera de git);
  - `conjunta` y `skills` → pendientes que el dueño aprueba (`factory dueno <nombre>` fija cómo te llaman los prompts);
  - `relevo` → se anota en el `status.md` del Brain si el proyecto lo usa;
  - `descartado` → se muestra con el motivo (logs, estado del día, lo derivable del repo).
- **Pendientes:** `factory memoria pendientes | aprobar <id> | rechazar <id>` o
  el menú. Una skill aprobada se escribe en `agent-skills/repos/propias/<nombre>`
  (global) o `repos/propias-<slug>/<nombre>` (solo ese proyecto) y se activa con
  `agent-skills on`. Lo rechazado se archiva en `pendientes/_archivo/`.
- **Mantenimiento:** `factory memoria estado` y `factory memoria compactar
  --agente <a>` (copia previa en `~/backups/brain-memoria/`); la conjunta solo
  se sustituye con `--aplicar`.
- **Swarm y boost:** ver «Modos multiagente de Gemini» más abajo.

## Orquestador y agentes activos

- `factory agentes` muestra quién orquesta (★), quién está activo y el cupo de
  Gemini. `factory agentes orquestador <a>` lo cambia; `factory agentes
  desactivar <a…>` / `activar <a…>` apaga o enciende agentes (sin
  suscripción, sin cupo…). También desde el menú: «Agentes».
- El **orquestador** entra por defecto, reparte el trabajo (con subagentes,
  swarm o boost), hace el cierre y va primero en las tareas de arquitectura de
  la cola. No se puede desactivar: primero se elige otro.
- Un agente **desactivado** no se ofrece al entrar ni redacta prompts ni
  propone skills, y sale de la cola cuando esta usa los CLI detectados (lo
  normal; un contrato o `FACTORY_RUNTIMES` explícito manda). Para pausar solo
  la cola: `factory runtime disable <runtime>`.
- Se guarda en `~/.local/share/factory/agentes.json` (fuera de git).
  `FACTORY_ENTRADA_ORDEN` cambia el orden solo para una sesión.

## Relevo automático cuando un agente se queda sin cupo

Mientras el agente trabaja, `fabrica` vigila su cupo: el transcript de Claude
Code (`~/.claude/projects/…`) y de Codex (`~/.codex/sessions/…`), y el cupo
oficial de Antigravity (`agy usage`, cada 2 min). Solo cuenta el error de cupo
que registra el propio CLI, no un texto que hable de límites.

Al detectarlo:

1. Avisa en el escritorio y cierra la sesión agotada (queda guardada: se puede
   retomar con «continuar» cuando se renueve).
2. Te pregunta con qué agente sigues. Muestra las CLI activas e instaladas, en
   el orden de `factory agentes`, sin el agente agotado (un proyecto cliente
   nunca va a OpenCode):
   - Gemini solo aparece si `agy usage` confirma cupo en todas sus ventanas
     (sin datos o con una ventana ilegible, no).
   - Con Gemini sin cupo, el modelo de respaldo de Antigravity (cupo
     Claude/GPT aparte) sale como **última** opción, si su cupo está confirmado
     y no se agotó antes en la misma cadena. Ya no se elige solo.
3. Enter = la recomendada (la primera), un número = otra, `n`, Ctrl+C o Ctrl+D =
   cancelar (la sesión queda guardada). Espera tu respuesta; con
   `FACTORY_RELEVO_ESPERA_S=<n>` sigue con la recomendada si no contestas en
   `n` segundos (como mucho un día). Sin terminal no hay a quién preguntar: solo
   sigue con la recomendada si `FACTORY_RELEVO_ESPERA_S` está definido.
4. Abre al elegido en la misma terminal con un prompt de relevo: quién se quedó
   sin cupo, cuándo se renueva, dónde está su transcript y el **acta del
   relevo** (abajo), para seguir con el siguiente paso sin repetir trabajo.
   Como mucho 4 relevos encadenados.

### Acta del relevo

Se arma sin IA, con datos verificables, y va en el prompt del siguiente agente
(como mucho ~6 000 caracteres, más ~1 500 del resumen si hay modelo local; con secretos enmascarados; si no cabe, se recorta el contexto de git y de la cola, nunca el pedido del dueño ni lo último del agente):

- git del proyecto: rama, cambios sin commit (15 como mucho) y últimos 5 commits;
- archivos de relevo con su antigüedad (los de estado con más de 6 h salen
  marcados como posiblemente desfasados; las reglas, `AGENTS.md`/`CLAUDE.md`, no);
- la cola de la fábrica (tareas activas), si hay base de datos;
- lo último que pidió el dueño y los dos últimos mensajes del agente agotado
  (transcripts de Claude Code y de Codex; Antigravity y OpenCode no dejan uno
  legible).

Se guarda una copia en `~/.local/share/factory/actas/` (permisos 600, fuera de
cualquier repo). Para un relevo a mano: `factory acta <proyecto> [--agente a]`.

Resumen opcional con un modelo local: `FACTORY_ACTA_MODELO=ollama:gpt-oss:20b`
(o cualquier modelo de `ollama list`; `FACTORY_OLLAMA_URL`, por defecto
`http://127.0.0.1:11434`; `FACTORY_ACTA_ESPERA_S`, por defecto 90). El resumen va
**encima** del acta, nunca en su lugar: si Ollama no responde, el acta sale
igual. Nada sale de la máquina.

Cada relevo queda en `~/.local/share/factory/relevos.jsonl` (sin contenido de
la sesión). `FACTORY_RELEVO=0` lo desactiva. OpenCode no se vigila: DeepSeek se
paga por uso y los modelos gratuitos no tienen cupo que agotar. Al salir de un
agente, el lanzador «Fabrica» vuelve al menú de la fábrica.

## Modos multiagente de Gemini

- `factory entrar <p> --swarm`: trabajo largo pero no complejo; varios
  agentes en paralelo sobre un tablero.
- `factory entrar <p> --boost`: tarea compleja pero no tan larga; Boost, el
  orquestador multiagente de Antigravity.
- Los dos abren Antigravity con `/swarm` o `/boost` delante del primer mensaje.
  Son experimentales y gastan mucho cupo; en el menú solo aparecen si
  Antigravity está instalado y activo.
