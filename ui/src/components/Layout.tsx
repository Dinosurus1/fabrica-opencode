import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  BarChart3,
  Bot,
  Brain,
  ChevronDown,
  Cpu,
  Factory,
  FolderGit2,
  LayoutDashboard,
  ListChecks,
  Menu,
  MessagesSquare,
  Power,
  Settings,
  ShieldAlert,
  Sparkles,
  X,
  LogOut,
} from "lucide-react";
import { useState, useRef, type TouchEvent } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import { api } from "../lib/api";
import { cn, shortPath } from "../lib/format";
import { useFactoryHealth } from "../lib/hooks";
import { jsonRequest, HttpError } from "../lib/http";
import { useOnlineStatus } from "../lib/pwa";
import { useViewportHeight } from "../lib/viewport";
import { useProject } from "./ProjectContext";
import { ErrorBoundary } from "./ErrorBoundary";

const navigation = [
  {
    label: "Operación",
    items: [
      { to: "/", label: "Overview", icon: LayoutDashboard, end: true },
      { to: "/fabrica", label: "Fábrica", icon: Factory },
      { to: "/sessions", label: "Sessions", icon: MessagesSquare },
      { to: "/work", label: "Work", icon: ListChecks },
    ],
  },
  {
    label: "Fábrica",
    items: [
      { to: "/agents", label: "Agents", icon: Bot },
      { to: "/models", label: "Models", icon: Cpu },
      { to: "/memory", label: "Memory", icon: Brain },
    ],
  },
  {
    label: "Sistema",
    items: [
      { to: "/projects", label: "Projects", icon: FolderGit2 },
      { to: "/skills", label: "Skills", icon: Sparkles },
      { to: "/analytics", label: "Analytics", icon: BarChart3 },
      { to: "/settings", label: "Settings", icon: Settings },
    ],
  },
];

function startFailure(error: unknown): string {
  if (error instanceof HttpError) {
    try {
      const body = JSON.parse(error.body) as {
        database?: { ok?: boolean; error?: string; disabled?: boolean };
        timeout?: boolean;
      };
      if (body.database?.ok === false) {
        if (body.database.disabled) {
          return "PostgreSQL está caído y el autoarranque está desactivado";
        }
        return `PostgreSQL no arrancó${body.database.error ? `: ${body.database.error}` : ""}`;
      }
      if (body.timeout) return "OpenCode no respondió a tiempo";
    } catch {
      // Cuerpo no JSON: se usa el estado HTTP.
    }
    return `No se pudo encender (${error.status})`;
  }
  return error instanceof Error ? error.message : "No se pudo encender";
}

