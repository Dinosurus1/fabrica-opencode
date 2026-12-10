/**
 * Ruteo de modelos por familia.
 *
 * Regla de oro: el revisor de una tarea no puede ser de la misma familia que
 * quien la escribió. Este módulo es la única fuente de verdad del mapa; los
 * prompts no hardcodean modelos.
 *
 * Una familia desconocida no acredita independencia: `sameFamily` la trata
 * como no independiente y el revisor se rechaza.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type ModelFamily =
  | "deepseek"
  | "glm"
  | "claude"
  | "kimi"
  | "minimax"
  | "gpt"
  | "gemini"
  | "qwen"
  | "mimo"
  | "grok"
  | "mistral"
  | "longcat"
  | "step"
  | "hy"
  | "other";

export type ReviewRole = "security" | "code" | "qa" | "plan";

export interface ParsedModelRef {
  providerID: string;
  modelID: string;
  variant: string | null;
}

export function parseModelRef(ref: string): ParsedModelRef {
  const trimmed = ref.trim();
  const hash = trimmed.indexOf("#");
  const withoutVariant = hash >= 0 ? trimmed.slice(0, hash) : trimmed;
  const variant = hash >= 0 ? trimmed.slice(hash + 1).trim() || null : null;
  const slash = withoutVariant.indexOf("/");
  if (slash <= 0) return { providerID: "opencode-go", modelID: withoutVariant, variant };
  return {
    providerID: withoutVariant.slice(0, slash),
    modelID: withoutVariant.slice(slash + 1),
    variant,
  };
}

export function formatModelRef(providerID: string, modelID: string, variant?: string | null): string {
  const base = `${providerID}/${modelID}`;
  return variant ? `${base}#${variant}` : base;
}

/**
 * ¿Está `providerId/modelId` en el catálogo de `ctx.model.list()` (array o
 * `{ data }`)? `null` si el catálogo no se puede leer: quien llama decide como
 * antes. Sirve para no fijar a una sesión un modelo de un proveedor que no
 * está conectado (p. ej. `opencode-go/*` sin la suscripción): OpenCode
 * fallaría con «Model unavailable».
 */
export function modelInCatalog(listed: unknown, providerId: string, modelId: string): boolean | null {
  const models = Array.isArray(listed) ? listed : (listed as { data?: unknown } | null | undefined)?.data;
  if (!Array.isArray(models)) return null;
  return models.some((item) => {
    if (!item || typeof item !== "object") return false;
    const candidate = item as Record<string, unknown>;
    if (String(candidate.providerID ?? candidate.providerId ?? "") !== providerId) return false;
    return [candidate.id, candidate.modelId, candidate.modelID].some((value) => String(value ?? "") === modelId);
  });
}

/** Modelo propio de un agente según `ctx.agent.list()` (array o `{ data }`), o `null`. */
export function agentModelFrom(
  listed: unknown,
  agentId: string,
): { providerID: string; id: string; variant?: string } | null {
  const agents = Array.isArray(listed) ? listed : (listed as { data?: unknown } | null | undefined)?.data;
  if (!Array.isArray(agents) || !agentId) return null;
  const agent = agents.find((item) => {
    if (!item || typeof item !== "object") return false;
    const raw = item as Record<string, unknown>;
    return String(raw.id ?? raw.agentID ?? raw.name ?? "") === agentId;
  }) as Record<string, unknown> | undefined;
  const model = (agent?.model ?? null) as Record<string, unknown> | null;
  const providerID = model?.providerID ? String(model.providerID) : "";
  const id = String(model?.id ?? model?.modelID ?? "");
  if (!providerID || !id) return null;
  return { providerID, id, ...(model?.variant ? { variant: String(model.variant) } : {}) };
}

export type ModelSlot =
  | "orchestrator"
  | "implementer"
  | "implementerEasy"
  | "security"
  | "code"
  | "qa"
  | "qaEasy"
  | "plan"
  | "planFallback"
  | "securityImportant"
  | "codeImportant"
  | "escalation"
  | "escalationFallback";
export type ModelSet = Readonly<Record<ModelSlot, string>>;

/** OpenCode Go (suscripción de pago). */
export const MODELS_GO: ModelSet = {
  orchestrator: "opencode-go/deepseek-v4.1-flash",
  implementer: "opencode-go/glm-5.3-flash",
  implementerEasy: "opencode-go/gpt-6-luna",
  security: "opencode-go/glm-5.3-flash",
  code: "opencode-go/claude-haiku-5-5",
  qa: "opencode-go/minimax-m3",
  qaEasy: "opencode-go/gpt-6-luna",
  plan: "openai/gpt-6.1-sol#medium",
  planFallback: "opencode-go/claude-haiku-5-5",
  securityImportant: "openai/gpt-6.1-sol#medium",
  codeImportant: "openai/gpt-6.1-sol#medium",
  escalation: "openai/gpt-6.1-sol#medium",
  escalationFallback: "opencode-go/kimi-k2.7-code",
};

/**
 * Modelos gratuitos de OpenCode (sin suscripción). Tres familias distintas
 * (deepseek, mimo, hy) para que autor y revisor nunca coincidan. Lo «importante»
 * sigue en GPT (cuenta de ChatGPT); si se agota, la cadena de respaldo pasa a free.
 */
