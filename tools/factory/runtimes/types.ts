/**
 * Tipos compartidos de la capa multi-runtime (OpenCode, Claude Code, Codex, Antigravity).
 *
 * No accede a disco, base de datos ni procesos.
 */

export type RuntimeId = "opencode" | "claude-code" | "codex" | "antigravity" | "fake";

export const RUNTIME_IDS: readonly RuntimeId[] = ["opencode", "claude-code", "codex", "antigravity", "fake"];

export type RuntimeStatus = "available" | "near_limit" | "cooling_down" | "disabled";
export type StateSource = "observed" | "estimated" | "manual";

/**
 * Estado de cuota de un grupo de un runtime. `group` es "" para Claude Code y
 * Codex (la ventana es de la cuenta), el proveedor para OpenCode
 * (`opencode-go`, `openai`, `opencode`, `anthropic`) y, en Antigravity, ""
 * para Gemini y `claude-gpt` para los modelos Claude/GPT que sirve aparte.
 *
 * Todo es estimación local salvo que un proveedor entregue saldo oficial.
 */
export interface RuntimeState {
  runtime: RuntimeId;
  group: string;
  status: RuntimeStatus;
  windowStartedAt: Date | null;
  lastLimitHitAt: Date | null;
  resumeAt: Date | null;
  source: StateSource;
  requestsInWindow: number;
  limitHits: number;
  note: string | null;
  updatedAt: Date;
}

export type TaskRole = "architecture" | "review" | "impl_hard" | "impl_repetitive" | "security_qa";
export const TASK_ROLES: readonly TaskRole[] = [
  "architecture",
  "review",
  "impl_hard",
  "impl_repetitive",
  "security_qa",
];

export type Difficulty = "easy" | "medium" | "hard";

export type RtTaskStatus =
  | "queued"
  | "claimed"
  | "ready_for_review"
  | "parked_until_reset"
  | "blocked"
  | "integrated"
  | "cancelled";

/** Destino de una cadena: runtime + modelo opcional (null = el del CLI). */
export interface Target {
  runtime: RuntimeId;
  model: string | null;
  /** Destino sujeto al horario de Colombia, incluso tras expandir el alias. */
  offPeakOnly?: boolean;
  /**
   * Elegido a propósito por el dueño (auditor configurado o último recurso de
   * una instalación con un solo runtime): no se descarta por «débil para
   * trabajo difícil». La regla de privacidad de los modelos gratuitos sí aplica.
   */
  explicit?: boolean;
}

export interface RtTask {
  id: string;
  projectPath: string;
  title: string;
  description: string;
  role: TaskRole;
  difficulty: Difficulty;
  acceptance: string;
  filesAllowed: string[];
  runtimePreference: string[];
  dependsOn: string[];
  status: RtTaskStatus;
  assignedRuntime: RuntimeId | null;
  assignedModel: string | null;
  degraded: boolean;
  branch: string;
  baseRef: string;
  resumeAt: Date | null;
  parkedReason: string | null;
  attempts: number;
  authorRuntime: RuntimeId | null;
  authorModel: string | null;
  reviewOf: string | null;
  independence: "ok" | "broken" | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RtClaim {
  id: string;
  taskId: string;
  projectPath: string;
  runtime: RuntimeId;
  worktree: string;
  files: string[];
  claimedAt: Date;
  releasedAt: Date | null;
  releaseReason: string | null;
  owner: string | null;
  attemptId: string | null;
  heartbeatAt: Date | null;
}

export interface IntegrationPermit {
  enabled: boolean;
  until: Date | null;
  max: number | null;
  count: number;
  scope: string | null;
  grantedBy: string | null;
  grantedAt: Date | null;
}

export interface ProjectQueueState {
  projectPath: string;
  paused: boolean;
  pausedReason: string | null;
  priority: number; // Menor = antes; 100 por defecto.
  integrate: IntegrationPermit;
  updatedAt: Date;
}

export interface ProjectQueuePatch {
  paused?: boolean;
  pausedReason?: string | null;
  priority?: number;
  integrate?: Partial<Omit<IntegrationPermit, "count">> & { resetCount?: boolean };
}

export interface QueuePause {
  paused: boolean;
  reason: string | null;
  since: Date | null;
}

export interface RtEvent {
  taskId: string | null;
  runtime: RuntimeId | null;
  kind: string;
  detail: Record<string, unknown>;
}

/** Categorías de acción grave que exigen aprobación humana puntual. */
export type GraveCategory =
  | "rm_non_temp"
  | "git_destructive_or_remote"
  | "privilege_escalation"
  | "sql_destructive"
  | "outside_worktree_write"
  | "no_tocar_violation"
  | "opaque_wrapper";

export type GraveApprovalStatus = "pending" | "approved" | "rejected" | "consumed" | "expired";

/** Solicitud de aprobación de una acción grave, ligada a una tarea y a su huella. */
export interface RtApproval {
  id: string;
  taskId: string;
  projectPath: string;
  runtime: RuntimeId;
  category: GraveCategory;
  actionSummary: string;
  commandOrPath: string;
  fingerprint: string;
  status: GraveApprovalStatus;
  decidedBy: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  createdAt: Date;
}

export interface NewRtApproval {
  taskId: string;
  projectPath: string;
  runtime: RuntimeId;
  category: GraveCategory;
  actionSummary: string;
  commandOrPath: string;
  fingerprint: string;
}
