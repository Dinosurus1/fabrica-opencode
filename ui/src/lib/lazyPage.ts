import { lazy, type ComponentType } from "react";

/*
 * Una página abierta (la app de la bandeja, una pestaña vieja) guarda los nombres
 * con hash de los trozos de la compilación con la que arrancó. Si después se
 * recompila la consola, esos archivos ya no existen y el import dinámico falla.
 * React.lazy guarda el rechazo para siempre, así que «Reintentar» no basta:
 * hay que recargar para traer el index.html y los nombres nuevos.
 */

const RELOAD_KEY = "factory-console:recarga-por-version";
/** Si ya recargamos hace menos de esto y vuelve a fallar, no es una versión vieja: mostrar el error. */
const RELOAD_WINDOW_MS = 30_000;

const CHUNK_ERROR =
  /dynamically imported module|importing a module script failed|not a valid javascript mime type|unable to preload css|failed to load module script/i;

export function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return CHUNK_ERROR.test(message);
}

/** Recarga una sola vez por ventana de tiempo; devuelve false si ya se intentó hace poco. */
export function reloadForNewBuild(
  storage: Pick<Storage, "getItem" | "setItem"> | null = safeSessionStorage(),
  reload: () => void = () => window.location.reload(),
  now: number = Date.now(),
): boolean {
  if (!storage) return false;
  const last = Number(storage.getItem(RELOAD_KEY) ?? 0);
  if (Number.isFinite(last) && now - last < RELOAD_WINDOW_MS) return false;
  storage.setItem(RELOAD_KEY, String(now));
  reload();
  return true;
}

export function lazyPage<T extends ComponentType<object>>(load: () => Promise<{ default: T }>) {
  return lazy(() =>
    load().catch((error: unknown) => {
      // Mientras el navegador recarga, la promesa queda pendiente y se ve «Cargando…».
      if (isChunkLoadError(error) && reloadForNewBuild()) return new Promise<never>(() => {});
      throw error;
    }),
  );
}

function safeSessionStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}
