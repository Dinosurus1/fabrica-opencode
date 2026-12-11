/**
 * Modelos gratuitos que la cola puede usar de verdad (`opencode:free:*`).
 *
 * El catálogo de la base de la cola (`factory_models`) solo cambia cuando
 * alguien lo sincroniza, y el plugin sincroniza el suyo en otra base: el de la
 * cola llevaba desde el 17-11 con modelos gratuitos ya retirados (11-12). Aquí
 * se cruza con lo que el worker de OpenCode ve ahora (`opencode models
 * --standalone` con su entorno aislado). Si esa lista no se puede obtener, se
 * usa el catálogo tal cual.
 */

import { homedir } from "node:os";
import { runArgv } from "../exec.js";
import { opencodeWorkerEnv } from "./adapters.js";
import { runtimeEnv } from "./service-cli.js";

export interface FreeCatalogRow {
  ref: string;
  /** Gratuito, habilitado, autorizado, no prohibido y con tools (lo que decide el dueño). */
  usable: boolean;
  /** La última sincronización no lo vio; la lista viva manda si existe. */
  missing: boolean;
}

/** `proveedor/modelo` por línea; ignora avisos y líneas vacías. */
export function parseOpencodeModels(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[\w.-]+\/\S+$/.test(line));
}

/**
 * Cruza el catálogo con la lista viva: quita lo que ya no existe, recupera lo
 * que una sincronización marcó `missing` pero sigue vivo y añade los
 * `opencode/*-free` nuevos que el catálogo aún no conoce. Lo que el dueño
 * deshabilitó o prohibió en el catálogo nunca vuelve por esta vía.
 */
export function mergeFreeModels(catalog: readonly FreeCatalogRow[], live: readonly string[] | null): string[] {
  if (!live) return catalog.filter((row) => row.usable && !row.missing).map((row) => row.ref);
  const usable = catalog.filter((row) => row.usable).map((row) => row.ref);
  const vivos = new Set(live);
  const conocidos = new Set(catalog.map((row) => row.ref));
  const out = usable.filter((ref) => vivos.has(ref));
  for (const ref of live) {
    if (!conocidos.has(ref) && /^opencode\/[^/]+-free$/.test(ref) && !out.includes(ref)) out.push(ref);
  }
  return out;
}

const CACHE_MS = 30 * 60_000;
/** Un fallo (sin red, credenciales) se reintenta pronto: mientras dura, manda el catálogo. */
const CACHE_FALLO_MS = 2 * 60_000;
let cache: { at: number; models: string[] | null } | null = null;

/** Lista viva del worker de OpenCode (30 min de caché); `null` si no se puede obtener. */
export async function liveOpencodeModels(env: NodeJS.ProcessEnv = process.env, now = Date.now()): Promise<string[] | null> {
  if (cache && now - cache.at < (cache.models ? CACHE_MS : CACHE_FALLO_MS)) return cache.models;
  let models: string[] | null = null;
  try {
    const result = await runArgv(["opencode", "models", "--standalone"], env.HOME || homedir(), 60_000, {
      env: opencodeWorkerEnv(runtimeEnv("opencode", env)),
      stdin: "ignore",
    });
    const parsed = result.exitCode === 0 ? parseOpencodeModels(result.stdout) : [];
    // Una lista vacía es un fallo (sin red, sin credenciales), no «no hay modelos».
    models = parsed.length > 0 ? parsed : null;
  } catch {
    models = null;
  }
  cache = { at: now, models };
  return models;
}

/** Solo para pruebas. */
export function resetOpencodeModelsCache(): void {
  cache = null;
}
