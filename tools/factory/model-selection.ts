/**
 * Selección determinística de modelo por rol.
 *
 * Orden de filtros: política → factibilidad (catálogo/tools/contexto) →
 * historial → modo. El LLM solo aporta la clasificación de dificultad de la
 * tarea; la decisión de modelo vive en código.
 */

import type {
  ExecutionProfileWithAssignments,
  ModelRecord,
  PricingKind,
  ProfileAssignmentRecord,
} from "./mam-db.js";
import type { MamRuntime } from "./mam.js";
import type { PlanTaskRecord } from "./plan-db.js";
import { isSensitiveTask } from "./paths.js";
import { formatModelRef, MODELS, modelFamily, parseModelRef, routeReview, sameFamily, type ReviewRole } from "./routing.js";

export type WorkMode = "auto" | "manual" | "hybrid";
export type SelectionRole = "implementer" | "security" | "code" | "qa";

export interface ModelSelectionInput {
  mam: MamRuntime;
  projectId: string;
  projectDirectory?: string;
  planId: string;
  task: PlanTaskRecord;
  role: SelectionRole;
  mode: WorkMode;
  agentId: string;
  authorModel?: string;
  confirmed?: boolean;
  attempt?: number;
}

export interface ResolvedProfile {
  profile: ExecutionProfileWithAssignments | null;
  assignment: ProfileAssignmentRecord | null;
  policy: Record<string, unknown>;
}

export interface ModelSelection {
  model: string;
  providerId: string;
  modelId: string;
  variant: string | null;
  pricingKind: PricingKind | null;
  reason: string;
  requiresApproval: boolean;
  profileId: string | null;
  assignment: ProfileAssignmentRecord | null;
  policy: Record<string, unknown>;
  tokenBudget: number | null;
  maxCostUsd: number | null;
}

const REVIEW_ROLE: Record<Exclude<SelectionRole, "implementer">, ReviewRole> = {
  security: "security",
  code: "code",
  qa: "qa",
};

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
}

function priceOf(model: ModelRecord): number {
  return (model.costInput ?? 0) + (model.costOutput ?? 0);
}

function modelRef(model: ModelRecord): string {
  return `${model.providerId}/${model.modelId}`;
}

function policyAllows(model: ModelRecord, policy: Record<string, unknown>): boolean {
  const allowedProviders = asStringArray(policy.allowedProviders);
  const allowedModels = asStringArray(policy.allowedModels);
  const prohibitedModels = asStringArray(policy.prohibitedModels);
  const requireTools = policy.requireTools !== false;
  const minContext = typeof policy.minContext === "number" ? policy.minContext : 0;
  if (allowedProviders.length > 0 && !allowedProviders.includes(model.providerId)) return false;
  if (allowedModels.length > 0 && !allowedModels.includes(modelRef(model))) return false;
  if (prohibitedModels.includes(modelRef(model))) return false;
  if (requireTools && model.capabilities.tools !== true) return false;
  if (minContext > 0 && (model.contextLimit ?? 0) < minContext) return false;
  return true;
}

export async function resolveProfile(
  mam: MamRuntime,
  projectId?: string,
  projectDirectory?: string,
): Promise<ResolvedProfile> {
  let profile: ExecutionProfileWithAssignments | null = null;
  if (projectId) {
    const application = await mam.store.getActiveProfileApplication(projectId);
    if (application) profile = await mam.store.getProfile(application.profileId);
  }
  // Transición: los marcadores antiguos `applied_profile:<location>` solo se
  // usan si el proyecto es exactamente la location del servidor. Así no se
  // filtran a otros proyectos del mismo servidor.
  if (!profile && projectDirectory && projectDirectory === mam.location) {
    const appliedId = await mam.store.getAppliedProfile(mam.location);
    if (appliedId) profile = await mam.store.getProfile(appliedId);
  }
  if (!profile) profile = await mam.store.getDefaultProfile();
  return {
    profile,
    assignment: null,
    policy: (profile?.policy ?? {}) as Record<string, unknown>,
  };
}

export async function activeMode(
  mam: MamRuntime,
  projectId?: string,
  projectDirectory?: string,
): Promise<WorkMode> {
  const resolved = await resolveProfile(mam, projectId, projectDirectory);
  const mode = resolved.profile?.mode;
  return mode === "auto" || mode === "manual" || mode === "hybrid" ? mode : "hybrid";
}

function assignmentVariant(
  assignment: ProfileAssignmentRecord | null,
  providerId: string,
  modelId: string,
): string | null {
  if (!assignment) return null;
  return assignment.providerId === providerId && assignment.modelId === modelId
    ? assignment.variant ?? null
    : null;
}

function findAssignment(
  profile: ExecutionProfileWithAssignments | null,
  agentId: string,
): ProfileAssignmentRecord | null {
  return profile?.assignments.find((assignment) => assignment.agentId === agentId) ?? null;
}

function difficultyCostWeight(difficulty: string): number {
  if (difficulty === "easy") return 0.5;
  if (difficulty === "hard") return 0.05;
  return 0.25;
}

