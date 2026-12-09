/**
 * Guarda de arranque de la memoria (plugin opencode-memory y puente de la fábrica).
 *
 * Sin `config.json` ni `databaseUrl` explícito el plugin no arranca: antes caía
 * por defecto en la base real `opencode_memory` con `autoCapture: true`, y como
 * `config.json` está en `.gitignore`, cualquier worktree o clon nuevo escribía
 * en producción. La base real solo se acepta con `allowProductionDatabase: true`
 * explícito en la configuración.
 *
 * No accede a disco, red ni base de datos.
 */

export const PRODUCTION_DATABASE = "opencode_memory";

export type StartupDecision =
  | { ok: true; options: Record<string, unknown>; databaseName: string }
  | { ok: false; reason: string };

export function databaseNameOf(url: string): string | null {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, "")) || null;
  } catch {
    return null;
  }
}

export function resolveStartupOptions(
  fileOptions: Record<string, unknown> | null,
  ctxOptions: Record<string, unknown> | null,
  env: NodeJS.ProcessEnv = process.env,
): StartupDecision {
  const merged: Record<string, unknown> = { ...(fileOptions ?? {}), ...(ctxOptions ?? {}) };
  const explicit = typeof merged.databaseUrl === "string" && merged.databaseUrl.trim() ? merged.databaseUrl.trim() : null;
  const databaseUrl = explicit ?? (env.OPENCODE_MEMORY_DATABASE_URL?.trim() || null);
  if (!databaseUrl) {
    return {
      ok: false,
      reason: "sin config.json ni databaseUrl explícito: el plugin de memoria no arranca (no hay base por defecto).",
    };
  }
  const databaseName = databaseNameOf(databaseUrl);
  if (!databaseName) return { ok: false, reason: "databaseUrl no es una URL PostgreSQL válida." };
  if (databaseName === PRODUCTION_DATABASE && merged.allowProductionDatabase !== true) {
    return {
      ok: false,
      reason: `databaseUrl apunta a ${PRODUCTION_DATABASE} (producción) sin allowProductionDatabase: true; el plugin no arranca.`,
    };
  }
  return { ok: true, options: { ...merged, databaseUrl }, databaseName };
}
