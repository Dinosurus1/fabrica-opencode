/**
 * Matriz de roles, cadenas de fallback entre runtimes y decisión de asignación.
 *
 * Orden ante un límite: degradar dentro del runtime (si la tarea lo tolera),
 * rerutear al siguiente de la cadena, aparcar hasta `resume_at`. Una tarea
 * difícil nunca baja a un modelo débil: se aparca.
 *
 * Los modelos gratuitos no se escriben aquí: `free:*` se expande con el
 * catálogo (`pricing_kind = 'free'`). Funciones puras; no accede a nada.
 */

import { modelFamily, type ModelFamily } from "../routing.js";
import { agyGroup } from "./antigravity.js";
import { applyDeepseekBudget, effectiveState, initialState, type DeepseekBudget } from "./quota.js";
import { isPeak, nextOffPeak } from "./offpeak.js";
import type { Difficulty, RtTask, RuntimeId, RuntimeState, Target, TaskRole } from "./types.js";

/** Cadenas por rol. `opencode:<provider/model>` o `opencode:free:*`. */
/**
 * Gemini en Antigravity va primero en planificación e implementación: es la
 * cuota más barata del dueño (plan de estudiante). Solo entra si `antigravity`
 * está habilitado (contrato, FACTORY_RUNTIMES o FACTORY_HEADLESS_ANTIGRAVITY=1);
 * si no, la cadena sigue como antes. En revisión va detrás de Codex y Claude
 * para que, cuando Gemini implemente, revise otra familia.
 */
export const ROLE_MATRIX: Record<TaskRole, string[]> = {
  architecture: [
    "antigravity:gemini-4-neon-high",
    "codex:gpt-6.1-sol",
    "claude-code:opus",
    "opencode:openai/gpt-6.1-sol#medium",
    "opencode:opencode-go/kimi-k2.7-code",
  ],
  review: [
    "codex:gpt-6.1-sol",
    "claude-code:opus",
    "antigravity:gemini-4-neon-high",
    "opencode:openai/gpt-6.1-sol#medium",
    "opencode:offpeak:deepseek",
    "opencode:opencode-go/kimi-k2.7-code",
    "opencode:opencode-go/deepseek-v4.1-flash",
  ],
  impl_hard: [
    "antigravity:gemini-4-neon-high",
    "claude-code:opus",
    "codex:gpt-6.1-sol",
    "opencode:offpeak:deepseek",
    "opencode:opencode-go/deepseek-v4.1-flash",
  ],
  impl_repetitive: ["antigravity:gemini-4-neon-medium", "opencode:offpeak:deepseek", "opencode:opencode-go/glm-5.3-flash", "opencode:free:*"],
  security_qa: ["opencode:offpeak:deepseek", "opencode:opencode-go/minimax-m3", "opencode:free:*"],
};

/**
 * Id real del catálogo de OpenCode (verificado el 18-11 con `opencode models`:
 * deepseek/deepseek-flash y deepseek/deepseek-v4-pro). `deepseek-v4.1-flash-1017`
 * no existe en el proveedor: provocó «Model unavailable».
 */
export const DEFAULT_DEEPSEEK_MODEL = "deepseek/deepseek-flash";

export function deepseekModelFromEnv(env: NodeJS.ProcessEnv): string {
  const model = env.FACTORY_DEEPSEEK_MODEL?.trim() || DEFAULT_DEEPSEEK_MODEL;
  if (!/^deepseek\/[^\s]+$/.test(model)) throw new Error("FACTORY_DEEPSEEK_MODEL debe ser deepseek/<modelo>.");
  return model;
}

/**
 * Escalera de degradado dentro del mismo runtime (verificada con
 * `claude --help` y `codex debug models` el 2026-11-17). Estira la ventana; no
 * la reinicia. `maxDifficulty` es la tarea más difícil que admite cada paso:
 * `gpt-6-luna` y `haiku` solo para tareas `easy`.
 */
export const DEGRADE_LADDER: Partial<Record<RuntimeId, Array<{ model: string; maxDifficulty: Difficulty }>>> = {
  "claude-code": [
    { model: "opus", maxDifficulty: "hard" },
    { model: "sonnet", maxDifficulty: "medium" },
    { model: "haiku", maxDifficulty: "easy" },
  ],
  codex: [
    { model: "gpt-6.1-sol", maxDifficulty: "hard" },
    { model: "gpt-6.1-terra", maxDifficulty: "medium" },
    { model: "gpt-6-luna", maxDifficulty: "easy" },
  ],
  // `agy models` (08-12): niveles de razonamiento de Gemini 4 Neon.
  antigravity: [
    { model: "gemini-4-neon-high", maxDifficulty: "hard" },
    { model: "gemini-4-neon-medium", maxDifficulty: "medium" },
    { model: "gemini-4-neon-low", maxDifficulty: "easy" },
  ],
};

