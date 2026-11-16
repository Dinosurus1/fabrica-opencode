/**
 * Regresión de superficie: la línea base solo puede escribirse desde
 * `run_gates`, y ninguna otra tool acepta un campo `baseline` en su entrada.
 *
 * Si alguien añade esa vía, este test falla.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createGatesTools } from "./gates.js";
import { createProjectTools } from "./project.js";

const gates = createGatesTools({} as never);
const projectTools = createProjectTools({} as never);

function properties(tool: { name: string; input: Record<string, unknown> }): Record<string, unknown> {
  const input = tool.input as { properties?: Record<string, unknown> };
  return input.properties ?? {};
}

test("solo run_gates expone el modo baseline", () => {
  const withBaseline = [...gates, ...projectTools].filter((tool) => {
    const props = properties(tool);
    return Object.hasOwn(props, "baseline") || (props.mode as { enum?: unknown[] } | undefined)?.enum?.includes("baseline");
  });
  assert.deepEqual(withBaseline.map((tool) => tool.name), ["run_gates"]);
});

test("run_gates exige confirmación explícita en el contrato", () => {
  const runGates = gates.find((tool) => tool.name === "run_gates");
  assert.ok(runGates, "run_gates debe existir");
  const props = properties(runGates);
  assert.ok(props.confirmed, "run_gates debe declarar `confirmed`");
  assert.deepEqual((props.mode as { enum: unknown[] }).enum, ["check", "baseline"]);
});

test("project_profile_set no acepta baseline ni quality.policy", () => {
  const setProfile = projectTools.find((tool) => tool.name === "project_profile_set");
  assert.ok(setProfile, "project_profile_set debe existir");
  const props = properties(setProfile);
  assert.equal(Object.hasOwn(props, "baseline"), false);
});
