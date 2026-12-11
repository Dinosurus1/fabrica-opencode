import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { jsonRequest } from "./http";

/* API propia de la fábrica (`server/fabrica.mjs`): cola, servicio, relevos, proyectos y Brain. */

export type EstadoTarea =
  | "queued"
  | "claimed"
  | "ready_for_review"
  | "parked_until_reset"
  | "blocked"
  | "integrated"
  | "cancelled";

export interface Tarea {
  id: string;
  corto: string;
  titulo: string;
  estado: EstadoTarea;
  rol: string;
  dificultad: string;
  runtime: string | null;
  modelo: string | null;
  intentos: number;
  reanuda: string | null;
  motivo: string | null;
  revisaDe: string | null;
  creada: string;
  actualizada: string;
}

export interface PermisoIntegracion {
  enabled: boolean;
  until: string | null;
  max: number | null;
  count: number;
  scope: string | null;
  grantedBy: string | null;
  grantedAt: string | null;
}

export interface ProyectoCola {
  projectPath: string;
  paused: boolean;
  pausedReason: string | null;
  priority: number;
  integrate: PermisoIntegracion;
  updatedAt: string;
  counts: Partial<Record<EstadoTarea, number>>;
}

export interface Percentiles {
  n: number;
  p50: number | null;
  p90: number | null;
}

export interface EstadoFabrica {
  service: {
    alive: boolean;
    ageSeconds: number | null;
    detail: {
      host?: string;
      runtimes?: string[];
      current?: Record<string, { since: string }>;
      started_at?: string;
      stopped_at?: string;
    } | null;
  };
  paused: { paused: boolean; reason: string | null; since: string | null };
  projects: ProyectoCola[];
  metricas: {
    days: number;
    approvalToStart: Percentiles;
    approvalToIntegrated: Percentiles;
    gates: Percentiles;
    queueWait: Percentiles;
  } | null;
}

export interface ColaProyecto {
  proyecto: string;
  abiertas: Tarea[];
  recientes: Tarea[];
}

export interface Relevo {
  at: string;
  proyecto: string | null;
  de: string;
  a: string;
  mensaje: string;
  renueva: string | null;
  modelo: string | null;
}

export interface ProyectoRegistrado {
  slug: string;
  nombre: string;
  ruta: string;
  cliente: boolean;
  relevo: string[];
  siguiente: string | null;
}

export interface Pendiente {
  id: string;
  tipo: "conjunta" | "skill";
  agente: string;
  proyecto: string | null;
  motivo: string;
  creado: string;
  texto?: string;
  privado?: boolean;
}

export interface EventoTarea {
  tipo: string;
  runtime: string | null;
  en: string | null;
  detalle: string;
}

const get = <T,>(path: string) => jsonRequest<T>(`/api/fabrica/${path}`);

export const fabrica = {
  estado: () => get<EstadoFabrica>("estado"),
  tareas: () => get<{ proyectos: ColaProyecto[] }>("tareas"),
  relevos: () => get<{ relevos: Relevo[] }>("relevos"),
  /** Registrados en la fábrica y la carpeta de los chats sin proyecto («General»). */
  proyectos: () => get<{ proyectos: ProyectoRegistrado[]; general?: string | null; estado?: string | null }>("proyectos"),
  /** De estas rutas, las que siguen existiendo (dentro del home). */
  carpetasExistentes: (rutas: string[]) =>
    jsonRequest<{ existen: string[] }>("/api/fabrica/carpetas", {
      method: "POST",
      body: JSON.stringify({ rutas }),
      headers: { "x-factory-ui": "1" },
    }),
  /** Registra una carpeta existente o crea un proyecto nuevo (carpeta + git init). */
  registrarProyecto: (body: { ruta: string; nombre?: string; cliente?: boolean; crear?: boolean }) =>
    jsonRequest<{ ok: true; nuevo: boolean; proyecto: Pick<ProyectoRegistrado, "slug" | "nombre" | "ruta" | "cliente"> }>(
      "/api/fabrica/proyectos",
      { method: "POST", body: JSON.stringify(body), headers: { "x-factory-ui": "1" } },
    ),
  brain: () => get<{ pendientes: Pendiente[] }>("brain"),
  acta: (proyecto: string, agente: "claude" | "codex") =>
    get<{ texto: string; conSesion: boolean }>(`acta?proyecto=${encodeURIComponent(proyecto)}&agente=${agente}`),
  eventos: (tarea: string) => get<{ eventos: EventoTarea[] }>(`eventos?tarea=${encodeURIComponent(tarea)}`),
  post: (path: string, body: unknown) =>
    jsonRequest<{ ok: true }>(`/api/fabrica/${path}`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "x-factory-ui": "1" },
    }),
};

export const FABRICA_KEY = ["fabrica"] as const;

