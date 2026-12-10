import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FakeAdapter } from "./adapters.js";
import { handoffPath } from "./handoff.js";
import { Orchestrator } from "./orchestrator.js";
import { orderProjects, ownerId, parseOwner, permitValid, QueueService, UNROUTABLE_PREFIX, type QueueServiceDeps } from "./service.js";
import { formatServiceReport, parseNotice, runtimeEnv, runtimeGuards, serviceReport, systemdQuote, systemdUnit } from "./service-cli.js";
import { createMemoryRtStore } from "./store.js";
import type { IntegrationPermit, ProjectQueueState, RuntimeId } from "./types.js";

// La integración exige gitleaks: sustituto mínimo si no está instalado (como en orchestrator.test).
(() => {
  const enPath = (process.env.PATH ?? "").split(":").some((dir) => dir && existsSync(join(dir, "gitleaks")));
  if (enPath) return;
  const bin = mkdtempSync(join(tmpdir(), "fake-gitleaks-"));
  writeFileSync(join(bin, "gitleaks"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
})();

const DEAD = "servicio:otra-maquina:4242:2026-12-01T00:00:00.000Z";

function gitRepo(root: string, name: string): string {
  const repo = join(root, name);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.invalid"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Factory Test"]);
  execFileSync("git", ["-C", repo, "config", "commit.gpgsign", "false"]);
  writeFileSync(join(repo, "README.md"), "# demo\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);
  return repo;
}

const writes = (file: string, content = "hola\n") => ({
  exitCode: 0,
  output: "hecho",
  effect: async (worktree: string) => {
    await mkdir(join(worktree, "src"), { recursive: true });
    await writeFile(join(worktree, file), content);
  },
});

/** Dos proyectos sobre la misma cola, con claude-code (autor) y codex (revisor) falsos. */
function world(options: { claude?: FakeAdapter; codex?: FakeAdapter; gates?: Array<{ name: string; command: string }> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "factory-servicio-"));
  const store = createMemoryRtStore();
  const claude = options.claude ?? new FakeAdapter([], { id: "claude-code", family: "claude" });
  const codex = options.codex ?? new FakeAdapter([], { id: "codex", family: "gpt" });
  const adapters = { "claude-code": claude, codex };
  const repos = { a: gitRepo(root, "a"), b: gitRepo(root, "b") };
  const orchestrators = new Map<string, Map<string, Orchestrator>>();
  const orchestrator = (path: string, owner: string | null = null) => {
    const key = owner ?? "";
    let byOwner = orchestrators.get(key);
    if (!byOwner) {
      byOwner = new Map();
      orchestrators.set(key, byOwner);
    }
    let found = byOwner.get(path);
    if (!found) {
      found = new Orchestrator({
        store,
        projectPath: path,
        config: { integrationBranch: "main", gates: options.gates ?? [], worktreeRoot: join(root, "wt") },
        freeModels: async () => [],
        adapters,
        env: {},
        detectedRuntimes: ["claude-code", "codex"],
        claimOwner: owner,
      });
      byOwner.set(path, found);
    }
    return found;
  };
  const logs: Array<Record<string, unknown>> = [];
  const notices: Array<{ title: string; body: string }> = [];
  const locks = new Set<RuntimeId>();
  const service = (owner = ownerId(), deps: Partial<QueueServiceDeps> = {}) =>
    new QueueService({
      store,
      runtimes: ["claude-code", "codex"],
      owner,
      orchestratorFor: async (path) => orchestrator(path, owner),
      guardsFor: () => ({ reserveRatio: 0, maxAttempts: 3, taskTimeoutMs: 60_000 }),
      subscribe: async (listener) => {
        const off = store.subscribe(listener);
        return async () => off();
      },
      lockRuntime: async (runtime) => {
        if (locks.has(runtime)) return null;
        locks.add(runtime);
        return async () => {
          locks.delete(runtime);
        };
      },
      ownerAlive: (o) => (o === DEAD ? false : null),
      notify: async (title, body) => {
        notices.push({ title, body });
      },
      log: (entry) => logs.push(entry),
      timing: { fallbackMs: 5_000, heartbeatMs: 1_000, leaseMs: 60_000, minIdleMs: 5 },
      ...deps,
    });
  return {
    root,
    store,
    claude,
    codex,
    repos,
    orchestrator,
    service,
    logs,
    notices,
    locks,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const task = (title: string) => ({
  title,
  role: "impl_hard" as const,
  difficulty: "medium" as const,
  acceptance: "src/a.txt existe",
  filesAllowed: ["src/a.txt"],
});

async function fillHandoff(worktree: string, taskId: string) {
  const file = join(worktree, handoffPath({ id: taskId }));
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(
    file,
    "# HANDOFF\n## Objetivo\nA.\n## Estado\nHecho\n## Decisiones\nNinguna.\n## Archivos tocados\n- src/a.txt\n## Qué falta\nNada.\n## Cómo probar\ncat src/a.txt\n## Bloqueos\nNinguno.\n",
  );
}

/** Entrega con revisión aprobada, lista para integrar. */
async function approved(w: ReturnType<typeof world>, path: string, title: string, file = "src/a.txt") {
  const o = w.orchestrator(path);
  const { task: t } = await o.enqueue({ ...task(title), filesAllowed: [file] });
  const { claimed } = await o.next("claude-code");
  await mkdir(join(claimed!.worktree, "src"), { recursive: true });
  writeFileSync(join(claimed!.worktree, file), `${title}\n`);
  await fillHandoff(claimed!.worktree, t.id);
  await o.done(t.id);
  const review = await o.next("codex");
  await o.review(review.claimed!.task.id, "approved", "ok");
  return t;
}

const project = (path: string, priority: number, extra: Partial<ProjectQueueState> = {}): ProjectQueueState => ({
  projectPath: path,
  paused: false,
  pausedReason: null,
  priority,
  integrate: { enabled: false, until: null, max: null, count: 0, scope: null, grantedBy: null, grantedAt: null },
  updatedAt: new Date(),
  ...extra,
});

test("orden de proyectos: prioridad, antigüedad (aging) y turnos", () => {
  const now = new Date("2026-12-08T12:00:00Z");
  const a = project("/a", 100);
  const b = project("/b", 101);
  const hour = 3_600_000;
  // Sin esperas: manda la prioridad.
  assert.deepEqual(orderProjects([b, a], new Map(), new Map(), now, hour).map((p) => p.projectPath), ["/a", "/b"]);
  // /b lleva 2 h esperando: gana dos puntos y adelanta a /a.
  const oldest = new Map([["/b", new Date(now.getTime() - 2 * hour)]]);
  assert.deepEqual(orderProjects([a, b], oldest, new Map(), now, hour).map((p) => p.projectPath), ["/b", "/a"]);
  // Empate: primero el que hace más que no se atiende.
  const c = project("/c", 100);
  assert.deepEqual(orderProjects([a, c], new Map(), new Map([["/a", 10], ["/c", 5]]), now, hour).map((p) => p.projectPath), ["/c", "/a"]);
});

test("permiso de integración: activado, sin caducar y bajo el tope", () => {
  const now = new Date("2026-12-08T12:00:00Z");
  const base: IntegrationPermit = { enabled: true, until: null, max: null, count: 0, scope: null, grantedBy: "Ana", grantedAt: now };
  assert.equal(permitValid(base, now), true);
  assert.equal(permitValid({ ...base, enabled: false }, now), false);
  assert.equal(permitValid({ ...base, until: new Date(now.getTime() - 1) }, now), false);
  assert.equal(permitValid({ ...base, until: new Date(now.getTime() + 1) }, now), true);
  assert.equal(permitValid({ ...base, max: 2, count: 2 }, now), false);
  assert.equal(permitValid({ ...base, max: 2, count: 1 }, now), true);
});

test("entorno por runtime: perfil del piloto, el entorno manda y __RUNTIME afina uno", () => {
  const codex = runtimeEnv("codex", { HOME: "/h" });
  assert.equal(codex.FACTORY_HEADLESS_CODEX, "1");
  assert.equal(codex.FACTORY_CODEX_EFFORT, "xhigh");
  assert.equal(runtimeEnv("codex", { HOME: "/h", FACTORY_CODEX_EFFORT: "high" }).FACTORY_CODEX_EFFORT, "high");
  const tuned = runtimeEnv("claude-code", { HOME: "/h", FACTORY_TASK_TIMEOUT_MINUTES__CLAUDE_CODE: "12" });
  assert.equal(tuned.FACTORY_TASK_TIMEOUT_MINUTES, "12");
  assert.equal(runtimeGuards("claude-code", { HOME: "/h", FACTORY_TASK_TIMEOUT_MINUTES__CLAUDE_CODE: "12" }).taskTimeoutMs, 12 * 60_000);
  assert.equal(runtimeEnv("opencode", { HOME: "/h" }).FACTORY_OPENCODE_WORKER_HOME, "/h/.local/share/factory/opencode-worker");
  assert.equal(runtimeEnv("antigravity", { HOME: "/h" }).FACTORY_HEADLESS_ANTIGRAVITY, undefined, "Antigravity sigue siendo opt-in");
});

test("avisos y dueños: payload tolerante e identidad del proceso", () => {
  assert.deepEqual(parseNotice('{"table":"factory_rt_tasks","op":"UPDATE","project":"/p","task":"t","status":"queued"}'), {
    table: "factory_rt_tasks",
    op: "UPDATE",
    project: "/p",
    task: "t",
    status: "queued",
  });
  assert.deepEqual(parseNotice("no es json"), { table: "", op: "", project: null, task: null, status: null });
  assert.deepEqual(parseOwner(ownerId(77, "equipo", new Date("2026-12-08T00:00:00Z"))), { host: "equipo", pid: 77 });
  assert.equal(parseOwner("otra cosa"), null);
  const unit = systemdUnit({ launcher: "/mis cosas/f/scripts/factory", path: "/usr/bin:/a b", envFile: "/e" });
  assert.match(unit, /ExecStart="\/mis cosas\/f\/scripts\/factory" servicio run[\s\S]*KillMode=mixed/);
  assert.match(unit, /Environment="PATH=\/usr\/bin:\/a b"/);
  assert.equal(systemdQuote('a"b\\c%d$e', { exec: true }), '"a\\"b\\\\c%%d$$e"');
  assert.equal(systemdQuote("x$y"), '"x$y"', "fuera de ExecStart no se dobla $");
});

test("dos proyectos: el de mayor prioridad se atiende primero; pausa global y por proyecto", async () => {
  const w = world({ claude: new FakeAdapter([writes("src/a.txt"), writes("src/a.txt")], { id: "claude-code", family: "claude" }) });
  try {
    const low = await w.orchestrator(w.repos.a).enqueue(task("baja"));
    const high = await w.orchestrator(w.repos.b).enqueue(task("alta"));
    await w.store.updateQueueProject(w.repos.a, { priority: 200 });
    await w.store.updateQueueProject(w.repos.b, { priority: 10 });
    const service = w.service();

    await w.store.setQueuePaused(true, "mantenimiento");
    assert.deepEqual(await service.workOnce("claude-code"), { status: "paused", reason: "mantenimiento" });
    await w.store.setQueuePaused(false, null);

    await w.store.updateQueueProject(w.repos.b, { paused: true, pausedReason: "lo reviso yo" });
    const first = await service.workOnce("claude-code");
    assert.equal(first.status === "ran" && first.project, w.repos.a, "el pausado no se atiende aunque tenga más prioridad");
    await w.store.updateQueueProject(w.repos.b, { paused: false });

    const second = await service.workOnce("claude-code");
    assert.equal(second.status === "ran" && second.project, w.repos.b);
    assert.equal((await w.store.getTask(low.task.id))?.status, "ready_for_review");
    assert.equal((await w.store.getTask(high.task.id))?.status, "ready_for_review");
    assert.equal(w.locks.size, 0, "el lock del runtime se suelta tras cada ronda");
  } finally {
    w.cleanup();
  }
});

test("lock ocupado: si otro proceso tiene el runtime, el trabajador no lanza nada", async () => {
  const w = world();
  try {
    await w.orchestrator(w.repos.a).enqueue(task("a"));
    w.locks.add("claude-code");
    assert.deepEqual(await w.service().workOnce("claude-code"), { status: "locked" });
    assert.equal(w.claude.calls.length, 0);
  } finally {
    w.cleanup();
  }
});

test("reinicio a mitad de implementación: lo hecho queda en la rama y vuelve a la cola sin gastar intento", async () => {
  const w = world();
  try {
    const crashed = w.orchestrator(w.repos.a, DEAD);
    const { task: t } = await crashed.enqueue(task("a medias"));
    const { claimed } = await crashed.next("claude-code");
    const claim = await w.store.activeClaim(t.id);
    assert.equal(claim?.owner, DEAD);
    assert.ok(claim?.attemptId && claim.heartbeatAt, "un claim del servicio lleva intento y latido");
    await mkdir(join(claimed!.worktree, "src"), { recursive: true });
    writeFileSync(join(claimed!.worktree, "src/a.txt"), "a medias\n");
    await mkdir(join(claimed!.worktree, "notas"), { recursive: true });
    writeFileSync(join(claimed!.worktree, "notas/fuera.txt"), "fuera del alcance\n");

    const recovered = await w.service().recoverStale();
    assert.deepEqual(recovered.map((r) => [r.taskId, r.recovered]), [[t.id, true]]);
    const after = await w.store.getTask(t.id);
    assert.equal(after?.status, "queued");
    assert.equal(after?.attempts, 0);
    assert.equal(await w.store.activeClaim(t.id), null);
    assert.equal(existsSync(claimed!.worktree), false);
    const onBranch = execFileSync("git", ["-C", w.repos.a, "show", `${t.branch}:src/a.txt`], { encoding: "utf8" });
    assert.equal(onBranch, "a medias\n");
    const events = (await w.store.listEvents(t.id)).map((e) => e.kind);
    assert.ok(events.includes("stale_claim_recovered"));
    // Lo de fuera del alcance (archivo nuevo, que el parche no recoge) queda copiado.
    const rescue = join(w.root, "wt", "_rescate");
    const copies = readdirSync(rescue).filter((name) => existsSync(join(rescue, name, "notas/fuera.txt")));
    assert.equal(copies.length, 1);
  } finally {
    w.cleanup();
  }
});

test("reinicio a mitad de revisión: la revisión vuelve a la cola y la entrega sigue esperándola", async () => {
  const w = world();
  try {
    const o = w.orchestrator(w.repos.a);
    const { task: t } = await o.enqueue(task("revisar"));
    const { claimed } = await o.next("claude-code");
    await mkdir(join(claimed!.worktree, "src"), { recursive: true });
    writeFileSync(join(claimed!.worktree, "src/a.txt"), "x\n");
    await fillHandoff(claimed!.worktree, t.id);
    const { review } = await o.done(t.id);
    const reviewing = await w.orchestrator(w.repos.a, DEAD).next("codex");
    assert.equal(reviewing.claimed?.task.id, review.id);

    await w.service().recoverStale();
    assert.equal((await w.store.getTask(review.id))?.status, "queued");
    assert.equal((await w.store.getTask(t.id))?.status, "ready_for_review");
    assert.equal(existsSync(reviewing.claimed!.worktree), false);
  } finally {
    w.cleanup();
  }
});

test("latido: un claim vivo no se toca; sin latido más allá del plazo se recupera; el modo pull nunca caduca", async () => {
  const w = world();
  try {
    const remote = "servicio:otra:1:2026-12-01T00:00:00.000Z";
    const viaService = w.orchestrator(w.repos.a, remote);
    const { task: t } = await viaService.enqueue(task("remota"));
    await viaService.next("claude-code");
    const pull = w.orchestrator(w.repos.b);
    const { task: manual } = await pull.enqueue(task("a mano"));
    await pull.next("claude-code");

    const now = Date.now();
    assert.deepEqual(await w.service(ownerId(), { now: () => new Date(now + 30_000) }).recoverStale(), [], "dentro del plazo");
    const late = await w.service(ownerId(), { now: () => new Date(now + 120_000) }).recoverStale();
    assert.deepEqual(late.map((r) => r.taskId), [t.id], "solo el del servicio remoto; el claim pull es de una persona");
    assert.equal((await w.store.getTask(manual.id))?.status, "claimed");
  } finally {
    w.cleanup();
  }
});

test("el servicio no retoma claims del modo pull aunque coincida el runtime", async () => {
  const w = world({ claude: new FakeAdapter([writes("src/a.txt")], { id: "claude-code", family: "claude" }) });
  try {
    const pull = w.orchestrator(w.repos.a);
    const { task: t } = await pull.enqueue(task("abierta en una terminal"));
    await pull.next("claude-code");
    const out = await w.service().workOnce("claude-code");
    assert.equal(out.status, "idle");
    assert.equal(w.claude.calls.length, 0);
    assert.equal((await w.store.getTask(t.id))?.status, "claimed");
  } finally {
    w.cleanup();
  }
});

test("integración con permiso: sin permiso no integra; con tope 1 integra una y la base en rojo no gasta permiso", async () => {
  const w = world();
  try {
    const first = await approved(w, w.repos.a, "primera", "src/a.txt");
    const second = await approved(w, w.repos.a, "segunda", "src/b.txt");
    const service = w.service();
    assert.deepEqual(await service.integrateOnce(), [], "sin permiso no se integra nada");

    await w.store.updateQueueProject(w.repos.a, { integrate: { enabled: true, max: 1, grantedBy: "Ana" } });
    const out = await service.integrateOnce();
    assert.deepEqual(out.map((r) => r.status), ["integrated", "sin_permiso"]);
    assert.equal((await w.store.getTask(first.id))?.status, "integrated");
    assert.equal((await w.store.getTask(second.id))?.status, "ready_for_review");
    assert.equal((await w.store.getQueueProject(w.repos.a)).integrate.count, 1);
    assert.equal(readFileSync(join(w.repos.a, "src/a.txt"), "utf8"), "primera\n");
    const events = (await w.store.listEvents(first.id)).map((e) => e.kind);
    assert.ok(events.includes("integration_started"), "mide aprobación → inicio");
    assert.deepEqual(await service.integrateOnce(), [], "permiso agotado: ni lo intenta");

    await w.store.updateQueueProject(w.repos.a, { integrate: { enabled: true, max: 5, resetCount: true } });
    await w.store.updateQueueProject(w.repos.a, { paused: true });
    assert.deepEqual(await service.integrateOnce(), [], "un proyecto en pausa tampoco integra");
  } finally {
    w.cleanup();
  }
});

test("bloqueadas por falta de runtime: se reintentan sin gastar intento y como mucho cada plazo", async () => {
  const w = world();
  try {
    const o = w.orchestrator(w.repos.a);
    const { task: t } = await o.enqueue(task("sin runtime"));
    await w.store.updateTask(t.id, { status: "blocked", parkedReason: `${UNROUTABLE_PREFIX}; requiere intervención` });
    const { task: other } = await o.enqueue(task("fallos"));
    await w.store.updateTask(other.id, { status: "blocked", parkedReason: "2 fallos headless" });
    const service = w.service();
    const projects = await w.store.listQueueProjects();
    assert.deepEqual(await service.retryUnroutable(projects), [t.id]);
    assert.notEqual((await w.store.getTask(t.id))?.status, "blocked");
    assert.equal((await w.store.getTask(t.id))?.attempts, 0);
    assert.equal((await w.store.getTask(other.id))?.status, "blocked", "los fallos headless necesitan al dueño");
    await w.store.updateTask(t.id, { status: "blocked", parkedReason: `${UNROUTABLE_PREFIX}; otra vez` });
    assert.deepEqual(await service.retryUnroutable(projects), [], "dentro del plazo no se repite");
  } finally {
    w.cleanup();
  }
});

test("avisos: bloqueada que necesita al dueño y cola terminada, una sola vez cada uno", async () => {
  const w = world();
  try {
    const o = w.orchestrator(w.repos.a);
    const { task: t } = await o.enqueue(task("rota"));
    await w.store.updateTask(t.id, { status: "blocked", parkedReason: "2 fallos headless" });
    const service = w.service();
    assert.equal((await service.watch()).length, 1);
    assert.equal((await service.watch()).length, 0, "no repite el mismo aviso");
    assert.match(w.notices[0]!.title, /bloqueada/);
    await w.store.updateTask(t.id, { status: "integrated" });
    const done = await service.watch();
    assert.match(done[0]?.body ?? "", /Cola terminada: 1 tareas integradas/);
  } finally {
    w.cleanup();
  }
});

test("avisos: la misma tarea que vuelve a bloquearse se avisa otra vez, aunque sea entre dos sondeos", async () => {
  const w = world();
  try {
    const o = w.orchestrator(w.repos.a);
    const { task: t } = await o.enqueue(task("tope"));
    const { task: other } = await o.enqueue(task("sigue abierta"));
    assert.ok(other);
    const service = w.service();
    await w.store.updateTask(t.id, { status: "blocked", parkedReason: "3 rondas seguidas de revisión con cambios solicitados (tope 3)" });
    assert.equal((await service.watch()).length, 1);
    // Sale y vuelve a bloquearse entre dos sondeos: el servicio nunca la ve fuera de blocked.
    await w.store.updateTask(t.id, { status: "queued", parkedReason: null });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await w.store.updateTask(t.id, { status: "blocked", parkedReason: "3 rondas seguidas de revisión con cambios solicitados (tope 3)" });
    const again = await service.watch();
    assert.equal(again.length, 1, "segundo bloqueo, segundo aviso");
    assert.match(again[0]!.title, /bloqueada/);
    assert.equal((await service.watch()).length, 0, "sin cambios no se repite");
  } finally {
    w.cleanup();
  }
});

test("de punta a punta: el aviso de la cola despierta al trabajador sin esperar al sondeo", async () => {
  const w = world({ claude: new FakeAdapter([writes("src/a.txt")], { id: "claude-code", family: "claude" }) });
  const service = w.service(ownerId(), { runtimes: ["claude-code"] });
  try {
    await service.start();
    const { task: t } = await w.orchestrator(w.repos.a).enqueue(task("en vivo"));
    const deadline = Date.now() + 3_000;
    while ((await w.store.getTask(t.id))?.status !== "ready_for_review" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal((await w.store.getTask(t.id))?.status, "ready_for_review", "el sondeo de respaldo es de 5 s: lo despertó el aviso");
    const report = await serviceReport(w.store);
    assert.equal(report.service.alive, true);
    assert.match(formatServiceReport(report, null), /Servicio: activo/);
  } finally {
    await service.stop();
    w.cleanup();
  }
  const report = await serviceReport(w.store);
  assert.equal(report.service.alive, false, "al parar publica el cierre");
});

test("recuperación ligada al intento: si otro intento tomó la tarea, no se toca", async () => {
  const w = world();
  try {
    const crashed = w.orchestrator(w.repos.a, DEAD);
    const { task: t } = await crashed.enqueue(task("otro intento"));
    const { claimed } = await crashed.next("claude-code");
    const out = await crashed.recoverStaleClaim(t.id, "prueba", { attemptId: "otro-intento" });
    assert.equal(out.recovered, false);
    assert.equal((await w.store.getTask(t.id))?.status, "claimed");
    assert.ok(existsSync(claimed!.worktree));
  } finally {
    w.cleanup();
  }
});

test("un límite en el servicio no desmonta la sesión pull de una persona con el mismo runtime", async () => {
  const claude = new FakeAdapter([{ exitCode: 1, output: "Claude AI usage limit reached|1893456000" }], { id: "claude-code", family: "claude" });
  const w = world({ claude });
  try {
    const pull = w.orchestrator(w.repos.a);
    const { task: manual } = await pull.enqueue({ ...task("a mano"), filesAllowed: ["src/a.txt"] });
    const { claimed } = await pull.next("claude-code");
    await w.orchestrator(w.repos.a).enqueue({ ...task("del servicio"), filesAllowed: ["src/b.txt"] });
    const out = await w.service().workOnce("claude-code");
    assert.equal(out.status === "ran" && out.result.status, "limit");
    assert.equal((await w.store.getTask(manual.id))?.status, "claimed");
    assert.ok(existsSync(claimed!.worktree), "el worktree de la persona sigue ahí");
  } finally {
    w.cleanup();
  }
});

test("revisión sin veredicto: cuenta como intento fallido y se bloquea al tope (sin bucle)", async () => {
  const codex = new FakeAdapter(
    [1, 2, 3].map(() => ({ exitCode: 0, output: "revisé, todo bien" })),
    { id: "codex", family: "gpt" },
  );
  const w = world({ claude: new FakeAdapter([writes("src/a.txt")], { id: "claude-code", family: "claude" }), codex });
  try {
    await w.orchestrator(w.repos.a).enqueue(task("revisar"));
    const service = w.service();
    await service.workOnce("claude-code");
    const statuses: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      const out = await service.workOnce("codex");
      statuses.push(out.status === "ran" ? out.result.status : out.status);
    }
    assert.deepEqual(statuses, ["review_without_verdict", "review_without_verdict", "blocked"]);
    assert.notEqual((await service.workOnce("codex")).status, "ran", "bloqueada: no se relanza");
    assert.equal(codex.calls.length, 3);
  } finally {
    w.cleanup();
  }
});

test("un proyecto con solo tareas aparcadas se atiende al vencer resume_at", async () => {
  const w = world({ claude: new FakeAdapter([writes("src/a.txt")], { id: "claude-code", family: "claude" }) });
  try {
    const { task: t } = await w.orchestrator(w.repos.a).enqueue(task("aparcada"));
    await w.store.updateTask(t.id, { status: "parked_until_reset", resumeAt: new Date(Date.now() - 1_000), assignedRuntime: null, parkedReason: "cupo" });
    const out = await w.service().workOnce("claude-code");
    assert.equal(out.status === "ran" && out.result.status, "ready_for_review");
  } finally {
    w.cleanup();
  }
});

test("integración: si la tarea cambia durante las compuertas o se revoca el permiso, no se publica", async () => {
  const w = world({ gates: [{ name: "lenta", command: "sleep 1" }] });
  try {
    const t = await approved(w, w.repos.a, "cambia");
    const o = w.orchestrator(w.repos.a);
    const head = () => execFileSync("git", ["-C", w.repos.a, "rev-parse", "main"], { encoding: "utf8" }).trim();
    const before = head();
    const running = o.integrate(t.id, { approve: true });
    await new Promise((r) => setTimeout(r, 300));
    await w.store.updateTask(t.id, { status: "cancelled" });
    assert.equal((await running).status, "changed_during_gates");
    assert.equal(head(), before);

    const u = await approved(w, w.repos.a, "sin permiso", "src/b.txt");
    const denied = await o.integrate(u.id, { approve: true, beforePublish: async () => false });
    assert.equal(denied.status, "sin_permiso");
    assert.equal(head(), before);
    assert.equal((await w.store.getTask(u.id))?.status, "ready_for_review");
  } finally {
    w.cleanup();
  }
});

test("avisos: con toda la cola en pausa no se avisa de proyectos sin avanzar", async () => {
  const w = world();
  try {
    await w.orchestrator(w.repos.a).enqueue(task("quieta"));
    await w.store.setQueuePaused(true, "pausa inicial");
    const later = new Date(Date.now() + 13 * 3_600_000);
    assert.deepEqual(await w.service(ownerId(), { now: () => later }).watch(), []);
    await w.store.setQueuePaused(false, null);
    const sent = await w.service(ownerId(), { now: () => later }).watch();
    assert.match(sent[0]?.title ?? "", /sin avanzar/);
  } finally {
    w.cleanup();
  }
});
