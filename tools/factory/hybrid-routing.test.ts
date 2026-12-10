import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionProfileWithAssignments, ModelRecord } from "./mam-db.js";
import { selectModel, isQuotaError, fallbackModelForRole, fallbackModelsForRole, type ModelSelectionInput } from "./model-selection.js";
import { formatModelRef, modelFamily, parseModelRef, sameFamily } from "./routing.js";

// Estas pruebas fijan los modelos de OpenCode Go; el juego gratis tiene las suyas en routing-presets.test.ts.
process.env.FACTORY_MODELOS = "go";

function model(overrides: Partial<ModelRecord> & Pick<ModelRecord, "providerId" | "modelId">): ModelRecord {
  return {
    name: overrides.modelId,
    family: null,
    type: "chat",
    status: "active",
    enabled: true,
    contextLimit: 200_000,
    inputLimit: null,
    outputLimit: null,
    costInput: null,
    costOutput: null,
    costCacheRead: null,
    costCacheWrite: null,
    pricingKind: "metered",
    capabilities: { tools: true },
    variants: [],
    authorized: true,
    prohibited: false,
    notes: null,
    lastSeenAt: "",
    createdAt: "",
    updatedAt: "",
    ...overrides,
  };
}

function profile(overrides: Partial<ExecutionProfileWithAssignments> = {}): ExecutionProfileWithAssignments {
  return {
    id: "profile-1",
    name: "test",
    description: null,
    mode: "manual",
    isDefault: false,
    policy: {},
    createdAt: "",
    updatedAt: "2026-11-17T00:00:00.000Z",
    assignments: [],
    ...overrides,
  };
}

function input(overrides: Partial<ModelSelectionInput> = {}): ModelSelectionInput {
  return {
    mam: {
      location: "/tmp/project",
      store: {
        listModels: async () => [],
        modelHistory: async () => [],
        getActiveProfileApplication: async () => null,
        getProfile: async () => null,
        getDefaultProfile: async () => null,
        getAppliedProfile: async () => null,
      },
    } as never,
    projectId: "project-1",
    projectDirectory: "/tmp/project",
    planId: "plan-1",
    task: {
      id: "task-1",
      difficulty: "medium",
      attempts: 0,
      riskFlags: [],
      filesOwned: [],
    } as never,
    role: "implementer",
    mode: "manual",
    agentId: "implementer",
    ...overrides,
  };
}

test("parseModelRef separa proveedor, modelo y variante", () => {
  assert.deepEqual(parseModelRef("openai/gpt-6.1-sol#medium"), {
    providerID: "openai",
    modelID: "gpt-6.1-sol",
    variant: "medium",
  });
  assert.equal(formatModelRef("openai", "gpt-6.1-sol", "high"), "openai/gpt-6.1-sol#high");
  assert.equal(modelFamily("opencode-go/gpt-6-luna#max"), "gpt");
});

test("la familia GPT se comparte entre proveedores y other no acredita independencia", () => {
  assert.equal(sameFamily("openai/gpt-6.1-sol", "opencode-go/gpt-6-luna"), true);
  assert.equal(sameFamily("openai/gpt-6.1-sol", "opencode-go/claude-haiku-5-5"), false);
  assert.equal(sameFamily("openai/gpt-6.1-sol", "custom/unknown-model"), true);
  assert.equal(sameFamily("custom/a", "custom/b"), true);
});

test("manual usa la asignación explícita, incluida una suscripción y su variante", async () => {
  const gpt = model({ providerId: "openai", modelId: "gpt-6.1-sol", pricingKind: "subscription" });
  const p = profile({
    assignments: [
      {
        profileId: "profile-1",
        agentId: "code-reviewer",
        providerId: "openai",
        modelId: "gpt-6.1-sol",
        variant: "medium",
        locked: true,
        maxCostUsd: null,
        tokenBudget: 80_000,
        priority: 0,
        createdAt: "",
        updatedAt: "",
      },
    ],
  });
  const selection = await selectModel(input({
    role: "code",
    agentId: "code-reviewer",
    authorModel: "opencode-go/deepseek-v4.1-flash",
    mam: {
      location: "/tmp/project",
      store: {
        listModels: async () => [gpt],
        modelHistory: async () => [],
        getActiveProfileApplication: async () => ({
          id: "app",
          profileId: "profile-1",
          projectId: "project-1",
          location: "/tmp/project",
          scope: "project",
          sessionId: null,
          profileRevision: "rev",
          approvalId: null,
          active: true,
          appliedAt: "",
          revokedAt: null,
          revokedBySession: null,
          metadata: {},
        }),
        getProfile: async () => p,
        getDefaultProfile: async () => p,
        getAppliedProfile: async () => null,
      },
    } as never,
  }));
  assert.equal(selection.model, "openai/gpt-6.1-sol#medium");
  assert.equal(selection.variant, "medium");
  assert.equal(selection.pricingKind, "subscription");
});