const DIFFICULTY_RANK: Record<Difficulty, number> = { easy: 0, medium: 1, hard: 2 };

/** Roles cuyo trabajo no puede bajar a Go/free ni degradarse en tareas `hard`. */
const HARD_ROLES = new Set<TaskRole>(["architecture", "review", "impl_hard"]);

/** Prefijo de los destinos que vienen del auditor elegido por el dueño. */
export const AUDITOR_PREFIX = "auditor:";

export function parseTarget(spec: string, deepseekModel = DEFAULT_DEEPSEEK_MODEL): Target {
  if (spec.startsWith(AUDITOR_PREFIX)) return { ...parseTarget(spec.slice(AUDITOR_PREFIX.length), deepseekModel), explicit: true };
  if (spec === "opencode:offpeak:deepseek") return { runtime: "opencode", model: deepseekModel, offPeakOnly: true };
  const index = spec.indexOf(":");
  const runtime = (index > 0 ? spec.slice(0, index) : spec) as RuntimeId;
  const model = index > 0 ? spec.slice(index + 1) || null : null;
  return { runtime, model };
}

export function formatTarget(target: Target): string {
  return target.model ? `${target.runtime}:${target.model}` : target.runtime;
}

/** Familia del modelo efectivo de un destino. */
export function targetFamily(target: Target): ModelFamily {
  if (quotaGroup(target) === "deepseek") return "deepseek";
  if (target.runtime === "claude-code") return "claude";
  if (target.runtime === "codex") return "gpt";
  if (target.runtime === "antigravity") return target.model ? modelFamily(target.model) : "gemini";
  if (target.runtime === "fake") return target.model ? modelFamily(target.model) : "other";
  return target.model ? modelFamily(target.model) : "other";
}

/**
 * Grupo de cuota: la cuenta para Claude/Codex; el proveedor en OpenCode, salvo
 * los modelos de `opencode/*` (gratuitos), cuyo límite es por modelo (un 429
 * free-limit en glm no afectó a mimo, observado el 2026-11-17).
 */
export function quotaGroup(target: Target): string {
  if (target.runtime === "antigravity") return agyGroup(target.model);
  if (target.runtime !== "opencode" || !target.model) return "";
  const slash = target.model.indexOf("/");
  const provider = slash > 0 ? target.model.slice(0, slash) : "";
  if (provider === "opencode") return target.model.split("#")[0]!;
  return provider;
}

