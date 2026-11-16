/**
 * Pruebas del recorte de hallazgos en compuertas no-security.
 *
 * Qué cubre: que el recorte a 20 no oculte que hubo más hallazgos. `run_gates`
 * usa `truncated` para impedir que una baseline aprobada enmascare un fallo
 * nuevo que caiga fuera de la presentación.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { extractFindings, extractFindingsDetailed, FINDINGS_LIMIT } from "./checks.js";

function diagnostics(count: number): string {
  return Array.from(
    { length: count },
    (_, index) => `src/file${index}.ts:1:1: error TS1000: fallo ${index}`,
  ).join("\n");
}

test("veinte hallazgos caben sin marcar truncado", () => {
  const detailed = extractFindingsDetailed(diagnostics(FINDINGS_LIMIT), "/repo");
  assert.equal(detailed.total, FINDINGS_LIMIT);
  assert.equal(detailed.findings.length, FINDINGS_LIMIT);
  assert.equal(detailed.truncated, false);
});

test("más de veinte marca truncado y conserva el total real", () => {
  const detailed = extractFindingsDetailed(diagnostics(FINDINGS_LIMIT + 5), "/repo");
  assert.equal(detailed.total, FINDINGS_LIMIT + 5);
  assert.equal(detailed.findings.length, FINDINGS_LIMIT);
  assert.equal(detailed.truncated, true);
});

test("extractFindings mantiene el comportamiento recortado", () => {
  const findings = extractFindings(diagnostics(FINDINGS_LIMIT + 5), "/repo");
  assert.equal(findings.length, FINDINGS_LIMIT);
});