test("auto excluye suscripciones sin allowSubscription y las permite si el perfil lo declara", async () => {
  const gpt = model({ providerId: "openai", modelId: "gpt-6.1-sol", pricingKind: "subscription" });
  const go = model({ providerId: "opencode-go", modelId: "deepseek-v4.1-flash", pricingKind: "metered", costInput: 0.15, costOutput: 0.6 });
  const baseStore = {
    listModels: async () => [gpt, go],
    modelHistory: async () => [],
    getActiveProfileApplication: async () => null,
    getDefaultProfile: async () => profile({ mode: "auto", policy: {} }),
    getProfile: async () => null,
    getAppliedProfile: async () => null,
  };
  const without = await selectModel(input({
    mode: "auto",
    mam: { location: "/tmp/project", store: baseStore } as never,
  }));
  assert.equal(without.providerId, "opencode-go");

  const withSubscription = await selectModel(input({
    mode: "auto",
    mam: {
      location: "/tmp/project",
      store: {
        ...baseStore,
        getDefaultProfile: async () => profile({ mode: "auto", policy: { allowSubscription: true } }),
      },
    } as never,
  }));
  assert.equal(withSubscription.providerId, "openai");
  assert.equal(withSubscription.pricingKind, "subscription");
});

test("clasifica 429 y propone fallback Go", () => {
  assert.equal(isQuotaError(new Error("HTTP 429 Too Many Requests")), true);
  assert.equal(isQuotaError("usage limit reached"), true);
  assert.equal(isQuotaError("syntax error"), false);
  assert.equal(fallbackModelForRole("implementer"), "opencode-go/deepseek-v4.1-flash");
  assert.match(fallbackModelForRole("code", "openai/gpt-6.1-sol"), /^opencode-go\//);
});

test("cuando Go se agota: free del catálogo → ChatGPT solo si se permite → Claude solo verificado", () => {
  const free = ["opencode/free-a", "opencode/free-b"];
  const base = fallbackModelsForRole("implementer", "opencode-go/deepseek-v4.1-flash", "go_quota", { freeModels: free });
  assert.deepEqual(base, free);
  assert.ok(!base.some((model) => model.includes("claude")), "Claude no operativo fuera de la cadena por defecto");
  const hard = fallbackModelsForRole("implementer", "opencode-go/deepseek-v4.1-flash", "go_quota", {
    freeModels: free,
    allowSubscription: true,
  });
  assert.deepEqual(hard, [...free, "openai/gpt-6.1-sol#medium"]);
  const verified = fallbackModelsForRole("implementer", "opencode-go/deepseek-v4.1-flash", "go_quota", {
    allowSubscription: true,
    claudeVerified: true,
  });
  assert.equal(verified[0], "openai/gpt-6.1-sol#medium");
  assert.ok(verified.some((model) => model.startsWith("opencode/claude-")));
  assert.deepEqual(fallbackModelsForRole("implementer", "opencode-go/deepseek-v4.1-flash", "go_quota"), []);
  const chatgpt = fallbackModelsForRole("code", "openai/gpt-6.1-sol", "chatgpt_quota", { freeModels: free });
  assert.match(chatgpt[0]!, /^opencode-go\//);
  assert.ok(!chatgpt.some((model) => model.startsWith("opencode/claude-")));
});

test("el fallback de revisión excluye la familia del autor", () => {
  const reviews = fallbackModelsForRole("code", "opencode-go/claude-haiku-5-5", "go_quota", {
    freeModels: ["opencode/claude-free", "opencode/qwen-free"],
    claudeVerified: true,
  });
  assert.deepEqual(reviews, ["opencode/qwen-free"]);
});

test("modelInCatalog: proveedor sin conectar → false; catálogo ilegible → null", async () => {
  const { modelInCatalog } = await import("./routing.js");
  const catalog = [
    { providerID: "opencode", id: "deepseek-v4.1-flash-free" },
    { providerID: "ollama", modelID: "qwen4:35b-a3b-q4_K_M" },
  ];
  assert.equal(modelInCatalog(catalog, "opencode", "deepseek-v4.1-flash-free"), true);
  assert.equal(modelInCatalog({ data: catalog }, "ollama", "qwen4:35b-a3b-q4_K_M"), true);
  assert.equal(modelInCatalog(catalog, "opencode-go", "deepseek-v4.1-flash"), false);
  assert.equal(modelInCatalog(catalog, "opencode", "deepseek-v4.1-flash"), false);
  assert.equal(modelInCatalog([{ providerId: "openai", modelId: "gpt-6.1-sol" }], "openai", "gpt-6.1-sol"), true);
  assert.equal(modelInCatalog([], "opencode", "x"), false);
  assert.equal(modelInCatalog(null, "opencode", "x"), null);
  assert.equal(modelInCatalog({ nada: 1 }, "opencode", "x"), null);
});

test("agentModelFrom: modelo propio del agente o null", async () => {
  const { agentModelFrom } = await import("./routing.js");
  const agents = {
    data: [
      { id: "factory", model: { providerID: "opencode", id: "deepseek-v4.1-flash-free", variant: "max" } },
      { id: "plan" },
    ],
  };
  assert.deepEqual(agentModelFrom(agents, "factory"), { providerID: "opencode", id: "deepseek-v4.1-flash-free", variant: "max" });
  assert.equal(agentModelFrom(agents, "plan"), null);
  assert.equal(agentModelFrom(agents, "otro"), null);
  assert.equal(agentModelFrom(null, "factory"), null);
});
