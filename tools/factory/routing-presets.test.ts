import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fallbackModelsForRole } from "./model-selection.js";
import { agentBrief, REVIEW_SEVERITY } from "./runtimes/handoff.js";
import { MODELS, MODELS_GO, MODELS_GRATIS, modelFamily, modelPreset, routeReview, sameFamily } from "./routing.js";

test("modelPreset: FACTORY_MODELOS manda, luego el archivo de modelos-agentes, y por defecto gratis", () => {
  const home = mkdtempSync(join(tmpdir(), "presets-"));
  try {
    assert.equal(modelPreset({ HOME: home }), "gratis");
    mkdirSync(join(home, ".config/factory"), { recursive: true });
    writeFileSync(join(home, ".config/factory/modelos"), "go\n");
    assert.equal(modelPreset({ HOME: home }), "go");
    assert.equal(modelPreset({ HOME: home, FACTORY_MODELOS: "gratis" }), "gratis");
    assert.equal(modelPreset({ HOME: home, FACTORY_MODELOS: "otra-cosa" }), "go");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("juego gratis: ningún modelo de Go y revisor siempre de otra familia que el autor", () => {
  const previo = process.env.FACTORY_MODELOS;
  process.env.FACTORY_MODELOS = "gratis";
  try {
    assert.equal(MODELS.orchestrator, MODELS_GRATIS.orchestrator);
    assert.ok(Object.values(MODELS_GRATIS).every((ref) => !ref.startsWith("opencode-go/")));
    for (const author of Object.values(MODELS_GRATIS)) {
      for (const role of ["security", "code", "qa", "plan"] as const) {
        const reviewer = routeReview(author, role);
        if (modelFamily(author) !== "other") assert.equal(sameFamily(author, reviewer), false, `${role} de ${author} → ${reviewer}`);
      }
    }
    process.env.FACTORY_MODELOS = "go";
    assert.equal(MODELS.orchestrator, MODELS_GO.orchestrator);
  } finally {
    if (previo === undefined) delete process.env.FACTORY_MODELOS;
    else process.env.FACTORY_MODELOS = previo;
  }
});

test("prompt de revisión: criterio de severidad P1/P2 y ronda de verificación", () => {
  const parent = { id: "11111111-aaaa", title: "Algo", acceptance: "ok", filesAllowed: ["a.ts"], branch: "factory/rt/111", baseRef: "main" };
  const review = { ...parent, id: "22222222-bbbb", role: "review", assignedModel: null, assignedRuntime: "codex", independence: "ok" };
  const brief = agentBrief({ task: review as never, reviewOfTask: parent as never, worktree: "/w", runtime: "codex", headless: true });
  for (const line of REVIEW_SEVERITY) assert.ok(brief.includes(line.trim()));
  assert.match(brief, /no explores el resto del repositorio/);
});

test("fallback del implementer: otra familia que el modelo que falló, también en el juego gratis", () => {
  const previo = process.env.FACTORY_MODELOS;
  try {
    for (const juego of ["gratis", "go"] as const) {
      process.env.FACTORY_MODELOS = juego;
      const primero = fallbackModelsForRole("implementer", MODELS.implementer, "other")[0]!;
      assert.equal(sameFamily(primero, MODELS.implementer), false, `${juego}: ${MODELS.implementer} → ${primero}`);
    }
    process.env.FACTORY_MODELOS = "go";
    assert.equal(fallbackModelsForRole("implementer", MODELS_GO.implementer, "other")[0], MODELS_GO.orchestrator, "Go: sigue siendo el orquestador");
  } finally {
    if (previo === undefined) delete process.env.FACTORY_MODELOS;
    else process.env.FACTORY_MODELOS = previo;
  }
});
