import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FakeAdapter } from "./adapters.js";
import { handoffPath } from "./handoff.js";
import { copyProjectSkills, maxReviewRounds, Orchestrator, statusSnapshot, type ProjectConfig } from "./orchestrator.js";
import { readDeepseekBudget } from "./quota.js";
import { createMemoryRtStore } from "./store.js";

// La integración exige gitleaks. Si no está instalado (p. ej., en CI), un
// sustituto mínimo que detecta tokens `ghp_` en el rango mantiene las pruebas
// deterministas; con el gitleaks real instalado se usa el real.
function asegurarGitleaks(): void {
  const enPath = (process.env.PATH ?? "").split(":").some((dir) => dir && existsSync(join(dir, "gitleaks")));
  if (enPath) return;
  const bin = mkdtempSync(join(tmpdir(), "fake-gitleaks-"));
  writeFileSync(
    join(bin, "gitleaks"),
    [
      "#!/bin/sh",
      'range=""; repo="."',
      'while [ $# -gt 0 ]; do case "$1" in --log-opts) range="$2"; shift 2;; --exit-code|--config|--report-path) shift 2;; -*|git|dir) shift;; *) repo="$1"; shift;; esac; done',
      'if git -C "$repo" log -p $range 2>/dev/null | grep -q "ghp_"; then echo "Finding: REDACTED"; exit 1; fi',
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
}
asegurarGitleaks();

const START = new Date("2026-11-17T14:00:00.000Z");

function gitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "factory-rt-"));
  const repo = join(dir, "proyecto");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.invalid"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Factory Test"]);
  execFileSync("git", ["-C", repo, "config", "commit.gpgsign", "false"]);
  writeFileSync(join(repo, "README.md"), "# demo\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);
  return repo;
}

function setup(config: Partial<ProjectConfig> = {}, adapters = {}, env: NodeJS.ProcessEnv = {}) {
  const repo = gitRepo();
  let now = START;
  const store = createMemoryRtStore();
  const orchestrator = new Orchestrator({
    store,
    projectPath: repo,
    config: { integrationBranch: "main", gates: [], worktreeRoot: join(repo, "..", "wt"), ...config },
    now: () => now,
    freeModels: async () => ["opencode/free-a"],
    adapters,
    env,
  });
  return {
    repo,
    store,
    orchestrator,
    advance(ms: number) {
      now = new Date(now.getTime() + ms);
    },
    cleanup() {
      rmSync(join(repo, ".."), { recursive: true, force: true });
    },
  };
}

async function fillHandoff(worktree: string, taskId: string, state = "Hecho") {
  const file = join(worktree, handoffPath({ id: taskId }));
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(
    file,
    [
      "# HANDOFF",
      "## Objetivo",
      "Crear el archivo.",
      "## Estado",
      state,
      "## Decisiones",
      "Ninguna relevante.",
      "## Archivos tocados",
      "- src/a.txt",
      "## Qué falta",
      "Nada.",
      "## Cómo probar",
      "cat src/a.txt",
      "## Bloqueos",
      "Ninguno.",
      "",
    ].join("\n"),
  );
}

const hard = {
  title: "Implementar A",
  role: "impl_hard" as const,
  difficulty: "medium" as const,
  acceptance: "src/a.txt existe con 'hola'",
  filesAllowed: ["src/a.txt"],
};

test("enqueue asigna por matriz y escribe la bandeja", async () => {
  const ctx = setup();
  try {
    const { task, decision } = await ctx.orchestrator.enqueue(hard);
    assert.equal(decision.action, "assign");
    assert.equal(task.assignedRuntime, "claude-code");
    assert.equal(task.status, "queued");
    assert.ok(existsSync(ctx.orchestrator.inboxFile("claude-code", task)));
  } finally {
    ctx.cleanup();
  }
});

test("claim crea worktree en la rama de la tarea con HANDOFF; checkpoint rechaza archivos fuera de alcance", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const { claimed } = await ctx.orchestrator.next("claude-code");
    assert.ok(claimed);
    assert.equal(claimed.task.status, "claimed");
    assert.ok(existsSync(join(claimed.worktree, handoffPath(task))));
    assert.ok(!existsSync(ctx.orchestrator.inboxFile("claude-code", task)), "la bandeja se limpia al reclamar");
    writeFileSync(join(claimed.worktree, "README.md"), "pisado\n");
    await assert.rejects(() => ctx.orchestrator.checkpoint(task.id, "x"), /fuera de alcance/);
    execFileSync("git", ["-C", claimed.worktree, "checkout", "README.md"]);
    await mkdir(join(claimed.worktree, "src"), { recursive: true });
    writeFileSync(join(claimed.worktree, "src/a.txt"), "hola\n");
    const cp = await ctx.orchestrator.checkpoint(task.id, "primer paso");
    assert.equal(cp.committed, true);
    const branch = execFileSync("git", ["-C", claimed.worktree, "rev-parse", "--abbrev-ref", "HEAD"]).toString().trim();
    assert.equal(branch, task.branch);
  } finally {
    ctx.cleanup();
  }
});

test("claim copia al worktree las skills del proyecto de agent-skills (ignoradas por git), nunca las ajenas", async () => {
  const ctx = setup();
  try {
    const repo = ctx.repo;
    // Como agent-skills: carpeta real con su marca y su línea en info/exclude, y enlaces a un repo de skills.
    const fuente = join(repo, "..", "repo-skills");
    mkdirSync(fuente, { recursive: true });
    writeFileSync(join(fuente, "guia.md"), "referencia\n");
    for (const base of [".claude/skills", ".agents/skills"]) {
      const dir = join(repo, base, "deslop");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), "---\nname: deslop\n---\n");
      writeFileSync(join(dir, ".agent-skills"), "pack=calidad\n");
      symlinkSync(join(fuente, "guia.md"), join(dir, "guia.md"));
      symlinkSync(join(fuente, "no-existe.md"), join(dir, "roto.md"));
    }
    appendFileSync(join(repo, ".git/info/exclude"), "/.claude/skills/deslop/\n/.agents/skills/deslop/\n/.claude/skills/sin-exclusion/\n");
    // Sin marca de agent-skills (la creó el dueño a mano): no se copia aunque esté ignorada.
    mkdirSync(join(repo, ".claude/skills/sin-exclusion"), { recursive: true });
    writeFileSync(join(repo, ".claude/skills/sin-exclusion/SKILL.md"), "x\n");
    // Con marca pero sin exclusión: copiarla la dejaría «fuera de alcance».
    mkdirSync(join(repo, ".claude/skills/no-ignorada"), { recursive: true });
    writeFileSync(join(repo, ".claude/skills/no-ignorada/.agent-skills"), "pack=x\n");

    const { task } = await ctx.orchestrator.enqueue(hard);
    const { claimed } = await ctx.orchestrator.next("claude-code");
    assert.ok(claimed);
    const wt = claimed.worktree;
    for (const base of [".claude/skills", ".agents/skills"]) {
      assert.equal(readFileSync(join(wt, base, "deslop/SKILL.md"), "utf8"), "---\nname: deslop\n---\n");
      const copia = join(wt, base, "deslop/guia.md");
      assert.ok(!lstatSync(copia).isSymbolicLink(), "copia sin enlaces: el agente no toca el repo de skills");
      assert.equal(readFileSync(copia, "utf8"), "referencia\n");
      assert.ok(!existsSync(join(wt, base, "deslop/roto.md")), "los enlaces rotos no se copian");
    }
    assert.ok(!existsSync(join(wt, ".claude/skills/sin-exclusion")));
    assert.ok(!existsSync(join(wt, ".claude/skills/no-ignorada")));
    // El worktree sigue limpio: las skills copiadas no cuentan como cambios.
    assert.equal(execFileSync("git", ["-C", wt, "status", "--porcelain", "--untracked-files=all", "--", ".claude", ".agents"], { encoding: "utf8" }), "");
    const eventos = await ctx.store.listEvents(task.id);
    assert.ok(eventos.some((e) => e.kind === "project_skills" && (e.detail as { copied: number }).copied === 2));
    // Repetir sobre un worktree que ya las tiene no hace nada.
    assert.deepEqual(await copyProjectSkills(repo, wt), { copied: [], failed: [] });
    // Una skill que no se puede leer entera se retira (sin copia a medias) y las demás siguen.
    const otro = join(repo, "..", "wt-fallo");
    execFileSync("git", ["-C", repo, "worktree", "add", "-q", "--detach", otro]);
    const secreto = join(repo, ".agents/skills/deslop/SKILL.md");
    chmodSync(secreto, 0o000);
    try {
      assert.deepEqual(await copyProjectSkills(repo, otro), { copied: [".claude/skills/deslop"], failed: [".agents/skills/deslop"] });
      assert.ok(!existsSync(join(otro, ".agents/skills/deslop")));
    } finally {
      chmodSync(secreto, 0o644);
    }
  } finally {
    ctx.cleanup();
  }
});

