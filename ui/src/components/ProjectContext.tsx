import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "../lib/api";
import { FABRICA_KEY, fabrica } from "../lib/fabrica";
import { buildProjectCatalog, findEntry, normalizePath, type ProjectEntry } from "../lib/projects";

interface ProjectContextValue {
  /** Para el selector: General, los registrados y, si está activa, la carpeta suelta elegida. */
  projects: ProjectEntry[];
  /** Carpetas de OpenCode sin registrar (sin temporales ni duplicados). */
  otros: ProjectEntry[];
  /** Carpeta de los chats sin proyecto, si la API de la fábrica responde. */
  general: ProjectEntry | null;
  project: ProjectEntry | null;
  /** Id de OpenCode del proyecto activo (el más reciente de su ruta); vacío si aún no tiene sesiones. */
  projectId: string;
  /** Todos los id de OpenCode de la ruta activa: OpenCode a veces crea varios para la misma carpeta. */
  projectIds: string[];
  /** Elige por ruta (la `key` de la entrada). */
  selectProject: (key: string) => void;
  isLoading: boolean;
  error: unknown;
}

const ProjectContext = createContext<ProjectContextValue | null>(null);
const STORAGE_KEY = "factory.project";

function readStored(): string {
  try {
    return localStorage.getItem(STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function ProjectProvider({ children }: { children: ReactNode }) {
  const opencode = useQuery({ queryKey: ["projects"], queryFn: api.projects, staleTime: 30_000 });
  // Misma clave que la página /fabrica: un registro nuevo refresca las dos.
  const registro = useQuery({ queryKey: [...FABRICA_KEY, "proyectos"], queryFn: fabrica.proyectos, staleTime: 5 * 60_000, retry: 1 });
  const [stored, setStored] = useState(readStored);

  const catalog = useMemo(
    () =>
      buildProjectCatalog(
        opencode.data ?? [],
        registro.isError ? null : (registro.data?.proyectos ?? []),
        registro.data?.general ?? null,
      ),
    [opencode.data, registro.data, registro.isError],
  );
  // «Otras carpetas»: sin las de la propia fábrica (revisiones, worktrees) ni las movidas o borradas.
  const estado = registro.data?.estado ? normalizePath(registro.data.estado) : null;
  const candidatos = useMemo(
    () => catalog.otros.filter((e) => !estado || (e.key !== estado && !e.key.startsWith(`${estado}/`) && !e.key.startsWith(`${estado}\\`))),
    [catalog.otros, estado],
  );
  const claves = useMemo(() => candidatos.map((e) => e.key).sort(), [candidatos]);
  const existentes = useQuery({
    queryKey: [...FABRICA_KEY, "carpetas", claves],
    queryFn: () => fabrica.carpetasExistentes(claves),
    enabled: claves.length > 0,
    staleTime: 5 * 60_000,
    retry: 0,
  });
  const otros = useMemo(() => {
    if (!existentes.data) return candidatos;
    const vivas = new Set(existentes.data.existen);
    return candidatos.filter((e) => vivas.has(e.key));
  }, [candidatos, existentes.data]);
  const all = useMemo(() => [...catalog.entradas, ...otros], [catalog.entradas, otros]);
  const found = findEntry(all, stored) ?? null;

  const fallback = useMemo(() => {
    const conActividad = (list: ProjectEntry[]) =>
      [...list].sort((a, b) => (b.time?.active ?? 0) - (a.time?.active ?? 0))[0];
    return conActividad(catalog.entradas.filter((e) => e.registrado)) ?? catalog.entradas[0] ?? null;
  }, [catalog]);

  const ready = !opencode.isLoading && !registro.isLoading;
  // Si lo guardado no aparece (API de la fábrica caída o lenta), se muestra el más reciente
  // sin guardarlo: cuando el registro responde, vuelve la elección del dueño.
  const project = found ?? (ready ? fallback : null);
  useEffect(() => {
    // Valor viejo (id de OpenCode) → ruta.
    if (found && found.key !== stored) setStored(found.key);
  }, [found, stored]);

  const selectProject = (key: string) => {
    setStored(key);
    try {
      localStorage.setItem(STORAGE_KEY, key);
    } catch {
      // Sin almacenamiento (modo privado): la elección dura lo que la pestaña.
    }
  };

  const projects = useMemo(
    () => (project && !catalog.entradas.includes(project) ? [...catalog.entradas, project] : catalog.entradas),
    [catalog.entradas, project],
  );

  return (
    <ProjectContext.Provider
      value={{
        projects,
        otros,
        general: catalog.entradas.find((e) => e.general) ?? null,
        project,
        projectId: project?.id ?? "",
        projectIds: project?.ids ?? [],
        selectProject,
        isLoading: opencode.isLoading,
        error: opencode.error,
      }}
    >
      {children}
    </ProjectContext.Provider>
  );
}

export function useProject(): ProjectContextValue {
  const value = useContext(ProjectContext);
  if (!value) throw new Error("useProject debe usarse dentro de ProjectProvider");
  return value;
}
