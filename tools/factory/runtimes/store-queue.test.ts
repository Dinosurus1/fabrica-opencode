import assert from "node:assert/strict";
import { test } from "node:test";
import { initialState } from "./quota.js";
import { createMemoryRtStore, type RtStore } from "./store.js";

const NOW = new Date("2026-12-08T20:00:00.000Z");

function insertTask(store: RtStore, projectPath: string) {
  return store.insertTask({
    projectPath,
    title: "Tarea de prueba",
    description: "",
    role: "impl_repetitive",
    difficulty: "easy",
    acceptance: "Caso de prueba",
    filesAllowed: [],
    runtimePreference: [],
    dependsOn: [],
    baseRef: "main",
  });
}

test("la cola devuelve valores por defecto sin crear el proyecto y aplica parches parciales", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date"], now: NOW });
  const store = createMemoryRtStore();
  const defaults = await store.getQueueProject("/proyecto");
  assert.deepEqual(defaults, {
    projectPath: "/proyecto",
    paused: false,
    pausedReason: null,
    priority: 100,
    integrate: { enabled: false, until: null, max: null, count: 0, scope: null, grantedBy: null, grantedAt: null },
    updatedAt: new Date(0),
  });
  assert.deepEqual(await store.listQueueProjects(), []);

  const inserted = await store.updateQueueProject("/proyecto", {
    paused: true,
    pausedReason: "Mantenimiento",
    priority: 20,
    integrate: { enabled: true, max: 3, scope: "main", grantedBy: "operador" },
  });
  assert.deepEqual(inserted, {
    ...defaults,
    paused: true,
    pausedReason: "Mantenimiento",
    priority: 20,
    integrate: { ...defaults.integrate, enabled: true, max: 3, scope: "main", grantedBy: "operador", grantedAt: NOW },
    updatedAt: NOW,
  });

  mock.timers.tick(1);
  const patched = await store.updateQueueProject("/proyecto", {
    paused: false, pausedReason: null, integrate: { scope: null, grantedAt: null },
  });
  assert.deepEqual(patched, {
    ...inserted,
    paused: false,
    pausedReason: null,
    integrate: { ...inserted.integrate, scope: null, grantedAt: null },
    updatedAt: new Date(NOW.getTime() + 1),
  });
  assert.deepEqual(await store.getQueueProject("/proyecto"), patched);
});

test("la cola combina proyectos guardados y tareas abiertas por prioridad y ruta", async () => {
  const store = createMemoryRtStore();
  await store.updateQueueProject("/z", { priority: 1 });
  await store.updateQueueProject("/b", { paused: true });
  await store.updateQueueProject("/c", { priority: 200 });
  await insertTask(store, "/a");
  await insertTask(store, "/a");
  const blocked = await insertTask(store, "/b");
  await store.updateTask(blocked.id, { status: "blocked" });
  const integrated = await insertTask(store, "/ya-integrado");
  await store.updateTask(integrated.id, { status: "integrated" });
  const cancelled = await insertTask(store, "/cancelado");
  await store.updateTask(cancelled.id, { status: "cancelled" });

  const projects = await store.listQueueProjects();
  assert.deepEqual(projects.map((p) => [p.projectPath, p.priority, p.paused]), [
    ["/z", 1, false], ["/a", 100, false], ["/b", 100, true], ["/c", 200, false],
  ]);
  assert.deepEqual(projects[1], await store.getQueueProject("/a"));
});

test("el permiso se consume de forma atómica y respeta caducidad, tope, desactivación y reinicio", async () => {
  const store = createMemoryRtStore();
  const path = "/proyecto";
  assert.equal(await store.consumeIntegrationPermit(path, NOW), false);
  await store.updateQueueProject(path, { integrate: { enabled: true, until: NOW } });
  assert.equal(await store.consumeIntegrationPermit(path, NOW), false);

  await store.updateQueueProject(path, { integrate: { until: null, max: 1 } });
  const consumed = await Promise.all([
    store.consumeIntegrationPermit(path, NOW),
    store.consumeIntegrationPermit(path, NOW),
  ]);
  assert.deepEqual(consumed, [true, false]);
  assert.equal((await store.getQueueProject(path)).integrate.count, 1);
  await store.updateQueueProject(path, { integrate: { enabled: false, resetCount: true } });
  assert.equal((await store.getQueueProject(path)).integrate.count, 0);
  assert.equal(await store.consumeIntegrationPermit(path, NOW), false);

  await assert.rejects(store.updateQueueProject(path, { integrate: { max: 0 } }), /entero positivo/);
  assert.equal((await store.getQueueProject(path)).integrate.max, 1);
  await store.updateQueueProject(path, { integrate: { enabled: true, max: null } });
  assert.equal(await store.consumeIntegrationPermit(path, NOW), true);
  assert.equal(await store.consumeIntegrationPermit(path, NOW), true);
  assert.equal((await store.getQueueProject(path)).integrate.count, 2);
});