test("concurrencia: dos tareas con archivos solapados → la segunda se rechaza", async () => {
  const ctx = setup();
  try {
    const a = await ctx.orchestrator.enqueue({ ...hard, title: "A", filesAllowed: ["src/**"] });
    const b = await ctx.orchestrator.enqueue({
      ...hard,
      title: "B",
      filesAllowed: ["src/a.txt"],
      runtimePreference: ["codex:gpt-6.1-sol"],
    });
    const results = await Promise.allSettled([
      ctx.orchestrator.claim(a.task.id, "claude-code"),
      ctx.orchestrator.claim(b.task.id, "codex"),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    assert.match(String(rejected.reason), /Archivos en uso/);
    const events = ctx.store.events.filter((e) => e.kind === "claim_rejected");
    assert.equal(events.length, 1);
  } finally {
    ctx.cleanup();
  }
});

test("dos runtimes reclamando la misma tarea a la vez: solo uno gana", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const results = await Promise.allSettled([
      ctx.orchestrator.claim(task.id, "claude-code"),
      ctx.orchestrator.claim(task.id, "codex", { force: true }),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  } finally {
    ctx.cleanup();
  }
});

test("traspaso: límite en Claude → checkpoint automático, reruteo a Codex y Codex retoma desde la rama", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const { claimed } = await ctx.orchestrator.next("claude-code");
    await mkdir(join(claimed!.worktree, "src"), { recursive: true });
    writeFileSync(join(claimed!.worktree, "src/a.txt"), "ho");
    await fillHandoff(claimed!.worktree, task.id, "A medias: falta terminar la palabra.");
    const limit = await ctx.orchestrator.reportLimit({
      runtime: "claude-code",
      message: "5-hour limit reached. Try again in 2 hours.",
    });
    assert.equal(limit.state.status, "cooling_down");
    assert.equal(limit.state.source, "observed");
    assert.equal(limit.rerouted.length, 1);
    const decision = limit.rerouted[0]!.decision;
    assert.equal(decision.action === "assign" && decision.target.runtime, "codex");
    assert.ok(!existsSync(claimed!.worktree), "el worktree viejo se elimina; la rama queda");

    const next = await ctx.orchestrator.next("codex");
    assert.ok(next.claimed);
    const resumed = next.claimed!;
    assert.equal(readFileSync(join(resumed.worktree, "src/a.txt"), "utf8"), "ho");
    assert.match(readFileSync(join(resumed.worktree, handoffPath(task)), "utf8"), /A medias/);
    const log = execFileSync("git", ["-C", resumed.worktree, "log", "--format=%s"]).toString();
    assert.match(log, /auto-checkpoint/);

    writeFileSync(join(resumed.worktree, "src/a.txt"), "hola\n");
    await fillHandoff(resumed.worktree, task.id, "Terminado por codex.");
    const done = await ctx.orchestrator.done(task.id);
    assert.equal(done.task.status, "ready_for_review");
    assert.equal(done.task.authorRuntime, "codex");
    // Autor GPT (codex) y Claude en cooling_down → revisión por OpenCode de otra familia.
    assert.equal(done.review.assignedRuntime, "opencode");
    assert.notEqual(done.review.assignedModel, "openai/gpt-6.1-sol#medium");
    assert.equal(done.review.independence, "ok");
  } finally {
    ctx.cleanup();
  }
});

test("done exige HANDOFF completo", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    await ctx.orchestrator.next("claude-code");
    await assert.rejects(() => ctx.orchestrator.done(task.id), /HANDOFF incompleto/);
  } finally {
    ctx.cleanup();
  }
});

test("aparcar tarea difícil cuando Claude y Codex enfrían; reanudar al llegar resume_at", async () => {
  const ctx = setup();
  try {
    await ctx.orchestrator.reportLimit({ runtime: "claude-code", message: "usage limit reached, try again in 1 hour" });
    await ctx.orchestrator.reportLimit({ runtime: "codex", message: "You've hit your usage limit. Try again in 3 hours." });
    const { task } = await ctx.orchestrator.enqueue({ ...hard, difficulty: "hard" });
    assert.equal(task.status, "parked_until_reset");
    assert.equal(task.resumeAt?.getTime(), START.getTime() + 3_600_000);

    ctx.advance(30 * 60_000);
    assert.deepEqual(await ctx.orchestrator.resumeDue(), []);
    ctx.advance(31 * 60_000);
    const resumed = await ctx.orchestrator.resumeDue();
    assert.equal(resumed.length, 1);
    const after = await ctx.store.getTask(task.id);
    assert.equal(after?.status, "queued");
    assert.equal(after?.assignedRuntime, "claude-code");
  } finally {
    ctx.cleanup();
  }
});

test("modo espera cuando los tres runtimes están agotados", async () => {
  const ctx = setup();
  try {
    await ctx.orchestrator.reportLimit({ runtime: "claude-code", message: "usage limit reached" });
    await ctx.orchestrator.reportLimit({ runtime: "codex", message: "usage limit reached" });
    await ctx.orchestrator.reportLimit({ runtime: "opencode", group: "opencode-go", message: "429 Spend limit exhausted" });
    await ctx.orchestrator.reportLimit({ runtime: "opencode", group: "openai", message: "429 rate limit" });
    await ctx.orchestrator.setRuntimeDisabled("opencode", "deepseek", true, "test");
    const { task } = await ctx.orchestrator.enqueue({ ...hard, difficulty: "hard" });
    const status = await ctx.orchestrator.status();
    assert.equal(status.waiting_mode, true);
    const parked = status.parked as Array<{ id: string; resume_at: string }>;
    assert.equal(parked[0]!.id, task.id.slice(0, 8));
    assert.ok(parked[0]!.resume_at, "cada aparcada informa su hora de reanudación");
    const runtimes = status.runtimes as Array<{ source: string; estimate: boolean }>;
    assert.ok(runtimes.every((r) => r.estimate === (r.source !== "observed")));
  } finally {
    ctx.cleanup();
  }
});

test("headless con adaptadores falsos: límite → reruteo; el siguiente termina y queda para revisión", async () => {
  const claude = new FakeAdapter([{ exitCode: 1, output: "Claude AI usage limit reached|1763402400" }], {
    id: "claude-code",
    family: "claude",
  });
  const codex = new FakeAdapter(
    [
      {
        exitCode: 0,
        output: "Listo: creé src/a.txt",
        effect: async (worktree) => {
          await mkdir(join(worktree, "src"), { recursive: true });
          await writeFile(join(worktree, "src/a.txt"), "hola\n");
        },
      },
    ],
    { id: "codex", family: "gpt" },
  );
  const ctx = setup({}, { "claude-code": claude, codex });
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const first = await ctx.orchestrator.runHeadless("claude-code");
    assert.equal(first.status, "limit");
    const state = await ctx.orchestrator.state("claude-code", "");
    assert.equal(state.status, "cooling_down");
    const second = await ctx.orchestrator.runHeadless("codex");
    assert.equal(second.status, "ready_for_review");
    const after = await ctx.store.getTask(task.id);
    assert.equal(after?.status, "ready_for_review");
    assert.equal(after?.authorRuntime, "codex");
    assert.equal(claude.calls.length, 1);
    assert.equal(codex.calls.length, 1);
  } finally {
    ctx.cleanup();
  }
});

test("integración: exige revisión aprobada de otra familia, compuertas y --approve", async () => {
  const ctx = setup({ gates: [{ name: "test", command: "test -f src/a.txt" }] });
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const { claimed } = await ctx.orchestrator.next("claude-code");
    await mkdir(join(claimed!.worktree, "src"), { recursive: true });
    writeFileSync(join(claimed!.worktree, "src/a.txt"), "hola\n");
    await fillHandoff(claimed!.worktree, task.id);
    const done = await ctx.orchestrator.done(task.id);
    assert.equal(done.review.assignedRuntime, "codex");
    await assert.rejects(() => ctx.orchestrator.integrate(task.id), /Falta la revisión/);

    const reviewClaim = await ctx.orchestrator.next("codex");
    assert.equal(reviewClaim.claimed?.task.role, "review");
    const verdict = await ctx.orchestrator.review(reviewClaim.claimed!.task.id, "approved", "OK");
    assert.equal(verdict.independence, "ok");

    const dry = await ctx.orchestrator.integrate(task.id);
    assert.equal(dry.status, "dry_run");
    const merged = await ctx.orchestrator.integrate(task.id, { approve: true });
    assert.equal(merged.status, "integrated");
    assert.equal(readFileSync(join(ctx.repo, "src/a.txt"), "utf8"), "hola\n");
    assert.equal((await ctx.store.getTask(task.id))?.status, "integrated");
  } finally {
    ctx.cleanup();
  }
});

test("cambios solicitados: notas al HANDOFF de la rama y la tarea vuelve a la cola", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const { claimed } = await ctx.orchestrator.next("claude-code");
    await mkdir(join(claimed!.worktree, "src"), { recursive: true });
    writeFileSync(join(claimed!.worktree, "src/a.txt"), "hola\n");
    await fillHandoff(claimed!.worktree, task.id);
    await ctx.orchestrator.done(task.id);
    const review = await ctx.orchestrator.next("codex");
    await ctx.orchestrator.review(review.claimed!.task.id, "changes_requested", "Falta salto de línea final coherente.");
    const parent = await ctx.store.getTask(task.id);
    assert.equal(parent?.status, "queued");
    const again = await ctx.orchestrator.next(parent!.assignedRuntime!);
    assert.match(readFileSync(join(again.claimed!.worktree, handoffPath(task)), "utf8"), /Falta salto de línea/);
  } finally {
    ctx.cleanup();
  }
});

test("una revisión no va a la familia del autor: espera a otra familia y se reanuda con ella", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue({ ...hard, runtimePreference: ["codex:gpt-6.1-sol"] });
    const { claimed } = await ctx.orchestrator.next("codex");
    await mkdir(join(claimed!.worktree, "src"), { recursive: true });
    writeFileSync(join(claimed!.worktree, "src/a.txt"), "hola\n");
    await fillHandoff(claimed!.worktree, task.id);
    // Solo quedan revisores GPT: Claude enfriado y OpenCode deshabilitado.
    await ctx.orchestrator.reportLimit({ runtime: "claude-code", message: "usage limit reached" });
    await ctx.orchestrator.setRuntimeDisabled("opencode", "opencode-go", true, "test");
    await ctx.orchestrator.setRuntimeDisabled("opencode", "openai", true, "test");
    await ctx.orchestrator.setRuntimeDisabled("opencode", "deepseek", true, "test");
    const done = await ctx.orchestrator.done(task.id);
    assert.equal(done.review.assignedRuntime, null, "no se autorrevisa con Codex");
    assert.equal(done.review.status, "parked_until_reset");
    assert.match(done.review.parkedReason ?? "", /familia del autor/);
    assert.ok(done.review.resumeAt, "se reanuda cuando Claude vuelve");
    ctx.advance(done.review.resumeAt!.getTime() - START.getTime() + 60_000);
    await ctx.orchestrator.resumeDue();
    const resumed = await ctx.store.getTask(done.review.id);
    assert.equal(resumed?.assignedRuntime, "claude-code");
    assert.equal(resumed?.independence, "ok");
  } finally {
    ctx.cleanup();
  }
});

