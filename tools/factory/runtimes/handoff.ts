/**
 * Traspaso entre runtimes: plantilla y validación de `HANDOFF.md`, y textos de
 * la bandeja `.factory/inbox/<runtime>/<id>.md` y del prompt del agente.
 *
 * Cualquier runtime debe poder retomar una tarea solo con HANDOFF.md + diff.
 * Funciones puras; no accede a disco.
 */

import { formatTarget } from "./policy.js";
import type { RtTask } from "./types.js";

export const HANDOFF_SECTIONS = [
  "Objetivo",
  "Estado",
  "Decisiones",
  "Archivos tocados",
  "Qué falta",
  "Cómo probar",
  "Bloqueos",
] as const;

const PLACEHOLDER = "_(completar)_";

export function shortId(id: string): string {
  return id.slice(0, 8);
}

/** Ruta relativa al worktree; siempre se permite tocarla. */
export function handoffPath(task: Pick<RtTask, "id">): string {
  return `.factory/tasks/${shortId(task.id)}/HANDOFF.md`;
}

export function handoffTemplate(task: Pick<RtTask, "id" | "title" | "acceptance">): string {
  const lines = [
    `# HANDOFF · ${task.title}`,
    "",
    `Tarea: \`${task.id}\``,
    "",
  ];
  for (const section of HANDOFF_SECTIONS) {
    lines.push(`## ${section}`, "");
    lines.push(section === "Objetivo" ? task.acceptance : PLACEHOLDER, "");
  }
  return lines.join("\n");
}

export interface HandoffCheck {
  ok: boolean;
  missing: string[];
  empty: string[];
}

/** Exige las siete secciones con contenido real (no el marcador de plantilla). */
export function validateHandoff(text: string): HandoffCheck {
  const missing: string[] = [];
  const empty: string[] = [];
  const headings = [...text.matchAll(/^##\s+(.+?)\s*$/gm)].map((match) => ({
    name: match[1]!.trim(),
    index: match.index!,
    end: match.index! + match[0].length,
  }));
  for (const section of HANDOFF_SECTIONS) {
    const position = headings.findIndex((heading) => heading.name.toLowerCase() === section.toLowerCase());
    if (position < 0) {
      missing.push(section);
      continue;
    }
    const start = headings[position]!.end;
    const end = headings[position + 1]?.index ?? text.length;
    const body = text.slice(start, end).replace(PLACEHOLDER, "").trim();
    if (!body) empty.push(section);
  }
  return { ok: missing.length === 0 && empty.length === 0, missing, empty };
}

/** Rellena un HANDOFF mínimo a partir de la salida de un agente headless. */
export function handoffFromOutput(task: RtTask, files: string[], output: string, runtime: string): string {
  const summary = output.trim().split(/\r?\n/).slice(-30).join("\n").slice(0, 4_000) || "(sin salida)";
  return [
    `# HANDOFF · ${task.title}`,
    "",
    `Tarea: \`${task.id}\` · generado por el orquestador desde la salida de ${runtime} (headless)`,
    "",
    "## Objetivo",
    "",
    task.acceptance,
    "",
    "## Estado",
    "",
    "Ejecución headless terminada con código 0. Resumen de la salida:",
    "",
    "```text",
    summary,
    "```",
    "",
    "## Decisiones",
    "",
    "No documentadas por el agente; revisar el diff.",
    "",
    "## Archivos tocados",
    "",
    files.length ? files.map((file) => `- ${file}`).join("\n") : "- (ninguno)",
    "",
    "## Qué falta",
    "",
    "Revisión independiente y compuertas.",
    "",
    "## Cómo probar",
    "",
    "Compuertas del proyecto (`.factory/config.json` → `gates`).",
    "",
    "## Bloqueos",
    "",
    "Ninguno reportado.",
    "",
  ].join("\n");
}

export interface AgentBrief {
  task: RtTask;
  worktree: string;
  runtime: string;
  reviewOfTask?: RtTask | null;
  /** Headless: el orquestador hace checkpoint/done; el agente no llama a `factory`. */
  headless?: boolean;
  /** Rutas que no se leen, citan ni envían (secretos, datos de clientes). */
  noTocar?: string[];
  /** Pruebas que el agente debe ejecutar antes de terminar. */
  agentCommands?: string[];
}

const HEADLESS_NOTE = [
  "",
  "Modo headless: NO ejecutes el comando `factory`; el orquestador hará checkpoint, done y el registro de límites.",
  "Edita solo los archivos permitidos y deja el HANDOFF con las siete secciones completas.",
].join("\n");

/**
 * Criterio por defecto de toda revisión de la cola. Sin él, cada ronda
 * encontraba un truco adversarial nuevo y pedía cambios (G1: 43 rondas el 09-12).
 */