/** Expande `opencode:free:*` con los modelos gratuitos del catálogo. */
export function expandChain(specs: readonly string[], freeModels: readonly string[], deepseekModel = DEFAULT_DEEPSEEK_MODEL): Target[] {
  const out: Target[] = [];
  for (const spec of specs) {
    const target = parseTarget(spec, deepseekModel);
    if (target.runtime === "opencode" && target.model === "free:*") {
      for (const model of freeModels) out.push({ runtime: "opencode", model, ...(target.explicit ? { explicit: true } : {}) });
    } else {
      out.push(target);
    }
  }
  const seen = new Set<string>();
  return out.filter((target) => {
    const key = formatTarget(target);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function chainFor(task: Pick<RtTask, "role" | "runtimePreference">, freeModels: readonly string[], deepseekModel = DEFAULT_DEEPSEEK_MODEL): Target[] {
  const specs = task.runtimePreference.length > 0 ? task.runtimePreference : ROLE_MATRIX[task.role];
  return expandChain(specs, freeModels, deepseekModel);
}

export type StateLookup = (runtime: RuntimeId, group: string) => RuntimeState | null;

export interface DecideInput {
  task: Pick<RtTask, "role" | "difficulty" | "runtimePreference">;
  freeModels: readonly string[];
  states: StateLookup;
  now: Date;
  deepseekModel?: string;
  deepseekBudget?: DeepseekBudget;
  /**
   * Tarea con superficie sensible (credenciales, auth, pagos, secretos,
   * archivos no_tocar) o proyecto que prohíbe modelos gratuitos: los free se
   * saltan porque el proveedor usa los datos para entrenar (regla del dueño, 17-11).
   */
  sensitive?: boolean;
  /** Runtimes que no se consideran (p. ej., el que acaba de fallar). */
  exclude?: readonly RuntimeId[];
  /** Familia del autor: en revisiones se evita. */
  authorFamily?: ModelFamily | null;
  /**
   * Si solo queda la familia del autor, ¿se le asigna igualmente la revisión
   * (independencia rota)? Por defecto no: la revisión espera a otra familia.
   * Una autorrevisión que pide cambios no converge (31 rondas de DeepSeek
   * sobre su propio código el 09-12, hasta agotar el saldo).
   */
  allowSameFamily?: boolean;
  /** Runtimes con modo headless/pull disponible; por defecto todos. */
  enabledRuntimes?: readonly RuntimeId[];
  softLimit?: (runtime: RuntimeId, group: string) => number | null;
}

export type Decision =
  | {
      action: "assign";
      target: Target;
      degraded: boolean;
      independence: "ok" | "broken" | null;
      reason: string;
      warnings: string[];
    }
  | { action: "park"; resumeAt: Date | null; reason: string; skipped: string[] };

function toleratesDegrade(role: TaskRole, difficulty: Difficulty): boolean {
  if (role === "impl_repetitive" || role === "security_qa") return true;
  return difficulty !== "hard";
}

/** Primer modelo más liviano admisible para la dificultad, si existe. */
export function degradeModel(target: Target, difficulty: Difficulty): string | null {
  const ladder = DEGRADE_LADDER[target.runtime];
  if (!ladder) return null;
  const start = Math.max(0, ladder.findIndex((step) => step.model === target.model));
  for (let i = start + 1; i < ladder.length; i++) {
    if (DIFFICULTY_RANK[difficulty] <= DIFFICULTY_RANK[ladder[i]!.maxDifficulty]) return ladder[i]!.model;
  }
  return null;
}

/** Modelo gratuito del catálogo (o de `opencode/*`, el proveedor de modelos free). */
export function isFreeTarget(target: Target, freeModels: readonly string[]): boolean {
  if (target.runtime !== "opencode" || !target.model) return false;
  const model = target.model.split("#")[0]!;
  return freeModels.includes(model) || model.startsWith("opencode/");
}

function isWeakForHard(target: Target, role: TaskRole, difficulty: Difficulty): boolean {
  if (!HARD_ROLES.has(role) || difficulty !== "hard") return false;
  if (target.runtime !== "opencode") return false;
  const provider = quotaGroup(target);
  // Go/free no sustituyen a Claude/Codex/GPT en trabajo difícil.
  return provider !== "openai" && provider !== "anthropic";
}

/**
 * Decide el destino de una tarea. Recorre la cadena saltando runtimes en
 * `cooling_down`/`disabled`, familias iguales en revisiones y destinos débiles
 * para trabajo difícil. `near_limit` solo es pista: degrada si se tolera o
 * prefiere el siguiente, pero no bloquea.
 */
export function decide(input: DecideInput): Decision {
  const { task, now } = input;
  let chain = chainFor(task, input.freeModels, input.deepseekModel);
  const skipped: string[] = [];
  const fallbackWarnings: string[] = [];
  const enabled: RuntimeId[] | undefined = input.enabledRuntimes?.filter((runtime) => runtime !== "fake");
  if (enabled && enabled.length > 0 && !chain.some((target) => enabled.includes(target.runtime))) {
    // Instalación parcial (p. ej., solo Codex): la cadena del rol no nombra ningún
    // runtime disponible. Último recurso: el modelo por defecto de cada runtime habilitado.
    skipped.push(...chain.map((target) => `${formatTarget(target)}: runtime no habilitado`));
    chain = enabled.map((runtime) => ({ runtime, model: null, explicit: true }));
    fallbackWarnings.push(`la cadena de ${task.role} no incluye runtimes habilitados; se usa el modelo por defecto de ${enabled.join(", ")}`);
  }
  const resumeCandidates: Date[] = [];
  let nearLimitBackup: Decision | null = null;
  let sameFamilyBackup: Target | null = null;
  /** Familia del autor sin cupo u horario: no aporta hora de vuelta si no se permite esa familia. */
  let sameFamilyWaiting: Target | null = null;

  for (const target of chain) {
    const label = formatTarget(target);
    if (input.exclude?.includes(target.runtime)) {
      skipped.push(`${label}: excluido`);
      continue;
    }
    if (input.enabledRuntimes && !input.enabledRuntimes.includes(target.runtime)) {
      skipped.push(`${label}: runtime no habilitado`);
      continue;
    }
    // Antigravity es opt-in: sin lista de runtimes habilitados no se asume.
    if (!input.enabledRuntimes && target.runtime === "antigravity" && !target.explicit) {
      skipped.push(`${label}: Antigravity solo con habilitación explícita`);
      continue;
    }
    if (input.sensitive && isFreeTarget(target, input.freeModels)) {
      skipped.push(`${label}: tarea sensible; los modelos gratuitos usan los datos para entrenar`);
      continue;
    }
    if (!target.explicit && isWeakForHard(target, task.role, task.difficulty)) {
      skipped.push(`${label}: no adecuado para trabajo difícil`);
      continue;
    }
    const group = quotaGroup(target);
    const raw = input.states(target.runtime, group) ?? initialState(target.runtime, group, now);
    const effective = effectiveState(raw, now, input.softLimit?.(target.runtime, group) ?? null);
    const state = input.deepseekBudget ? applyDeepseekBudget(effective, input.deepseekBudget, now) : effective;
    if (state.status === "disabled") {
      skipped.push(`${label}: disabled`);
      continue;
    }
    const sameFamily = Boolean(input.authorFamily && input.authorFamily !== "other" && targetFamily(target) === input.authorFamily);
    // Si no se acepta la familia del autor, su hora de vuelta no sirve: la tarea
    // se aparcaría hasta esa hora para saltarla otra vez por familia al despertar.
    const resumeCounts = !sameFamily || input.allowSameFamily === true;
    const familyNote = sameFamily && !resumeCounts ? " (misma familia que el autor)" : "";
    // También se aplica al modelo directo escrito a mano: no permite eludir el alias.
    if ((target.offPeakOnly || group === "deepseek") && isPeak(now)) {
      const availableAt = nextOffPeak(now);
      const resumeAt = state.resumeAt && state.resumeAt > availableAt ? nextOffPeak(state.resumeAt) : availableAt;
      if (resumeCounts) resumeCandidates.push(resumeAt);
      else sameFamilyWaiting ??= target;
      skipped.push(`${label}: horario peak de Colombia; off-peak desde ${resumeAt.toISOString()}${familyNote}`);
      continue;
    }
    if (state.status === "cooling_down") {
      skipped.push(`${label}: cooling_down hasta ${state.resumeAt?.toISOString() ?? "?"}${familyNote}`);
      if (!resumeCounts) sameFamilyWaiting ??= target;
      else if (state.resumeAt) resumeCandidates.push(target.offPeakOnly || group === "deepseek" ? nextOffPeak(state.resumeAt) : state.resumeAt);
      continue;
    }
    if (sameFamily) {
      skipped.push(`${label}: misma familia que el autor`);
      sameFamilyBackup ??= target;
      continue;
    }
    if (state.status === "near_limit") {
      const lighter = toleratesDegrade(task.role, task.difficulty) ? degradeModel(target, task.difficulty) : null;
      if (lighter) {
        return {
          action: "assign",
          target: { runtime: target.runtime, model: lighter },
          degraded: true,
          independence: input.authorFamily ? "ok" : null,
          reason: `${label} cerca del límite (${state.source === "observed" ? "saldo oficial" : "estimación"}): degradado a ${lighter} para estirar la ventana`,
          warnings: ["near_limit es una estimación local; degradar estira la ventana, no la reinicia", ...fallbackWarnings],
        };
      }
      nearLimitBackup ??= {
        action: "assign",
        target,
        degraded: false,
        independence: input.authorFamily ? "ok" : null,
        reason: `${label} cerca del límite (${state.source === "observed" ? "saldo oficial" : "estimación"}); no había alternativa mejor`,
        warnings: ["near_limit: evita empezar tareas largas en este runtime", ...fallbackWarnings],
      };
      skipped.push(`${label}: near_limit (pista)`);
      continue;
    }
    return {
      action: "assign",
      target,
      degraded: false,
      independence: input.authorFamily ? "ok" : null,
      reason: `${label} disponible`,
      warnings: [...fallbackWarnings],
    };
  }

  if (nearLimitBackup) return nearLimitBackup;
  if (sameFamilyBackup && input.allowSameFamily) {
    return {
      action: "assign",
      target: sameFamilyBackup,
      degraded: false,
      independence: "broken",
      reason: `Solo queda ${formatTarget(sameFamilyBackup)}, de la misma familia que el autor: independencia rota (marcada)`,
      warnings: ["independence=broken: la integración exige --accept-same-family o un contrato que acepte la misma familia", ...fallbackWarnings],
    };
  }
  const resumeAt = resumeCandidates.length > 0
    ? new Date(Math.min(...resumeCandidates.map((date) => date.getTime())))
    : null;
  const authorOnly = sameFamilyBackup ?? sameFamilyWaiting;
  if (authorOnly) {
    // Mismo prefijo que el resto de «sin alternativa»: el servicio la reintenta sola.
    const only = formatTarget(authorOnly);
    return {
      action: "park",
      resumeAt,
      reason: resumeAt
        ? `Ninguna alternativa adecuada: solo queda ${only}, de la familia del autor; la revisión espera a otra familia (próxima disponibilidad ${resumeAt.toISOString()})`
        : `Ninguna alternativa adecuada: solo queda ${only}, de la familia del autor; habilita otra familia o permite la misma en el contrato (allowSameFamilyAudit)`,
      skipped,
    };
  }
  return {
    action: "park",
    resumeAt,
    reason: resumeAt
      ? `Ninguna alternativa adecuada; próxima disponibilidad por cuota u horario off-peak (${resumeAt.toISOString()})`
      : "Ninguna alternativa adecuada ni hora de reinicio conocida; requiere intervención",
    skipped,
  };
}
