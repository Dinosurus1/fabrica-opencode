/**
 * Transiciones del estado de cuota por runtime/grupo.
 *
 * Funciones puras: reciben el estado y `now`, devuelven el estado nuevo. La
 * persistencia vive en `store.ts`. Todo valor es una estimación local; ningún
 * proveedor entrega aquí saldo oficial.
 */

import type { LimitSignal } from "./limits.js";
import type { RuntimeId, RuntimeState, StateSource } from "./types.js";
import type { RtStore } from "./store.js";

export interface DeepseekBudget {
  spentUsd: number;
  budgetUsd: number;
  warnUsd: number;
  unknownRuns: number;
}

/** Un ajuste puede reducir el tope, nunca elevar el máximo absoluto autorizado. */
export function deepseekBudgetFromEnv(env: NodeJS.ProcessEnv): Pick<DeepseekBudget, "budgetUsd" | "warnUsd"> {
  const amount = (key: string, fallback: number): number => {
    if (env[key] === undefined) return fallback;
    const value = Number(env[key]);
    if (!Number.isFinite(value) || value < 0 || env[key]?.trim() === "") throw new Error(`${key} debe ser un importe USD no negativo.`);
    return value;
  };
  const budgetUsd = amount("FACTORY_DEEPSEEK_BUDGET_USD", 10);
  if (budgetUsd > 10) throw new Error("FACTORY_DEEPSEEK_BUDGET_USD no puede superar el tope autorizado de 10 USD.");
  return { budgetUsd, warnUsd: Math.min(budgetUsd, amount("FACTORY_DEEPSEEK_WARN_USD", 5)) };
}

/** Suma global del ledger existente; no depende del proyecto ni de ventanas de 5 h. */
export async function readDeepseekBudget(store: RtStore, env: NodeJS.ProcessEnv): Promise<DeepseekBudget> {
  let spentUsd = 0;
  let unknownRuns = 0;
  const pending = new Set<string>();
  // Por ejecución manda el último `spend` (una conciliación manual sustituye al desconocido).
  const byExecution = new Map<string, unknown>();
  const anonymous: unknown[] = [];
  for (const task of await store.listTasks(null)) {
    for (const event of await store.listEvents(task.id)) {
      if (event.runtime !== "opencode" || event.detail.group !== "deepseek") continue;
      if (event.kind === "spend_pending") {
        pending.add(String(event.detail.execution_id ?? event.id));
        continue;
      }
      if (event.kind !== "spend") continue;
      if (typeof event.detail.execution_id === "string") byExecution.set(event.detail.execution_id, event.detail.cost_usd);
      else anonymous.push(event.detail.cost_usd);
    }
  }
  for (const cost of [...byExecution.values(), ...anonymous]) {
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) unknownRuns++;
    else spentUsd = Math.round((spentUsd + cost) * 1e12) / 1e12;
  }
  for (const id of pending) if (!byExecution.has(id)) unknownRuns++;
  return { ...deepseekBudgetFromEnv(env), spentUsd, unknownRuns };
}

/** Se aplica después de effectiveState: el aviso monetario no vence a las 5 h. */
export function applyDeepseekBudget(state: RuntimeState, budget: DeepseekBudget, now: Date): RuntimeState {
  if (state.runtime !== "opencode" || state.group !== "deepseek") return state;
  if (budget.unknownRuns > 0 || budget.spentUsd >= budget.budgetUsd) {
    return {
      ...state, status: "disabled", source: "estimated", resumeAt: null, updatedAt: now,
      note: budget.unknownRuns > 0
        ? `DeepSeek deshabilitado: ${budget.unknownRuns} ejecución(es) activa(s) o sin coste verificable; requiere finalizar o conciliar el gasto (estimación local).`
        : `DeepSeek deshabilitado: gasto ${budget.spentUsd} USD ≥ tope ${budget.budgetUsd} USD (estimación local).`,
    };
  }
  if (state.status === "available" && budget.spentUsd >= budget.warnUsd) {
    return { ...state, status: "near_limit", source: "estimated", note: `Aviso DeepSeek: ${budget.spentUsd}/${budget.budgetUsd} USD; umbral ${budget.warnUsd} USD (estimación local).` };
  }
  return state;
}

export const WINDOW_MS = 5 * 3_600_000;

/** Espera estimada para un límite de modelo gratuito sin hora (observado: ~1 min). */
export const FREE_LIMIT_ESTIMATE_MS = 10 * 60_000;
export const NEAR_LIMIT_RATIO = 0.8;

export const QUOTA_DISCLAIMER =
  "Estimación local: la fábrica cuenta peticiones propias; no es el saldo oficial del proveedor.";

/**
 * Peticiones estimadas por ventana de 5 h antes de marcar `near_limit`.
 * Son pistas conservadoras, ajustables con `FACTORY_SOFT_LIMIT_<RUNTIME>`.
 */
export const DEFAULT_SOFT_LIMITS: Record<string, number> = {
  "claude-code": 30,
  codex: 30,
  "opencode:openai": 30,
};

export function softLimitFor(runtime: RuntimeId, group: string, env: NodeJS.ProcessEnv = process.env): number | null {
  const key = group ? `${runtime}:${group}` : runtime;
  const envKey = `FACTORY_SOFT_LIMIT_${key.replace(/[^a-z0-9]+/gi, "_").toUpperCase()}`;
  const fromEnv = Number(env[envKey]);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return DEFAULT_SOFT_LIMITS[key] ?? null;
}