test("la pausa global y el estado JSON del servicio se guardan de forma independiente", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date"], now: NOW });
  const store = createMemoryRtStore();
  const resumed = { paused: false, reason: null, since: null };
  assert.deepEqual(await store.getQueuePaused(), resumed);
  assert.equal(await store.getServiceStatus(), null);
  await store.setQueuePaused(true, "Mantenimiento");
  assert.deepEqual(await store.getQueuePaused(), { paused: true, reason: "Mantenimiento", since: NOW });
  await store.putServiceStatus({ owner: "servicio-1", seenAt: NOW, claims: ["primero"] });
  await store.setQueuePaused(false, null);
  assert.deepEqual(await store.getQueuePaused(), resumed);
  assert.deepEqual(await store.getServiceStatus(), { owner: "servicio-1", seenAt: NOW.toISOString(), claims: ["primero"] });
});

test("los latidos solo renuevan claims activos de su dueño y los claims de pull nunca caducan", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date"], now: NOW });
  const store = createMemoryRtStore();
  const path = "/proyecto";
  async function claim(owner?: string | null) {
    const task = await insertTask(store, path);
    const result = await store.claim({
      taskId: task.id, projectPath: path, runtime: "fake", worktree: "/worktree",
      files: [], fromStatuses: ["queued"], owner,
    });
    if (!result.ok) assert.fail(result.reason);
    return result.claim;
  }
  const owned = await claim("servicio-1");
  const released = await claim("servicio-1");
  const other = await claim("servicio-2");
  const pull = await claim();
  const nullable = await claim(null);
  assert.equal(owned.owner, "servicio-1");
  assert.match(owned.attemptId ?? "", /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.notEqual(owned.attemptId, released.attemptId);
  assert.deepEqual(owned.heartbeatAt, NOW);
  assert.deepEqual(await store.activeClaim(owned.taskId), owned);
  for (const pullClaim of [pull, nullable]) {
    assert.deepEqual([pullClaim.owner, pullClaim.attemptId, pullClaim.heartbeatAt], [null, null, null]);
  }
  assert.deepEqual(await store.staleClaims(NOW), []);

  mock.timers.tick(1000);
  const cutoff = new Date();
  await store.releaseClaim(released.taskId, "Fin");
  assert.equal(await store.heartbeat("servicio-1"), 1);
  assert.equal(await store.heartbeat("desconocido"), 0);
  const refreshed = await store.activeClaim(owned.taskId);
  assert.deepEqual(refreshed, { ...owned, heartbeatAt: cutoff });
  assert.deepEqual(await store.activeClaims(path), [refreshed, other, pull, nullable]);
  assert.deepEqual(await store.staleClaims(cutoff), [other]);
});

test("el siguiente despertar combina solo tareas aparcadas y runtimes enfriándose", async () => {
  const store = createMemoryRtStore();
  assert.equal(await store.nextWakeAt(), null);
  const task = await insertTask(store, "/proyecto");
  const early = new Date(NOW.getTime() + 1);
  const late = new Date(NOW.getTime() + 2);
  const runtimeState = initialState("codex", "", NOW);
  await store.updateTask(task.id, { resumeAt: NOW });
  await store.putState({ ...runtimeState, resumeAt: NOW });
  assert.equal(await store.nextWakeAt(), null);

  await store.updateTask(task.id, { status: "parked_until_reset", resumeAt: late });
  assert.deepEqual(await store.nextWakeAt(), late);
  await store.putState({ ...runtimeState, status: "cooling_down", resumeAt: early });
  assert.deepEqual(await store.nextWakeAt(), early);
  await store.updateTask(task.id, { resumeAt: NOW });
  assert.deepEqual(await store.nextWakeAt(), NOW);
  await store.updateTask(task.id, { status: "queued" });
  assert.deepEqual(await store.nextWakeAt(), early);
});