test("independencia rota (revisión tomada a mano por la familia del autor): la integración la rechaza sin --accept-same-family", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue({ ...hard, runtimePreference: ["codex:gpt-6.1-sol"] });
    const { done } = await deliver(ctx, task.id, "codex");
    assert.equal(done.review.assignedRuntime, "claude-code");
    const review = await ctx.orchestrator.claim(done.review.id, "codex", { force: true });
    const verdict = await ctx.orchestrator.review(review.task.id, "approved", "ok");
    assert.equal(verdict.independence, "broken");
    await assert.rejects(() => ctx.orchestrator.integrate(task.id, { approve: true }), /independencia/);
  } finally {
    ctx.cleanup();
  }
});

test("tope de rondas: tras 3 «cambios solicitados» seguidos la tarea se bloquea; reroute abre otra tanda", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const round = async (n: number) => {
      const { done } = await deliver(ctx, task.id, "claude-code", "src/a.txt", `v${n}\n`);
      const review = await ctx.orchestrator.claim(done.review.id, done.review.assignedRuntime!);
      return ctx.orchestrator.review(review.task.id, "changes_requested", `ronda ${n}`);
    };
    assert.equal((await round(1)).parent.status, "queued");
    assert.equal((await round(2)).parent.status, "queued");
    const third = await round(3);
    assert.equal(third.parent.status, "blocked");
    assert.equal(third.parent.assignedRuntime, null);
    assert.match(third.parent.parkedReason ?? "", /^3 rondas seguidas de revisión con cambios solicitados \(tope 3\)/);
    assert.ok(!(third.parent.parkedReason ?? "").startsWith("Ninguna alternativa"), "no la reintenta el servicio solo");
    const events = await ctx.store.listEvents(task.id);
    assert.equal(events.filter((event) => event.kind === "review_rounds_exhausted").length, 1);
    // Las notas de la tercera ronda siguen en la rama para quien la retome.
    const decision = await ctx.orchestrator.reroute(task.id, "dueño: otra tanda", { countAttempt: false });
    assert.equal(decision.action, "assign");
    assert.equal((await round(4)).parent.status, "queued", "el contador se reinicia tras el bloqueo");
  } finally {
    ctx.cleanup();
  }
});

test("tope de rondas: una aprobación corta la racha de cambios solicitados", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const round = async (n: number) => {
      const { done } = await deliver(ctx, task.id, "claude-code", "src/a.txt", `v${n}\n`);
      const review = await ctx.orchestrator.claim(done.review.id, done.review.assignedRuntime!);
      return ctx.orchestrator.review(review.task.id, "changes_requested", `ronda ${n}`);
    };
    await round(1);
    await round(2);
    // Una aprobación intermedia (p. ej., luego devuelta por una compuerta roja).
    await ctx.store.addEvent({ taskId: task.id, runtime: "codex", kind: "review", detail: { verdict: "approved" } });
    assert.equal((await round(3)).parent.status, "queued");
  } finally {
    ctx.cleanup();
  }
});

test("cancelar una tarea cancela su revisión aparcada, y lo cerrado no se reasigna", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue({ ...hard, runtimePreference: ["codex:gpt-6.1-sol"] });
    await ctx.orchestrator.reportLimit({ runtime: "claude-code", message: "usage limit reached" });
    for (const group of ["opencode-go", "openai", "deepseek"]) await ctx.orchestrator.setRuntimeDisabled("opencode", group, true, "test");
    const { done } = await deliver(ctx, task.id, "codex");
    assert.equal(done.review.status, "parked_until_reset");
    await ctx.orchestrator.cancel(task.id, "dueño");
    assert.equal((await ctx.store.getTask(done.review.id))?.status, "cancelled");
    await assert.rejects(() => ctx.orchestrator.reroute(done.review.id, "reintento"), /cancelada/);
    const decision = await ctx.orchestrator.route(done.review.id);
    assert.equal(decision.action, "park");
    assert.equal((await ctx.store.getTask(done.review.id))?.status, "cancelled", "route no reabre lo cerrado");
  } finally {
    ctx.cleanup();
  }
});

test("una revisión obsoleta (la tarea ya no espera revisión) se cancela al reenrutarla", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue({ ...hard, runtimePreference: ["codex:gpt-6.1-sol"] });
    const { done } = await deliver(ctx, task.id, "codex");
    await ctx.store.updateTask(task.id, { status: "queued" });
    const decision = await ctx.orchestrator.route(done.review.id);
    assert.match(decision.action === "park" ? decision.reason : "", /obsoleta/);
    assert.equal((await ctx.store.getTask(done.review.id))?.status, "cancelled");
  } finally {
    ctx.cleanup();
  }
});

test("una revisión asignada de antes a la familia del autor se reasigna al reclamarla", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue({ ...hard, runtimePreference: ["codex:gpt-6.1-sol"] });
    const { done } = await deliver(ctx, task.id, "codex");
    // Simula una asignación hecha por una versión anterior (autorrevisión).
    await ctx.store.updateTask(done.review.id, { assignedRuntime: "codex", assignedModel: null, independence: "broken" });
    await assert.rejects(() => ctx.orchestrator.claim(done.review.id, "codex"), /misma familia/);
    const review = await ctx.store.getTask(done.review.id);
    assert.equal(review?.assignedRuntime, "claude-code");
    assert.equal(review?.status, "queued");
    const { claimed } = await ctx.orchestrator.next("codex");
    assert.equal(claimed, null, "Codex ya no la toma");
  } finally {
    ctx.cleanup();
  }
});

test("route no toca una tarea que otro runtime ya reclamó", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const claimed = await ctx.orchestrator.claim(task.id, task.assignedRuntime!);
    const decision = await ctx.orchestrator.route(task.id);
    assert.equal(decision.action, "park");
    const after = await ctx.store.getTask(task.id);
    assert.equal(after?.status, "claimed");
    assert.equal(after?.assignedRuntime, claimed.claim.runtime);
  } finally {
    ctx.cleanup();
  }
});

test("tope de rondas configurable: contrato, luego FACTORY_MAX_REVIEW_ROUNDS, luego 3", async () => {
  assert.equal(maxReviewRounds({}, {}), 3);
  assert.equal(maxReviewRounds({}, { FACTORY_MAX_REVIEW_ROUNDS: "5" }), 5);
  assert.equal(maxReviewRounds({ maxReviewRounds: 2 }, { FACTORY_MAX_REVIEW_ROUNDS: "5" }), 2);
  assert.equal(maxReviewRounds({ maxReviewRounds: 0 }, { FACTORY_MAX_REVIEW_ROUNDS: "x" }), 3, "valores inválidos se ignoran");
  const ctx = setup({ maxReviewRounds: 1 });
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const { done } = await deliver(ctx, task.id, "claude-code");
    const review = await ctx.orchestrator.claim(done.review.id, done.review.assignedRuntime!);
    const out = await ctx.orchestrator.review(review.task.id, "changes_requested", "no");
    assert.equal(out.parent.status, "blocked");
  } finally {
    ctx.cleanup();
  }
});

test("parseVerdict solo acepta la línea VEREDICTO explícita (la última manda)", async () => {
  const { parseVerdict } = await import("./orchestrator.js");
  assert.equal(parseVerdict("todo approved casualmente"), null);
  assert.equal(parseVerdict("hallazgos...\nVEREDICTO: approved"), "approved");
  assert.equal(parseVerdict("VEREDICTO: approved\nmejor no\nVEREDICTO: changes_requested"), "changes_requested");
});

test("headless con finish:false deja checkpoint y la tarea sigue reclamada (traspaso a mitad)", async () => {
  const claude = new FakeAdapter(
    [
      {
        exitCode: 0,
        output: "paso 1 hecho",
        effect: async (worktree) => {
          await mkdir(join(worktree, "src"), { recursive: true });
          await writeFile(join(worktree, "src/a.txt"), "uno\n");
        },
      },
    ],
    { id: "claude-code", family: "claude" },
  );
  const ctx = setup({}, { "claude-code": claude });
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const out = await ctx.orchestrator.runHeadless("claude-code", { finish: false });
    assert.equal(out.status, "checkpointed");
    assert.ok(out.sha);
    assert.equal((await ctx.store.getTask(task.id))?.status, "claimed");
    assert.match(claude.calls[0]!.prompt, /Modo headless/);
    const decision = await ctx.orchestrator.reroute(task.id, "traspaso");
    assert.equal(decision.action === "assign" && decision.target.runtime, "codex");
  } finally {
    ctx.cleanup();
  }
});

test("despachador: prioridad por proyecto, reserva de ventana, near_limit y tope de intentos", async () => {
  const { dispatchOnce, factoryBudget } = await import("./dispatch.js");
  assert.equal(factoryBudget(30, 0.3), 21);
  const ok = (file: string) => ({
    exitCode: 0,
    output: "hecho",
    effect: async (worktree: string) => {
      await mkdir(join(worktree, "src"), { recursive: true });
      await writeFile(join(worktree, file), "x\n");
    },
  });
  const claude = new FakeAdapter([ok("src/a.txt"), { exitCode: 1, output: "boom" }, { exitCode: 1, output: "boom" }], {
    id: "claude-code",
    family: "claude",
  });
  const high = setup({}, { "claude-code": claude });
  const low = setup({}, { "claude-code": claude });
  try {
    const guards = { reserveRatio: 0.3, maxAttempts: 2, taskTimeoutMs: 60_000 };
    const lowTask = await low.orchestrator.enqueue({ ...hard, title: "baja" });
    const highTask = await high.orchestrator.enqueue({ ...hard, title: "alta" });
    // 1) El proyecto prioritario se atiende primero aunque su tarea sea más nueva.
    const first = await dispatchOnce([high.orchestrator, low.orchestrator], "claude-code", guards, {});
    assert.equal(first.status === "ran" && first.project, high.orchestrator.projectPath);
    assert.equal((await high.store.getTask(highTask.task.id))?.status, "ready_for_review");
    // 2) Dos fallos headless → bloqueada, sin un tercer intento.
    await dispatchOnce([high.orchestrator, low.orchestrator], "claude-code", guards, {});
    const blocked = await dispatchOnce([high.orchestrator, low.orchestrator], "claude-code", guards, {});
    assert.equal(blocked.status === "ran" && blocked.result.status, "blocked");
    assert.equal((await low.store.getTask(lowTask.task.id))?.status, "blocked");
    assert.equal(existsSync(low.orchestrator.worktreeFor(lowTask.task, "claude-code")), false, "al bloquear se libera el worktree y la rama");
    assert.equal(claude.calls.length, 3);
    // 3) Reserva: con uso estimado ≥ 70 % del umbral, no se despacha.
    const state = await high.orchestrator.state("claude-code", "");
    await high.store.putState({ ...state, requestsInWindow: 21, windowStartedAt: new Date(START) });
    const reserve = await dispatchOnce([high.orchestrator], "claude-code", guards, {});
    assert.equal(reserve.status, "reserve_reached");
    // 4) near_limit: no empieza tareas hard.
    await high.store.putState({ ...state, requestsInWindow: 24, windowStartedAt: new Date(START) });
    const larga = await high.orchestrator.enqueue({
      ...hard,
      title: "larga",
      difficulty: "hard",
      filesAllowed: ["src/b.txt"],
      runtimePreference: ["claude-code:opus"],
    });
    assert.equal(larga.task.assignedRuntime, "claude-code", "única opción: queda asignada aunque esté cerca del límite");
    const near = await dispatchOnce([high.orchestrator], "claude-code", { ...guards, reserveRatio: 0 }, {});
    assert.equal(near.status, "idle");
    assert.match(JSON.stringify(near), /near_limit/);
    assert.equal(claude.calls.length, 3, "no se lanzó la tarea larga");
  } finally {
    high.cleanup();
    low.cleanup();
  }
});