export const MODELS_GRATIS: ModelSet = {
  orchestrator: "opencode/deepseek-v4.1-flash-free",
  implementer: "opencode/deepseek-v4.1-flash-free",
  implementerEasy: "opencode/hy4-flash-free",
  security: "opencode/mimo-v2.6-flash-free",
  code: "opencode/mimo-v2.6-flash-free",
  qa: "opencode/hy4-flash-free",
  qaEasy: "opencode/mimo-v2.6-flash-free",
  plan: "opencode/mimo-v2.6-flash-free",
  planFallback: "opencode/deepseek-v4.1-flash-free",
  securityImportant: "openai/gpt-6.1-sol#medium",
  codeImportant: "openai/gpt-6.1-sol#medium",
  escalation: "openai/gpt-6.1-sol#medium",
  escalationFallback: "opencode/deepseek-v4.1-flash-free",
};

export type ModelPreset = "gratis" | "go";

/** Archivo que escribe `scripts/modelos-agentes` con el juego activo. */
export function modelPresetFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HOME || homedir(), ".config/factory/modelos");
}

/**
 * Juego de modelos activo: `FACTORY_MODELOS` (gratis|go), si no el archivo de
 * `scripts/modelos-agentes`, y si no `gratis` (funciona sin suscripción).
 */
export function modelPreset(env: NodeJS.ProcessEnv = process.env): ModelPreset {
  const fromEnv = env.FACTORY_MODELOS?.trim();
  if (fromEnv === "go" || fromEnv === "gratis") return fromEnv;
  try {
    const fromFile = readFileSync(modelPresetFile(env), "utf8").trim();
    if (fromFile === "go" || fromFile === "gratis") return fromFile;
  } catch {
    // Sin archivo: valor por defecto.
  }
  return "gratis";
}

export function modelsFor(preset: ModelPreset): ModelSet {
  return preset === "go" ? MODELS_GO : MODELS_GRATIS;
}

/** Modelos del juego activo; se resuelve en cada lectura (cambiar de juego no exige reiniciar). */
export const MODELS: ModelSet = Object.defineProperties(
  {},
  Object.fromEntries(
    (Object.keys(MODELS_GRATIS) as ModelSlot[]).map((slot) => [slot, { enumerable: true, get: () => modelsFor(modelPreset())[slot] }]),
  ),
) as ModelSet;

export function modelFamily(model: string): ModelFamily {
  const id = parseModelRef(model).modelID.toLowerCase();
  if (id.includes("deepseek")) return "deepseek";
  if (id.includes("glm")) return "glm";
  if (id.includes("claude")) return "claude";
  if (id.includes("kimi")) return "kimi";
  if (id.includes("minimax")) return "minimax";
  if (id.includes("gpt")) return "gpt";
  if (id.includes("gemini")) return "gemini";
  if (id.includes("qwen")) return "qwen";
  if (id.includes("mimo")) return "mimo";
  if (id.includes("grok")) return "grok";
  if (id.includes("mistral")) return "mistral";
  if (id.includes("longcat")) return "longcat";
  if (id.includes("step")) return "step";
  if (id === "hy4" || id.startsWith("hy4-") || id === "hy3" || id.startsWith("hy3-")) return "hy";
  return "other";
}

export function sameFamily(left: string, right: string): boolean {
  const a = modelFamily(left);
  const b = modelFamily(right);
  if (a === "other" || b === "other") return true;
  return a === b;
}

/** Primer candidato de otra familia que el autor; si ninguno lo es, el primero (como antes). */
function otherFamilyThan(author: string, ...candidates: string[]): string {
  return candidates.find((model) => !sameFamily(author, model)) ?? candidates[0]!;
}

function securityFor(author: string, important: boolean): string {
  if (important && modelFamily(author) !== "gpt") return MODELS.securityImportant;
  return otherFamilyThan(author, MODELS.security, MODELS.orchestrator, MODELS.qa);
}

function codeFor(author: string, important: boolean): string {
  if (important && modelFamily(author) !== "gpt") return MODELS.codeImportant;
  return otherFamilyThan(author, MODELS.code, MODELS.orchestrator, MODELS.qa);
}

function qaFor(author: string): string {
  return otherFamilyThan(author, MODELS.qa, MODELS.qaEasy, MODELS.orchestrator);
}

/**
 * Devuelve el modelo del revisor. `plan` usa el orquestador como autor.
 * `important` activa GPT para revisiones de código/seguridad y planes cuando
 * el autor no es GPT; si el autor es GPT, cae a un modelo de otra familia.
 */
export function routeReview(authorModel: string, role: ReviewRole, important = false): string {
  const author = authorModel.trim() || MODELS.orchestrator;
  switch (role) {
    case "security":
      return securityFor(author, important);
    case "code":
      return codeFor(author, important);
    case "qa":
      return qaFor(author);
    case "plan":
      return otherFamilyThan(author, MODELS.plan, MODELS.planFallback);
  }
}

export function routeReviewMap(
  authorModel: string,
  important = false,
): Record<Exclude<ReviewRole, "plan">, string> {
  return {
    security: routeReview(authorModel, "security", important),
    code: routeReview(authorModel, "code", important),
    qa: routeReview(authorModel, "qa", important),
  };
}

/** Modelo de implementación por dificultad; el plan puede sobrescribirlo. */
export function defaultImplementerModel(difficulty: "easy" | "medium" | "hard"): string {
  return difficulty === "easy" ? MODELS.implementer : MODELS.orchestrator;
}

export function defaultAssignee(difficulty: "easy" | "medium" | "hard"): "orchestrator" | "implementer" {
  return difficulty === "easy" ? "implementer" : "orchestrator";
}

export function escalationModel(): string {
  return MODELS.escalation;
}

export function assertDifferentFamily(authorModel: string, reviewerModel: string, role: ReviewRole): void {
  if (sameFamily(authorModel, reviewerModel)) {
    throw new Error(
      `El revisor ${role} (${reviewerModel}) es de la misma familia que el autor (${authorModel}); elige otro modelo.`,
    );
  }
}