export const REVIEW_SEVERITY = [
  "   Severidad: **P1** = defecto que un uso normal puede provocar (resultado incorrecto, caída, pérdida de datos, seguridad explotable sin trucos rebuscados) o un criterio de aceptación incumplido.",
  "   Todo lo demás es **P2** (casos adversariales rebuscados, estilo, mejoras, pruebas que faltan): anótalo como P2; no bloquea. `changes_requested` solo con al menos un P1.",
  "   Si el HANDOFF ya trae secciones «Revisión … · cambios solicitados», esta ronda es de verificación: comprueba que se atendieron esos P1 y que el cambio nuevo no rompe nada; no abras frentes nuevos salvo un P1 evidente.",
];

const HEADLESS_REVIEW_NOTE = [
  "",
  "Modo headless: NO ejecutes el comando `factory` ni edites archivos.",
  "Termina tu respuesta con una línea exacta `VEREDICTO: approved` o `VEREDICTO: changes_requested`, precedida de tus hallazgos.",
].join("\n");

/** Instrucciones para el agente (bandeja y prompt headless). */
export function agentBrief({ task, worktree, runtime, reviewOfTask, headless, noTocar, agentCommands }: AgentBrief): string {
  const forbidden = noTocar?.length
    ? [
        "",
        `PROHIBIDO leer, citar, copiar o enviar: ${noTocar.join(", ")}, y cualquier credencial, llave, volcado de BD o dato personal de clientes. No salgas del worktree.`,
      ]
    : [];
  const testing = agentCommands?.length
    ? ["", "Antes de terminar, ejecuta desde el worktree y deja en verde (anota la salida en «Cómo probar»):", ...agentCommands.map((cmd) => `- \`${cmd}\``)]
    : [];
  const id = shortId(task.id);
  const model = task.assignedModel ? formatTarget({ runtime: task.assignedRuntime ?? "opencode", model: task.assignedModel }) : runtime;
  if (task.role === "review" && reviewOfTask) {
    return [
      `# Revisión ${id} · ${reviewOfTask.title}`,
      "",
      `- Runtime: ${model}${task.independence === "broken" ? " · **independencia rota (misma familia que el autor)**" : ""}`,
      `- Worktree (solo lectura, HEAD separado): \`${worktree}\``,
      `- Rama revisada: \`${reviewOfTask.branch}\` sobre \`${reviewOfTask.baseRef}\``,
      `- Criterio de aceptación: ${reviewOfTask.acceptance}`,
      `- Archivos permitidos del autor: ${reviewOfTask.filesAllowed.join(", ") || "(ninguno)"}`,
      "",
      "Pasos:",
      `1. Lee \`${handoffPath(reviewOfTask)}\` y el diff: \`git diff ${reviewOfTask.baseRef}...HEAD\`.`,
      "2. No edites archivos.",
      `   El \`${handoffPath(reviewOfTask)}\` forma parte del protocolo de la fábrica y siempre está permitido: no es un hallazgo.`,
      "   Los fallos del entorno de revisión (sin red local, sin Docker, EROFS) no son defectos del diff: anótalos como límite, no como hallazgo.",
      "   Limítate al diff y a lo que toca; no explores el resto del repositorio.",
      ...REVIEW_SEVERITY,
      `3. Emite el veredicto: \`factory review ${id} --verdict approved|changes_requested --notes "<hallazgos>"\`.`,
      ...forbidden,
      ...testing,
      ...(headless ? [HEADLESS_REVIEW_NOTE] : []),
    ].join("\n");
  }
  return [
    `# Tarea ${id} · ${task.title}`,
    "",
    `- Runtime: ${model}${task.degraded ? " (degradado para estirar la ventana)" : ""}`,
    `- Rol: ${task.role} · dificultad: ${task.difficulty}`,
    `- Worktree: \`${worktree}\` · rama \`${task.branch}\``,
    `- Criterio de aceptación: ${task.acceptance}`,
    `- Archivos permitidos: ${task.filesAllowed.join(", ") || "(ninguno)"}`,
    ...(task.description ? [`- Descripción: ${task.description}`] : []),
    "",
    "Reglas:",
    "1. Trabaja solo dentro del worktree y de los archivos permitidos (más el HANDOFF).",
    `2. Lee \`${handoffPath(task)}\`: si otro runtime empezó la tarea, continúa desde ahí y desde el último commit WIP.`,
    `3. Haz checkpoints frecuentes: \`factory checkpoint ${id} -m "<qué hiciste>"\`.`,
    "4. Mantén el HANDOFF al día (Objetivo, Estado, Decisiones, Archivos tocados, Qué falta, Cómo probar, Bloqueos).",
    `5. Al terminar: \`factory done ${id}\`. No hagas push ni merge.`,
    `6. Si el CLI te avisa de un límite de uso: \`factory limit ${runtime} --message "<texto del aviso>"\` y detente.`,
    ...forbidden,
    ...testing,
    ...(headless ? [HEADLESS_NOTE] : []),
  ].join("\n");
}