export async function selectModel(input: ModelSelectionInput): Promise<ModelSelection> {
  const resolved = await resolveProfile(input.mam, input.projectId, input.projectDirectory);
  const assignment = findAssignment(resolved.profile, input.agentId);
  const policy = resolved.policy;

  const models = (await input.mam.store.listModels({ limit: 2_000 })).filter(
    (model) =>
      model.enabled &&
      model.authorized &&
      !model.prohibited &&
      model.status === "active" &&
      policyAllows(model, policy),
  );

  const reviewRole = input.role === "implementer" ? null : REVIEW_ROLE[input.role];
  const candidates = models.filter((model) => {
    if (!reviewRole) return true;
    if (!input.authorModel) return true;
    return !sameFamily(input.authorModel, modelRef(model));
  });
  // Los modelos de suscripción no entran en la selección automática salvo que
  // el perfil lo autorice explícitamente. En manual sí se permiten porque la
  // asignación es una decisión explícita.
  const autoCandidates = candidates.filter(
    (model) => model.pricingKind !== "subscription" || policy.allowSubscription === true,
  );

  const byRef = new Map(candidates.map((model) => [modelRef(model), model]));
  const assignmentModel = assignment
    ? byRef.get(`${assignment.providerId}/${assignment.modelId}`) ?? null
    : null;

  if (input.mode === "manual") {
    if (!assignment) {
      throw new Error(
        `Modo manual: no hay modelo asignado para ${input.agentId} en el perfil aplicado. Configúralo en Models.`,
      );
    }
    if (!assignmentModel) {
      throw new Error(
        `Modo manual: el modelo ${assignment.providerId}/${assignment.modelId} de ${input.agentId} no está disponible o no cumple la política.`,
      );
    }
    const variant = assignment.variant ?? null;
    return {
      model: formatModelRef(assignmentModel.providerId, assignmentModel.modelId, variant),
      providerId: assignmentModel.providerId,
      modelId: assignmentModel.modelId,
      variant,
      pricingKind: assignmentModel.pricingKind,
      reason: "manual: modelo bloqueado por perfil",
      requiresApproval: false,
      profileId: resolved.profile?.id ?? null,
      assignment,
      policy,
      tokenBudget: assignment.tokenBudget,
      maxCostUsd: assignment.maxCostUsd,
    };
  }

  if (autoCandidates.length === 0) {
    throw new Error(
      `No hay modelos factibles para ${input.agentId} con la política actual${reviewRole ? " y la regla de familia independiente" : ""}.`,
    );
  }

  const history = await input.mam.store.modelHistory(input.role);
  const historyByRef = new Map(history.map((item) => [`${item.providerId}/${item.modelId}`, item]));
  const maxCost = Math.max(...autoCandidates.map((model) => priceOf(model)), 0);
  const costWeight = difficultyCostWeight(input.task.difficulty);

  const scored = autoCandidates.map((model) => {
    const ref = modelRef(model);
    const item = historyByRef.get(ref);
    const successRate = item && item.runs >= 3 ? item.successes / item.runs : 0.5;
    const costScore = maxCost > 0 ? 1 - Math.min(priceOf(model) / maxCost, 1) : 0.5;
    const assignmentBonus = assignment && ref === `${assignment.providerId}/${assignment.modelId}` ? 0.15 : 0;
    const score = successRate * 0.7 + costScore * costWeight + assignmentBonus;
    return { model, ref, score, successRate, costScore };
  });
  scored.sort((left, right) => right.score - left.score || priceOf(left.model) - priceOf(right.model));
  const chosen = scored[0]!;
  const chosenVariant = assignmentVariant(assignment, chosen.model.providerId, chosen.model.modelId);

  const assignmentRef = assignment ? `${assignment.providerId}/${assignment.modelId}` : null;
  const reason =
    chosen.ref === assignmentRef
      ? "auto: preferencia del perfil y mejor score (éxito/coste)"
      : `auto: mejor score (éxito/coste) sobre ${autoCandidates.length} candidatos`;

  let requiresApproval = false;
  if (input.mode === "hybrid") {
    const sensitive = isSensitiveTask(input.task);
    const retries = (input.attempt ?? input.task.attempts ?? 0) >= 2;
    const assignmentPrice = assignmentModel ? priceOf(assignmentModel) : null;
    const chosenPrice = priceOf(chosen.model);
    const moreExpensive =
      assignmentPrice !== null && assignmentPrice > 0 && chosenPrice > assignmentPrice * 1.5;
    requiresApproval = sensitive || retries || moreExpensive;
    if (requiresApproval && input.confirmed !== true) {
      return {
        model: formatModelRef(chosen.model.providerId, chosen.model.modelId, chosenVariant),
        providerId: chosen.model.providerId,
        modelId: chosen.model.modelId,
        variant: chosenVariant,
        pricingKind: chosen.model.pricingKind,
        reason: `${reason}; híbrido requiere aprobación (${
          sensitive ? "tarea sensible" : retries ? "reintentos" : "modelo más caro"
        })`,
        requiresApproval: true,
        profileId: resolved.profile?.id ?? null,
        assignment,
        policy,
        tokenBudget: assignment?.tokenBudget ?? null,
        maxCostUsd: assignment?.maxCostUsd ?? null,
      };
    }
  }

  return {
    model: formatModelRef(chosen.model.providerId, chosen.model.modelId, chosenVariant),
    providerId: chosen.model.providerId,
    modelId: chosen.model.modelId,
    variant: chosenVariant,
    pricingKind: chosen.model.pricingKind,
    reason,
    requiresApproval,
    profileId: resolved.profile?.id ?? null,
    assignment,
    policy,
    tokenBudget: assignment?.tokenBudget ?? null,
    maxCostUsd: assignment?.maxCostUsd ?? null,
  };
}

