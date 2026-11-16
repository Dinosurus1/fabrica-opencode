/**
 * Pruebas del alcance de hallazgos: publicable (índice o pendiente) frente a
 * archivo local ignorado, y de la política que decide qué bloquea.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  blockingFindings,
  classifyFinding,
  normalizeFindingPath,
  parseGitStatusZ,
  parseLocalFindingsPolicy,
  publishablePaths,
  scanScopeChange,
} from "./scan-scope.js";

test("normaliza rutas de hallazgos", () => {
  assert.equal(normalizeFindingPath("./tools/factory/exec.ts"), "tools/factory/exec.ts");
  assert.equal(normalizeFindingPath("tools\\factory\\exec.ts"), "tools/factory/exec.ts");
  assert.equal(normalizeFindingPath("  ui/src/App.tsx  "), "ui/src/App.tsx");
});

test("clasifica índice y pendientes como publicables", () => {
  const publishable = publishablePaths({
    tracked: ["tools/factory/exec.ts", "ui/src/App.tsx"],
    pending: ["ui/src/new.ts", "./tools/factory/scan-scope.ts"],
  });
  assert.equal(classifyFinding("tools/factory/exec.ts", publishable), "publishable");
  assert.equal(classifyFinding("./ui/src/new.ts", publishable), "publishable");
  assert.equal(classifyFinding("service.json", publishable), "local");
  assert.equal(classifyFinding("backups/x/packs/default.yml", publishable), "local");
  assert.equal(classifyFinding("", publishable), "local");
});

test("la política por defecto bloquea también lo local", () => {
  assert.equal(parseLocalFindingsPolicy(undefined), "block");
  assert.equal(parseLocalFindingsPolicy("block"), "block");
  assert.equal(parseLocalFindingsPolicy("otra-cosa"), "block");
  assert.equal(parseLocalFindingsPolicy("report"), "report");
});

test("solo lo publicable bloquea en modo report", () => {  const findings = [
    { scope: "publishable" as const, severity: "high" },
    { scope: "publishable" as const, severity: "medium" },
    { scope: "local" as const, severity: "high" },
  ];
  const severe = new Set(["critical", "high"]);
  assert.deepEqual(
    blockingFindings(findings, "block", severe).map((finding) => finding.severity),
    ["high", "high"],
  );
  assert.deepEqual(
    blockingFindings(findings, "report", severe).map((finding) => finding.scope),
    ["publishable"],
  );
  assert.equal(blockingFindings(findings, "report", new Set()).length, 0);
});

test("interpreta git status -z, incluidos renombrados", () => {
  const output = " M tools/factory/exec.ts\u0000?? ui/src/new.ts\u0000R  tools/nuevo.ts\u0000tools/viejo.ts\u0000";
  assert.deepEqual(parseGitStatusZ(output), [
    "tools/factory/exec.ts",
    "ui/src/new.ts",
    "tools/nuevo.ts",
    "tools/viejo.ts",
  ]);
});

test("reducir el alcance exige confirmación explícita", () => {
  assert.deepEqual(scanScopeChange({ current: "block", requested: "report" }), {
    ok: false,
    changed: true,
    next: "block",
    reason: expectReason(),
  });
  assert.equal(scanScopeChange({ current: "block", requested: "report", confirmed: true }).ok, true);
  assert.equal(scanScopeChange({ current: "report", requested: "report" }).ok, true);
  assert.equal(scanScopeChange({ current: "block", requested: "otra" }).ok, false);
  assert.equal(scanScopeChange({ current: "block" }).changed, false);
});

function expectReason(): string {
  return (
    "Cambiar el alcance de los hallazgos locales reduce lo que bloquea: requiere aprobación humana explícita " +
    "(confirmed=true y el permiso factory.scan_scope)."
  );
}