test("no_tocar: archivos de clientes/secretos no se materializan en el worktree y no se pueden commitear", async () => {
  const ctx = setup({ noTocar: ["clientes/**"] });
  try {
    await mkdir(join(ctx.repo, "clientes"), { recursive: true });
    writeFileSync(join(ctx.repo, "clientes", "datos.csv"), "nombre,telefono\n");
    writeFileSync(join(ctx.repo, ".env.example"), "TOKEN=\n");
    execFileSync("git", ["-C", ctx.repo, "add", "."]);
    execFileSync("git", ["-C", ctx.repo, "commit", "-q", "-m", "datos"]);
    const { task } = await ctx.orchestrator.enqueue({ ...hard, filesAllowed: ["src/**", "clientes/**"] });
    const { claimed } = await ctx.orchestrator.next("claude-code");
    assert.ok(!existsSync(join(claimed!.worktree, "clientes", "datos.csv")), "no visible para el agente");
    assert.ok(existsSync(join(claimed!.worktree, "README.md")), "el resto sí");
    assert.ok(existsSync(join(claimed!.worktree, ".env.example")), "las plantillas .env.example sí");
    assert.match(claimed!.brief, /PROHIBIDO leer/);
    await mkdir(join(claimed!.worktree, "clientes"), { recursive: true });
    writeFileSync(join(claimed!.worktree, "clientes", "nuevo.csv"), "x\n");
    await assert.rejects(() => ctx.orchestrator.checkpoint(task.id, "x"), /fuera de alcance/);
  } finally {
    ctx.cleanup();
  }
});

test("gitleaks bloquea la integración si la rama trae un secreto", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const { claimed } = await ctx.orchestrator.next("claude-code");
    await mkdir(join(claimed!.worktree, "src"), { recursive: true });
    const fake = `ghp_${"aZ3kQ9mW7xT2pL5vB8nR4cY6dF1hJ0sE2gU4"}`;
    writeFileSync(join(claimed!.worktree, "src/a.txt"), `token = "${fake}"\n`);
    await fillHandoff(claimed!.worktree, task.id);
    await ctx.orchestrator.done(task.id);
    const review = await ctx.orchestrator.next("codex");
    await ctx.orchestrator.review(review.claimed!.task.id, "approved", "ok");
    const dry = await ctx.orchestrator.integrate(task.id);
    assert.equal(dry.status, "gates_failed");
    const out = await ctx.orchestrator.integrate(task.id, { approve: true });
    assert.equal(out.status, "gates_failed_returned");
    const gates = out.gates as Array<{ name: string; ok: boolean; output: string }>;
    assert.equal(gates.find((g) => g.name === "gitleaks")?.ok, false);
    assert.ok(!JSON.stringify(out).includes(fake), "el secreto no aparece en la salida");
    const after = await ctx.store.getTask(task.id);
    assert.equal(after?.status, "queued", "vuelve al autor, no se integra");
    const handoff = execFileSync("git", ["-C", ctx.repo, "show", `${after!.branch}:${handoffPath(task)}`]).toString();
    assert.ok(!handoff.includes(fake), "el secreto tampoco aparece en el HANDOFF devuelto");
  } finally {
    ctx.cleanup();
  }
});

test("proyecto real: contrato externo, rama de integración propia y merge sin tocar el checkout del dueño", async () => {
  const ctx = setup({ integrationBranch: "factory/integration", baseBranch: "main" });
  try {
    execFileSync("git", ["-C", ctx.repo, "checkout", "-q", "-b", "trabajo-del-dueno"]);
    const { task } = await ctx.orchestrator.enqueue(hard);
    assert.equal(task.baseRef, "factory/integration");
    assert.ok(existsSync(ctx.orchestrator.inboxFile("claude-code", task)));
    assert.ok(!existsSync(join(ctx.repo, ".factory")), "no se escribe nada en el checkout del proyecto");
    const { claimed } = await ctx.orchestrator.next("claude-code");
    await mkdir(join(claimed!.worktree, "src"), { recursive: true });
    writeFileSync(join(claimed!.worktree, "src/a.txt"), "hola\n");
    await fillHandoff(claimed!.worktree, task.id);
    await ctx.orchestrator.done(task.id);
    const review = await ctx.orchestrator.next("codex");
    await ctx.orchestrator.review(review.claimed!.task.id, "approved", "ok");
    const out = await ctx.orchestrator.integrate(task.id, { approve: true });
    assert.equal(out.status, "integrated");
    const head = execFileSync("git", ["-C", ctx.repo, "rev-parse", "--abbrev-ref", "HEAD"]).toString().trim();
    assert.equal(head, "trabajo-del-dueno", "el checkout del dueño no cambia de rama");
    assert.equal(execFileSync("git", ["-C", ctx.repo, "status", "--porcelain"]).toString(), "");
    assert.equal(execFileSync("git", ["-C", ctx.repo, "show", "factory/integration:src/a.txt"]).toString(), "hola\n");
    assert.equal(execFileSync("git", ["-C", ctx.repo, "rev-parse", "main"]).toString(), execFileSync("git", ["-C", ctx.repo, "rev-parse", "main"]).toString());
    assert.ok(!execFileSync("git", ["-C", ctx.repo, "ls-tree", "main", "src/a.txt"]).toString(), "main (base) intacta");
  } finally {
    ctx.cleanup();
  }
});

const deepseekTask = { ...hard, role: "impl_repetitive" as const, runtimePreference: ["opencode:offpeak:deepseek"] };
// Datos sintéticos según StepFinishPart del SDK; no son una captura real del CLI.
const costOutput = (cost: number) => JSON.stringify({ type: "step_finish", part: { id: "step-1", type: "step-finish", cost } });

test("DeepSeek: aparca en peak y vuelve a cola exactamente al abrir off-peak", async () => {
  const ctx = setup();
  try {
    ctx.advance(11 * 3_600_000); // Martes 20:00 en Colombia.
    const { task } = await ctx.orchestrator.enqueue(deepseekTask);
    assert.equal(task.status, "parked_until_reset");
    assert.equal(task.resumeAt?.toISOString(), "2026-11-18T04:00:00.000Z");
    ctx.advance(3 * 3_600_000 - 1);
    assert.equal((await ctx.orchestrator.resumeDue()).length, 0);
    ctx.advance(1);
    await ctx.orchestrator.resumeDue();
    const resumed = (await ctx.store.getTask(task.id))!;
    assert.equal(resumed.status, "queued");
    assert.equal(resumed.assignedModel, "deepseek/deepseek-flash");
  } finally { ctx.cleanup(); }
});

test("DeepSeek: revalida una asignación antigua y rechaza pull sin gasto supervisado", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue(deepseekTask);
    await assert.rejects(() => ctx.orchestrator.claim(task.id, "opencode"), /headless supervisado/);
    assert.equal((await ctx.store.activeClaims(ctx.repo)).length, 0);
    ctx.advance(11 * 3_600_000);
    await assert.rejects(() => ctx.orchestrator.claim(task.id, "opencode", { supervised: true }), /no disponible/);
    assert.equal((await ctx.store.getTask(task.id))?.status, "parked_until_reset");
  } finally { ctx.cleanup(); }
});

test("DeepSeek: claim propio se aparca al entrar peak sin excluir todo OpenCode ni contar fallo", async () => {
  const adapter = new FakeAdapter([{ exitCode: 0, output: costOutput(0.2) }], { id: "opencode" });
  const ctx = setup({}, { opencode: adapter });
  try {
    const { task } = await ctx.orchestrator.enqueue(deepseekTask);
    await ctx.orchestrator.runHeadless("opencode", { finish: false });
    ctx.advance(11 * 3_600_000);
    await ctx.orchestrator.runHeadless("opencode", { finish: false });
    const parked = (await ctx.store.getTask(task.id))!;
    assert.equal(parked.status, "parked_until_reset");
    assert.equal(parked.resumeAt?.toISOString(), "2026-11-18T04:00:00.000Z");
    assert.equal(parked.attempts, 0);
    assert.equal(adapter.calls.length, 1);
  } finally { ctx.cleanup(); }
});

