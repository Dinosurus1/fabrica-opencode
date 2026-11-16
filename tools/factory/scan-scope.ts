/**
 * Alcance de los hallazgos de seguridad: código publicable o archivo local.
 *
 * Qué hace: clasifica la ruta de un hallazgo según si está en el índice de git
 * o pendiente de commit (publicable) o solo en archivos ignorados (local), y
 * decide qué hallazgos bloquean según la política del perfil.
 *
 * Regla de seguridad: si no se puede construir el conjunto publicable, se
 * devuelve `null` y quien llama debe tratar todos los hallazgos como
 * publicables (bloquear), nunca al revés.
 */

export type FindingScope = "publishable" | "local";
export type LocalFindingsPolicy = "block" | "report";

/** Normaliza una ruta de hallazgo: separador `/`, sin `./` y sin espacios. */
export function normalizeFindingPath(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

/** Conjunto de rutas publicables: índice + cambios pendientes (incluidos `??`). */
export function publishablePaths(input: {
  tracked: readonly string[];
  pending: readonly string[];
}): Set<string> {
  const paths = new Set<string>();
  for (const file of [...input.tracked, ...input.pending]) {
    const normalized = normalizeFindingPath(file);
    if (normalized) paths.add(normalized);
  }
  return paths;
}

/** Alcance de un hallazgo. Un archivo ignorado no está en el conjunto. */
export function classifyFinding(file: string, publishable: ReadonlySet<string>): FindingScope {
  const normalized = normalizeFindingPath(file);
  if (!normalized) return "local";
  return publishable.has(normalized) ? "publishable" : "local";
}

/** Política del perfil; por defecto todo bloquea (sin reducción silenciosa). */
export function parseLocalFindingsPolicy(value: unknown): LocalFindingsPolicy {
  return value === "report" ? "report" : "block";
}

/**
 * Cambio de alcance solicitado en el perfil. Cambiar el alcance reduce lo que
 * bloquea, así que exige `confirmed` y, en la tool, una autorización humana.
 */
export function scanScopeChange(input: {
  current?: unknown;
  requested?: unknown;
  confirmed?: unknown;
}): { ok: boolean; changed: boolean; next: LocalFindingsPolicy; reason?: string } {
  const current = parseLocalFindingsPolicy(input.current);
  if (input.requested === undefined) return { ok: true, changed: false, next: current };
  if (input.requested !== "block" && input.requested !== "report") {
    return {
      ok: false,
      changed: false,
      next: current,
      reason: "security.local_findings debe ser 'block' o 'report'.",
    };
  }
  const next = input.requested;
  if (next === current) return { ok: true, changed: false, next };
  if (input.confirmed !== true) {
    return {
      ok: false,
      changed: true,
      next: current,
      reason:
        "Cambiar el alcance de los hallazgos locales reduce lo que bloquea: requiere aprobación humana explícita (confirmed=true y el permiso factory.scan_scope).",
    };
  }
  return { ok: true, changed: true, next };
}

/**
 * Hallazgos que bloquean: todos, o solo los publicables cuando la política es
 * `report`. Un archivo local nunca bloquea en `report`; uno publicable, siempre.
 */
export function blockingFindings<T extends { scope: FindingScope; severity: string }>(
  findings: readonly T[],
  policy: LocalFindingsPolicy,
  blockingSeverities: ReadonlySet<string>,
): T[] {
  return findings.filter(
    (finding) =>
      (policy === "block" || finding.scope === "publishable") &&
      blockingSeverities.has(finding.severity),
  );
}

/**
 * Analiza la salida NUL-separada de `git status --porcelain -z`.
 * Cada entrada es `XY ruta`; en renombrados/copias la ruta origen va como
 * token propio, sin prefijo.
 */
export function parseGitStatusZ(output: string): string[] {
  const paths: string[] = [];
  const tokens = output.split("\0");
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    const status = token.slice(0, 2);
    const hasPrefix = token.length > 3 && token[2] === " ";
    if (!hasPrefix) {
      // Ruta origen de un renombrado/copia: cuenta como pendiente también.
      paths.push(token);
      continue;
    }
    paths.push(token.slice(3));
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      index += 1;
      if (tokens[index]) paths.push(tokens[index]);
    }
  }
  return paths;
}
