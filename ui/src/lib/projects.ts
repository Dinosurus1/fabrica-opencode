import type { ProyectoRegistrado } from "./fabrica";
import { shortPath } from "./format";
import type { Project } from "./types";

/**
 * Lista de proyectos del panel: los registrados en la fábrica (`fabrica
 * registrar` o el panel) más «General» para los chats sin proyecto. OpenCode
 * guarda una entrada por cada carpeta en la que se abrió una sesión (temporales,
 * worktrees, el home…) y a veces varias para la misma ruta: esas van aparte, sin
 * duplicados y sin carpetas temporales.
 */
export interface ProjectEntry extends Project {
  /** Ruta normalizada: identifica la entrada (OpenCode puede tener varios id para ella). */
  key: string;
  nombre: string;
  registrado: boolean;
  general: boolean;
  cliente: boolean;
  /** Id de OpenCode de esta ruta, el más reciente primero; vacío si nunca se abrió en OpenCode. */
  ids: string[];
}

export interface ProjectCatalog {
  /** General + registrados, para el selector. */
  entradas: ProjectEntry[];
  /** Otras carpetas de OpenCode que no son temporales: se pueden registrar. */
  otros: ProjectEntry[];
}

/** Quita la barra final (`/` o `\`) salvo en la raíz (`/` o `C:\`). */
export function normalizePath(path: string): string {
  if (/^[A-Za-z]:[\\/]*$/.test(path)) return `${path.slice(0, 2)}\\`;
  return path.length > 1 ? path.replace(/[\\/]+$/, "") || path : path;
}

/** Carpetas que nunca son un proyecto: temporales, worktrees de agentes y de la cola. */
export function isTemporaryDirectory(directory?: string | null): boolean {
  if (!directory) return false;
  const path = normalizePath(directory);
  return (
    path === "/tmp" ||
    path.startsWith("/tmp/") ||
    path.startsWith("/var/tmp/") ||
    /[\\/]worktrees?[\\/]/i.test(path) ||
    /[\\/]AppData[\\/]Local[\\/]Temp([\\/]|$)/i.test(path)
  );
}

function lastSegment(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function activity(project: Project): number {
  return project.time?.active ?? project.time?.updated ?? project.time?.created ?? 0;
}

export function buildProjectCatalog(
  opencode: readonly Project[],
  registrados: readonly ProyectoRegistrado[] | null,
  general: string | null,
): ProjectCatalog {
  const byPath = new Map<string, Project[]>();
  for (const project of opencode) {
    if (!project.canonical) continue;
    const key = normalizePath(project.canonical);
    byPath.set(key, [...(byPath.get(key) ?? []), project]);
  }
  const fromOpencode = (key: string): Pick<ProjectEntry, "id" | "ids" | "vcs" | "time"> => {
    const list = [...(byPath.get(key) ?? [])].sort((a, b) => activity(b) - activity(a));
    const newest = list[0];
    return { id: newest?.id ?? "", ids: list.map((p) => p.id), vcs: list.find((p) => p.vcs)?.vcs, time: newest?.time };
  };

  const entradas: ProjectEntry[] = [];
  const usados = new Set<string>();
  if (general) {
    const key = normalizePath(general);
    usados.add(key);
    entradas.push({ key, canonical: key, nombre: "General (sin proyecto)", registrado: false, general: true, cliente: false, ...fromOpencode(key) });
  }
  for (const p of [...(registrados ?? [])].sort((a, b) => a.nombre.localeCompare(b.nombre, "es"))) {
    const key = normalizePath(p.ruta);
    if (usados.has(key)) continue;
    usados.add(key);
    entradas.push({ key, canonical: key, nombre: p.nombre, registrado: true, general: false, cliente: p.cliente, ...fromOpencode(key) });
  }

  const otros: ProjectEntry[] = [];
  for (const key of byPath.keys()) {
    if (usados.has(key) || isTemporaryDirectory(key)) continue;
    const nombre = shortPath(key) === "~" ? "Carpeta personal (~)" : lastSegment(key);
    otros.push({ key, canonical: key, nombre, registrado: false, general: false, cliente: false, ...fromOpencode(key) });
  }
  otros.sort((a, b) => activity(b) - activity(a));
  // Sin la API de la fábrica (consola sin registro) el selector no se queda vacío:
  // se ofrecen las carpetas de OpenCode, ya sin temporales ni duplicados.
  if (registrados === null) return { entradas: [...entradas, ...otros], otros: [] };
  return { entradas, otros };
}

/** Entrada para un valor guardado: la ruta, o un id de OpenCode de versiones anteriores del panel. */
export function findEntry(all: readonly ProjectEntry[], stored: string): ProjectEntry | undefined {
  if (!stored) return undefined;
  const key = normalizePath(stored);
  return all.find((entry) => entry.key === key) ?? all.find((entry) => entry.ids.includes(stored));
}