export type EstadoStream = "conectando" | "en-vivo" | "sin-conexion";

/**
 * Escucha `/api/fabrica/stream` (NOTIFY de la cola) y refresca las consultas de
 * la fábrica. Si el stream cae, el navegador reintenta solo (retry: 5 s).
 */
export function useFabricaStream(): EstadoStream {
  const client = useQueryClient();
  const [estado, setEstado] = useState<EstadoStream>("conectando");
  const pendiente = useRef<number | null>(null);
  useEffect(() => {
    if (typeof EventSource === "undefined") {
      setEstado("sin-conexion");
      return;
    }
    const source = new EventSource("/api/fabrica/stream");
    source.onopen = () => setEstado("en-vivo");
    source.onerror = () => setEstado(source.readyState === EventSource.CLOSED ? "sin-conexion" : "conectando");
    source.addEventListener("cola", () => {
      if (pendiente.current !== null) return;
      pendiente.current = window.setTimeout(() => {
        pendiente.current = null;
        void client.invalidateQueries({ queryKey: [...FABRICA_KEY, "estado"] });
        void client.invalidateQueries({ queryKey: [...FABRICA_KEY, "tareas"] });
      }, 250);
    });
    return () => {
      source.close();
      if (pendiente.current !== null) window.clearTimeout(pendiente.current);
      pendiente.current = null;
    };
  }, [client]);
  return estado;
}

/**
 * Ids de tareas cuyo estado cambió desde la última lectura; se vacía sola a los
 * 700 ms (la fila se tiñe una vez con el color de su nuevo estado).
 */
export function useCambiosDeEstado(tareas: Tarea[] | undefined): Set<string> {
  const previos = useRef<Map<string, EstadoTarea> | null>(null);
  // El temporizador vive aparte del efecto: una lectura sin cambios no lo cancela
  // (si no, el tinte se quedaría fijo).
  const timer = useRef<number | null>(null);
  const [cambiadas, setCambiadas] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (!tareas) return;
    const ahora = new Map(tareas.map((t) => [t.id, t.estado] as const));
    const antes = previos.current;
    previos.current = ahora;
    if (!antes) return;
    const nuevas = new Set([...ahora].filter(([id, estado]) => antes.has(id) && antes.get(id) !== estado).map(([id]) => id));
    if (nuevas.size === 0) return;
    setCambiadas(nuevas);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      setCambiadas(new Set());
    }, 700);
  }, [tareas]);
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );
  return cambiadas;
}

export const ETIQUETA_ESTADO: Record<EstadoTarea, string> = {
  queued: "en cola",
  claimed: "trabajando",
  ready_for_review: "en revisión",
  parked_until_reset: "esperando cupo",
  blocked: "bloqueada",
  integrated: "integrada",
  cancelled: "cancelada",
};

export type Tono = "default" | "violet" | "success" | "danger" | "warning";

export const TONO_ESTADO: Record<EstadoTarea, Tono> = {
  queued: "default",
  claimed: "violet",
  ready_for_review: "violet",
  parked_until_reset: "warning",
  blocked: "danger",
  integrated: "success",
  cancelled: "default",
};

/** Permiso de integración vigente (misma regla que el servicio: activo, sin caducar y con cupo). */
export function permisoVigente(p: PermisoIntegracion, ahora = Date.now()): boolean {
  if (!p.enabled) return false;
  if (p.until && Date.parse(p.until) <= ahora) return false;
  if (p.max !== null && p.count >= p.max) return false;
  return true;
}

/** Nombre corto del proyecto: el registrado si existe, si no la última carpeta. */
export function nombreProyecto(ruta: string, registrados: ProyectoRegistrado[] | undefined): string {
  const registrado = registrados?.find((p) => p.ruta === ruta);
  if (registrado) return registrado.nombre;
  return ruta.split("/").filter(Boolean).pop() ?? ruta;
}

/** «hace 3 min», «hace 2 h», «hace 4 d». */
export function haceTiempo(iso: string | null | undefined, ahora = Date.now()): string {
  if (!iso) return "—";
  const s = Math.max(0, Math.round((ahora - Date.parse(iso)) / 1000));
  if (s < 60) return `hace ${s} s`;
  if (s < 3600) return `hace ${Math.round(s / 60)} min`;
  if (s < 86_400) return `hace ${Math.round(s / 3600)} h`;
  return `hace ${Math.round(s / 86_400)} d`;
}

export function segundos(p: Percentiles | undefined): string {
  if (!p || p.n === 0 || p.p50 === null) return "sin datos";
  const f = (v: number) => (v < 90 ? `${Math.round(v)} s` : `${Math.round(v / 60)} min`);
  return `${f(p.p50)} · p90 ${f(p.p90 ?? p.p50)}`;
}