export async function defaultReviewModel(
  input: Omit<ModelSelectionInput, "role"> & { role: Exclude<SelectionRole, "implementer"> },
): Promise<ModelSelection> {
  return selectModel({
    ...input,
    role: input.role,
  });
}

export function fallbackModelForRole(role: SelectionRole, authorModel?: string): string {
  return fallbackModelsForRole(role, authorModel, "other")[0]!;
}

/**
 * Modelos Claude vía OpenCode. Solo entran en la cadena con
 * `claudeVerified: true` (credencial o spend limit comprobados): hoy
 * `opencode/claude-*` devuelve 429 «Spend limit exhausted» y `anthropic` no
 * está conectado.
 */
export function claudeFallbackModels(): string[] {
  return [
    "opencode/claude-sonnet-5-5",
    "anthropic/claude-sonnet-5-5",
    "opencode/claude-haiku-5-5",
  ];
}

export interface FallbackOptions {
  /** Modelos `pricing_kind = 'free'` del catálogo; nunca se escriben a mano. */
  freeModels?: readonly string[];
  /** Rol difícil o fallback de suscripción permitido por el perfil. */
  allowSubscription?: boolean;
  /** Credencial/spend limit de Claude verificados (`policy.claudeFallbackVerified`). */
  claudeVerified?: boolean;
}

export function isClaudeViaOpencode(ref: string): boolean {
  const { providerID } = parseModelRef(ref);
  return (providerID === "opencode" || providerID === "anthropic") && modelFamily(ref) === "claude";
}

/** Modelos free del catálogo utilizables (habilitados, autorizados, con tools). */
export function freeCatalogModels(models: readonly ModelRecord[]): string[] {
  return models
    .filter(
      (model) =>
        model.pricingKind === "free" &&
        model.enabled &&
        model.authorized &&
        !model.prohibited &&
        model.status !== "missing" &&
        (model.capabilities as Record<string, unknown> | null)?.tools !== false,
    )
    .map(modelRef);
}

/**
 * Cadena de fallback de OpenCode:
 * Modelo del juego activo (gratis o Go) → free del catálogo → `openai/*` (solo si se permite) → Claude
 * (solo verificado). En revisiones se excluye la familia del autor.
 */
export function fallbackModelsForRole(
  role: SelectionRole,
  authorModel: string | undefined,
  reason: "go_quota" | "chatgpt_quota" | "other" = "other",
  options: FallbackOptions = {},
): string[] {
  const free = [...(options.freeModels ?? [])];
  const go = fallbackGoModelForRole(role, authorModel);
  const subscription = options.allowSubscription ? ["openai/gpt-6.1-sol#medium"] : [];
  const claude = options.claudeVerified ? claudeFallbackModels() : [];
  const chain =
    reason === "go_quota"
      ? [...free, ...subscription, ...claude]
      : reason === "chatgpt_quota"
        ? [go, ...free, ...claude]
        : [go, ...free, ...subscription, ...claude];
  const unique = [...new Set(chain)];
  if (role === "implementer" || !authorModel) return unique;
  return unique.filter((ref) => !sameFamily(authorModel, ref));
}

/** Modelo principal del juego activo (gratis o Go, ver `modelPreset`) para el rol. */
function fallbackGoModelForRole(role: SelectionRole, authorModel?: string): string {
  if (role === "implementer") {
    // Otra familia que la del modelo que falló: en el juego gratis el implementer y
    // el orquestador son el mismo modelo, y reintentar con él no sirve.
    const actual = authorModel ?? MODELS.implementer;
    return [MODELS.orchestrator, MODELS.implementerEasy, MODELS.code].find((m) => !sameFamily(actual, m)) ?? MODELS.orchestrator;
  }
  return routeReview(authorModel ?? MODELS.orchestrator, role);
}

export function isQuotaError(error: unknown): boolean {
  const text = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  return /\b429\b|rate[\s_-]*limit|too many requests|quota|usage limit|insufficient.*(quota|credit|balance)|capacity exceeded/.test(
    text,
  );
}

export function familyOf(model: string): string {
  return modelFamily(model);
}
