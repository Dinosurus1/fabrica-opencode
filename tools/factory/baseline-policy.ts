/**
 * Política de la línea base de calidad.
 *
 * Qué hace: decide si una petición de baseline está autorizada y si una línea
 * base guardada puede enmascarar deuda. Es lógica pura (sin E/S) para poder
 * probarla con `node --test`.
 *
 * Regla: una baseline solo puede marcar deuda como «no bloqueante» si guarda
 * una aprobación humana verificable. Una baseline antigua o escrita sin
 * aprobación no enmascara nada: se trata como fallo normal.
 */

export interface BaselineApproval {
  confirmed: true;
  /** La aprobación la concede el runtime de permisos, no el agente. */
  via: "permission";
  at: string;
}

export interface BaselineGuard {
  ok: boolean;
  reason?: string;
}

/**
 * Guarda de entrada de `run_gates`. Solo exige confirmación cuando se va a
 * escribir la línea base; el modo check no cambia.
 */
export function baselineRequestGuard(input: {
  mode?: unknown;
  confirmed?: unknown;
}): BaselineGuard {
  if (input.mode !== "baseline") return { ok: true };
  if (input.confirmed !== true) {
    return {
      ok: false,
      reason:
        "Guardar la línea base puede debilitar las compuertas. Pide aprobación humana explícita y repite con confirmed=true; " +
        "el sistema pedirá además la autorización `factory.baseline`.",
    };
  }
  return { ok: true };
}

/** Aprobación que se guarda dentro de la baseline cuando el humano autoriza. */
export function baselineApprovalRecord(at: string): BaselineApproval {
  return { confirmed: true, via: "permission", at };
}

/**
 * Guarda de última línea en la capa de datos: ninguna escritura de baseline sin
 * aprobación verificable. Así una tool nueva no puede saltarse la política.
 */
export function assertBaselineApproval(baseline: unknown): void {
  if (!isBaselineApproved(baseline)) {
    throw new Error(
      "La línea base no tiene una aprobación humana verificable (approval.via=permission); no se guarda.",
    );
  }
}

/**
 * Una baseline solo puede enmascarar deuda si tiene una aprobación completa.
 * Fail-closed: cualquier baseline sin aprobación (incluidas las antiguas) no
 * enmascara.
 */
export function isBaselineApproved(baseline: unknown): boolean {
  if (!baseline || typeof baseline !== "object" || Array.isArray(baseline)) return false;
  const approval = (baseline as { approval?: unknown }).approval;
  if (!approval || typeof approval !== "object" || Array.isArray(approval)) return false;
  const record = approval as Record<string, unknown>;
  return (
    record.confirmed === true &&
    record.via === "permission" &&
    typeof record.at === "string" &&
    Number.isFinite(Date.parse(record.at))
  );
}

/** Estado honesto de una ejecución de baseline: nunca «pass» si algo falló. */
export function baselineRunStatus(
  gates: ReadonlyArray<{ status?: unknown }>,
): "pass" | "fail" {
  const failed = gates.some((gate) => gate.status === "fail" || gate.status === "error");
  return failed ? "fail" : "pass";
}

/**
 * ¿La baseline puede marcar la deuda como no bloqueante?
 *
 * Exige aprobación, que la ejecución sea deuda pura y que **todos** los
 * hallazgos bloqueantes estén clasificados como deuda. Si `blockingCount`
 * (calculado sobre el conjunto completo) supera a los bloqueantes
 * efectivamente clasificados en el recorte, hay bloqueantes sin clasificar y no
 * se enmascara: fail-open cerrado.
 */
export function baselineMasksDebt(input: {
  approved: boolean;
  debtOnly: boolean;
  blockingCount?: number;
  blockingDebt: number;
  /**
   * Hallazgos del recorte marcados como deuda. Un fallo sin ninguno no tiene
   * evidencia de deuda: puede ser un error nuevo no parseado y no se enmascara.
   */
  debtFindings?: number;
  /** Estado de la compuerta; un `fail` sin hallazgos de deuda es sospechoso. */
  status?: string;
  /**
   * La compuerta recortó hallazgos: no se puede demostrar que los de fuera del
   * recorte sean deuda, así que no se enmascara (fail-closed).
   */
  truncated?: boolean;
}): boolean {
  if (!input.approved || !input.debtOnly) return false;
  if (input.truncated === true) return false;
  if (input.status === "fail" && (input.debtFindings ?? 0) === 0) return false;
  if (typeof input.blockingCount === "number" && input.blockingCount > input.blockingDebt) return false;
  return true;
}
