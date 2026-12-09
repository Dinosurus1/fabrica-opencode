/**
 * Antigravity (`agy`) como runtime de la cola: cupo observado con `agy usage`.
 *
 * Antigravity tiene dos bolsas de cupo, cada una con ventana semanal y de 5 h:
 * modelos Gemini (grupo "") y modelos Claude/GPT servidos por Antigravity
 * (grupo "claude-gpt"). A diferencia de Claude Code y Codex, aquí el saldo es
 * oficial: el estado se marca `observed`.
 *
 * Funciones puras salvo `leerUsoAgy`, que ejecuta `agy usage`.
 */

import { runArgv } from "../exec.js";
import { initialState } from "./quota.js";
import type { RuntimeState } from "./types.js";

export interface CuotaAgy {
  grupo: string;
  ventana: string;
  /** Porcentaje restante (0–100). */
  restante: number;
  renueva: string;
}

/** Interpreta `agy usage` (columnas separadas por tabulador). */
export function parseAgyUsage(texto: string): CuotaAgy[] {
  const out: CuotaAgy[] = [];
  for (const line of texto.split(/\r?\n/)) {
    const cols = line.split("\t").map((c) => c.trim());
    const pct = cols[2]?.match(/^(\d+(?:\.\d+)?)%$/);
    if (cols.length >= 4 && pct) out.push({ grupo: cols[0]!, ventana: cols[1]!, restante: Number(pct[1]), renueva: cols[3]! });
  }
  return out;
}

export const AGY_GROUP_GEMINI = "";
export const AGY_GROUP_OTHER = "claude-gpt";

/** Grupo de cuota de un modelo de Antigravity: Claude/GPT van aparte de Gemini. */
export function agyGroup(model: string | null): string {
  return model && /^(claude|gpt)/i.test(model) ? AGY_GROUP_OTHER : AGY_GROUP_GEMINI;
}

function filasDe(cuota: CuotaAgy[], group: string): CuotaAgy[] {
  return cuota.filter((c) => (group === AGY_GROUP_OTHER ? /claude|gpt/i.test(c.grupo) : /gemini/i.test(c.grupo)));
}

/** Por debajo de este porcentaje se marca `near_limit` (solo pista para el enrutado). */
export const AGY_NEAR_LIMIT_PCT = 15;

/**
 * Estado observado de un grupo a partir de `agy usage`. Sin cupo en alguna
 * ventana → `cooling_down` hasta la renovación más tardía de las agotadas.
 * Un estado `disabled` (manual) no se toca.
 */
export function stateFromAgyUsage(current: RuntimeState | null, cuota: CuotaAgy[], group: string, now: Date): RuntimeState | null {
  const filas = filasDe(cuota, group);
  if (filas.length === 0) return null;
  const base = current ?? initialState("antigravity", group, now);
  if (base.status === "disabled") return base;
  const agotadas = filas.filter((f) => f.restante < 1);
  const minimo = Math.min(...filas.map((f) => f.restante));
  const note = filas.map((f) => `${f.ventana.replace(/ Limit Remaining/i, "")} ${f.restante}%`).join(" · ");
  if (agotadas.length > 0) {
    const fechas = agotadas.map((f) => new Date(f.renueva)).filter((d) => Number.isFinite(d.getTime()) && d.getTime() > now.getTime());
    const resumeAt = fechas.length > 0 ? new Date(Math.max(...fechas.map((d) => d.getTime()))) : new Date(now.getTime() + 60 * 60_000);
    return { ...base, status: "cooling_down", resumeAt, lastLimitHitAt: base.lastLimitHitAt ?? now, source: "observed", note, updatedAt: now };
  }
  return {
    ...base,
    status: minimo < AGY_NEAR_LIMIT_PCT ? "near_limit" : "available",
    resumeAt: null,
    source: "observed",
    note,
    updatedAt: now,
  };
}

export async function leerUsoAgy(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Promise<CuotaAgy[]> {
  const result = await runArgv(["agy", "usage"], cwd, 30_000, { env, stdin: "ignore" });
  return result.exitCode === 0 ? parseAgyUsage(result.stdout) : [];
}