test("DeepSeek: gasto global persiste entre proyectos y ejecuciones; aviso a 5 y disabled a 10 USD", async () => {
  const adapter = new FakeAdapter([
    { exitCode: 0, output: costOutput(0.1) }, { exitCode: 0, output: costOutput(5) },
  ], { id: "opencode" });
  const ctx = setup({}, { opencode: adapter }, { FACTORY_DEEPSEEK_MODEL: "deepseek/custom-flash" });
  try {
    const other = await ctx.store.insertTask({
      projectPath: "/otro-proyecto", title: "Consumo anterior", description: "", role: "impl_repetitive", difficulty: "easy",
      acceptance: "x", filesAllowed: ["x"], runtimePreference: [], dependsOn: [], baseRef: "main",
    });
    await ctx.store.addEvent({ taskId: other.id, runtime: "opencode", kind: "spend", detail: { group: "deepseek", cost_usd: 4.9 } });
    const { task } = await ctx.orchestrator.enqueue(deepseekTask);
    await ctx.orchestrator.runHeadless("opencode", { finish: false });
    assert.equal(adapter.calls[0]!.model, "deepseek/custom-flash");
    assert.equal((await ctx.orchestrator.state("opencode", "deepseek")).status, "near_limit");
    await ctx.orchestrator.runHeadless("opencode", { finish: false });
    const state = await ctx.orchestrator.state("opencode", "deepseek");
    assert.equal(state.status, "disabled");
    assert.match(state.note!, /10 USD/);
    assert.equal((await ctx.store.getState("opencode", "deepseek"))?.status, "disabled");
    const spend = (await ctx.store.listEvents(task.id)).filter((event) => event.kind === "spend");
    assert.deepEqual(spend.map((event) => event.detail.cost_usd), [0.1, 5]);
    const snapshot = await statusSnapshot(ctx.store, ctx.repo, ctx.orchestrator.now(), {});
    assert.deepEqual(snapshot.deepseek, {
      timezone: "America/Bogota", period: "off-peak", next_off_peak: START.toISOString(),
      spent_usd: 10, budget_usd: 10, warn_usd: 5, unknown_runs: 0, estimate: true,
    });
    await ctx.orchestrator.setRuntimeDisabled("opencode", "deepseek", false, "intento manual");
    assert.equal((await ctx.orchestrator.state("opencode", "deepseek")).status, "disabled");
    await ctx.orchestrator.runHeadless("opencode", { finish: false });
    assert.equal(adapter.calls.length, 2, "el tope impide la siguiente ejecución");
  } finally { ctx.cleanup(); }
});

test("DeepSeek: falta de coste y excepción del adaptador dejan el grupo deshabilitado", async () => {
  for (const throws of [false, true]) {
    const adapter = new FakeAdapter([{ exitCode: 0, output: "Sin coste" }], { id: "opencode" });
    if (throws) adapter.spawn = async () => { throw new Error("Proceso interrumpido"); };
    const ctx = setup({}, { opencode: adapter });
    try {
      await ctx.orchestrator.enqueue(deepseekTask);
      if (throws) await assert.rejects(() => ctx.orchestrator.runHeadless("opencode", { finish: false }), /interrumpido/);
      else await ctx.orchestrator.runHeadless("opencode", { finish: false });
      assert.equal((await ctx.orchestrator.state("opencode", "deepseek")).status, "disabled");
      const budget = await readDeepseekBudget(ctx.store, {});
      assert.equal(budget.unknownRuns, 1);
      assert.equal(budget.spentUsd, 0);
    } finally { ctx.cleanup(); }
  }
});

test("DeepSeek: limita timeout al siguiente peak y no arranca si la última escritura cruza el borde", async () => {
  for (const crossesPeak of [false, true]) {
    const adapter = new FakeAdapter([{ exitCode: 0, output: costOutput(0) }], { id: "opencode" });
    const ctx = setup({}, { opencode: adapter });
    try {
      ctx.advance(11 * 3_600_000 - 500); // 19:59:59.500.
      const { task } = await ctx.orchestrator.enqueue(deepseekTask);
      if (crossesPeak) {
        const addEvent = ctx.store.addEvent.bind(ctx.store);
        ctx.store.addEvent = async (event) => {
          await addEvent(event);
          if (event.kind === "spend_pending") ctx.advance(500);
        };
      }
      await ctx.orchestrator.runHeadless("opencode", { finish: false });
      if (crossesPeak) {
        assert.equal(adapter.calls.length, 0);
        assert.equal((await ctx.store.getTask(task.id))?.status, "parked_until_reset");
        assert.equal((await readDeepseekBudget(ctx.store, {})).unknownRuns, 0, "no hubo llamada facturable");
      } else {
        assert.equal(adapter.calls[0]!.timeoutMs, 500);
      }
    } finally { ctx.cleanup(); }
  }
});

test("status: muestra peak y próxima ventana; modo espera considera el horario de DeepSeek", async () => {
  const ctx = setup();
  try {
    for (const [runtime, group] of [["claude-code", ""], ["codex", ""], ["opencode", "openai"], ["opencode", "opencode-go"]] as const) {
      await ctx.orchestrator.setRuntimeDisabled(runtime, group, true, "test");
    }
    ctx.advance(11 * 3_600_000);
    const status = await ctx.orchestrator.status();
    assert.equal(status.waiting_mode, true);
    assert.equal((status.deepseek as Record<string, unknown>).period, "peak");
    assert.equal((status.deepseek as Record<string, unknown>).next_off_peak, "2026-11-18T04:00:00.000Z");
  } finally { ctx.cleanup(); }
});

test("ledger en memoria: gasto global, pendientes, estado y política sin procesos externos", async () => {
  const store = createMemoryRtStore();
  const insert = (projectPath: string) => store.insertTask({
    projectPath, title: "Contabilidad", description: "", role: "impl_repetitive", difficulty: "easy",
    acceptance: "USD contabilizados", filesAllowed: ["x"], runtimePreference: ["opencode:offpeak:deepseek"], dependsOn: [], baseRef: "main",
  });
  const a = await insert("/proyecto-a");
  const b = await insert("/proyecto-b");
  const orchestrator = new Orchestrator({ store, projectPath: a.projectPath, config: { integrationBranch: "main", gates: [] }, now: () => START, env: {} });
  await store.addEvent({ taskId: a.id, runtime: "opencode", kind: "spend", detail: { group: "deepseek", cost_usd: 4.9 } });
  await store.addEvent({ taskId: b.id, runtime: "opencode", kind: "spend_pending", detail: { group: "deepseek", execution_id: "run-b" } });
  assert.equal((await orchestrator.state("opencode", "deepseek")).status, "disabled");
  await store.addEvent({ taskId: b.id, runtime: "opencode", kind: "spend", detail: { group: "deepseek", execution_id: "run-b", cost_usd: 0.1 } });
  // El gasto de Go y eventos de otro tipo no pertenecen al presupuesto directo.
  await store.addEvent({ taskId: a.id, runtime: "opencode", kind: "spend", detail: { group: "opencode-go", cost_usd: 999 } });
  await store.addEvent({ taskId: a.id, runtime: "opencode", kind: "other", detail: { group: "deepseek", cost_usd: 999 } });
  assert.deepEqual(await readDeepseekBudget(store, {}), { budgetUsd: 10, warnUsd: 5, spentUsd: 5, unknownRuns: 0 });
  assert.equal((await orchestrator.state("opencode", "deepseek")).status, "near_limit");
  assert.equal((await orchestrator.decideFor(a)).action, "assign");
  const status = await statusSnapshot(store, a.projectPath, START, {});
  assert.equal((status.deepseek as Record<string, unknown>).spent_usd, 5);
  assert.equal((status.active as unknown[]).length, 1);
  await store.addEvent({ taskId: b.id, runtime: "opencode", kind: "spend", detail: { group: "deepseek", cost_usd: 5 } });
  assert.equal((await orchestrator.state("opencode", "deepseek")).status, "disabled");
  const decision = await orchestrator.decideFor(a);
  assert.equal(decision.action, "park");
  assert.equal(decision.action === "park" && decision.resumeAt, null);
});

