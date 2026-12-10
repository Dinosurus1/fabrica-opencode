/**
 * review_run ante cuota agotada: un único reintento por rol con un modelo de
 * otra familia, registrado en el execution log y con su propia reserva de
 * presupuesto (sin coste duplicado silencioso). Usa dobles en memoria; no
 * arranca OpenCode ni toca bases de datos.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ModelRecord } from "./mam-db.js";
import { createSubtaskTools } from "./subtasks.js";

// Estas pruebas fijan los modelos de OpenCode Go; el juego gratis tiene las suyas en routing-presets.test.ts.
process.env.FACTORY_MODELOS = "go";

const PLAN = "11111111-1111-4111-8111-111111111111";
const TASK = "22222222-2222-4222-8222-222222222222";
const GATE = "33333333-3333-4333-8333-333333333333";

function model(providerId: string, modelId: string, pricingKind: ModelRecord["pricingKind"]): ModelRecord {
  return {
    providerId,
    modelId,
    name: modelId,
    family: null,
    type: "chat",
    status: "active",
    enabled: true,
    contextLimit: 200_000,
    inputLimit: null,
    outputLimit: null,
    costInput: pricingKind === "metered" ? 0.1 : 0,
    costOutput: pricingKind === "metered" ? 0.2 : 0,
    costCacheRead: null,
    costCacheWrite: null,
    pricingKind,
    capabilities: { tools: true },
    variants: [],
    authorized: true,
    prohibited: false,
    notes: null,
    lastSeenAt: "",
    createdAt: "",
    updatedAt: "",
  };
}

interface Harness {
  calls: Array<{ method: string; args: unknown[] }>;
  sessions: Array<{ id: string; model: string }>;
  run(): Promise<unknown>;
  cleanup(): void;
}

function harness(failingProviders: Set<string>): Harness {
  const home = mkdtempSync(join(tmpdir(), "review-retry-"));
  const previousHome = process.env.HOME;
  // worktreeRoot() usa homedir(): el worktree de prueba vive en un HOME temporal.
  process.env.HOME = home;
  const worktree = join(home, ".local", "share", "opencode", "worktrees", "demo", "task");
  mkdirSync(worktree, { recursive: true });

  const calls: Harness["calls"] = [];
  const sessions: Harness["sessions"] = [];
  const catalog = [
    model("opencode-go", "glm-5.3-flash", "metered"),
    model("opencode", "qwen-coder-free", "free"),
  ];
  const profile = {
    id: "p1",
    name: "test",
    description: null,
    mode: "manual",
    isDefault: true,
    policy: {},
    createdAt: "",
    updatedAt: "",
    assignments: [
      {
        profileId: "p1",
        agentId: "code-reviewer",
        providerId: "opencode-go",
        modelId: "glm-5.3-flash",
        variant: null,
        locked: true,
        maxCostUsd: null,
        tokenBudget: null,
        priority: 0,
        createdAt: "",
        updatedAt: "",
      },
    ],
  };
  let executions = 0;
  const known: Record<string, (...args: any[]) => unknown> = {
    listModels: (filter: { providerId?: string } = {}) =>
      catalog.filter((item) => !filter.providerId || item.providerId === filter.providerId),
    modelHistory: () => [],
    getActiveProfileApplication: () => null,
    getProfile: () => profile,
    getDefaultProfile: () => profile,
    getAppliedProfile: () => null,
    listExecutions: () => [],
    startExecution: () => `exec-${++executions}`,
    ensureBudget: (input: { scope: string }) => ({ key: `${input.scope}:test` }),
    reserveBudget: () => ({ ok: true, updated: 0, total: 0, inserted: 1 }),
    budgetUsage: () => [],
    modelPrice: () => null,
    executionPercentile: () => ({ runs: 0, p90WeightedTokens: null, p90CostUsd: null }),
    priceVersion: () => "v1",
  };
  const store = new Proxy(
    {},
    {
      get(_target, prop: string) {
        return async (...args: unknown[]) => {
          calls.push({ method: prop, args });
          return known[prop] ? known[prop]!(...args) : null;
        };
      },
    },
  );
  const task = {
    id: TASK,
    planId: PLAN,
    taskId: "tt-1",
    phase: 1,
    title: "Tarea",
    description: "",
    acceptanceCriteria: "ok",
    difficulty: "medium",
    assignee: "implementer",
    model: "opencode-go/deepseek-v4.1-flash",
    filesOwned: ["src/a.ts"],
    riskFlags: [],
    parallelizable: true,
    dependsOn: [],
    status: "review",
    worktree,
    branch: "factory/x",
    attempts: 0,
    result: {},
  };
  const runtime = {
    session: {
      create: async (input: { model: { providerID: string; id: string } }) => {
        const id = `s${sessions.length + 1}`;
        sessions.push({ id, model: `${input.model.providerID}/${input.model.id}` });
        return { id };
      },
      prompt: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions.find((item) => item.id === sessionID)!;
        if (failingProviders.has(session.model.split("/")[0]!)) {
          throw new Error("429 Too Many Requests: rate limit exceeded");
        }
      },
      wait: async () => undefined,
      interrupt: async () => undefined,
    },
  };
  const tools = createSubtaskTools({
    db: new Proxy(
      {},
      {
        get(_t, prop: string) {
          return async () => {
            if (prop === "getGateRun") return { id: GATE, projectId: "proj", taskId: "tt-1", status: "pass", iteration: 1, gates: [], summary: "ok" };
            if (prop === "listReviews" || prop === "getReviewsForGate") return [];
            return null;
          };
        },
      },
    ) as never,
    planStore: new Proxy(
      {},
      {
        get(_t, prop: string) {
          return async () => {
            if (prop === "getPlan") return { id: PLAN, projectId: "proj" };
            if (prop === "getPlanTask") return task;
            return null;
          };
        },
      },
    ) as never,
    mam: { location: home, store } as never,
    resolveProject: async () => ({ projectId: "proj", directory: home, name: "demo" }),
    permission: { assert: async () => undefined },
    usage: { getSessionUsage: async () => null, getModelPrice: async () => null } as never,
    runtime,
  });
  const reviewRun = tools.find((tool) => tool.name === "review_run")!;
  return {
    calls,
    sessions,
    run: () =>
      reviewRun.execute(
        { plan_id: PLAN, task_id: TASK, gate_run_id: GATE, roles: ["code"], mode: "manual" },
        { sessionID: "parent" } as never,
      ),
    cleanup() {
      process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function methodCalls(h: Harness, method: string) {
  return h.calls.filter((call) => call.method === method);
}

test("revisión con 429: un único reintento con otra familia, registrado y con reserva propia", async () => {
  const h = harness(new Set(["opencode-go"]));
  try {
    await h.run();
    assert.deepEqual(
      h.sessions.map((s) => s.model),
      ["opencode-go/glm-5.3-flash", "opencode/qwen-coder-free"],
      "una sesión original y exactamente un reintento con el free del catálogo",
    );
    const started = methodCalls(h, "startExecution").map((c) => c.args[0] as Record<string, any>);
    assert.equal(started.length, 2);
    assert.equal(started[1]!.providerId, "opencode");
    assert.equal(started[1]!.metadata.fallback_retry, 1);
    assert.equal(started[1]!.metadata.fallback_from, "opencode-go/glm-5.3-flash");
    assert.match(started[1]!.metadata.fallback_reason, /429/);
    const finished = methodCalls(h, "finishExecution");
    const first = finished.find((c) => c.args[0] === "exec-1")!.args[1] as Record<string, any>;
    assert.equal(first.status, "quota_exhausted", "el intento fallido queda registrado como quota_exhausted");
    // Cada ejecución reserva su presupuesto; el intento fallido se liquida con uso 0.
    assert.equal(methodCalls(h, "reserveBudget").length, 2);
    const settled = methodCalls(h, "settleBudget").filter((c) => c.args[0] === "exec-1");
    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.args[1], 0);
    assert.equal(settled[0]!.args[2], 0);
  } finally {
    h.cleanup();
  }
});

test("si el reintento también agota cuota, no hay un tercer intento", async () => {
  const h = harness(new Set(["opencode-go", "opencode"]));
  try {
    const result = (await h.run()) as Record<string, unknown>;
    assert.equal(h.sessions.length, 2, "máximo un reintento");
    assert.equal(methodCalls(h, "startExecution").length, 2);
    assert.match(JSON.stringify(result), /Cuota agotada durante la revisión/);
    const statuses = methodCalls(h, "finishExecution").map((c) => (c.args[1] as Record<string, any>).status);
    assert.deepEqual(statuses.sort(), ["quota_exhausted", "quota_exhausted"]);
  } finally {
    h.cleanup();
  }
});
