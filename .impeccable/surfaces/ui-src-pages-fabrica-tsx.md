---
version: 1
slug: "ui-src-pages-fabrica-tsx"
primary_target: "ui/src/pages/Fabrica.tsx"
related_targets: []
---

# Superficie: página «Fábrica» (`/fabrica`)

Modo: Operate. Construcción guiada por código, en el mundo visual ya establecido de la consola.

Audiencia y tarea: el dueño, casi siempre desde el celular, comprueba si la fábrica avanza y resuelve lo que espera una decisión. En el PC se usa dentro de la app Tauri.

Contenido: estado del servicio de la cola (vivo, latido, runtimes) y pausa global con motivo; «Te necesita» (pendientes del Brain, tareas bloqueadas, tareas listas sin permiso de integración); cola por proyecto en vivo (SSE) con pausa, prioridad y permiso de integración; relevos entre agentes; proyectos registrados con su siguiente paso.

Restricciones: confirmación solo en permiso de integración y en aprobar o rechazar del Brain. Ni push ni deploy.

## Direction contract

THESIS: la página responde en un vistazo «¿avanza la fábrica y me necesita?». Rechaza la fila de tarjetas de métricas más tablas por proyecto: el servicio es una sola franja con su control, y lo que espera una decisión va antes que la cola.

OWN-WORLD: el de la consola. Carbón #07090c–#131822, líneas #222a38, tinta #e6edf3. El violeta solo marca la acción primaria y el foco; verde, ámbar y rojo solo marcan estado. Inter, etiquetas de 11 px, números tabulares, las píldoras y superficies existentes.

STORY: abre el celular y ve si el servicio late y si la cola está en pausa. Resuelve lo pendiente (aprobar, dar permiso, desbloquear) y baja a ver qué hace cada proyecto; los relevos le cuentan qué agente tomó el testigo.

FIRST VIEWPORT: a 390 px, el título «Fábrica» con el indicador «en vivo». Debajo, la franja del servicio (estado, latido, runtimes) con Pausar o Reanudar a la derecha; con pausa global la franja se tiñe de ámbar, muestra el motivo y «Reanudar cola» pasa a ser la acción primaria. Debajo, «Te necesita» con sus elementos accionables. En escritorio, la cola ocupa dos tercios a la izquierda y la columna derecha lleva Te necesita, Relevos y Proyectos.

FORM: bandeja de decisiones más cola en vivo; seed: none (pinned): «Debe respetar el sistema visual existente de la consola» y «Vigilar y decidir». Interacción distintiva: cuando una tarea cambia de estado por SSE, su fila se tiñe una vez durante 700 ms en el color de su nuevo estado.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
