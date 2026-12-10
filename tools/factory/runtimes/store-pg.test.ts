/**
 * Pruebas contra PostgreSQL real en esquemas aislados. Requieren
 * FACTORY_TEST_DATABASE_URL con permiso para crear esquemas en la base de pruebas.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { on } from "node:events";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";
import type { Notification, Pool } from "pg";
import { initialState } from "./quota.js";
import { type ClaimInput, createPgRtStore, type NewRtTask, type PgPoolLike } from "./store.js";

const url = process.env.FACTORY_TEST_DATABASE_URL;
const skip = !url ? "FACTORY_TEST_DATABASE_URL no definida" : /\/opencode_memory(\?|$)/.test(url) ? "se rechaza la base de producción" : false;

const queueMigrations = ["015_queue_service.sql", "016_queue_notify_route.sql", "017_grave_approvals.sql"];

async function migrate(pool: Pool, file: string): Promise<void> {
  await pool.query(await readFile(`migrations/${file}`, "utf8"));
}

async function withQueueDb(run: (pool: Pool) => Promise<void>) {
  const pg = createRequire(import.meta.url)("pg") as typeof import("pg");
  const schema = `factory_rt_test_${randomUUID().replaceAll("-", "")}`;
  assert.ok(url);
  const connection = new URL(url);
  connection.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new pg.Pool({
    connectionString: connection.href,
    max: 2,
    connectionTimeoutMillis: 5_000,
  });
  let schemaCreated = false;
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    schemaCreated = true;
    for (const file of ["001_factory.sql", "002_quality_gates.sql", "013_three_runtimes.sql", "014_antigravity_runtime.sql", ...queueMigrations]) {
      await migrate(pool, file);
    }
    await run(pool);
  } finally {
    try {
      if (schemaCreated) await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  }
}

function pgStore(pool: Pool) {
  return createPgRtStore(pool as unknown as PgPoolLike);
}

const taskInput: Omit<NewRtTask, "projectPath" | "title"> = {
  description: "",
  difficulty: "easy",
  acceptance: "Caso de prueba",
  role: "impl_repetitive",
  runtimePreference: [],
  dependsOn: [],
  filesAllowed: [],
  baseRef: "main",
};

test("PG: consumir aprobaciones conserva el orden SQL aunque Date trunque los microsegundos", async () => {
  // PostgreSQL distingue .000001 de .000002; el driver entrega el mismo Date.
  const ids = [
    "00000000-0000-0000-0000-000000000003",
    "00000000-0000-0000-0000-000000000001",
    "00000000-0000-0000-0000-000000000002",
  ];
  const rows = ids.map((id) => ({
    id,
    task_id: "00000000-0000-0000-0000-000000000010",
    project_path: "/proyecto",
    runtime: "codex",
    category: "rm_non_temp",
    action_summary: "Acción de prueba",
    command_or_path: "src/prueba.ts",
    fingerprint: id,
    created_at: new Date("2026-12-09T00:00:00.000Z"),
  }));
  const pool: PgPoolLike = {
    async query<T>(sql: string) {
      const status = sql.includes("'consumed'") ? "consumed" : "approved";
      return { rows: rows.map((row) => ({ ...row, status })) as T[] };
    },
    async connect() {
      throw new Error("Esta operación no necesita una conexión dedicada");
    },
  };
  const store = createPgRtStore(pool);
  const listed = await store.listApprovals({ statuses: ["approved"] });
  assert.deepEqual(listed.map((approval) => approval.id), ids);
  assert.deepEqual(await store.consumeApprovals([...ids].reverse()),
    listed.map((approval) => ({ ...approval, status: "consumed" })));
});

test("PG: listar y consumir aprobaciones ordenan por microsegundos y desempatan por UUID", { skip }, async () => {
  await withQueueDb(async (pool) => {
    const store = pgStore(pool);
    const task = await store.insertTask({ ...taskInput, projectPath: "/proyecto", title: "Orden de aprobaciones" });
    const fixtures = [
      ["00000000-0000-0000-0000-000000000003", "2026-12-09T00:00:00.000001Z"],
      ["00000000-0000-0000-0000-000000000001", "2026-12-09T00:00:00.000002Z"],
      ["00000000-0000-0000-0000-000000000002", "2026-12-09T00:00:00.000002Z"],
    ] as const;
    // Insertar en otro orden asegura que también se comprueba el ORDER BY SQL.
    for (const [id, createdAt] of [...fixtures].reverse()) {
      const approval = await store.createApproval({
        taskId: task.id,
        projectPath: task.projectPath,
        runtime: "codex",
        category: "rm_non_temp",
        actionSummary: "Acción de prueba",
        commandOrPath: "src/prueba.ts",
        fingerprint: id,
      });
      await pool.query("UPDATE factory_rt_approvals SET id = $2, created_at = $3 WHERE id = $1",
        [approval.id, id, createdAt]);
      await store.decideApproval(id, { status: "approved", decidedBy: "operador" });
    }
    const ids = fixtures.map(([id]) => id);
    const listed = await store.listApprovals({ taskId: task.id, statuses: ["approved"] });
    assert.deepEqual(listed.map((approval) => approval.id), ids);
    assert.equal(new Set(listed.map((approval) => approval.createdAt.getTime())).size, 1);
    assert.deepEqual(await store.consumeApprovals([...ids].reverse()),
      listed.map((approval) => ({ ...approval, status: "consumed" })));
    assert.deepEqual(await store.consumeApprovals(ids), []);
  });
});

test("PG: dos procesos reclaman archivos solapados a la vez → uno gana, el otro se rechaza", { skip }, async () => {
  await withQueueDb(async (pool) => {
    const storeA = pgStore(pool);
    const storeB = pgStore(pool);
    const project = `/tmp/pg-concurrency-${Date.now()}`;
    const base = { ...taskInput, projectPath: project };
    for (let round = 0; round < 20; round++) {
      const a = await storeA.insertTask({ ...base, title: `A${round}`, filesAllowed: [`r${round}/**`] });
      const b = await storeB.insertTask({ ...base, title: `B${round}`, filesAllowed: [`r${round}/x.ts`] });
      const results = await Promise.all([
        storeA.claim({ taskId: a.id, projectPath: project, runtime: "claude-code", worktree: "/tmp/a", files: a.filesAllowed, fromStatuses: ["queued"] }),
        storeB.claim({ taskId: b.id, projectPath: project, runtime: "codex", worktree: "/tmp/b", files: b.filesAllowed, fromStatuses: ["queued"] }),
      ]);
      assert.equal(results.filter((r) => r.ok).length, 1, `ronda ${round}: exactamente un claim gana`);
      const loser = results.find((r) => !r.ok);
      assert.match(loser && !loser.ok ? loser.reason : "", /Archivos en uso/);
    }
    const active = await storeA.activeClaims(project);
    assert.equal(active.length, 20);
    // Misma tarea desde dos procesos: solo un claim activo (índice único parcial).
    const same = await storeA.insertTask({ ...base, title: "Misma tarea", filesAllowed: ["same/**"] });
    const both = await Promise.all([
      storeA.claim({ taskId: same.id, projectPath: project, runtime: "claude-code", worktree: "/tmp/s1", files: same.filesAllowed, fromStatuses: ["queued"] }),
      storeB.claim({ taskId: same.id, projectPath: project, runtime: "codex", worktree: "/tmp/s2", files: same.filesAllowed, fromStatuses: ["queued"] }),
    ]);
    assert.equal(both.filter((r) => r.ok).length, 1);
  });
});

test("PG: las migraciones 015, 016 y 017 se pueden aplicar dos veces y conservan los datos", { skip }, async () => {
  await withQueueDb(async (pool) => {
    const store = pgStore(pool);
    const saved = await store.updateQueueProject("/proyecto", { paused: true, priority: 20 });
    for (const file of queueMigrations) await migrate(pool, file);
    const { rows } = await pool.query("SELECT value FROM factory_meta WHERE key = 'schema_version'");
    assert.equal(rows[0]?.value, 17);
    assert.deepEqual(await store.getQueueProject("/proyecto"), saved);
    // La 017 tiene su propia función de trigger y no reescribe la compartida.
    const { rows: funcs } = await pool.query<{ proname: string; prosrc: string }>(
      `SELECT p.proname, p.prosrc
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = current_schema()
         AND p.proname IN ('factory_rt_notify', 'factory_rt_notify_approval')`,
    );
    const shared = funcs.find((fn) => fn.proname === "factory_rt_notify");
    const approval = funcs.find((fn) => fn.proname === "factory_rt_notify_approval");
    assert.ok(shared, "falta la función compartida de la 016");
    assert.ok(approval, "falta la función propia de la 017");
    assert.doesNotMatch(shared.prosrc, /NEW\.task_id/);
    assert.doesNotMatch(approval.prosrc, /resume_at/);
    assert.match(approval.prosrc, /NEW\.task_id/);
  });
});

test("PG: un permiso con tope de uno solo se consume una vez bajo concurrencia", { skip }, async () => {
  await withQueueDb(async (pool) => {
    const storeA = pgStore(pool);
    const storeB = pgStore(pool);
    const project = "/proyecto";
    await storeA.updateQueueProject(project, { integrate: { enabled: true, max: 1 } });
    const now = new Date();
    const results = await Promise.all([
      storeA.consumeIntegrationPermit(project, now),
      storeB.consumeIntegrationPermit(project, now),
    ]);
    assert.deepEqual(results.sort(), [false, true]);
    assert.equal((await storeA.getQueueProject(project)).integrate.count, 1);
  });
});

test("PG: el latido renueva un claim vencido y deja fuera los claims de pull", { skip }, async () => {
  await withQueueDb(async (pool) => {
    const store = pgStore(pool);
    const projectPath = "/proyecto";
    const [task, pull] = await Promise.all([
      store.insertTask({ ...taskInput, projectPath, title: "Del servicio" }),
      store.insertTask({ ...taskInput, projectPath, title: "De pull" }),
    ]);
    const input: Omit<ClaimInput, "taskId"> = {
      projectPath, runtime: "fake", worktree: "/worktree", files: [], fromStatuses: ["queued"],
    };
    const owned = await store.claim({ ...input, taskId: task.id, owner: "servicio-1" });
    const unowned = await store.claim({ ...input, taskId: pull.id });
    if (!owned.ok) assert.fail(owned.reason);
    if (!unowned.ok) assert.fail(unowned.reason);
    assert.equal(owned.claim.owner, "servicio-1");
    assert.match(owned.claim.attemptId ?? "", /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    assert.ok(owned.claim.heartbeatAt instanceof Date);
    assert.deepEqual(await store.activeClaim(task.id), owned.claim);
    assert.deepEqual(await store.activeClaim(pull.id), unowned.claim);
    assert.deepEqual([unowned.claim.owner, unowned.claim.attemptId, unowned.claim.heartbeatAt], [null, null, null]);

    const old = new Date("2000-01-01T00:00:00Z");
    const cutoff = new Date(old.getTime() + 1000);
    await pool.query("UPDATE factory_rt_claims SET heartbeat_at = $1 WHERE id = $2", [old, owned.claim.id]);
    assert.deepEqual(await store.staleClaims(old), []);
    assert.deepEqual(await store.staleClaims(cutoff), [{ ...owned.claim, heartbeatAt: old }]);
    assert.equal(await store.heartbeat("desconocido"), 0);
    assert.equal(await store.heartbeat("servicio-1"), 1);
    assert.deepEqual(await store.staleClaims(cutoff), []);
    const refreshed = await store.activeClaim(task.id);
    assert.ok(refreshed?.heartbeatAt && refreshed.heartbeatAt >= cutoff);
    await store.releaseClaim(task.id, "Fin");
    assert.equal(await store.heartbeat("servicio-1"), 0);
    assert.deepEqual(await store.staleClaims(new Date("2100-01-01T00:00:00Z")), []);
  });
});

test("PG: cambiar el estado de una tarea dispara NOTIFY factory_rt", { skip }, async () => {
  await withQueueDb(async (pool) => {
    const store = pgStore(pool);
    const project = `/proyecto-${randomUUID()}`;
    const task = await store.insertTask({ ...taskInput, projectPath: project, title: "Aviso" });
    const listener = await pool.connect();
    try {
      await listener.query("LISTEN factory_rt");
      const notifications = on(listener, "notification", { signal: AbortSignal.timeout(5_000) });
      try {
        await store.updateTask(task.id, { status: "blocked" });
        for await (const [notification] of notifications as AsyncIterableIterator<[Notification]>) {
          if (notification.channel !== "factory_rt" || !notification.payload) continue;
          const payload = JSON.parse(notification.payload);
          if (payload.task !== task.id) continue;
          assert.deepEqual(payload, {
            table: "factory_rt_tasks", op: "UPDATE", project, task: task.id, status: "blocked",
          });
          return;
        }
        assert.fail("No se recibió el aviso de actualización");
      } finally {
        await notifications.return?.();
      }
    } finally {
      try {
        await listener.query("UNLISTEN factory_rt");
      } finally {
        listener.release();
      }
    }
  });
});

test("PG: enrutar una tarea en cola avisa; sin cambio de estado, cuota ni runtime no; el estado de runtime sigue avisando", { skip }, async () => {
  await withQueueDb(async (pool) => {
    const store = pgStore(pool);
    const project = `/proyecto-${randomUUID()}`;
    const task = await store.insertTask({ ...taskInput, projectPath: project, title: "Ruta" });
    const listener = await pool.connect();
    const payloads: unknown[] = [];
    let marked: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      marked = resolve;
    });
    const onNotice = (notice: Notification) => {
      if (notice.channel !== "factory_rt" || !notice.payload) return;
      const payload = JSON.parse(notice.payload);
      if (payload.fin) marked();
      else payloads.push(payload);
    };
    listener.on("notification", onNotice);
    try {
      await listener.query("LISTEN factory_rt");
      await store.updateTask(task.id, { attempts: 1 });
      await store.updateTask(task.id, { assignedRuntime: "codex" });
      await store.updateTask(task.id, { assignedRuntime: "codex", attempts: 2 });
      const now = new Date("2026-12-09T00:00:00Z");
      const state = initialState("codex", "", now);
      await store.putState(state);
      await store.putState({ ...state, note: "Sin cambio de cuota" });
      await store.putState({ ...state, status: "cooling_down" });
      // Los avisos llegan en orden de commit: este marca el final.
      await pool.query("SELECT pg_notify('factory_rt', '{\"fin\":true}')");
      await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error("sin marca de fin")), 5_000))]);
      assert.deepEqual(payloads, [
        { table: "factory_rt_tasks", op: "UPDATE", project, task: task.id, status: "queued" },
        { table: "factory_runtime_state", op: "INSERT", project: null, task: null, status: "available" },
        { table: "factory_runtime_state", op: "UPDATE", project: null, task: null, status: "cooling_down" },
      ]);
    } finally {
      listener.off("notification", onNotice);
      try {
        await listener.query("UNLISTEN factory_rt");
      } finally {
        listener.release();
      }
    }
  });
});

test("PG: las aprobaciones graves se guardan, deciden y consumen avisando por NOTIFY", { skip }, async () => {
  await withQueueDb(async (pool) => {
    const store = pgStore(pool);
    const project = `/proyecto-${randomUUID()}`;
    const otherProject = `/otro-${randomUUID()}`;
    const task = await store.insertTask({ ...taskInput, projectPath: project, title: "Grave" });
    const other = await store.insertTask({ ...taskInput, projectPath: otherProject, title: "Otra grave" });
    const listener = await pool.connect();
    const payloads: Array<Record<string, unknown>> = [];
    let marked: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      marked = resolve;
    });
    const onNotice = (notice: Notification) => {
      if (notice.channel !== "factory_rt" || !notice.payload) return;
      const payload = JSON.parse(notice.payload) as Record<string, unknown>;
      if (payload.fin) marked();
      else if (payload.table === "factory_rt_approvals") payloads.push(payload);
    };
    listener.on("notification", onNotice);
    try {
      await listener.query("LISTEN factory_rt");
      const approval = await store.createApproval({
        taskId: task.id,
        projectPath: project,
        runtime: "codex",
        category: "rm_non_temp",
        actionSummary: "Borrar un archivo del repo",
        commandOrPath: "rm src/importante.ts",
        fingerprint: "huella-pg-1",
      });
      const otherApproval = await store.createApproval({
        taskId: other.id,
        projectPath: otherProject,
        runtime: "claude-code",
        category: "git_destructive_or_remote",
        actionSummary: "Empujar a remoto",
        commandOrPath: "git push origin main",
        fingerprint: "huella-pg-2",
      });
      assert.deepEqual(
        [approval.status, approval.decidedBy, approval.decidedAt, approval.decisionNote],
        ["pending", null, null, null],
      );
      assert.deepEqual(await store.listApprovals({ projectPath: project }), [approval]);
      assert.deepEqual(await store.listApprovals({ taskId: other.id }), [otherApproval]);
      assert.deepEqual(
        (await store.listApprovals({ statuses: ["pending"] })).map((item) => item.id).sort(),
        [approval.id, otherApproval.id].sort(),
      );

      const decided = await store.decideApproval(approval.id, {
        status: "approved",
        decidedBy: "owner",
        decisionNote: "Solo esta vez",
      });
      assert.deepEqual(
        [decided.status, decided.decidedBy, decided.decisionNote],
        ["approved", "owner", "Solo esta vez"],
      );
      assert.ok(decided.decidedAt instanceof Date);
      assert.deepEqual(await store.getApproval(approval.id), decided);
      assert.deepEqual(await store.listApprovals({ statuses: ["approved"] }), [decided]);
      await assert.rejects(store.decideApproval(randomUUID(), { status: "rejected" }), /Aprobación no encontrada/);

      assert.deepEqual(await store.consumeApprovals([approval.id, otherApproval.id]), [
        { ...decided, status: "consumed" },
      ]);
      assert.deepEqual(await store.consumeApprovals([approval.id]), []);
      assert.equal((await store.getApproval(approval.id))?.status, "consumed");
      assert.equal((await store.getApproval(otherApproval.id))?.status, "pending");

      // Una aprobación consumida no revive y `consumed` solo lo pone consumeApprovals.
      await assert.rejects(store.decideApproval(approval.id, { status: "approved" }), /ya decidida/);
      await assert.rejects(store.decideApproval(approval.id, { status: "consumed" }), /consumeApprovals/);
      await assert.rejects(store.decideApproval(otherApproval.id, { status: "consumed" }), /consumeApprovals/);
      assert.equal((await store.getApproval(otherApproval.id))?.status, "pending");

      // Los avisos llegan en orden de commit: este marca el final.
      await pool.query("SELECT pg_notify('factory_rt', '{\"fin\":true}')");
      await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error("sin marca de fin")), 5_000))]);
      assert.deepEqual(payloads, [
        { table: "factory_rt_approvals", op: "INSERT", project, task: task.id, status: "pending" },
        { table: "factory_rt_approvals", op: "INSERT", project: otherProject, task: other.id, status: "pending" },
        { table: "factory_rt_approvals", op: "UPDATE", project, task: task.id, status: "approved" },
        { table: "factory_rt_approvals", op: "UPDATE", project, task: task.id, status: "consumed" },
      ]);

      // Tampoco se puede reabrir una aprobación rechazada.
      const rejected = await store.decideApproval(otherApproval.id, { status: "rejected", decidedBy: "owner" });
      assert.equal(rejected.status, "rejected");
      await assert.rejects(store.decideApproval(otherApproval.id, { status: "approved" }), /ya decidida/);
    } finally {
      listener.off("notification", onNotice);
      try {
        await listener.query("UNLISTEN factory_rt");
      } finally {
        listener.release();
      }
    }
  });
});

test("PG: dos decisiones simultáneas de la misma aprobación: solo una gana", { skip }, async () => {
  await withQueueDb(async (pool) => {
    const storeA = pgStore(pool);
    const storeB = pgStore(pool);
    const task = await storeA.insertTask({ ...taskInput, projectPath: "/proyecto", title: "Carrera de decisión" });
    const approval = await storeA.createApproval({
      taskId: task.id,
      projectPath: task.projectPath,
      runtime: "codex",
      category: "rm_non_temp",
      actionSummary: "Acción de prueba",
      commandOrPath: "src/prueba.ts",
      fingerprint: "huella-carrera-pg",
    });
    const results = await Promise.allSettled([
      storeA.decideApproval(approval.id, { status: "approved", decidedBy: "cli" }),
      storeB.decideApproval(approval.id, { status: "rejected", decidedBy: "ui" }),
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
    const final = await storeA.getApproval(approval.id);
    assert.ok(final);
    assert.deepEqual(
      [final.status, final.decidedBy],
      final.status === "approved" ? ["approved", "cli"] : ["rejected", "ui"],
    );
    assert.deepEqual(
      (await storeA.listApprovals({ statuses: ["approved", "rejected"] })).map((item) => item.id),
      [approval.id],
    );
  });
});
