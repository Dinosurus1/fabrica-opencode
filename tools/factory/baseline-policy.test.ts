/**
 * Pruebas de la política de línea base: sin confirmación explícita no se guarda,
 * sin aprobación verificable no se enmascara deuda, y el estado nunca miente.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertBaselineApproval,
  baselineApprovalRecord,
  baselineMasksDebt,
  baselineRequestGuard,
  baselineRunStatus,
  isBaselineApproved,
} from "./baseline-policy.js";

test("el modo check no exige confirmación", () => {
  assert.equal(baselineRequestGuard({ mode: "check" }).ok, true);
  assert.equal(baselineRequestGuard({ mode: undefined }).ok, true);
});

test("el modo baseline exige confirmed=true", () => {
  const denied = baselineRequestGuard({ mode: "baseline" });
  assert.equal(denied.ok, false);
  assert.match(String(denied.reason), /aprobación humana/i);

  assert.equal(baselineRequestGuard({ mode: "baseline", confirmed: false }).ok, false);
  assert.equal(baselineRequestGuard({ mode: "baseline", confirmed: "true" }).ok, false);
  assert.equal(baselineRequestGuard({ mode: "baseline", confirmed: true }).ok, true);
});

test("una baseline con aprobación completa se reconoce", () => {
  const baseline = {
    saved_at: "2026-11-16T10:00:00.000Z",
    approval: baselineApprovalRecord("2026-11-16T10:00:00.000Z"),
    gates: {},
  };
  assert.equal(isBaselineApproved(baseline), true);
});

test("una baseline antigua o manipulada no enmascara deuda", () => {
  assert.equal(isBaselineApproved(null), false);
  assert.equal(isBaselineApproved({}), false);
  assert.equal(isBaselineApproved({ approval: null }), false);
  assert.equal(isBaselineApproved({ approval: { confirmed: true } }), false);
  assert.equal(isBaselineApproved({ approval: { confirmed: true, via: "agent" } }), false);
  assert.equal(isBaselineApproved({ approval: { confirmed: "yes", via: "permission", at: "2026-11-16T10:00:00Z" } }), false);
  assert.equal(isBaselineApproved({ approval: { confirmed: true, via: "permission", at: "ayer" } }), false);
});

test("la capa de datos rechaza una baseline sin aprobación", () => {
  assert.throws(() => assertBaselineApproval({ saved_at: "2026-11-16T10:00:00Z", gates: {} }), /aprobación humana/i);
  assert.throws(
    () => assertBaselineApproval({ approval: { confirmed: true, via: "agent", at: "2026-11-16T10:00:00Z" } }),
    /aprobación humana/i,
  );
  assert.doesNotThrow(() => assertBaselineApproval({ approval: baselineApprovalRecord("2026-11-16T10:00:00Z") }));
});

test("el estado de la ejecución de baseline no oculta fallos ni errores", () => {
  assert.equal(baselineRunStatus([{ status: "pass" }, { status: "skipped" }]), "pass");
  assert.equal(baselineRunStatus([{ status: "pass" }, { status: "fail" }]), "fail");
  assert.equal(baselineRunStatus([{ status: "pass" }, { status: "error" }]), "fail");
  assert.equal(baselineRunStatus([]), "pass");
});

test("una baseline aprobada no enmascara bloqueantes fuera del recorte", () => {
  assert.equal(baselineMasksDebt({ approved: true, debtOnly: true, blockingDebt: 6 }), true);
  assert.equal(
    baselineMasksDebt({ approved: true, debtOnly: true, blockingCount: 6, blockingDebt: 6 }),
    true,
  );
  assert.equal(
    baselineMasksDebt({ approved: true, debtOnly: true, blockingCount: 7, blockingDebt: 6 }),
    false,
  );
  assert.equal(
    baselineMasksDebt({ approved: true, debtOnly: true, blockingCount: 1, blockingDebt: 0 }),
    false,
  );
  assert.equal(baselineMasksDebt({ approved: false, debtOnly: true, blockingDebt: 6 }), false);
  assert.equal(baselineMasksDebt({ approved: true, debtOnly: false, blockingDebt: 6 }), false);
});