test("headless en memoria registra cada coste y conserva el presupuesto al recrear el orquestador", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-deepseek-ledger-"));
  const store = createMemoryRtStore();
  const adapter = new FakeAdapter([{ exitCode: 0, output: costOutput(5) }, { exitCode: 0, output: costOutput(5) }], { id: "opencode" });
  const deps = { store, projectPath: root, config: { integrationBranch: "main", gates: [] }, now: () => START, env: {}, adapters: { opencode: adapter } };
  const orchestrator = new Orchestrator(deps);
  try {
    const task = await store.insertTask({
      projectPath: root, title: "Revisión de coste", description: "", role: "review", difficulty: "medium",
      acceptance: "Contabilidad", filesAllowed: [], runtimePreference: ["opencode:offpeak:deepseek"], dependsOn: [], baseRef: "main",
    });
    await store.updateTask(task.id, { assignedRuntime: "opencode", assignedModel: "deepseek/deepseek-flash" });
    // Claim existente: probar contabilidad y reanudación sin lanzar git ni un proveedor.
    await store.claim({ taskId: task.id, projectPath: root, runtime: "opencode", worktree: root, files: [], fromStatuses: ["queued"] });
    assert.equal((await orchestrator.runHeadless("opencode")).status, "review_without_verdict");
    assert.equal((await orchestrator.state("opencode", "deepseek")).status, "near_limit");
    const recreated = new Orchestrator(deps);
    assert.equal((await recreated.runHeadless("opencode")).status, "review_without_verdict");
    assert.equal((await recreated.state("opencode", "deepseek")).status, "disabled");
    assert.equal((await readDeepseekBudget(store, {})).spentUsd, 10);
    assert.equal(store.events.filter((event) => event.kind === "spend").length, 2);
    assert.equal((await recreated.decideFor(task)).action, "park");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("privacidad: tareas de auth/pagos/no_tocar y sus revisiones no van a modelos gratuitos", async () => {
  const ctx = setup({ noTocar: ["config/secretos/**"] });
  try {
    const o = ctx.orchestrator;
    assert.equal(o.isSensitiveForFree({ title: "Refactor de listas", description: "", filesAllowed: ["src/lista.ts"] }), false);
    assert.equal(o.isSensitiveForFree({ title: "Validar sesión JWT", description: "", filesAllowed: ["src/a.ts"] }), true);
    assert.equal(o.isSensitiveForFree({ title: "Ajustes", description: "", filesAllowed: ["config/secretos/x.json"] }), true);
    // Con Go en cooling, una tarea repetitiva sensible no cae en free: va a Claude/Codex o se aparca.
    await o.reportLimit({ runtime: "opencode", group: "opencode-go", message: "429 Spend limit exhausted" });
    const { task } = await o.enqueue({ ...hard, role: "impl_repetitive", difficulty: "easy", title: "Tests de pagos manuales" });
    assert.ok(!(task.assignedModel ?? "").startsWith("opencode/"), `asignado a ${task.assignedRuntime}:${task.assignedModel}`);
  } finally {
    ctx.cleanup();
  }
});

test("setupCommands prepara cada worktree nuevo antes de que el agente empiece", async () => {
  const ctx = setup({ setupCommands: ["echo listo > .preparado"] });
  try {
    await ctx.orchestrator.enqueue(hard);
    const { claimed } = await ctx.orchestrator.next("claude-code");
    assert.equal(readFileSync(join(claimed!.worktree, ".preparado"), "utf8"), "listo\n");
  } finally {
    ctx.cleanup();
  }
});

test("compuertas: prueban la integración actual más la tarea, no la rama aislada", async () => {
  // Cada tarea pasa sola; juntas rompen la compuerta (caso F1-08 + F1-09 del 18-11).
  const ctx = setup({ gates: [{ name: "test", command: "test ! -f src/a.txt || test ! -f src/b.txt" }] });
  try {
    const a = (await ctx.orchestrator.enqueue(hard)).task;
    const b = (await ctx.orchestrator.enqueue({ ...hard, title: "Implementar B", acceptance: "src/b.txt", filesAllowed: ["src/b.txt"] })).task;
    for (const [task, file] of [[a, "src/a.txt"], [b, "src/b.txt"]] as const) {
      const claimed = await ctx.orchestrator.claim(task.id, "claude-code");
      await mkdir(join(claimed.worktree, "src"), { recursive: true });
      writeFileSync(join(claimed.worktree, file), "hola\n");
      await fillHandoff(claimed.worktree, task.id);
      await ctx.orchestrator.done(task.id);
      const review = await ctx.orchestrator.next("codex");
      await ctx.orchestrator.review(review.claimed!.task.id, "approved", "ok");
    }
    assert.equal((await ctx.orchestrator.integrate(a.id, { approve: true })).status, "integrated");
    const out = await ctx.orchestrator.integrate(b.id, { approve: true });
    assert.equal(out.status, "gates_failed_returned");
    assert.equal(readFileSync(join(ctx.repo, "src/a.txt"), "utf8"), "hola\n");
    assert.equal(existsSync(join(ctx.repo, "src/b.txt")), false);
    // El worktree desechable de compuertas no queda colgado.
    const worktrees = execFileSync("git", ["worktree", "list"], { cwd: ctx.repo, encoding: "utf8" });
    assert.doesNotMatch(worktrees, /_gates-/);
  } finally {
    ctx.cleanup();
  }
});

test("compuerta roja con --approve devuelve la tarea al autor con la evidencia (sin bucle)", async () => {
  // Falla solo con la tarea: en la base sola pasa (si no, sería base roja).
  const ctx = setup({ gates: [{ name: "test", command: "test ! -f src/a.txt || (echo fallo-concreto && exit 1)" }] });
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const { claimed } = await ctx.orchestrator.next("claude-code");
    await mkdir(join(claimed!.worktree, "src"), { recursive: true });
    writeFileSync(join(claimed!.worktree, "src/a.txt"), "hola\n");
    await fillHandoff(claimed!.worktree, task.id);
    await ctx.orchestrator.done(task.id);
    const review = await ctx.orchestrator.next("codex");
    await ctx.orchestrator.review(review.claimed!.task.id, "approved", "ok");
    const out = await ctx.orchestrator.integrate(task.id, { approve: true });
    assert.equal(out.status, "gates_failed_returned");
    const after = await ctx.store.getTask(task.id);
    assert.equal(after?.status, "queued");
    const again = await ctx.orchestrator.next(after!.assignedRuntime!);
    assert.match(readFileSync(join(again.claimed!.worktree, handoffPath(task)), "utf8"), /fallo-concreto/);
  } finally {
    ctx.cleanup();
  }
});

test("revisiones: reentregar cancela las previas y una revisión obsoleta no decide nada", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const { claimed } = await ctx.orchestrator.next("claude-code");
    await mkdir(join(claimed!.worktree, "src"), { recursive: true });
    writeFileSync(join(claimed!.worktree, "src/a.txt"), "hola\n");
    await fillHandoff(claimed!.worktree, task.id);
    const first = await ctx.orchestrator.done(task.id);
    // Reentrega sin que nadie haya revisado: la primera revisión queda cancelada.
    writeFileSync(join(claimed!.worktree, "src/a.txt"), "hola de nuevo\n");
    await ctx.store.updateTask(task.id, { status: "claimed" });
    const second = await ctx.orchestrator.done(task.id);
    assert.equal((await ctx.store.getTask(first.review.id))?.status, "cancelled");
    const open = (await ctx.store.listTasks(ctx.repo, ["queued", "claimed"])).filter((t) => t.reviewOf === task.id);
    assert.deepEqual(open.map((t) => t.id), [second.review.id], "una sola revisión abierta");
    // Si la tarea revisada ya no espera revisión, la revisión se cancela y no la devuelve a cola.
    const review = await ctx.orchestrator.next("codex");
    await ctx.store.updateTask(task.id, { status: "integrated" });
    await assert.rejects(() => ctx.orchestrator.review(review.claimed!.task.id, "changes_requested", "x"), /obsoleta/);
    assert.equal((await ctx.store.getTask(task.id))?.status, "integrated");
    assert.equal((await ctx.store.getTask(review.claimed!.task.id))?.status, "cancelled");
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Velocidad y relevo (lote A, 19-11) · runtimes y auditor configurables

async function deliver(ctx: ReturnType<typeof setup>, taskId: string, runtime: "claude-code" | "codex" | "opencode", file = "src/a.txt", content = "hola\n") {
  const claimed = await ctx.orchestrator.claim(taskId, runtime, { force: true });
  await mkdir(join(claimed.worktree, "src"), { recursive: true });
  writeFileSync(join(claimed.worktree, file), content);
  await fillHandoff(claimed.worktree, taskId);
  return { claimed, done: await ctx.orchestrator.done(taskId) };
}

test("cola: las revisiones se atienden antes que implementaciones más antiguas del mismo runtime", async () => {
  const ctx = setup();
  try {
    const older = (await ctx.orchestrator.enqueue({ ...hard, title: "Implementar B", filesAllowed: ["src/b.txt"], runtimePreference: ["codex:gpt-6.1-sol"] })).task;
    const task = (await ctx.orchestrator.enqueue(hard)).task;
    const { done } = await deliver(ctx, task.id, "claude-code");
    assert.equal(done.review.assignedRuntime, "codex");
    const next = await ctx.orchestrator.next("codex");
    assert.equal(next.claimed?.task.id, done.review.id, "la revisión pasa delante de la implementación encolada antes");
    assert.notEqual(next.claimed?.task.id, older.id);
  } finally {
    ctx.cleanup();
  }
});

test("revisión atada al commit: un commit posterior a la aprobación no se integra", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const { claimed } = await deliver(ctx, task.id, "claude-code");
    const review = await ctx.orchestrator.next("codex");
    await ctx.orchestrator.review(review.claimed!.task.id, "approved", "ok");
    // Alguien commitea en la rama después de la aprobación.
    writeFileSync(join(claimed.worktree, "src/a.txt"), "cambio sin revisar\n");
    execFileSync("git", ["-C", claimed.worktree, "commit", "-qam", "sin revisar"]);
    await assert.rejects(() => ctx.orchestrator.integrate(task.id, { approve: true }), /cambió después de la revisión/);
    assert.deepEqual(await ctx.orchestrator.integrateReady({ approve: true }), [], "el piloto la salta sin error");
    assert.equal((await ctx.store.getTask(task.id))?.status, "ready_for_review");
  } finally {
    ctx.cleanup();
  }
});

test("revisión atada a la entrega: tras devolver por compuertas, la aprobación anterior ya no vale", async () => {
  const ctx = setup({ gates: [{ name: "test", command: "test ! -f src/a.txt || grep -q bien src/a.txt" }] });
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    await deliver(ctx, task.id, "claude-code", "src/a.txt", "mal\n");
    const review = await ctx.orchestrator.next("codex");
    await ctx.orchestrator.review(review.claimed!.task.id, "approved", "ok");
    assert.equal((await ctx.orchestrator.integrate(task.id, { approve: true })).status, "gates_failed_returned");
    // El autor corrige y reentrega: necesita una revisión nueva antes de integrar.
    await deliver(ctx, task.id, "claude-code", "src/a.txt", "bien\n");
    await assert.rejects(() => ctx.orchestrator.integrate(task.id, { approve: true }), /Falta la revisión independiente de la entrega vigente/);
    assert.deepEqual(await ctx.orchestrator.integrateReady({ approve: true }), []);
    const second = await ctx.orchestrator.next("codex");
    await ctx.orchestrator.review(second.claimed!.task.id, "approved", "ok");
    const out = await ctx.orchestrator.integrateReady({ approve: true });
    assert.equal(out[0]?.status, "integrated");
    assert.equal(readFileSync(join(ctx.repo, "src/a.txt"), "utf8"), "bien\n");
  } finally {
    ctx.cleanup();
  }
});