export function Layout() {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const edgeSwipe = useRef<{ x: number; y: number } | null>(null);
  const location = useLocation();
  const queryClient = useQueryClient();
  useViewportHeight();
  const online = useOnlineStatus();
  const { projects, project, selectProject } = useProject();
  const health = useFactoryHealth(project?.canonical);
  const info = useQuery({
    queryKey: ["opencode", "info"],
    queryFn: () =>
      jsonRequest<{ version: string }>("/api/info", {
        headers: { "x-factory-ui": "1" },
        timeoutMs: 8_000,
      }),
    staleTime: 5 * 60_000,
  });

  // Solicitudes de permiso de la location activa: si el agente queda bloqueado,
  // el aviso aparece en cualquier página para que no parezca un bucle.
  const permissionRequests = useQuery({
    queryKey: ["opencode", "permission-requests", project?.canonical ?? "default"],
    queryFn: () => api.permissionRequests(project?.canonical),
    enabled: Boolean(project?.canonical),
    refetchInterval: 15_000,
    refetchOnWindowFocus: true,
    staleTime: 5_000,
  });

  const waitingPermissions = permissionRequests.data ?? [];
  const waitingSessions = new Set(waitingPermissions.map((request) => request.sessionID)).size;
  const onSessionsPage = location.pathname.startsWith("/sessions");

  const healthy = health.data?.ok === true;

  const startUpstream = async () => {
    if (starting) return;
    setStarting(true);
    setStartError(null);
    try {
      const result = await jsonRequest<{
        ok?: boolean;
        database?: { ok?: boolean; error?: string };
      }>("/api/system/start", {
        method: "POST",
        headers: { "x-factory-ui": "1" },
        timeoutMs: 45_000,
      });
      if (result.ok === false) {
        setStartError(
          result.database?.ok === false
            ? `PostgreSQL no arrancó${result.database.error ? `: ${result.database.error}` : ""}`
            : "OpenCode no respondió a tiempo",
        );
      }
      await health.refetch();
      // Los paneles que fallaron con la fábrica caída conservan su error hasta
      // que se invalidan; al encender deben recuperarse solos.
      await queryClient.invalidateQueries();
    } catch (error) {
      console.warn("[factory-console] no se pudo arrancar la fábrica", error);
      setStartError(startFailure(error));
      await health.refetch();
    } finally {
      setStarting(false);
    }
  };

  const logout = async () => {
    try {
      // No dejar borradores ni adjuntos de la sesión en un equipo compartido.
      for (let index = localStorage.length - 1; index >= 0; index -= 1) {
        const key = localStorage.key(index);
        if (key?.startsWith("factory.")) localStorage.removeItem(key);
      }
      indexedDB.deleteDatabase("factory-console");
    } catch {
      // Almacenamiento no disponible; el logout sigue.
    }
    try {
      await jsonRequest("/auth/logout", { method: "POST", headers: { "x-factory-ui": "1" } });
    } finally {
      window.location.reload();
    }
  };

  const onEdgeTouchStart = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!touch || touch.clientX > 24) return;
    edgeSwipe.current = { x: touch.clientX, y: touch.clientY };
  };

  const onEdgeTouchEnd = (event: TouchEvent) => {
    const start = edgeSwipe.current;
    edgeSwipe.current = null;
    const touch = event.changedTouches[0];
    if (!start || !touch) return;
    const dx = touch.clientX - start.x;
    const dy = Math.abs(touch.clientY - start.y);
    if (dx > 60 && dy < 50) setMobileOpen(true);
  };

  const onSidebarTouchStart = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (touch) edgeSwipe.current = { x: touch.clientX, y: touch.clientY };
  };

  const onSidebarTouchEnd = (event: TouchEvent) => {
    const start = edgeSwipe.current;
    edgeSwipe.current = null;
    const touch = event.changedTouches[0];
    if (!start || !touch) return;
    const dx = touch.clientX - start.x;
    const dy = Math.abs(touch.clientY - start.y);
    if (dx < -60 && dy < 50) setMobileOpen(false);
  };

  return (
    <div
      className="flex min-h-full"
      onTouchStart={onEdgeTouchStart}
      onTouchEnd={onEdgeTouchEnd}
    >
      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-40 flex w-[248px] flex-col border-r border-line-soft bg-carbon-900/95 transition-transform lg:static lg:translate-x-0",
          mobileOpen ? "translate-x-0" : "-translate-x-full",
        )}
        onTouchStart={onSidebarTouchStart}
        onTouchEnd={onSidebarTouchEnd}
      >
        <div className="flex h-14 items-center justify-between border-b border-line-soft px-4">
          <div className="flex items-center gap-2.5">
            <div className="grid size-7 place-items-center rounded-md border border-violet/40 bg-violet/15 text-[11px] font-bold text-violet-soft">
              F
            </div>
            <div className="leading-tight">
              <div className="text-[13px] font-semibold tracking-[0.02em] text-ink">Factory</div>
              <div className="text-[10px] uppercase tracking-[0.14em] text-faint">Console</div>
            </div>
          </div>
          <button type="button"
            className="rounded-md p-1 text-faint hover:bg-carbon-800 hover:text-ink lg:hidden"
            onClick={() => setMobileOpen(false)}
            aria-label="Cerrar menú"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex items-center gap-2 border-b border-line-soft px-4 py-3">
          <span className={cn("size-2 rounded-full", healthy ? "bg-success" : "bg-danger")} />
          <span className="text-xs font-medium text-ink">Modo fábrica</span>
          <span className="ml-auto text-[10px] text-faint">
            {healthy ? "operativa" : health.isError ? "sin conexión" : "comprobando"}
          </span>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-3">
          {navigation.map((section) => (
            <div key={section.label} className="mb-4">
              <div className="mb-1.5 px-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-faint">
                {section.label}
              </div>
              <div className="space-y-0.5">
                {section.items.map((item) => {
                  const Icon = item.icon;
                  return (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      end={item.end}
                      onClick={() => setMobileOpen(false)}
                      className={({ isActive }) =>
                        cn(
                          "flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors",
                          isActive
                            ? "bg-violet/15 text-violet-soft"
                            : "text-muted hover:bg-carbon-800 hover:text-ink",
                        )
                      }
                    >
                      <Icon size={15} strokeWidth={1.8} />
                      {item.label}
                    </NavLink>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        <div className="border-t border-line-soft px-4 py-3">
          <div className="flex items-center gap-2 text-xs text-muted">
            <Activity size={14} className="text-faint" />
            <span>OpenCode</span>
            <span className="ml-auto font-mono text-[10px] text-faint">
              {info.data?.version ? `v${info.data.version}` : "—"}
            </span>
          </div>
          <div className="mt-1.5 text-[10px] text-faint">
            {health.data
              ? `${health.data.models} modelos · ${health.data.agents} agentes · ${health.data.profiles} perfiles`
              : "Sin datos de salud"}
          </div>
        </div>
      </aside>

      {mobileOpen ? (
        <div
          className="fixed inset-0 z-30 bg-black/60 lg:hidden"
          onClick={() => setMobileOpen(false)}
          aria-hidden="true"
        />
      ) : null}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex min-h-14 items-center gap-3 border-b border-line-soft bg-carbon-950/85 px-4 pt-[env(safe-area-inset-top)] backdrop-blur-md lg:px-6">
          <button type="button"
            className="rounded-md p-1.5 text-muted hover:bg-carbon-800 hover:text-ink lg:hidden"
            onClick={() => setMobileOpen(true)}
            aria-label="Abrir menú"
          >
            <Menu size={18} />
          </button>

          <div className="relative min-w-0">
            <select
              className="h-8 max-w-[min(340px,calc(100vw_-_9rem))] appearance-none rounded-lg border border-line bg-carbon-900 pl-3 pr-8 text-xs font-medium text-ink outline-none focus:border-violet"
              value={project?.key ?? ""}
              onChange={(event) => selectProject(event.target.value)}
              aria-label="Proyecto activo"
            >
              {projects.length === 0 ? <option value="">Sin proyectos</option> : null}
              {projects.map((item) => (
                <option key={item.key} value={item.key}>
                  {item.registrado || item.general ? item.nombre : shortPath(item.canonical)}
                </option>
              ))}
            </select>
            <ChevronDown
              size={14}
              className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-faint"
            />
          </div>

          <div className="hidden min-w-0 items-center gap-2 text-xs text-faint md:flex">
            <span className="truncate">{project ? shortPath(project.canonical) : "—"}</span>
            {project?.vcs ? (
              <span className="rounded border border-line px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted">
                {project.vcs}
              </span>
            ) : null}
          </div>

          <div className="ml-auto flex items-center gap-2">
            {health.isError ? (
              <button type="button"
                onClick={startUpstream}
                disabled={starting}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-warning/40 bg-warning/10 px-2.5 text-[11px] font-medium text-warning disabled:opacity-50"
                title={startError ?? "Arrancar la fábrica (PostgreSQL y OpenCode)"}
              >
                <Power size={13} className={starting ? "animate-pulse" : undefined} />
                {starting ? "Encendiendo…" : "Encender"}
              </button>
            ) : null}
            {startError ? (
              <span
                className="hidden max-w-[220px] truncate text-[10px] text-danger sm:inline"
                title={startError}
                role="status"
              >
                {startError}
              </span>
            ) : null}
            <div
              className="hidden items-center gap-2 rounded-full border border-line bg-carbon-900 px-3 py-1.5 text-[11px] text-muted sm:flex"
              title={health.data ? `Comprobado: ${health.data.checked_at}` : undefined}
            >
              <span className={cn("size-1.5 rounded-full", healthy ? "bg-success" : "bg-danger")} />
              {healthy ? "Fábrica operativa" : health.isError ? "Fábrica sin conexión" : "Comprobando"}
            </div>
            <button type="button"
              onClick={logout}
              className="grid size-8 place-items-center rounded-lg border border-line bg-carbon-900 text-muted transition-colors hover:text-ink"
              aria-label="Cerrar sesión"
              title="Cerrar sesión"
            >
              <LogOut size={15} />
            </button>
            <NavLink
              to="/settings"
              className="grid size-8 place-items-center rounded-lg border border-line bg-carbon-900 text-muted transition-colors hover:text-ink"
              aria-label="Ajustes"
            >
              <Settings size={15} />
            </NavLink>
          </div>
        </header>

        {!onSessionsPage && waitingPermissions.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 border-b border-warning/25 bg-warning/10 px-4 py-2 text-[11px] text-warning">
            <ShieldAlert size={14} className="shrink-0" />
            <span className="min-w-0 flex-1">
              {waitingPermissions.length}{" "}
              {waitingPermissions.length === 1 ? "solicitud espera" : "solicitudes esperan"} tu
              aprobación{waitingSessions > 1 ? ` en ${waitingSessions} sesiones` : ""}. La
              ejecución está en pausa.
            </span>
            <Link
              to={`/sessions?session=${encodeURIComponent(waitingPermissions[0].sessionID)}`}
              onClick={() => setMobileOpen(false)}
              className="rounded-md border border-warning/40 px-2 py-0.5 font-medium text-warning transition-colors hover:bg-warning/15"
            >
              Revisar
            </Link>
          </div>
        ) : null}

        {!online ? (
          <div className="border-b border-warning/25 bg-warning/10 px-4 py-2 text-[11px] text-warning">
            Sin conexión. Los borradores y el último estado visible siguen guardados en este dispositivo.
          </div>
        ) : null}

        <main className="mx-auto w-full max-w-[1600px] flex-1 px-4 py-6 pb-[calc(6rem+env(safe-area-inset-bottom))] lg:px-6 lg:pb-6">
          <ErrorBoundary resetKey={location.pathname}>
            <Outlet />
          </ErrorBoundary>
        </main>
      </div>

      <nav
        className="fixed inset-x-0 bottom-0 z-20 grid grid-cols-5 border-t border-line bg-carbon-950/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-md lg:hidden"
        aria-label="Navegación principal"
      >
        {[
          { to: "/", label: "Inicio", icon: LayoutDashboard, end: true },
          { to: "/fabrica", label: "Fábrica", icon: Factory },
          { to: "/sessions", label: "Chats", icon: MessagesSquare },
          { to: "/work", label: "Work", icon: ListChecks },
          { to: "/agents", label: "Agentes", icon: Bot },
        ].map((item) => {
          const Icon = item.icon;
          return (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) =>
                cn(
                  "flex min-h-14 flex-col items-center justify-center gap-0.5 px-1 text-[10px] font-medium transition-colors",
                  isActive ? "text-violet-soft" : "text-faint hover:text-ink",
                )
              }
            >
              <Icon size={19} strokeWidth={1.8} />
              {item.label}
            </NavLink>
          );
        })}
      </nav>
    </div>
  );
}
