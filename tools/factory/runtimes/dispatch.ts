/**
 * Despachador multi-proyecto con guardas de presupuesto.
 *
 * Recorre los proyectos en orden de prioridad y ejecuta en headless como
 * máximo una tarea del runtime pedido. Guardas (todas configurables por
 * entorno y documentadas en GUIA-uso-diario):
 *
 * - Reserva de ventana: deja sin gastar una fracción de la ventana estimada
 *   (`FACTORY_RESERVE_RATIO`, 0,3 por defecto) para que el dueño use sus terminales.
 * - `near_limit`: no empieza tareas largas (dificultad `hard`).
 * - Reintentos: `FACTORY_MAX_ATTEMPTS` fallos headless por tarea → `blocked`.
 * - Tiempo: `FACTORY_TASK_TIMEOUT_MINUTES` por ejecución.
 * - Prioridad: Claude/Codex solo atienden proyectos de menor prioridad cuando
 *   el de mayor prioridad no tiene trabajo posible para ese runtime.
 *
 * La exclusión «una tarea headless activa por runtime» la garantiza la CLI con
 * un advisory lock de sesión en PostgreSQL.
 */

import type { Orchestrator } from "./orchestrator.js";
import { softLimitFor } from "./quota.js";
import type { RtTask, RuntimeId } from "./types.js";

export interface DispatchGuards {
  reserveRatio: number;
  maxAttempts: number;
  taskTimeoutMs: number;
}

function numberFrom(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const value = Number(env[key]);
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

export function guardsFromEnv(env: NodeJS.ProcessEnv = process.env): DispatchGuards {
  return {
    reserveRatio: numberFrom(env, "FACTORY_RESERVE_RATIO", 0.3, 0, 0.95),
    maxAttempts: Math.round(numberFrom(env, "FACTORY_MAX_ATTEMPTS", 2, 1, 10)),
    taskTimeoutMs: numberFrom(env, "FACTORY_TASK_TIMEOUT_MINUTES", 25, 1, 240) * 60_000,
  };
}

export type DispatchOutcome =
  | { status: "ran"; project: string; result: Record<string, unknown> }
  | { status: "waiting"; reason: string; resumeAt: string | null }
  | { status: "reserve_reached"; reason: string }
  | { status: "idle"; skipped: string[] };

/** Peticiones que la fábrica puede gastar en la ventana antes de la reserva. */
export function factoryBudget(softLimit: number | null, reserveRatio: number): number | null {
  if (softLimit === null) return null;
  return Math.max(0, Math.floor(softLimit * (1 - reserveRatio)));
}

export async function dispatchOnce(
  projects: readonly Orchestrator[],
  runtime: RuntimeId,
  guards: DispatchGuards,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DispatchOutcome> {
  if (projects.length === 0) return { status: "idle", skipped: ["sin proyectos"] };
  const state = await projects[0]!.state(runtime, "");
  if (state.status === "cooling_down" || state.status === "disabled") {
    return {
      status: "waiting",
      reason: `${runtime} en ${state.status}${state.note ? ` (${state.note})` : ""}`,
      resumeAt: state.resumeAt?.toISOString() ?? null,
    };
  }
  const budget = factoryBudget(softLimitFor(runtime, "", env), guards.reserveRatio);
  if (runtime !== "opencode" && budget !== null && state.requestsInWindow >= budget) {
    return {
      status: "reserve_reached",
      reason: `uso estimado ${state.requestsInWindow} ≥ ${budget} (reserva ${Math.round(guards.reserveRatio * 100)} % para uso manual; estimación local)`,
    };
  }
  const nearLimit = state.status === "near_limit";
  const filter = (task: RtTask): string | null => {
    if (nearLimit && task.difficulty === "hard") return "near_limit: no se empiezan tareas largas";
    if (task.attempts >= guards.maxAttempts) return `tope de ${guards.maxAttempts} intentos`;
    return null;
  };
  const skipped: string[] = [];
  for (const orchestrator of projects) {
    const result = await orchestrator.runHeadless(runtime, {
      filter,
      maxAttempts: guards.maxAttempts,
      timeoutMs: guards.taskTimeoutMs,
    });
    if (result.status !== "idle") return { status: "ran", project: orchestrator.projectPath, result };
    for (const reason of (result.skipped as string[] | undefined) ?? []) skipped.push(`${orchestrator.projectPath}: ${reason}`);
  }
  return { status: "idle", skipped };
}