export function initialState(runtime: RuntimeId, group: string, now: Date): RuntimeState {
  return {
    runtime,
    group,
    status: "available",
    windowStartedAt: null,
    lastLimitHitAt: null,
    resumeAt: null,
    source: "estimated",
    requestsInWindow: 0,
    limitHits: 0,
    note: null,
    updatedAt: now,
  };
}

/**
 * Estado efectivo en `now`: libera `cooling_down` vencido, reinicia la
 * ventana caducada y recalcula `near_limit`. `disabled` no cambia solo.
 */
export function effectiveState(state: RuntimeState, now: Date, softLimit: number | null = null): RuntimeState {
  const next = { ...state };
  if (next.status === "disabled") return next;
  if (next.status === "cooling_down") {
    if (next.resumeAt && next.resumeAt.getTime() <= now.getTime()) {
      next.status = "available";
      next.windowStartedAt = null;
      next.requestsInWindow = 0;
      next.resumeAt = null;
      next.note = "ventana reiniciada al pasar resume_at";
      next.updatedAt = now;
    } else {
      return next;
    }
  }
  if (next.windowStartedAt && now.getTime() - next.windowStartedAt.getTime() >= WINDOW_MS) {
    next.windowStartedAt = null;
    next.requestsInWindow = 0;
  }
  const near = softLimit !== null && next.requestsInWindow >= Math.ceil(softLimit * NEAR_LIMIT_RATIO);
  // Un `near_limit` observado (saldo oficial, p. ej. `agy usage`) se mantiene hasta la siguiente lectura.
  const observedNear = state.status === "near_limit" && state.source === "observed";
  next.status = near || observedNear ? "near_limit" : "available";
  return next;
}

/** Registra una petición/tarea iniciada en la ventana actual. */
export function recordUse(state: RuntimeState, now: Date, softLimit: number | null = null, count = 1): RuntimeState {
  const current = effectiveState(state, now, softLimit);
  if (current.status === "cooling_down" || current.status === "disabled") return current;
  const next = {
    ...current,
    windowStartedAt: current.windowStartedAt ?? now,
    requestsInWindow: current.requestsInWindow + count,
    updatedAt: now,
  };
  return effectiveState(next, now, softLimit);
}

/**
 * Aplica una señal de límite: `cooling_down` con la hora observada o, si no la
 * hay, primer uso de la ventana + 5 h (o now + 5 h).
 */
export function applyLimitSignal(state: RuntimeState, signal: LimitSignal, now: Date): RuntimeState {
  let resumeAt: Date;
  let source: StateSource;
  if (signal.resumeAt && signal.resumeAt.getTime() > now.getTime()) {
    resumeAt = signal.resumeAt;
    source = "observed";
  } else if (signal.kind === "free_limit") {
    resumeAt = new Date(now.getTime() + FREE_LIMIT_ESTIMATE_MS);
    source = "estimated";
  } else {
    const start = state.windowStartedAt ?? now;
    const estimated = new Date(start.getTime() + WINDOW_MS);
    resumeAt = estimated.getTime() > now.getTime() ? estimated : new Date(now.getTime() + WINDOW_MS);
    source = "estimated";
  }
  return {
    ...state,
    status: "cooling_down",
    windowStartedAt: state.windowStartedAt ?? now,
    lastLimitHitAt: now,
    resumeAt,
    source,
    limitHits: state.limitHits + 1,
    note: `${signal.kind}: ${signal.message}`.slice(0, 500),
    updatedAt: now,
  };
}

/** Override manual de la hora de reinicio (`factory runtime set-resume`). */
export function setManualResume(state: RuntimeState, resumeAt: Date, now: Date): RuntimeState {
  const cooling = resumeAt.getTime() > now.getTime();
  return {
    ...state,
    status: cooling ? "cooling_down" : "available",
    resumeAt: cooling ? resumeAt : null,
    source: "manual",
    note: cooling ? "resume_at fijado a mano" : "liberado a mano",
    updatedAt: now,
  };
}

export function setDisabled(state: RuntimeState, disabled: boolean, note: string, now: Date): RuntimeState {
  return {
    ...state,
    status: disabled ? "disabled" : "available",
    note,
    source: "manual",
    resumeAt: disabled ? state.resumeAt : null,
    updatedAt: now,
  };
}

/** Acepta ISO o relativo (`+2h`, `+90m`, `+1h30m`). */
export function parseResumeArg(value: string, now: Date): Date {
  const trimmed = value.trim();
  if (trimmed.startsWith("+")) {
    let ms = 0;
    for (const match of trimmed.slice(1).matchAll(/(\d+)\s*([dhm])/gi)) {
      const n = Number(match[1]);
      const unit = match[2]!.toLowerCase();
      ms += unit === "d" ? n * 86_400_000 : unit === "h" ? n * 3_600_000 : n * 60_000;
    }
    if (ms <= 0) throw new Error(`Duración no válida: ${value}. Usa +2h, +90m o +1h30m.`);
    return new Date(now.getTime() + ms);
  }
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) throw new Error(`Fecha no válida: ${value}. Usa ISO 8601 o +2h.`);
  return date;
}