test("las suscripciones avisan de inserciones y cambios pertinentes (también enrutar) hasta la baja", async () => {
  const store = createMemoryRtStore();
  const notifications: Parameters<Parameters<typeof store.subscribe>[0]>[0][] = [];
  const unsubscribe = store.subscribe((notice) => notifications.push(notice));
  const path = "/proyecto";
  const task = await insertTask(store, path);
  await store.updateTask(task.id, { attempts: 1 });
  await store.updateTask(task.id, { assignedRuntime: "codex" });
  await store.updateTask(task.id, { assignedRuntime: "codex", attempts: 2 });
  await store.updateTask(task.id, { status: "parked_until_reset" });
  await store.updateTask(task.id, { resumeAt: NOW });
  await store.updateTask(task.id, { resumeAt: new Date(NOW) });
  await store.updateQueueProject(path, { paused: true });
  await store.updateQueueProject(path, { paused: false });
  const state = initialState("codex", "", NOW);
  await store.putState(state);
  await store.putState({ ...state, note: "Sin cambio de cuota" });
  await store.putState({ ...state, status: "cooling_down" });
  await store.putState({ ...state, status: "cooling_down", resumeAt: NOW });
  await store.putState({ ...state, status: "cooling_down", resumeAt: new Date(NOW) });
  unsubscribe();
  await store.updateTask(task.id, { status: "queued" });

  const taskNotice = { table: "factory_rt_tasks", op: "UPDATE", project: path, task: task.id, status: "parked_until_reset" };
  const projectNotice = { table: "factory_rt_projects", op: "INSERT", project: path, task: null, status: null };
  const runtimeNotice = { table: "factory_runtime_state", op: "UPDATE", project: null, task: null, status: "cooling_down" };
  assert.deepEqual(notifications, [
    { ...taskNotice, op: "INSERT", status: "queued" },
    { ...taskNotice, status: "queued" },
    taskNotice, taskNotice,
    projectNotice, { ...projectNotice, op: "UPDATE" },
    { ...runtimeNotice, op: "INSERT", status: "available" },
    runtimeNotice, runtimeNotice,
  ]);
});