test("base roja: no se devuelve al autor, no repite compuertas y se integra cuando la base se arregla", async () => {
  const ctx = setup({ gates: [{ name: "base", command: "test -f BASE_OK" }] });
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    await deliver(ctx, task.id, "claude-code");
    const review = await ctx.orchestrator.next("codex");
    await ctx.orchestrator.review(review.claimed!.task.id, "approved", "ok");
    const first = await ctx.orchestrator.integrate(task.id, { approve: true });
    assert.equal(first.status, "base_red");
    const after = await ctx.store.getTask(task.id);
    assert.equal(after?.status, "ready_for_review", "sigue lista; no vuelve al autor");
    assert.match(after?.parkedReason ?? "", /Base de integración en rojo/);
    const again = await ctx.orchestrator.integrate(task.id, { approve: true });
    assert.equal(again.status, "base_red");
    const gateRuns = (await ctx.store.listEvents(task.id)).filter((event) => event.kind === "gates").length;
    assert.equal(gateRuns, 1, "la misma pareja base+entrega no vuelve a correr compuertas");
    // El dueño arregla la base: la siguiente pasada integra.
    writeFileSync(join(ctx.repo, "BASE_OK"), "ok\n");
    execFileSync("git", ["-C", ctx.repo, "add", "BASE_OK"]);
    execFileSync("git", ["-C", ctx.repo, "commit", "-qm", "arregla la base"]);
    const out = await ctx.orchestrator.integrateReady({ approve: true });
    assert.equal(out[0]?.status, "integrated");
    assert.equal((await ctx.store.getTask(task.id))?.parkedReason, null);
  } finally {
    ctx.cleanup();
  }
});

test("integración publica exactamente el commit probado; si la base avanza durante las compuertas, se repite", async () => {
  const marker = join(tmpdir(), `factory-moved-${process.pid}-${Date.now()}`);
  const ctx = setup();
  const repo = ctx.repo;
  // La compuerta mueve la rama de integración la primera vez (otro merge concurrente).
  ctx.orchestrator.config.gates.push({
    name: "concurrente",
    command: `test -f ${marker} || (touch ${marker} && git -C ${repo} commit --allow-empty -qm concurrente)`,
  });
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    await deliver(ctx, task.id, "claude-code");
    const review = await ctx.orchestrator.next("codex");
    await ctx.orchestrator.review(review.claimed!.task.id, "approved", "ok");
    const moved = await ctx.orchestrator.integrate(task.id, { approve: true });
    assert.equal(moved.status, "base_moved");
    assert.equal((await ctx.store.getTask(task.id))?.status, "ready_for_review");
    const out = await ctx.orchestrator.integrate(task.id, { approve: true });
    assert.equal(out.status, "integrated");
    const gates = (await ctx.store.listEvents(task.id)).filter((event) => event.kind === "gates").at(-1)!;
    const tip = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    assert.equal(tip, gates.detail.candidate, "la punta publicada es el candidato que pasó las compuertas");
    assert.equal(out.sha, tip);
  } finally {
    rmSync(marker, { force: true });
    ctx.cleanup();
  }
});

test("relevo: otro runtime retoma aunque el intento anterior dejara la rama montada; lo de fuera no entra al commit", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const first = await ctx.orchestrator.claim(task.id, "claude-code");
    await mkdir(join(first.worktree, "src"), { recursive: true });
    writeFileSync(join(first.worktree, "src/a.txt"), "a medias\n");
    writeFileSync(join(first.worktree, "README.md"), "pisado fuera de alcance\n");
    // Simula el fallo antiguo: se libera la asignación pero el worktree queda.
    await ctx.store.releaseClaim(task.id, "simulado");
    await ctx.store.updateTask(task.id, { status: "queued" });
    const second = await ctx.orchestrator.claim(task.id, "codex", { force: true });
    assert.equal(existsSync(first.worktree), false, "el worktree huérfano se retira");
    assert.equal(readFileSync(join(second.worktree, "src/a.txt"), "utf8"), "a medias\n", "lo del alcance viaja en la rama");
    assert.equal(readFileSync(join(second.worktree, "README.md"), "utf8"), "# demo\n", "lo de fuera no se commitea");
    const rescue = (await ctx.store.listEvents(task.id)).find((event) => event.kind === "stale_worktree_rescued");
    assert.ok(rescue);
    assert.deepEqual(rescue.detail.outside, ["README.md"]);
    assert.ok(typeof rescue.detail.patch === "string" && readFileSync(rescue.detail.patch, "utf8").includes("pisado"), "parche de rescate");
  } finally {
    ctx.cleanup();
  }
});

test("checkpoint automático: solo commitea archivos del alcance", async () => {
  const ctx = setup();
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const claimed = await ctx.orchestrator.claim(task.id, "claude-code");
    await mkdir(join(claimed.worktree, "src"), { recursive: true });
    writeFileSync(join(claimed.worktree, "src/a.txt"), "hola\n");
    writeFileSync(join(claimed.worktree, "enlace-node_modules"), "artefacto\n");
    const cp = await ctx.orchestrator.checkpoint(task.id, "auto", { auto: true });
    assert.equal(cp.committed, true);
    const files = execFileSync("git", ["-C", claimed.worktree, "show", "--name-only", "--format=", "HEAD"], { encoding: "utf8" });
    assert.match(files, /src\/a\.txt/);
    assert.doesNotMatch(files, /enlace-node_modules/);
  } finally {
    ctx.cleanup();
  }
});

test("un solo runtime (solo Codex): toda la cadena va a Codex y su auditoría de la misma familia se acepta", async () => {
  const ctx = setup({}, {}, { FACTORY_RUNTIMES: "codex" });
  try {
    const { task, decision } = await ctx.orchestrator.enqueue({ ...hard, role: "impl_repetitive" });
    assert.equal(decision.action, "assign");
    assert.equal(task.assignedRuntime, "codex");
    assert.equal(task.assignedModel, null, "modelo por defecto del CLI");
    const { done } = await deliver(ctx, task.id, "codex");
    assert.equal(done.review.assignedRuntime, "codex");
    const review = await ctx.orchestrator.next("codex");
    const verdict = await ctx.orchestrator.review(review.claimed!.task.id, "approved", "ok");
    assert.equal(verdict.independence, "broken");
    assert.equal(ctx.orchestrator.runtimeSettings().sameFamily.allowed, true);
    assert.equal((await ctx.orchestrator.integrate(task.id, { approve: true })).status, "integrated");
  } finally {
    ctx.cleanup();
  }
});

test("instalación parcial (Codex + Claude): un rol sin esos runtimes en su cadena usa su modelo por defecto", async () => {
  const ctx = setup({}, {}, { FACTORY_RUNTIMES: "codex,claude" });
  try {
    const { task, decision } = await ctx.orchestrator.enqueue({ ...hard, role: "impl_repetitive" });
    assert.equal(decision.action, "assign");
    assert.ok(["codex", "claude-code"].includes(task.assignedRuntime!));
    assert.equal(ctx.orchestrator.runtimeSettings().sameFamily.allowed, false, "con dos familias se sigue exigiendo independencia");
    const impl = (await ctx.orchestrator.enqueue({ ...hard, title: "difícil", filesAllowed: ["src/b.txt"] })).task;
    assert.equal(impl.assignedRuntime, "claude-code", "los roles cubiertos conservan la matriz");
  } finally {
    ctx.cleanup();
  }
});

test("auditor elegido: modelos gratuitos de OpenCode revisan (también trabajo difícil), salvo tareas sensibles", async () => {
  const ctx = setup({}, {}, { FACTORY_AUDITOR: "opencode:free" });
  try {
    const { task } = await ctx.orchestrator.enqueue({ ...hard, difficulty: "hard" });
    const { done } = await deliver(ctx, task.id, "claude-code");
    assert.equal(done.review.assignedRuntime, "opencode");
    assert.equal(done.review.assignedModel, "opencode/free-a");
    const sensitive = (await ctx.orchestrator.enqueue({ ...hard, title: "Validar sesión JWT", filesAllowed: ["src/pagos.txt"] })).task;
    const second = await deliver(ctx, sensitive.id, "claude-code", "src/pagos.txt");
    assert.notEqual(second.done.review.assignedRuntime, "opencode", "lo sensible no va a modelos que entrenan con los datos");
    assert.equal(second.done.review.assignedRuntime, "codex");
  } finally {
    ctx.cleanup();
  }
});

test("auditor y runtimes desde el contrato; nombres desconocidos se rechazan", async () => {
  const { resolveRuntimeSettings, parseRuntimeList, parseAuditorList } = await import("./orchestrator.js");
  assert.deepEqual(parseRuntimeList("claude, codex", "x"), ["claude-code", "codex"]);
  assert.throws(() => parseRuntimeList("grok", "x"), /runtime desconocido/);
  assert.deepEqual(parseRuntimeList("gemini,agy,antigravity", "x"), ["antigravity"]);
  assert.deepEqual(parseAuditorList(["claude:opus", "opencode:free"], "x"), ["claude-code:opus", "opencode:free:*"]);
  assert.throws(() => parseAuditorList("gpt", "x"), /auditor desconocido/);
  const fromContract = resolveRuntimeSettings(
    { integrationBranch: "main", gates: [], runtimes: ["claude-code"], auditor: ["codex"], allowSameFamilyAudit: false },
    { FACTORY_RUNTIMES: "codex", FACTORY_AUDITOR: "opencode:free:*" },
    ["opencode"],
  );
  assert.deepEqual(fromContract.enabled, ["claude-code"]);
  assert.deepEqual(fromContract.auditor, ["codex"]);
  assert.equal(fromContract.sameFamily.allowed, false, "el contrato manda aunque haya un solo runtime");
  const detected = resolveRuntimeSettings({ integrationBranch: "main", gates: [] }, {}, ["codex"]);
  assert.equal(detected.enabledSource, "detectados en el PATH");
  assert.equal(detected.sameFamily.allowed, true);
});


test("preferRuntime: el orquestador del dueño va primero en arquitectura", async () => {
  const { preferRuntime } = await import("./orchestrator.js");
  assert.deepEqual(preferRuntime(["antigravity:gemini-4-neon-high", "codex:gpt-6.1-sol", "claude-code:opus"], "claude-code"), ["claude-code:opus", "antigravity:gemini-4-neon-high", "codex:gpt-6.1-sol"]);
  assert.deepEqual(preferRuntime(["codex:gpt-6.1-sol"], "opencode"), ["opencode", "codex:gpt-6.1-sol"]);
});

// ---------------------------------------------------------------------------
// Revisión barata (10-12): sin IA para rutas del contrato, cupo real de la cuenta

