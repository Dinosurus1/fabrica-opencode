/**
 * Persistencia de la capa multi-runtime: estado de cuota, cola de tareas,
 * claims de archivos y eventos.
 *
 * `createPgRtStore` usa PostgreSQL (migraciones 013 y 015). El claim es atómico:
 * transacción + `pg_advisory_xact_lock` por proyecto y comprobación de
 * solapamiento de globs con la misma función del planificador. Dos agentes
 * nunca reclaman archivos solapados a la vez.
 *
 * `createMemoryRtStore` es la misma semántica en memoria, para tests.
 */

import { randomUUID } from "node:crypto";
import { anyGlobsOverlap } from "../paths.js";
import type {
  Difficulty,
  GraveApprovalStatus,
  GraveCategory,
  NewRtApproval,
  ProjectQueuePatch,
  ProjectQueueState,
  QueuePause,
  RtApproval,
  RtClaim,
  RtEvent,
  RtTask,
  RtTaskStatus,
  RuntimeId,
  RuntimeState,
  TaskRole,
} from "./types.js";

export interface NewRtTask {
  projectPath: string;
  title: string;
  description: string;
  role: TaskRole;
  difficulty: Difficulty;
  acceptance: string;
  filesAllowed: string[];
  runtimePreference: string[];
  dependsOn: string[];
  branch?: string;
  baseRef: string;
  reviewOf?: string | null;
  authorRuntime?: RuntimeId | null;
  authorModel?: string | null;
}

export type TaskPatch = Partial<
  Pick<
    RtTask,
    | "status"
    | "assignedRuntime"
    | "assignedModel"
    | "degraded"
    | "resumeAt"
    | "parkedReason"
    | "attempts"
    | "authorRuntime"
    | "authorModel"
    | "independence"
  >
>;

export interface ClaimInput {
  taskId: string;
  projectPath: string;
  runtime: RuntimeId;
  worktree: string;
  files: string[];
  /** Estados desde los que se permite reclamar. */
  fromStatuses: RtTaskStatus[];
  owner?: string | null;
}

export interface ApprovalFilter {
  projectPath?: string;
  taskId?: string;
  statuses?: GraveApprovalStatus[];
}

export interface ApprovalDecisionPatch {
  status: Exclude<GraveApprovalStatus, "pending">;
  decidedBy?: string | null;
  decisionNote?: string | null;
  decidedAt?: Date;
}

export type ClaimResult =
  | { ok: true; claim: RtClaim }
  | { ok: false; reason: string; conflictTaskId?: string };

export interface StoredEvent extends RtEvent {
  id: string;
  createdAt: Date;
}

export interface RtStore {
  getStates(): Promise<RuntimeState[]>;
  getState(runtime: RuntimeId, group: string): Promise<RuntimeState | null>;
  putState(state: RuntimeState): Promise<void>;
  insertTask(task: NewRtTask): Promise<RtTask>;
  getTask(id: string): Promise<RtTask | null>;
  resolveTaskId(projectPath: string, idOrPrefix: string): Promise<string>;
  listTasks(projectPath: string | null, statuses?: RtTaskStatus[]): Promise<RtTask[]>;
  updateTask(id: string, patch: TaskPatch): Promise<RtTask>;
  claim(input: ClaimInput): Promise<ClaimResult>;
  releaseClaim(taskId: string, reason: string): Promise<void>;
  activeClaim(taskId: string): Promise<RtClaim | null>;
  activeClaims(projectPath: string): Promise<RtClaim[]>;
  listQueueProjects(): Promise<ProjectQueueState[]>;
  getQueueProject(projectPath: string): Promise<ProjectQueueState>;
  updateQueueProject(projectPath: string, patch: ProjectQueuePatch): Promise<ProjectQueueState>;
  consumeIntegrationPermit(projectPath: string, now: Date): Promise<boolean>;
  getQueuePaused(): Promise<QueuePause>;
  setQueuePaused(paused: boolean, reason: string | null): Promise<void>;
  heartbeat(owner: string): Promise<number>;
  staleClaims(olderThan: Date): Promise<RtClaim[]>;
  putServiceStatus(status: Record<string, unknown>): Promise<void>;
  getServiceStatus(): Promise<Record<string, unknown> | null>;
  nextWakeAt(): Promise<Date | null>;
  addEvent(event: RtEvent): Promise<void>;
  listEvents(taskId: string): Promise<StoredEvent[]>;
  createApproval(approval: NewRtApproval): Promise<RtApproval>;
  getApproval(id: string): Promise<RtApproval | null>;
  listApprovals(filter?: ApprovalFilter): Promise<RtApproval[]>;
  decideApproval(id: string, patch: ApprovalDecisionPatch): Promise<RtApproval>;
  consumeApprovals(ids: string[]): Promise<RtApproval[]>;
}

function defaultQueueProject(projectPath: string): ProjectQueueState {
  return {
    projectPath,
    paused: false,
    pausedReason: null,
    priority: 100,
    integrate: {
      enabled: false,
      until: null,
      max: null,
      count: 0,
      scope: null,
      grantedBy: null,
      grantedAt: null,
    },
    updatedAt: new Date(0), // Sin fila persistida todavía.
  };
}

