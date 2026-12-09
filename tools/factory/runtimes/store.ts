/**
 * Persistencia de la capa multi-runtime: estado de cuota, cola de tareas,
 * claims de archivos y eventos.
 *
 * `createPgRtStore` usa PostgreSQL (migración 013). El claim es atómico:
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
  addEvent(event: RtEvent): Promise<void>;
  listEvents(taskId: string): Promise<StoredEvent[]>;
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
          `INSERT INTO factory_rt_claims (task_id, project_path, runtime, worktree, files)
           VALUES ($1,$2,$3,$4,$5) RETURNING *`,
          [input.taskId, input.projectPath, input.runtime, input.worktree, input.files],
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
  };
  return store;
}

// ---------------------------------------------------------------------------
// Memoria (tests)

export function createMemoryRtStore(): RtStore & { events: StoredEvent[] } {
  const states = new Map<string, RuntimeState>();
  const tasks = new Map<string, RtTask>();
  const claims: RtClaim[] = [];
  const events: StoredEvent[] = [];
  const key = (runtime: string, group: string) => `${runtime}\u0000${group}`;
  const clone = <T>(value: T): T => structuredClone(value);

  return {
    events,
    async getStates() {
      return [...states.values()].map(clone);
    },
    async getState(runtime, group) {
      const state = states.get(key(runtime, group));
      return state ? clone(state) : null;
    },
    async putState(state) {
      states.set(key(state.runtime, state.group), clone(state));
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
      for (const [field, value] of Object.entries(patch)) {
        if (value !== undefined) (task as unknown as Record<string, unknown>)[field] = value;
      }
      task.updatedAt = new Date();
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
      const claim: RtClaim = {
        id: randomUUID(),
        taskId: input.taskId,
        projectPath: input.projectPath,
        runtime: input.runtime,
        worktree: input.worktree,
        files: [...input.files],
        claimedAt: new Date(),
        releasedAt: null,
        releaseReason: null,
      };
      claims.push(claim);
      task.status = "claimed";
      task.assignedRuntime = input.runtime;
      task.updatedAt = new Date();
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
    async addEvent(event) {
      events.push({ ...clone(event), id: String(events.length + 1), createdAt: new Date() });
    },
    async listEvents(taskId) {
      return events.filter((event) => event.taskId === taskId).map(clone);
    },
  };
}