test("reviewSkipPaths: una entrega solo de docs se aprueba sin revisor y sigue exigiendo el SHA", async () => {
  const ctx = setup({ reviewSkipPaths: ["docs/**"] });
  try {
    const { task } = await ctx.orchestrator.enqueue({ ...hard, title: "Guía", filesAllowed: ["docs/guia.md"] });
    const claimed = await ctx.orchestrator.claim(task.id, "claude-code", { force: true });
    await mkdir(join(claimed.worktree, "docs"), { recursive: true });
    writeFileSync(join(claimed.worktree, "docs/guia.md"), "# Guía\n");
    await fillHandoff(claimed.worktree, task.id);
    const done = await ctx.orchestrator.done(task.id);
    assert.equal(done.decision, null);
    assert.equal(done.review.status, "integrated");
    const approval = await ctx.orchestrator.currentApproval(done.task);
    assert.equal(approval.ok, true);
    const events = await ctx.store.listEvents(task.id);
    const review = events.find((event) => event.kind === "review");
    assert.equal(review?.detail.skipped_ai, true);
    assert.equal(review?.detail.reviewer_family, "compuertas");
  } finally {
    ctx.cleanup();
  }
});

test("reviewSkipPaths: si algo cae fuera de los globs, la revisión de IA se encola como siempre", async () => {
  const ctx = setup({ reviewSkipPaths: ["docs/**"] });
  try {
    const { task } = await ctx.orchestrator.enqueue(hard);
    const { done } = await deliver(ctx, task.id, "claude-code");
    assert.notEqual(done.decision, null);
    assert.equal(done.review.status, "queued");
  } finally {
    ctx.cleanup();
  }
});

test("cupo real: Codex por encima del tope semanal pasa a cooling_down hasta la renovación y no toma tareas", async () => {
  const ctx = setup();
  try {
    const renueva = new Date(START.getTime() + 3 * 86_400_000);
    const state = await ctx.orchestrator.syncCupoReal("codex", [
      { nombre: "5h", usado: 10, renueva: new Date(START.getTime() + 3_600_000) },
      { nombre: "semanal", usado: 99, renueva },
    ]);
    assert.equal(state?.status, "cooling_down");
    assert.equal(state?.resumeAt?.getTime(), renueva.getTime());
    assert.match(state?.note ?? "", /semanal 99%/);
    const next = await ctx.orchestrator.next("codex");
    assert.equal(next.claimed, null);
    // Una lectura posterior por debajo del tope no desbloquea (el uso solo baja al renovarse).
    assert.equal(await ctx.orchestrator.syncCupoReal("codex", [{ nombre: "semanal", usado: 5, renueva }]), null);
  } finally {
    ctx.cleanup();
  }
});

test("reviewSkipPaths: mover un archivo de fuera a docs/ no se salta la revisión (renombre = borrar + crear)", async () => {
  const ctx = setup({ reviewSkipPaths: ["docs/**"] });
  try {
    const { task } = await ctx.orchestrator.enqueue({ ...hard, title: "Mover", filesAllowed: ["README.md", "docs/**"] });
    const claimed = await ctx.orchestrator.claim(task.id, "claude-code", { force: true });
    await mkdir(join(claimed.worktree, "docs"), { recursive: true });
    execFileSync("git", ["-C", claimed.worktree, "mv", "README.md", "docs/README.md"]);
    execFileSync("git", ["-C", claimed.worktree, "commit", "-q", "--no-verify", "-m", "mover"]);
    await fillHandoff(claimed.worktree, task.id);
    const done = await ctx.orchestrator.done(task.id);
    assert.notEqual(done.decision, null, "README.md borrado no es docs/**: necesita revisión");
    assert.equal(done.review.status, "queued");
  } finally {
    ctx.cleanup();
  }
});

test("reviewSkipPaths: nombres con acentos, espacios o « -> » se leen enteros (git -z)", async () => {
  const ctx = setup({ reviewSkipPaths: ["docs/**"] });
  try {
    const { task } = await ctx.orchestrator.enqueue({ ...hard, title: "Guías", filesAllowed: ["docs/**"] });
    const claimed = await ctx.orchestrator.claim(task.id, "claude-code", { force: true });
    await mkdir(join(claimed.worktree, "docs"), { recursive: true });
    // Sin -z, git status los mostraría entre comillas con escapes ("docs/gu\303\255a.md") o partidos por « -> ».
    writeFileSync(join(claimed.worktree, "docs/guía de uso.md"), "# Guía\n");
    writeFileSync(join(claimed.worktree, "docs/a -> b.md"), "# Flecha\n");
    await fillHandoff(claimed.worktree, task.id);
    const done = await ctx.orchestrator.done(task.id);
    assert.equal(done.decision, null, "solo docs/**: aprobada sin revisión de IA");
    assert.equal(done.review.status, "integrated");
    const files = execFileSync("git", ["-C", claimed.worktree, "show", "--name-only", "-z", "--format=", "HEAD"], { encoding: "utf8" }).split("\0").filter(Boolean);
    assert.ok(files.includes("docs/guía de uso.md") && files.includes("docs/a -> b.md"), files.join(", "));
    // La integración revisa el alcance con las mismas rutas: no las ve «fuera de alcance».
    const merged = await ctx.orchestrator.integrate(task.id, { approve: true });
    assert.equal(merged.status, "integrated");
    assert.equal(readFileSync(join(ctx.repo, "docs/guía de uso.md"), "utf8"), "# Guía\n");
  } finally {
    ctx.cleanup();
  }
});

test("alcance: una entrega con más de 64 KB de rutas se revisa entera (sin recorte)", async () => {
  const ctx = setup({ reviewSkipPaths: ["docs/**"] });
  try {
    const { task } = await ctx.orchestrator.enqueue({ ...hard, title: "Muchas", filesAllowed: ["docs/**"] });
    const claimed = await ctx.orchestrator.claim(task.id, "claude-code", { force: true });
    await mkdir(join(claimed.worktree, "docs"), { recursive: true });
    for (let i = 0; i < 700; i++) writeFileSync(join(claimed.worktree, `docs/${String(i).padStart(4, "0")}-${"n".repeat(100)}.md`), "x\n");
    await fillHandoff(claimed.worktree, task.id);
    const done = await ctx.orchestrator.done(task.id);
    assert.equal(done.decision, null, "todo en docs/**: sin «salida recortada» fuera de alcance");
  } finally {
    ctx.cleanup();
  }
});

test("headless: una entrega con archivos fuera de alcance cuenta como intento fallido y no se queda reclamada", async () => {
  // Smoke de Qwen (11-12): el modelo creó `two.txt` en vez de `dos.txt`; done()
  // lanzaba, la tarea quedaba `claimed` sin sumar intentos y el servicio la
  // retomaba sin fin.
  const fuera = {
    exitCode: 0,
    output: "Listo",
    effect: async (worktree: string) => {
      await mkdir(join(worktree, "src"), { recursive: true });
      await writeFile(join(worktree, "src/a.txt"), "hola\n");
      await writeFile(join(worktree, "otro.txt"), "fuera\n");
    },
  };
  const opencode = new FakeAdapter([fuera, fuera], { id: "opencode", family: "other" });
  const ctx = setup({}, { opencode });
  try {
    const { task } = await ctx.orchestrator.enqueue({ ...hard, role: "impl_repetitive", difficulty: "easy", runtimePreference: ["opencode:free:*"] });
    const first = await ctx.orchestrator.runHeadless("opencode", { maxAttempts: 2 });
    assert.equal(first.status, "failed");
    const mid = await ctx.store.getTask(task.id);
    assert.equal(mid?.attempts, 1);
    const claim = await ctx.store.activeClaim(task.id);
    assert.ok(claim, "sigue reclamada para reintentar");
    assert.equal(existsSync(join(claim.worktree, "otro.txt")), false, "lo de fuera se retira del worktree (queda copia en _rescate)");
    const fallo = (await ctx.store.listEvents(task.id)).find((e) => e.kind === "headless_failed");
    assert.match(String((fallo?.detail as { reason?: string })?.reason), /fuera de alcance: otro\.txt/);
    assert.ok(existsSync(join(ctx.repo, "..", "wt", "_rescate")), "copia de rescate");

    const second = await ctx.orchestrator.runHeadless("opencode", { maxAttempts: 2 });
    assert.equal(second.status, "blocked");
    const after = await ctx.store.getTask(task.id);
    assert.equal(after?.status, "blocked");
    assert.equal(after?.attempts, 2);
    assert.equal(await ctx.store.activeClaim(task.id), null, "bloqueada libera el worktree");
    assert.equal(opencode.calls.length, 2);
  } finally {
    ctx.cleanup();
  }
});

test("headless: si la limpieza de una entrega rechazada falla, el intento cuenta igual", async () => {
  // Revisión gratis (11-12): si checkpoint o git fallan (git bloqueado, disco lleno),
  // la excepción escapaba y la tarea volvía al bucle sin sumar intento.
  const fuera = {
    exitCode: 0,
    output: "Listo",
    effect: async (worktree: string) => {
      await mkdir(join(worktree, "src"), { recursive: true });
      await writeFile(join(worktree, "src/a.txt"), "hola\n");
      await writeFile(join(worktree, "otro.txt"), "fuera\n");
    },
  };
  const opencode = new FakeAdapter([fuera], { id: "opencode", family: "other" });
  const ctx = setup({}, { opencode });
  try {
    const { task } = await ctx.orchestrator.enqueue({ ...hard, role: "impl_repetitive", difficulty: "easy", runtimePreference: ["opencode:free:*"] });
    const orchestrator = ctx.orchestrator as unknown as { checkpoint: () => Promise<never> };
    orchestrator.checkpoint = async () => {
      throw new Error("disco lleno");
    };
    const result = await ctx.orchestrator.runHeadless("opencode", { maxAttempts: 1 });
    assert.equal(result.status, "blocked");
    assert.equal((await ctx.store.getTask(task.id))?.attempts, 1);
    assert.equal(await ctx.store.activeClaim(task.id), null);
    const fallo = (await ctx.store.listEvents(task.id)).find((e) => e.kind === "headless_failed");
    assert.match(String((fallo?.detail as { cleanupError?: string })?.cleanupError), /disco lleno/);
  } finally {
    ctx.cleanup();
  }
});