export function branchFor(id: string): string {
  return `factory/rt/${id.slice(0, 8)}`;
}

function conflictFor(input: ClaimInput, claims: readonly RtClaim[]): ClaimResult | null {
  for (const other of claims) {
    if (other.taskId === input.taskId) continue;
    if (anyGlobsOverlap(other.files, input.files)) {
      return {
        ok: false,
        reason: `Archivos en uso por la tarea ${other.taskId.slice(0, 8)} (${other.runtime}): ${other.files.join(", ")}`,
        conflictTaskId: other.taskId,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// PostgreSQL

interface PgClientLike {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  release(): void;
}

export interface PgPoolLike {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  connect(): Promise<PgClientLike>;
}

type Row = Record<string, unknown>;

const date = (value: unknown): Date | null => (value ? new Date(value as string) : null);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

const approvalOrder = (a: RtApproval, b: RtApproval): number =>
  a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);

/**
 * Transiciones que admite `decideApproval`. Solo se cierra una decisión humana:
 * `pending` puede aprobarse, rechazarse o caducar, y una aprobación ya aprobada
 * puede caducar. `consumed` es exclusivo de `consumeApprovals`, de modo que una
 * aprobación usada no puede revivir volviendo a `approved`.
 */
const APPROVAL_TRANSITIONS: Record<GraveApprovalStatus, readonly GraveApprovalStatus[]> = {
  pending: ["approved", "rejected", "expired"],
  approved: ["expired"],
  rejected: [],
  consumed: [],
  expired: [],
};

function assertDecidable(id: string, current: GraveApprovalStatus, next: GraveApprovalStatus): void {
  if (next === "consumed") {
    throw new Error(`Aprobación ${id} no se decide a consumed; usa consumeApprovals.`);
  }
  if (!APPROVAL_TRANSITIONS[current].includes(next)) {
    throw new Error(`Aprobación ya decidida: ${id} (${current}).`);
  }
}

function stateFromRow(row: Row): RuntimeState {
  return {
    runtime: row.runtime as RuntimeId,
    group: String(row.quota_group ?? ""),
    status: row.status as RuntimeState["status"],
    windowStartedAt: date(row.window_started_at),
    lastLimitHitAt: date(row.last_limit_hit_at),
    resumeAt: date(row.resume_at),
    source: row.source as RuntimeState["source"],
    requestsInWindow: Number(row.requests_in_window ?? 0),
    limitHits: Number(row.limit_hits ?? 0),
    note: (row.note as string | null) ?? null,
    updatedAt: date(row.updated_at) ?? new Date(),
  };
}

function taskFromRow(row: Row): RtTask {
  return {
    id: String(row.id),
    projectPath: String(row.project_path),
    title: String(row.title),
    description: String(row.description ?? ""),
    role: row.role as TaskRole,
    difficulty: row.difficulty as Difficulty,
    acceptance: String(row.acceptance),
    filesAllowed: strings(row.files_allowed),
    runtimePreference: strings(row.runtime_preference),
    dependsOn: strings(row.depends_on),
    status: row.status as RtTaskStatus,
    assignedRuntime: (row.assigned_runtime as RuntimeId | null) ?? null,
    assignedModel: (row.assigned_model as string | null) ?? null,
    degraded: row.degraded === true,
    branch: String(row.branch),
    baseRef: String(row.base_ref),
    resumeAt: date(row.resume_at),
    parkedReason: (row.parked_reason as string | null) ?? null,
    attempts: Number(row.attempts ?? 0),
    authorRuntime: (row.author_runtime as RuntimeId | null) ?? null,
    authorModel: (row.author_model as string | null) ?? null,
    reviewOf: row.review_of ? String(row.review_of) : null,
    independence: (row.independence as RtTask["independence"]) ?? null,
    createdAt: date(row.created_at) ?? new Date(),
    updatedAt: date(row.updated_at) ?? new Date(),
  };
}

function claimFromRow(row: Row): RtClaim {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    projectPath: String(row.project_path),
    runtime: row.runtime as RuntimeId,
    worktree: String(row.worktree),
    files: strings(row.files),
    claimedAt: date(row.claimed_at) ?? new Date(),
    releasedAt: date(row.released_at),
    releaseReason: (row.release_reason as string | null) ?? null,
    owner: (row.owner as string | null) ?? null,
    attemptId: (row.attempt_id as string | null) ?? null,
    heartbeatAt: date(row.heartbeat_at),
  };
}

function approvalFromRow(row: Row): RtApproval {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    projectPath: String(row.project_path),
    runtime: row.runtime as RuntimeId,
    category: row.category as GraveCategory,
    actionSummary: String(row.action_summary ?? ""),
    commandOrPath: String(row.command_or_path ?? ""),
    fingerprint: String(row.fingerprint ?? ""),
    status: row.status as GraveApprovalStatus,
    decidedBy: (row.decided_by as string | null) ?? null,
    decidedAt: date(row.decided_at),
    decisionNote: (row.decision_note as string | null) ?? null,
    createdAt: date(row.created_at) ?? new Date(),
  };
}

function projectFromRow(row: Row): ProjectQueueState {
  const projectPath = String(row.project_path);
  if (row.updated_at == null) return defaultQueueProject(projectPath);
  return {
    projectPath,
    paused: row.paused === true,
    pausedReason: (row.paused_reason as string | null) ?? null,
    priority: Number(row.priority),
    integrate: {
      enabled: row.integrate_enabled === true,
      until: date(row.integrate_until),
      max: row.integrate_max == null ? null : Number(row.integrate_max),
      count: Number(row.integrate_count),
      scope: (row.integrate_scope as string | null) ?? null,
      grantedBy: (row.integrate_granted_by as string | null) ?? null,
      grantedAt: date(row.integrate_granted_at),
    },
    updatedAt: new Date(row.updated_at as string),
  };
}

const PATCH_COLUMNS: Record<keyof TaskPatch, string> = {
  status: "status",
  assignedRuntime: "assigned_runtime",
  assignedModel: "assigned_model",
  degraded: "degraded",
  resumeAt: "resume_at",
  parkedReason: "parked_reason",
  attempts: "attempts",
  authorRuntime: "author_runtime",
  authorModel: "author_model",
  independence: "independence",
};

export function createPgRtStore(pool: PgPoolLike): RtStore {
  async function getMeta(key: string): Promise<Row | null> {
    const { rows } = await pool.query<{ value: Row }>("SELECT value FROM factory_meta WHERE key = $1", [key]);
    return rows[0]?.value ?? null;
  }

  async function putMeta(key: string, value: Row): Promise<void> {
    await pool.query(
      `INSERT INTO factory_meta (key, value, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      [key, JSON.stringify(value)],
    );
  }

  const store: RtStore = {
    async getStates() {
      const { rows } = await pool.query("SELECT * FROM factory_runtime_state ORDER BY runtime, quota_group");
      return rows.map(stateFromRow);
    },
    async getState(runtime, group) {
      const { rows } = await pool.query(
        "SELECT * FROM factory_runtime_state WHERE runtime = $1 AND quota_group = $2",
        [runtime, group],
      );
      return rows[0] ? stateFromRow(rows[0]) : null;
    },
    async putState(state) {
      await pool.query(
        `INSERT INTO factory_runtime_state
           (runtime, quota_group, status, window_started_at, last_limit_hit_at, resume_at, source,
            requests_in_window, limit_hits, note, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (runtime, quota_group) DO UPDATE SET
           status = EXCLUDED.status, window_started_at = EXCLUDED.window_started_at,
           last_limit_hit_at = EXCLUDED.last_limit_hit_at, resume_at = EXCLUDED.resume_at,
           source = EXCLUDED.source, requests_in_window = EXCLUDED.requests_in_window,
           limit_hits = EXCLUDED.limit_hits, note = EXCLUDED.note, updated_at = EXCLUDED.updated_at`,
        [
          state.runtime,
          state.group,
          state.status,
          state.windowStartedAt,
          state.lastLimitHitAt,
          state.resumeAt,
          state.source,
          state.requestsInWindow,
          state.limitHits,
          state.note,
          state.updatedAt,
        ],
      );
    },
    async insertTask(task) {
      const id = randomUUID();
      const { rows } = await pool.query(
        `INSERT INTO factory_rt_tasks
           (id, project_path, title, description, role, difficulty, acceptance, files_allowed,
            runtime_preference, depends_on, branch, base_ref, review_of, author_runtime, author_model)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::uuid[],$11,$12,$13,$14,$15)
         RETURNING *`,
        [
          id,
          task.projectPath,
          task.title,
          task.description,
          task.role,
          task.difficulty,
          task.acceptance,
          task.filesAllowed,
          task.runtimePreference,
          task.dependsOn,
          task.branch ?? branchFor(id),
          task.baseRef,
          task.reviewOf ?? null,
          task.authorRuntime ?? null,
          task.authorModel ?? null,
        ],
      );
      return taskFromRow(rows[0]!);
    },
    async getTask(id) {
      const { rows } = await pool.query("SELECT * FROM factory_rt_tasks WHERE id = $1", [id]);
      return rows[0] ? taskFromRow(rows[0]) : null;
    },
    async resolveTaskId(projectPath, idOrPrefix) {
      const { rows } = await pool.query<{ id: string }>(
        "SELECT id FROM factory_rt_tasks WHERE project_path = $1 AND id::text LIKE $2 || '%' LIMIT 2",
        [projectPath, idOrPrefix.toLowerCase()],
      );
      if (rows.length === 0) throw new Error(`Tarea no encontrada: ${idOrPrefix}`);
      if (rows.length > 1) throw new Error(`Prefijo ambiguo: ${idOrPrefix}`);
      return String(rows[0]!.id);
    },
    async listTasks(projectPath, statuses) {
      const params: unknown[] = [];
      const where: string[] = [];
      if (projectPath) {
        params.push(projectPath);
        where.push(`project_path = $${params.length}`);
      }
      if (statuses && statuses.length > 0) {
        params.push(statuses);
        where.push(`status = ANY($${params.length})`);
      }
      const { rows } = await pool.query(
        `SELECT * FROM factory_rt_tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, id`,
        params,
      );
      return rows.map(taskFromRow);
    },
    async updateTask(id, patch) {
      const sets: string[] = [];
      const params: unknown[] = [id];
      for (const [key, column] of Object.entries(PATCH_COLUMNS) as Array<[keyof TaskPatch, string]>) {
        if (patch[key] === undefined) continue;
        params.push(patch[key]);
        sets.push(`${column} = $${params.length}`);
      }
      sets.push("updated_at = now()");
      const { rows } = await pool.query(
        `UPDATE factory_rt_tasks SET ${sets.join(", ")} WHERE id = $1 RETURNING *`,
        params,
      );
      if (!rows[0]) throw new Error(`Tarea no encontrada: ${id}`);
      return taskFromRow(rows[0]);
    },
    async claim(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`factory_rt_claims:${input.projectPath}`]);
        const { rows: taskRows } = await client.query(
          "SELECT * FROM factory_rt_tasks WHERE id = $1 FOR UPDATE",
          [input.taskId],
        );
        const task = taskRows[0] ? taskFromRow(taskRows[0]) : null;
        if (!task) {
          await client.query("ROLLBACK");
          return { ok: false, reason: "Tarea no encontrada." };
        }
        if (!input.fromStatuses.includes(task.status)) {
          await client.query("ROLLBACK");
          return { ok: false, reason: `La tarea está en ${task.status}; no se puede reclamar.` };
        }
        const { rows: claimRows } = await client.query(
          "SELECT * FROM factory_rt_claims WHERE project_path = $1 AND released_at IS NULL",
          [input.projectPath],
        );
        const conflict = conflictFor(input, claimRows.map(claimFromRow));
        if (conflict) {
          await client.query("ROLLBACK");
          return conflict;
        }
        // Un claim previo de la misma tarea (p. ej., en revisión) se cierra.
        await client.query(
          "UPDATE factory_rt_claims SET released_at = now(), release_reason = 'reclamada de nuevo' WHERE task_id = $1 AND released_at IS NULL",
          [input.taskId],
        );
        const { rows } = await client.query(
          `INSERT INTO factory_rt_claims
             (task_id, project_path, runtime, worktree, files, owner, attempt_id, heartbeat_at)
           VALUES ($1,$2,$3,$4,$5,$6::text,
                   CASE WHEN $6 IS NOT NULL THEN gen_random_uuid() END,
                   CASE WHEN $6 IS NOT NULL THEN now() END)
           RETURNING *`,
          [input.taskId, input.projectPath, input.runtime, input.worktree, input.files, input.owner ?? null],
        );
        await client.query(
          "UPDATE factory_rt_tasks SET status = 'claimed', assigned_runtime = $2, updated_at = now() WHERE id = $1",
          [input.taskId, input.runtime],
        );
        await client.query("COMMIT");
        return { ok: true, claim: claimFromRow(rows[0]!) };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async releaseClaim(taskId, reason) {
      await pool.query(
        "UPDATE factory_rt_claims SET released_at = now(), release_reason = $2 WHERE task_id = $1 AND released_at IS NULL",
        [taskId, reason],
      );
    },
    async activeClaim(taskId) {
      const { rows } = await pool.query(
        "SELECT * FROM factory_rt_claims WHERE task_id = $1 AND released_at IS NULL",
        [taskId],
      );
      return rows[0] ? claimFromRow(rows[0]) : null;
    },
    async activeClaims(projectPath) {
      const { rows } = await pool.query(
        "SELECT * FROM factory_rt_claims WHERE project_path = $1 AND released_at IS NULL ORDER BY claimed_at",
        [projectPath],
      );
      return rows.map(claimFromRow);
    },
    async listQueueProjects() {
      const { rows } = await pool.query(
        `WITH projects AS (
           SELECT project_path FROM factory_rt_projects
           UNION
           SELECT project_path FROM factory_rt_tasks WHERE status NOT IN ('integrated', 'cancelled')
         )
         SELECT * FROM projects LEFT JOIN factory_rt_projects USING (project_path)
         ORDER BY COALESCE(priority, 100), project_path`,
      );
      return rows.map(projectFromRow);
    },
    async getQueueProject(projectPath) {
      const { rows } = await pool.query("SELECT * FROM factory_rt_projects WHERE project_path = $1", [projectPath]);
      return rows[0] ? projectFromRow(rows[0]) : defaultQueueProject(projectPath);
    },
    async updateQueueProject(projectPath, patch) {
      const permit = patch.integrate;
      const fields = {
        paused: patch.paused,
        paused_reason: patch.pausedReason,
        priority: patch.priority,
        integrate_enabled: permit?.enabled,
        integrate_until: permit?.until,
        integrate_max: permit?.max,
        integrate_count: permit?.resetCount ? 0 : undefined,
        integrate_scope: permit?.scope,
        integrate_granted_by: permit?.grantedBy,
        integrate_granted_at: permit?.grantedAt,
      };
      const params: unknown[] = [projectPath];
      const columns = ["updated_at"];
      const values = ["now()"];
      // Solo se escriben los campos del parche, incluso si otro proceso actualiza la misma fila.
      for (const [column, value] of Object.entries(fields)) {
        if (value === undefined) continue;
        columns.push(column);
        params.push(value);
        values.push(`$${params.length}`);
      }
      if (permit?.enabled === true && permit.grantedAt === undefined) {
        columns.push("integrate_granted_at");
        values.push("now()");
      }
      const sets = columns.map((column) => `${column} = EXCLUDED.${column}`);
      const { rows } = await pool.query(
        `INSERT INTO factory_rt_projects (project_path, ${columns.join(", ")})
         VALUES ($1, ${values.join(", ")})
         ON CONFLICT (project_path) DO UPDATE SET ${sets.join(", ")}
         RETURNING *`,
        params,
      );
      return projectFromRow(rows[0]!);
    },
    async consumeIntegrationPermit(projectPath, now) {
      const { rows } = await pool.query(
        `UPDATE factory_rt_projects SET integrate_count = integrate_count + 1
         WHERE project_path = $1 AND integrate_enabled
           AND (integrate_until IS NULL OR integrate_until > $2)
           AND (integrate_max IS NULL OR integrate_count < integrate_max)
         RETURNING integrate_count`,
        [projectPath, now],
      );
      return rows.length > 0;
    },
    async getQueuePaused() {
      const value = await getMeta("queue_paused");
      return { paused: value?.paused === true, reason: (value?.reason as string | null) ?? null, since: date(value?.since) };
    },
    async setQueuePaused(paused, reason) {
      await putMeta("queue_paused", { paused, reason, since: paused ? new Date() : null });
    },
    async heartbeat(owner) {
      const { rows } = await pool.query(
        "UPDATE factory_rt_claims SET heartbeat_at = now() WHERE owner = $1 AND released_at IS NULL RETURNING id",
        [owner],
      );
      return rows.length;
    },
    async staleClaims(olderThan) {
      const { rows } = await pool.query(
        `SELECT * FROM factory_rt_claims
         WHERE released_at IS NULL AND heartbeat_at IS NOT NULL AND heartbeat_at < $1`,
        [olderThan],
      );
      return rows.map(claimFromRow);
    },
    async putServiceStatus(status) {
      await putMeta("queue_service", status);
    },
    async getServiceStatus() {
      return getMeta("queue_service");
    },
    async nextWakeAt() {
      const { rows } = await pool.query(
        `SELECT LEAST(
           (SELECT MIN(resume_at) FROM factory_rt_tasks WHERE status = 'parked_until_reset'),
           (SELECT MIN(resume_at) FROM factory_runtime_state WHERE status = 'cooling_down')
         ) AS wake_at`,
      );
      return date(rows[0]?.wake_at);
    },
    async addEvent(event) {
      await pool.query(
        "INSERT INTO factory_rt_events (task_id, runtime, kind, detail) VALUES ($1,$2,$3,$4::jsonb)",
        [event.taskId, event.runtime, event.kind, JSON.stringify(event.detail)],
      );
    },
    async listEvents(taskId) {
      const { rows } = await pool.query(
        "SELECT * FROM factory_rt_events WHERE task_id = $1 ORDER BY id",
        [taskId],
      );
      return rows.map((row) => ({
        id: String(row.id),
        taskId: row.task_id ? String(row.task_id) : null,
        runtime: (row.runtime as RuntimeId | null) ?? null,
        kind: String(row.kind),
        detail: (row.detail as Record<string, unknown>) ?? {},
        createdAt: date(row.created_at) ?? new Date(),
      }));
    },
    async createApproval(approval) {
      const id = randomUUID();
      const { rows } = await pool.query(
        `INSERT INTO factory_rt_approvals
           (id, task_id, project_path, runtime, category, action_summary, command_or_path, fingerprint)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING *`,
        [
          id,
          approval.taskId,
          approval.projectPath,
          approval.runtime,
          approval.category,
          approval.actionSummary,
          approval.commandOrPath,
          approval.fingerprint,
        ],
      );
      return approvalFromRow(rows[0]!);
    },
    async getApproval(id) {
      const { rows } = await pool.query("SELECT * FROM factory_rt_approvals WHERE id = $1", [id]);
      return rows[0] ? approvalFromRow(rows[0]) : null;
    },
    async listApprovals(filter) {
      const params: unknown[] = [];
      const where: string[] = [];
      if (filter?.projectPath) {
        params.push(filter.projectPath);
        where.push(`project_path = $${params.length}`);
      }
      if (filter?.taskId) {
        params.push(filter.taskId);
        where.push(`task_id = $${params.length}`);
      }
      if (filter?.statuses && filter.statuses.length > 0) {
        params.push(filter.statuses);
        where.push(`status = ANY($${params.length})`);
      }
      const { rows } = await pool.query(
        `SELECT * FROM factory_rt_approvals ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY created_at, id`,
        params,
      );
      return rows.map(approvalFromRow);
    },
    async decideApproval(id, patch) {
      const params: unknown[] = [id, patch.status];
      // `COALESCE` deja que PostgreSQL ponga la hora si no se indica una explícita.
      const sets = ["status = $2", "decided_at = COALESCE($3, now())"];
      params.push(patch.decidedAt ?? null);
      if (patch.decidedBy !== undefined) {
        params.push(patch.decidedBy);
        sets.push(`decided_by = $${params.length}`);
      }
      if (patch.decisionNote !== undefined) {
        params.push(patch.decisionNote);
        sets.push(`decision_note = $${params.length}`);
      }
      // El WHERE condiciona la transición: dos decisiones simultáneas no pueden
      // ganar las dos, y una aprobación consumida/rechazada no vuelve a decidirse.
      const { rows } = await pool.query(
        `UPDATE factory_rt_approvals SET ${sets.join(", ")}
         WHERE id = $1
           AND ((status = 'pending' AND $2 IN ('approved', 'rejected', 'expired'))
                OR (status = 'approved' AND $2 = 'expired'))
         RETURNING *`,
        params,
      );
      if (rows[0]) return approvalFromRow(rows[0]);
      const { rows: existing } = await pool.query<{ status: GraveApprovalStatus }>(
        "SELECT status FROM factory_rt_approvals WHERE id = $1",
        [id],
      );
      if (!existing[0]) throw new Error(`Aprobación no encontrada: ${id}`);
      assertDecidable(id, existing[0].status, patch.status);
      throw new Error(`No se pudo decidir la aprobación ${id}; el estado cambió al mismo tiempo.`);
    },
    async consumeApprovals(ids) {
      if (ids.length === 0) return [];
      const { rows } = await pool.query(
        `WITH consumed AS (
           UPDATE factory_rt_approvals SET status = 'consumed'
           WHERE id = ANY($1::uuid[]) AND status = 'approved'
           RETURNING *
         )
         SELECT * FROM consumed ORDER BY created_at, id`,
        [ids],
      );
      // Ordenar en SQL conserva los microsegundos que se pierden al crear Date.
      return rows.map(approvalFromRow);
    },
  };
  return store;
}

// ---------------------------------------------------------------------------
// Memoria (tests)

interface QueueNotification {
  table: string;
  op: string;
  project: string | null;
  task: string | null;
  status: string | null;
}

type QueueListener = (notification: QueueNotification) => void;

export function createMemoryRtStore(): RtStore & {
  events: StoredEvent[];
  subscribe(listener: QueueListener): () => void;
} {
  const states = new Map<string, RuntimeState>();
  const tasks = new Map<string, RtTask>();
  const approvals = new Map<string, RtApproval>();
  const projects = new Map<string, ProjectQueueState>();
  const claims: RtClaim[] = [];
  const events: StoredEvent[] = [];
  const listeners = new Set<QueueListener>();
  let queuePause: QueuePause = { paused: false, reason: null, since: null };
  let serviceStatus: Row | null = null;
  const key = (runtime: string, group: string) => `${runtime}\u0000${group}`;
  const clone = <T>(value: T): T => structuredClone(value);

  function notify(table: string, op: string, project: string | null, task: string | null, status: string | null) {
    for (const listener of listeners) {
      try {
        listener({ table, op, project, task, status });
      } catch {
        // El aviso llega después de la escritura y un suscriptor no puede invalidarla.
      }
    }
  }

  function notifyTask(op: string, task: RtTask) {
    notify("factory_rt_tasks", op, task.projectPath, task.id, task.status);
  }

  function notifyApproval(op: string, approval: RtApproval) {
    notify("factory_rt_approvals", op, approval.projectPath, approval.taskId, approval.status);
  }

  return {
    events,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async getStates() {
      return [...states.values()].map(clone);
    },
    async getState(runtime, group) {
      const state = states.get(key(runtime, group));
      return state ? clone(state) : null;
    },
    async putState(state) {
      const stateKey = key(state.runtime, state.group);
      const previous = states.get(stateKey);
      states.set(stateKey, clone(state));
      if (!previous || previous.status !== state.status || previous.resumeAt?.getTime() !== state.resumeAt?.getTime()) {
        notify("factory_runtime_state", previous ? "UPDATE" : "INSERT", null, null, state.status);
      }
    },
    async insertTask(input) {
      const id = randomUUID();
      const now = new Date();
      const task: RtTask = {
        id,
        projectPath: input.projectPath,
        title: input.title,
        description: input.description,
        role: input.role,
        difficulty: input.difficulty,
        acceptance: input.acceptance,
        filesAllowed: [...input.filesAllowed],
        runtimePreference: [...input.runtimePreference],
        dependsOn: [...input.dependsOn],
        status: "queued",
        assignedRuntime: null,
        assignedModel: null,
        degraded: false,
        branch: input.branch ?? branchFor(id),
        baseRef: input.baseRef,
        resumeAt: null,
        parkedReason: null,
        attempts: 0,
        authorRuntime: input.authorRuntime ?? null,
        authorModel: input.authorModel ?? null,
        reviewOf: input.reviewOf ?? null,
        independence: null,
        createdAt: now,
        updatedAt: now,
      };
      tasks.set(id, task);
      notifyTask("INSERT", task);
      return clone(task);
    },
    async getTask(id) {
      const task = tasks.get(id);
      return task ? clone(task) : null;
    },
    async resolveTaskId(projectPath, prefix) {
      const matches = [...tasks.values()].filter(
        (task) => task.projectPath === projectPath && task.id.startsWith(prefix.toLowerCase()),
      );
      if (matches.length === 0) throw new Error(`Tarea no encontrada: ${prefix}`);
      if (matches.length > 1) throw new Error(`Prefijo ambiguo: ${prefix}`);
      return matches[0]!.id;
    },
    async listTasks(projectPath, statuses) {
      return [...tasks.values()]
        .filter((task) => !projectPath || task.projectPath === projectPath)
        .filter((task) => !statuses || statuses.length === 0 || statuses.includes(task.status))
        .map(clone);
    },
    async updateTask(id, patch) {
      const task = tasks.get(id);
      if (!task) throw new Error(`Tarea no encontrada: ${id}`);
      const { status, resumeAt, assignedRuntime } = task;
      for (const [field, value] of Object.entries(patch)) {
        if (value !== undefined) (task as unknown as Record<string, unknown>)[field] = clone(value);
      }
      task.updatedAt = new Date();
      // Como el trigger de la 016: enrutar (asignar runtime sin cambiar el estado) también avisa.
      if (
        task.status !== status ||
        task.resumeAt?.getTime() !== resumeAt?.getTime() ||
        task.assignedRuntime !== assignedRuntime
      ) {
        notifyTask("UPDATE", task);
      }
      return clone(task);
    },
    async claim(input) {
      // Sin await entre comprobación e inserción: atómico en un solo hilo.
      const task = tasks.get(input.taskId);
      if (!task) return { ok: false, reason: "Tarea no encontrada." };
      if (!input.fromStatuses.includes(task.status)) {
        return { ok: false, reason: `La tarea está en ${task.status}; no se puede reclamar.` };
      }
      const active = claims.filter((claim) => claim.projectPath === input.projectPath && !claim.releasedAt);
      const conflict = conflictFor(input, active);
      if (conflict) return conflict;
      for (const claim of active) {
        if (claim.taskId === input.taskId) {
          claim.releasedAt = new Date();
          claim.releaseReason = "reclamada de nuevo";
        }
      }
      const owner = input.owner ?? null;
      const claimedAt = new Date();
      const claim: RtClaim = {
        id: randomUUID(),
        taskId: input.taskId,
        projectPath: input.projectPath,
        runtime: input.runtime,
        worktree: input.worktree,
        files: [...input.files],
        claimedAt,
        releasedAt: null,
        releaseReason: null,
        owner,
        attemptId: owner === null ? null : randomUUID(),
        heartbeatAt: owner === null ? null : claimedAt,
      };
      claims.push(claim);
      const previousStatus = task.status;
      task.status = "claimed";
      task.assignedRuntime = input.runtime;
      task.updatedAt = claimedAt;
      if (task.status !== previousStatus) notifyTask("UPDATE", task);
      return { ok: true, claim: clone(claim) };
    },
    async releaseClaim(taskId, reason) {
      for (const claim of claims) {
        if (claim.taskId === taskId && !claim.releasedAt) {
          claim.releasedAt = new Date();
          claim.releaseReason = reason;
        }
      }
    },
    async activeClaim(taskId) {
      const claim = claims.find((item) => item.taskId === taskId && !item.releasedAt);
      return claim ? clone(claim) : null;
    },
    async activeClaims(projectPath) {
      return claims.filter((claim) => claim.projectPath === projectPath && !claim.releasedAt).map(clone);
    },
    async listQueueProjects() {
      const paths = new Set(projects.keys());
      for (const task of tasks.values()) {
        if (task.status !== "integrated" && task.status !== "cancelled") paths.add(task.projectPath);
      }
      return [...paths]
        .map((path) => projects.get(path) ?? defaultQueueProject(path))
        .sort((a, b) => a.priority - b.priority || a.projectPath.localeCompare(b.projectPath))
        .map(clone);
    },
    async getQueueProject(projectPath) {
      return clone(projects.get(projectPath) ?? defaultQueueProject(projectPath));
    },
    async updateQueueProject(projectPath, patch) {
      const previous = projects.get(projectPath);
      const project = clone(previous ?? defaultQueueProject(projectPath));
      const now = new Date();
      project.paused = patch.paused ?? project.paused;
      if (patch.pausedReason !== undefined) project.pausedReason = patch.pausedReason;
      project.priority = patch.priority ?? project.priority;
      if (patch.integrate) {
        const { enabled, until, max, scope, grantedBy, grantedAt, resetCount } = patch.integrate;
        if (max != null && (!Number.isInteger(max) || max <= 0)) {
          throw new Error("El máximo de integraciones debe ser un entero positivo.");
        }
        if (enabled !== undefined) project.integrate.enabled = enabled;
        if (until !== undefined) project.integrate.until = clone(until);
        if (max !== undefined) project.integrate.max = max;
        if (scope !== undefined) project.integrate.scope = scope;
        if (grantedBy !== undefined) project.integrate.grantedBy = grantedBy;
        if (grantedAt !== undefined) project.integrate.grantedAt = clone(grantedAt);
        else if (enabled === true) project.integrate.grantedAt = now;
        if (resetCount) project.integrate.count = 0;
      }
      project.updatedAt = now;
      projects.set(projectPath, project);
      notify("factory_rt_projects", previous ? "UPDATE" : "INSERT", projectPath, null, null);
      return clone(project);
    },
    async consumeIntegrationPermit(projectPath, now) {
      const permit = projects.get(projectPath)?.integrate;
      if (!permit?.enabled) return false;
      if (permit.until !== null && permit.until <= now) return false;
      if (permit.max !== null && permit.count >= permit.max) return false;
      // Sin await: la comprobación y el incremento ocurren en el mismo turno.
      permit.count++;
      notify("factory_rt_projects", "UPDATE", projectPath, null, null);
      return true;
    },
    async getQueuePaused() {
      return clone(queuePause);
    },
    async setQueuePaused(paused, reason) {
      queuePause = { paused, reason, since: paused ? new Date() : null };
    },
    async heartbeat(owner) {
      const now = new Date();
      let count = 0;
      for (const claim of claims) {
        if (claim.owner !== owner || claim.releasedAt !== null) continue;
        claim.heartbeatAt = now;
        count++;
      }
      return count;
    },
    async staleClaims(olderThan) {
      return claims
        .filter((claim) => claim.releasedAt === null && claim.heartbeatAt !== null && claim.heartbeatAt < olderThan)
        .map(clone);
    },
    async putServiceStatus(status) {
      serviceStatus = JSON.parse(JSON.stringify(status)) as Row;
    },
    async getServiceStatus() {
      return clone(serviceStatus);
    },
    async nextWakeAt() {
      let wakeAt: Date | null = null;
      for (const task of tasks.values()) {
        if (task.status === "parked_until_reset" && task.resumeAt && (!wakeAt || task.resumeAt < wakeAt)) {
          wakeAt = task.resumeAt;
        }
      }
      for (const state of states.values()) {
        if (state.status === "cooling_down" && state.resumeAt && (!wakeAt || state.resumeAt < wakeAt)) {
          wakeAt = state.resumeAt;
        }
      }
      return clone(wakeAt);
    },
    async addEvent(event) {
      events.push({ ...clone(event), id: String(events.length + 1), createdAt: new Date() });
    },
    async listEvents(taskId) {
      return events.filter((event) => event.taskId === taskId).map(clone);
    },
    async createApproval(input) {
      if (!tasks.has(input.taskId)) throw new Error(`Tarea no encontrada: ${input.taskId}`);
      const id = randomUUID();
      const approval: RtApproval = {
        id,
        taskId: input.taskId,
        projectPath: input.projectPath,
        runtime: input.runtime,
        category: input.category,
        actionSummary: input.actionSummary,
        commandOrPath: input.commandOrPath,
        fingerprint: input.fingerprint,
        status: "pending",
        decidedBy: null,
        decidedAt: null,
        decisionNote: null,
        createdAt: new Date(),
      };
      approvals.set(id, approval);
      notifyApproval("INSERT", approval);
      return clone(approval);
    },
    async getApproval(id) {
      const approval = approvals.get(id);
      return approval ? clone(approval) : null;
    },
    async listApprovals(filter) {
      return [...approvals.values()]
        .filter((approval) => !filter?.projectPath || approval.projectPath === filter.projectPath)
        .filter((approval) => !filter?.taskId || approval.taskId === filter.taskId)
        .filter(
          (approval) =>
            !filter?.statuses || filter.statuses.length === 0 || filter.statuses.includes(approval.status),
        )
        .sort(approvalOrder)
        .map(clone);
    },
    async decideApproval(id, patch) {
      const approval = approvals.get(id);
      if (!approval) throw new Error(`Aprobación no encontrada: ${id}`);
      assertDecidable(id, approval.status, patch.status);
      const previousStatus = approval.status;
      approval.status = patch.status;
      if (patch.decidedBy !== undefined) approval.decidedBy = clone(patch.decidedBy);
      if (patch.decisionNote !== undefined) approval.decisionNote = clone(patch.decisionNote);
      approval.decidedAt = clone(patch.decidedAt ?? new Date());
      // Como el trigger de la 017: solo el cambio de estado avisa.
      if (approval.status !== previousStatus) notifyApproval("UPDATE", approval);
      return clone(approval);
    },
    async consumeApprovals(ids) {
      const wanted = new Set(ids);
      const consumed: RtApproval[] = [];
      for (const approval of approvals.values()) {
        if (!wanted.has(approval.id) || approval.status !== "approved") continue;
        approval.status = "consumed";
        notifyApproval("UPDATE", approval);
        consumed.push(clone(approval));
      }
      return consumed.sort(approvalOrder);
    },
  };
}