test("las aprobaciones graves se crean, filtran, deciden y consumen una sola vez como el trigger", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date"], now: NOW });
  const store = createMemoryRtStore();
  const notifications: Parameters<Parameters<typeof store.subscribe>[0]>[0][] = [];
  store.subscribe((notice) => notifications.push(notice));
  const path = "/proyecto";
  const task = await insertTask(store, path);
  const other = await insertTask(store, "/otro-proyecto");
  const base = {
    projectPath: path,
    runtime: "codex" as const,
    category: "rm_non_temp" as const,
    actionSummary: "Borrar un archivo del repo",
    commandOrPath: "rm src/importante.ts",
    fingerprint: "huella-1",
  };
  await assert.rejects(
    store.createApproval({ ...base, taskId: "00000000-0000-0000-0000-000000000000" }),
    /Tarea no encontrada/,
  );
  const approval = await store.createApproval({ ...base, taskId: task.id });
  const otherApproval = await store.createApproval({
    ...base,
    taskId: other.id,
    projectPath: "/otro-proyecto",
    category: "git_destructive_or_remote",
    actionSummary: "Empujar a remoto",
    commandOrPath: "git push origin main",
    fingerprint: "huella-2",
  });
  assert.deepEqual(
    [approval.status, approval.decidedBy, approval.decidedAt, approval.decisionNote],
    ["pending", null, null, null],
  );
  assert.deepEqual(approval.createdAt, NOW);

  assert.deepEqual((await store.listApprovals()).map((item) => item.id).sort(), [approval.id, otherApproval.id].sort());
  assert.deepEqual(await store.listApprovals({ projectPath: path }), [approval]);
  assert.deepEqual(await store.listApprovals({ taskId: other.id }), [otherApproval]);
  assert.deepEqual(
    (await store.listApprovals({ statuses: ["pending"] })).map((item) => item.id).sort(),
    [approval.id, otherApproval.id].sort(),
  );
  assert.deepEqual(await store.listApprovals({ statuses: ["approved"] }), []);
  assert.deepEqual(await store.getApproval(otherApproval.id), otherApproval);

  mock.timers.tick(1000);
  const decided = await store.decideApproval(approval.id, {
    status: "approved",
    decidedBy: "owner",
    decisionNote: "Solo esta vez",
  });
  assert.deepEqual(
    [decided.status, decided.decidedBy, decided.decidedAt, decided.decisionNote],
    ["approved", "owner", new Date(NOW.getTime() + 1000), "Solo esta vez"],
  );
  assert.deepEqual(await store.getApproval(approval.id), decided);
  await assert.rejects(store.decideApproval("desconocida", { status: "rejected" }), /Aprobación no encontrada/);

  mock.timers.tick(1000);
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

  assert.deepEqual(
    notifications.filter((notice) => notice.table === "factory_rt_approvals"),
    [
      { table: "factory_rt_approvals", op: "INSERT", project: path, task: task.id, status: "pending" },
      { table: "factory_rt_approvals", op: "INSERT", project: "/otro-proyecto", task: other.id, status: "pending" },
      { table: "factory_rt_approvals", op: "UPDATE", project: path, task: task.id, status: "approved" },
      { table: "factory_rt_approvals", op: "UPDATE", project: path, task: task.id, status: "consumed" },
    ],
  );

  // Tampoco se puede reabrir una aprobación rechazada.
  const rejected = await store.decideApproval(otherApproval.id, { status: "rejected", decidedBy: "owner" });
  assert.equal(rejected.status, "rejected");
  await assert.rejects(store.decideApproval(otherApproval.id, { status: "approved" }), /ya decidida/);
});

test("las aprobaciones se listan y consumen en el mismo orden por fecha y UUID", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date"], now: NOW });
  const store = createMemoryRtStore();
  const task = await insertTask(store, "/proyecto");
  const input = {
    taskId: task.id,
    projectPath: task.projectPath,
    runtime: "codex" as const,
    category: "rm_non_temp" as const,
    actionSummary: "Acción de prueba",
    commandOrPath: "src/prueba.ts",
    fingerprint: "huella-orden",
  };
  const sameTime = [];
  for (let i = 0; i < 3; i++) sameTime.push(await store.createApproval(input));
  mock.timers.tick(1);
  const later = await store.createApproval(input);
  for (const approval of [...sameTime, later]) {
    await store.decideApproval(approval.id, { status: "approved" });
  }
  const ids = [...sameTime.map((approval) => approval.id).sort(), later.id];
  const listed = await store.listApprovals({ taskId: task.id, statuses: ["approved"] });
  assert.deepEqual(listed.map((approval) => approval.id), ids);
  assert.deepEqual(await store.consumeApprovals([...ids].reverse().concat(ids[0]!)),
    listed.map((approval) => ({ ...approval, status: "consumed" })));
  assert.deepEqual(await store.consumeApprovals(ids), []);
});

test("dos decisiones simultáneas de la misma aprobación: solo una gana", async () => {
  const store = createMemoryRtStore();
  const task = await insertTask(store, "/proyecto");
  const approval = await store.createApproval({
    taskId: task.id,
    projectPath: task.projectPath,
    runtime: "codex",
    category: "rm_non_temp",
    actionSummary: "Acción de prueba",
    commandOrPath: "src/prueba.ts",
    fingerprint: "huella-carrera",
  });
  const results = await Promise.allSettled([
    store.decideApproval(approval.id, { status: "approved", decidedBy: "cli" }),
    store.decideApproval(approval.id, { status: "rejected", decidedBy: "ui" }),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
  const final = await store.getApproval(approval.id);
  assert.ok(final);
  assert.deepEqual(
    [final.status, final.decidedBy],
    final.status === "approved" ? ["approved", "cli"] : ["rejected", "ui"],
  );
  assert.deepEqual(
    (await store.listApprovals({ statuses: ["approved", "rejected"] })).map((item) => item.id),
    [approval.id],
  );
});
