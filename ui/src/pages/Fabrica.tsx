import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowRight,
  Brain,
  CheckCircle2,
  ChevronDown,
  Copy,
  FileText,
  KeyRound,
  Minus,
  OctagonAlert,
  Pause,
  Play,
  Plus,
} from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { Badge, Button, ConfirmDialog, ErrorState, Modal, Section } from "../components/ui";
import {
  ETIQUETA_ESTADO,
  FABRICA_KEY,
  TONO_ESTADO,
  fabrica,
  haceTiempo,
  nombreProyecto,
  permisoVigente,
  segundos,
  useCambiosDeEstado,
  useFabricaStream,
  type ColaProyecto,
  type EstadoFabrica,
  type EstadoStream,
  type Pendiente,
  type ProyectoCola,
  type ProyectoRegistrado,
  type Tarea,
  type Tono,
} from "../lib/fabrica";
import { cn } from "../lib/format";
import { HttpError } from "../lib/http";

const AGENTE: Record<string, string> = {
  claude: "Claude Code",
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
};
const agente = (id: string | null | undefined) => (id ? (AGENTE[id] ?? id) : "—");

const ORDEN: Record<string, number> = { claimed: 0, ready_for_review: 1, blocked: 2, parked_until_reset: 3, queued: 4 };

const PUNTO: Record<Tono, string> = {
  default: "bg-faint",
  violet: "bg-violet-soft",
  success: "bg-success",
  danger: "bg-danger",
  warning: "bg-warning",
};
const TINTE: Record<Tono, string> = {
  default: "bg-carbon-800",
  violet: "bg-violet/15",
  success: "bg-success/15",
  danger: "bg-danger/15",
  warning: "bg-warning/15",
};

function mensajeError(error: unknown): string {
  if (error instanceof HttpError) {
    try {
      const body = JSON.parse(error.body) as { error?: string };
      if (body.error && body.error !== "internal_error") return body.error;
    } catch {
      // cuerpo no JSON
    }
    return `El servidor respondió ${error.status}.`;
  }
  return error instanceof Error ? error.message : String(error);
}

function hora(iso: string): string {
  return new Date(iso).toLocaleTimeString("es-CO", { hour: "2-digit", minute: "2-digit" });
}

function Esqueleto({ filas = 3 }: { filas?: number }) {
  return (
    <div className="space-y-3 p-4" aria-hidden>
      {Array.from({ length: filas }, (_, i) => (
        <div key={i} className="space-y-1.5">
          <div className="h-3.5 w-3/4 animate-pulse rounded bg-carbon-800" />
          <div className="h-3 w-1/3 animate-pulse rounded bg-carbon-850" />
        </div>
      ))}
    </div>
  );
}

function Vacio({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2.5 px-4 py-4 text-sm leading-6 text-muted">
      {icon ? <span className="mt-1 shrink-0 text-faint">{icon}</span> : null}
      <div>{children}</div>
    </div>
  );
}

function IndicadorVivo({ estado }: { estado: EstadoStream }) {
  const tono = estado === "en-vivo" ? "success" : estado === "conectando" ? "warning" : "danger";
  const texto = estado === "en-vivo" ? "en vivo" : estado === "conectando" ? "reconectando" : "sin conexión";
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted" role="status">
      <span className="relative flex size-2">
        {estado === "en-vivo" ? (
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-success/50 motion-reduce:hidden" />
        ) : null}
        <span className={cn("relative inline-flex size-2 rounded-full", PUNTO[tono])} />
      </span>
      {texto}
    </span>
  );
}

/* ── Servicio ─────────────────────────────────────────────────────────── */

function FranjaServicio({ estado, alPausar }: { estado: EstadoFabrica; alPausar: (pausado: boolean) => void }) {
  const { service, paused, metricas } = estado;
  const enCurso = Object.entries(service.detail?.current ?? {});
  const tono: Tono = !service.alive ? "danger" : paused.paused ? "warning" : "success";
  return (
    <section
      aria-label="Servicio de la cola"
      className={cn(
        "rounded-xl border px-4 py-3.5",
        tono === "danger" && "border-danger/30 bg-danger/[0.06]",
        tono === "warning" && "border-warning/30 bg-warning/[0.06]",
        tono === "success" && "border-line-soft bg-carbon-900",
      )}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className={cn("size-2 shrink-0 rounded-full", PUNTO[tono])} />
            <h2 className="text-sm font-semibold text-ink">
              {!service.alive ? "El servicio no late" : paused.paused ? "Cola en pausa" : "Cola trabajando"}
            </h2>
          </div>
          <p className="mt-1 text-xs leading-5 text-muted">
            {!service.alive ? (
              <>
                Nada avanza hasta que vuelva. En el PC:{" "}
                <code className="font-mono text-[11px] text-ink">systemctl --user restart factory-cola</code>
              </>
            ) : paused.paused ? (
              <>
                {paused.reason ? <span className="text-ink">{paused.reason}</span> : "Sin motivo"}
                {paused.since ? ` · ${haceTiempo(paused.since)}` : null}
              </>
            ) : enCurso.length > 0 ? (
              <>
                {enCurso.map(([runtime, info], i) => (
                  <span key={runtime}>
                    {i > 0 ? " · " : null}
                    <span className="text-ink">{agente(runtime)}</span> trabajando {haceTiempo(info.since).replace("hace ", "desde hace ")}
                  </span>
                ))}
              </>
            ) : (
              "En espera: no hay tareas que puedan avanzar ahora."
            )}
          </p>
          {service.alive ? (
            <p className="mt-0.5 text-[11px] tabular-nums text-faint">
              latido {service.ageSeconds === null ? "—" : `hace ${service.ageSeconds} s`}
              {service.detail?.runtimes?.length ? ` · ${service.detail.runtimes.map(agente).join(", ")}` : null}
            </p>
          ) : null}
        </div>
        {service.alive ? (
          paused.paused ? (
            <Button variant="primary" onClick={() => alPausar(false)}>
              <Play size={14} /> Reanudar cola
            </Button>
          ) : (
            <Button variant="ghost" onClick={() => alPausar(true)}>
              <Pause size={14} /> Pausar cola
            </Button>
          )
        ) : null}
      </div>
      {metricas && metricas.approvalToStart.n + metricas.queueWait.n > 0 ? (
        <dl className="mt-3 flex flex-wrap gap-x-5 gap-y-1 border-t border-line-soft pt-2.5 text-[11px] tabular-nums">
          {(
            [
              ["Aprobación → inicio", metricas.approvalToStart],
              ["Espera en cola", metricas.queueWait],
              ["Compuertas", metricas.gates],
            ] as const
          ).map(([label, p]) => (
            <div key={label} className="flex gap-1.5">
              <dt className="text-faint">{label}</dt>
              <dd className="text-muted">{segundos(p)}</dd>
            </div>
          ))}
          <div className="text-faint">últimos {metricas.days} días</div>
        </dl>
      ) : null}
    </section>
  );
}

/* ── Te necesita ──────────────────────────────────────────────────────── */

interface Pedido {
  key: string;
  icono: ReactNode;
  titulo: ReactNode;
  detalle?: ReactNode;
  acciones?: ReactNode;
  cuerpo?: ReactNode;
}

function TeNecesita({
  pedidos,
  cargando,
}: {
  pedidos: Pedido[];
  cargando: boolean;
}) {
  const [abierto, setAbierto] = useState<string | null>(null);
  return (
    <Section
      title="Te necesita"
      actions={pedidos.length > 0 ? <Badge tone="warning">{pedidos.length}</Badge> : undefined}
    >
      {cargando ? (
        <Esqueleto filas={2} />
      ) : pedidos.length === 0 ? (
        <Vacio icon={<CheckCircle2 size={15} />}>Nada espera tu decisión. La cola sigue sola.</Vacio>
      ) : (
        <ul className="divide-y divide-line-soft">
          {pedidos.map((p) => (
            <li key={p.key} className="px-4 py-3">
              <div className="flex gap-2.5">
                <span className="mt-0.5 shrink-0">{p.icono}</span>
                <div className="min-w-0 flex-1">
                  <div className="text-sm leading-5 text-ink">{p.titulo}</div>
                  {p.detalle ? <div className="mt-0.5 text-xs leading-5 text-muted">{p.detalle}</div> : null}
                  {p.cuerpo ? (
                    <>
                      <button
                        type="button"
                        className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-violet-soft hover:text-ink"
                        onClick={() => setAbierto(abierto === p.key ? null : p.key)}
                        aria-expanded={abierto === p.key}
                      >
                        <ChevronDown size={12} className={cn("transition-transform", abierto === p.key && "rotate-180")} />
                        {abierto === p.key ? "Ocultar" : "Leer propuesta"}
                      </button>
                      {abierto === p.key ? (
                        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-line-soft bg-carbon-950 p-3 font-mono text-[11px] leading-5 text-muted">
                          {p.cuerpo}
                        </pre>
                      ) : null}
                    </>
                  ) : null}
                  {p.acciones ? <div className="mt-2.5 flex flex-wrap gap-2">{p.acciones}</div> : null}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/* ── Cola ─────────────────────────────────────────────────────────────── */

function FilaTarea({ tarea, destello }: { tarea: Tarea; destello: boolean }) {
  const [abierta, setAbierta] = useState(false);
  const eventos = useQuery({
    queryKey: [...FABRICA_KEY, "eventos", tarea.id],
    queryFn: () => fabrica.eventos(tarea.id),
    enabled: abierta,
  });
  const tono = TONO_ESTADO[tarea.estado];
  return (
    <li id={`tarea-${tarea.id}`} className={cn("transition-colors duration-700", destello && TINTE[tono])}>
      <button
        type="button"
        onClick={() => setAbierta(!abierta)}
        aria-expanded={abierta}
        className="flex w-full items-start gap-3 px-4 py-2.5 text-left transition-colors hover:bg-carbon-850/70 focus:outline-none focus-visible:bg-carbon-850 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-violet/60"
      >
        <span className={cn("mt-[7px] size-1.5 shrink-0 rounded-full", PUNTO[tono])} />
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 text-sm leading-5 text-ink">{tarea.titulo}</span>
          <span className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] leading-5 text-muted">
            <span className={cn(tono === "danger" && "text-danger", tono === "warning" && "text-warning")}>
              {ETIQUETA_ESTADO[tarea.estado]}
            </span>
            <span>{agente(tarea.runtime)}{tarea.modelo ? ` · ${tarea.modelo}` : ""}</span>
            {tarea.intentos > 1 ? <span className="tabular-nums">intento {tarea.intentos}</span> : null}
            {tarea.reanuda ? <span className="tabular-nums">reanuda {hora(tarea.reanuda)}</span> : null}
            {tarea.revisaDe ? <span>revisión</span> : null}
          </span>
          {tarea.motivo ? <span className="mt-0.5 block text-[11px] leading-5 text-faint">{tarea.motivo}</span> : null}
        </span>
        <span className="mt-0.5 shrink-0 font-mono text-[10px] text-faint">{tarea.corto}</span>
      </button>
      {abierta ? (
        <div className="border-t border-line-soft bg-carbon-950/60 px-4 py-2.5 pl-8">
          {eventos.isLoading ? (
            <div className="h-3 w-1/2 animate-pulse rounded bg-carbon-800" />
          ) : eventos.error ? (
            <p className="text-[11px] text-danger">{mensajeError(eventos.error)}</p>
          ) : (eventos.data?.eventos.length ?? 0) === 0 ? (
            <p className="text-[11px] text-faint">Sin eventos registrados.</p>
          ) : (
            <ol className="space-y-1">
              {eventos.data!.eventos
                .slice(-10)
                .reverse()
                .map((e, i) => (
                  <li key={i} className="flex gap-2 text-[11px] leading-5">
                    <span className="w-16 shrink-0 tabular-nums text-faint">{e.en ? hora(e.en) : "—"}</span>
                    <span className="shrink-0 text-ink">{e.tipo}</span>
                    <span className="min-w-0 truncate font-mono text-[10px] text-faint" title={e.detalle}>
                      {e.detalle === "{}" ? "" : e.detalle}
                    </span>
                  </li>
                ))}
            </ol>
          )}
        </div>
      ) : null}
    </li>
  );
}

function GrupoProyecto({
  primero,
  cola,
  estado,
  nombre,
  cambiadas,
  alPausar,
  alPrioridad,
  alPermiso,
  alRetirar,
  ocupado,
}: {
  ocupado: boolean;
  primero: boolean;
  cola: ColaProyecto;
  estado: ProyectoCola | undefined;
  nombre: string;
  cambiadas: Set<string>;
  alPausar: (pausado: boolean) => void;
  alPrioridad: (prioridad: number) => void;
  alPermiso: () => void;
  alRetirar: () => void;
}) {
  const [verCerradas, setVerCerradas] = useState(false);
  const tareas = [...cola.abiertas].sort((a, b) => (ORDEN[a.estado] ?? 9) - (ORDEN[b.estado] ?? 9));
  const permiso = estado?.integrate;
  const vigente = permiso ? permisoVigente(permiso) : false;
  const prioridad = estado?.priority ?? 100;
  return (
    <div className={cn(!primero && "border-t border-line")}>
      <div className="flex flex-col gap-2 px-4 pb-2 pt-3.5 sm:flex-row sm:items-center sm:gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold text-ink" title={cola.proyecto}>
            {nombre}
          </h3>
          <p className="mt-0.5 text-[11px] tabular-nums text-muted">
            {tareas.length === 0 ? "sin tareas abiertas" : `${tareas.length} abiertas`}
            {estado?.paused ? <span className="text-warning"> · en pausa{estado.pausedReason ? `: ${estado.pausedReason}` : ""}</span> : null}
          </p>
        </div>
        {estado ? (
          <div className="flex items-center gap-2">
            <fieldset className="m-0 inline-flex min-w-0 items-center rounded-lg border border-line bg-carbon-950 p-0">
              <legend className="sr-only">Prioridad</legend>
              <button
                type="button"
                className="grid size-9 place-items-center text-muted hover:text-ink disabled:opacity-40 max-lg:size-11"
                onClick={() => alPrioridad(Math.max(0, prioridad - 10))}
                disabled={ocupado || prioridad <= 0}
                aria-label="Subir prioridad (va antes)"
                title="Va antes"
              >
                <Minus size={13} />
              </button>
              <span className="min-w-12 text-center text-[11px] tabular-nums text-ink" title="Menor va antes">
                P{prioridad}
              </span>
              <button
                type="button"
                className="grid size-9 place-items-center text-muted hover:text-ink disabled:opacity-40 max-lg:size-11"
                onClick={() => alPrioridad(Math.min(1000, prioridad + 10))}
                disabled={ocupado || prioridad >= 1000}
                aria-label="Bajar prioridad (va después)"
                title="Va después"
              >
                <Plus size={13} />
              </button>
            </fieldset>
            <Button variant="ghost" onClick={() => alPausar(!estado.paused)} disabled={ocupado}>
              {estado.paused ? <Play size={14} /> : <Pause size={14} />}
              {estado.paused ? "Reanudar" : "Pausar"}
            </Button>
          </div>
        ) : null}
      </div>
      {permiso ? (
        <div className="flex flex-wrap items-center gap-2 px-4 pb-2.5">
          <Badge tone={vigente ? "success" : "default"}>
            <KeyRound size={11} />
            {vigente
              ? `Integra${permiso.until ? ` hasta ${hora(permiso.until)}` : " sin caducidad"}${permiso.max !== null ? ` · ${permiso.count}/${permiso.max}` : ""}`
              : "Sin permiso de integración"}
          </Badge>
          {vigente ? (
            <button type="button" onClick={alRetirar} className="text-[11px] font-medium text-muted underline-offset-2 hover:text-ink hover:underline">
              Retirar
            </button>
          ) : (
            <button type="button" onClick={alPermiso} className="text-[11px] font-medium text-violet-soft underline-offset-2 hover:text-ink hover:underline">
              Dar permiso…
            </button>
          )}
        </div>
      ) : null}
      {tareas.length > 0 ? (
        <ul className="divide-y divide-line-soft border-t border-line-soft">
          {tareas.map((t) => (
            <FilaTarea key={t.id} tarea={t} destello={cambiadas.has(t.id)} />
          ))}
        </ul>
      ) : null}
      {cola.recientes.length > 0 ? (
        <div className="border-t border-line-soft">
          <button
            type="button"
            onClick={() => setVerCerradas(!verCerradas)}
            aria-expanded={verCerradas}
            className="flex w-full items-center gap-1.5 px-4 py-2 text-[11px] font-medium text-faint hover:text-ink"
          >
            <ChevronDown size={12} className={cn("transition-transform", verCerradas && "rotate-180")} />
            Últimas cerradas ({cola.recientes.length})
          </button>
          {verCerradas ? (
            <ul className="divide-y divide-line-soft border-t border-line-soft opacity-80">
              {cola.recientes.map((t) => (
                <FilaTarea key={t.id} tarea={t} destello={false} />
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/* ── Permiso de integración ───────────────────────────────────────────── */

function DialogoPermiso({
  proyecto,
  nombre,
  onClose,
  onConfirm,
}: {
  proyecto: string | null;
  nombre: string;
  onClose: () => void;
  onConfirm: (cuerpo: { horas: number | null; max: number | null; alcance: string | null }) => void;
}) {
  const [horas, setHoras] = useState("24");
  const [max, setMax] = useState("");
  const [alcance, setAlcance] = useState("");
  const maxValido = max === "" || (/^\d+$/.test(max) && Number(max) > 0);
  return (
    <Modal
      open={proyecto !== null}
      title={`Permiso de integración · ${nombre}`}
      description="Con permiso, el servicio publica en la rama de integración lo que pase revisión y compuertas. Sin él no integra nada. Nunca hace push ni deploy."
      onClose={onClose}
      width="max-w-md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            variant="primary"
            disabled={!maxValido}
            onClick={() =>
              onConfirm({
                horas: horas === "sin" ? null : Number(horas),
                max: max === "" ? null : Number(max),
                alcance: alcance.trim() || null,
              })
            }
          >
            <KeyRound size={14} /> Dar permiso
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-sm">
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-muted">Durante</span>
          <select className="field" value={horas} onChange={(e) => setHoras(e.target.value)}>
            <option value="2">2 horas</option>
            <option value="8">8 horas</option>
            <option value="24">24 horas</option>
            <option value="72">3 días</option>
            <option value="sin">Sin caducidad</option>
          </select>
        </label>
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-muted">Máximo de integraciones (opcional)</span>
          <input
            className="field"
            inputMode="numeric"
            placeholder="Sin límite"
            value={max}
            onChange={(e) => setMax(e.target.value.trim())}
            aria-invalid={!maxValido}
          />
          {!maxValido ? <span className="mt-1 block text-xs text-danger">Un número entero mayor que 0, o vacío.</span> : null}
        </label>
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-muted">Alcance (opcional, queda en el registro)</span>
          <input className="field" placeholder="p. ej. solo las tareas F3" value={alcance} onChange={(e) => setAlcance(e.target.value)} maxLength={200} />
        </label>
      </div>
    </Modal>
  );
}

/* ── Página ───────────────────────────────────────────────────────────── */

type Confirmacion =
  | { tipo: "brain"; pendiente: Pendiente; accion: "aprobar" | "rechazar" }
  | { tipo: "retirar"; proyecto: string; nombre: string };

export function FabricaPage() {
  const client = useQueryClient();
  const stream = useFabricaStream();
  const estado = useQuery({ queryKey: [...FABRICA_KEY, "estado"], queryFn: fabrica.estado, refetchInterval: 30_000 });
  const tareas = useQuery({ queryKey: [...FABRICA_KEY, "tareas"], queryFn: fabrica.tareas, refetchInterval: 60_000 });
  const relevos = useQuery({ queryKey: [...FABRICA_KEY, "relevos"], queryFn: fabrica.relevos, refetchInterval: 60_000 });
  const proyectos = useQuery({ queryKey: [...FABRICA_KEY, "proyectos"], queryFn: fabrica.proyectos, staleTime: 5 * 60_000 });
  const brain = useQuery({ queryKey: [...FABRICA_KEY, "brain"], queryFn: fabrica.brain, refetchInterval: 60_000 });

  const [permisoPara, setPermisoPara] = useState<string | null>(null);
  const [confirmar, setConfirmar] = useState<Confirmacion | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);

  const accion = useMutation({
    mutationFn: ({ ruta, cuerpo }: { ruta: string; cuerpo: unknown }) => fabrica.post(ruta, cuerpo),
    onSuccess: () => {
      setAviso(null);
      return client.invalidateQueries({ queryKey: FABRICA_KEY });
    },
    onError: (error) => setAviso(mensajeError(error)),
  });
  const enviar = (ruta: string, cuerpo: unknown) => accion.mutate({ ruta, cuerpo });

  const registrados = proyectos.data?.proyectos;
  const nombre = (ruta: string) => nombreProyecto(ruta, registrados);
  const todas = useMemo(() => tareas.data?.proyectos.flatMap((p) => p.abiertas), [tareas.data]);
  const cambiadas = useCambiosDeEstado(todas);

  const colas = useMemo(() => {
    const porRuta = new Map(estado.data?.projects.map((p) => [p.projectPath, p]));
    return [...(tareas.data?.proyectos ?? [])]
      .filter((c) => c.abiertas.length > 0 || c.recientes.length > 0)
      .sort((a, b) => {
        const pa = porRuta.get(a.proyecto)?.priority ?? 100;
        const pb = porRuta.get(b.proyecto)?.priority ?? 100;
        return pa - pb || b.abiertas.length - a.abiertas.length;
      })
      .map((c) => ({ cola: c, estado: porRuta.get(c.proyecto) }));
  }, [estado.data, tareas.data]);

  const pedidos: Pedido[] = [];
  for (const p of brain.data?.pendientes ?? []) {
    pedidos.push({
      key: `brain-${p.id}`,
      icono: <Brain size={15} className="text-violet-soft" />,
      titulo: p.tipo === "skill" ? "Skill propuesta" : "Memoria conjunta propuesta",
      detalle: (
        <>
          {agente(p.agente)}
          {p.proyecto ? ` · ${p.proyecto}` : ""} · {haceTiempo(p.creado)}
          {p.motivo ? <span className="block text-muted">{p.motivo}</span> : null}
        </>
      ),
      cuerpo: p.texto,
      acciones: (
        <>
          <Button variant="primary" onClick={() => setConfirmar({ tipo: "brain", pendiente: p, accion: "aprobar" })}>
            Aprobar
          </Button>
          <Button variant="ghost" onClick={() => setConfirmar({ tipo: "brain", pendiente: p, accion: "rechazar" })}>
            Rechazar
          </Button>
        </>
      ),
    });
  }
  for (const { cola } of colas) {
    for (const t of cola.abiertas.filter((x) => x.estado === "blocked")) {
      pedidos.push({
        key: `bloq-${t.id}`,
        icono: <OctagonAlert size={15} className="text-danger" />,
        titulo: t.titulo,
        detalle: (
          <>
            Bloqueada en {nombre(cola.proyecto)} · {agente(t.runtime)}
            {t.motivo ? <span className="block text-muted">{t.motivo}</span> : null}
            <span className="block text-faint">
              En la terminal: <code className="font-mono text-[11px]">factory reroute</code> la pasa al siguiente agente;{" "}
              <code className="font-mono text-[11px]">factory cancel</code> la descarta.
            </span>
          </>
        ),
        acciones: <CopiarComando texto={`factory reroute ${t.id} --reason "desbloqueo manual"`} />,
      });
    }
  }
  if (!estado.data?.paused.paused) {
    for (const { cola, estado: e } of colas) {
      if (!e || e.paused || cola.abiertas.length === 0 || permisoVigente(e.integrate)) continue;
      pedidos.push({
        key: `permiso-${cola.proyecto}`,
        icono: <KeyRound size={15} className="text-warning" />,
        titulo: `${nombre(cola.proyecto)} trabaja sin permiso de integración`,
        detalle: `${cola.abiertas.length} tareas abiertas. Lo que se apruebe esperará hasta que des permiso.`,
        acciones: (
          <Button onClick={() => setPermisoPara(cola.proyecto)}>
            <KeyRound size={14} /> Dar permiso…
          </Button>
        ),
      });
    }
  }

  const errorPrincipal = estado.error ?? tareas.error;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-ink">Fábrica</h1>
          <p className="mt-1 text-sm text-muted">Cola en vivo y lo que espera tu decisión.</p>
        </div>
        <IndicadorVivo estado={stream} />
      </div>

      {aviso ? (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
          <OctagonAlert size={14} className="mt-0.5 shrink-0" />
          <span className="flex-1">No se aplicó el cambio: {aviso}</span>
          <button type="button" className="font-medium hover:underline" onClick={() => setAviso(null)}>
            Cerrar
          </button>
        </div>
      ) : null}

      {errorPrincipal ? (
        <ErrorState
          error={new Error(mensajeError(errorPrincipal))}
          onRetry={() => void client.invalidateQueries({ queryKey: FABRICA_KEY })}
        />
      ) : estado.data ? (
        <FranjaServicio estado={estado.data} alPausar={(pausado) => enviar("pausa", { pausado, motivo: pausado ? "pausa desde la consola" : null })} />
      ) : (
        <div className="surface h-[74px] animate-pulse" aria-hidden />
      )}

      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] lg:grid-rows-[auto_auto_auto_1fr]">
        <div className="lg:col-start-2 lg:row-start-1">
          <TeNecesita pedidos={pedidos} cargando={estado.isLoading || tareas.isLoading || brain.isLoading} />
        </div>

        <Section
          title="Cola"
          description="Por prioridad: P menor va antes."
          className="lg:col-start-1 lg:row-span-4 lg:row-start-1"
        >
          {tareas.isLoading ? (
            <Esqueleto filas={5} />
          ) : colas.length === 0 ? (
            <Vacio>
              La cola está vacía. Las tareas llegan con{" "}
              <code className="font-mono text-[11px] text-ink">factory runtime enqueue</code> o desde un plan aprobado.
            </Vacio>
          ) : (
            colas.map(({ cola, estado: e }, i) => (
              <GrupoProyecto
                key={cola.proyecto}
                primero={i === 0}
                ocupado={accion.isPending}
                cola={cola}
                estado={e}
                nombre={nombre(cola.proyecto)}
                cambiadas={cambiadas}
                alPausar={(pausado) => enviar("pausa", { proyecto: cola.proyecto, pausado, motivo: pausado ? "pausa desde la consola" : null })}
                alPrioridad={(prioridad) => enviar("prioridad", { proyecto: cola.proyecto, prioridad })}
                alPermiso={() => setPermisoPara(cola.proyecto)}
                alRetirar={() => setConfirmar({ tipo: "retirar", proyecto: cola.proyecto, nombre: nombre(cola.proyecto) })}
              />
            ))
          )}
        </Section>

        <Section title="Relevos" description="Quién tomó el testigo cuando un agente se quedó sin cupo." className="lg:col-start-2 lg:row-start-2">
          {relevos.isLoading ? (
            <Esqueleto filas={2} />
          ) : relevos.error ? (
            <Vacio>{mensajeError(relevos.error)}</Vacio>
          ) : (relevos.data?.relevos.length ?? 0) === 0 ? (
            <Vacio>Sin relevos todavía. Cuando un agente se quede sin cupo en una sesión de <code className="font-mono text-[11px] text-ink">fabrica</code>, aquí verás quién siguió.</Vacio>
          ) : (
            <ol className="divide-y divide-line-soft">
              {relevos.data!.relevos.slice(0, 8).map((r, i) => (
                <li key={`${r.at}-${i}`} className="px-4 py-2.5">
                  <div className="flex items-center gap-1.5 text-sm text-ink">
                    {agente(r.de)} <ArrowRight size={13} className="text-faint" /> {agente(r.a)}
                    <span className="ml-auto text-[11px] tabular-nums text-faint">{haceTiempo(r.at)}</span>
                  </div>
                  <p className="mt-0.5 line-clamp-2 text-[11px] leading-5 text-muted">
                    {r.proyecto ? `${r.proyecto} · ` : ""}
                    {r.mensaje}
                    {r.renueva ? ` · se renueva ${r.renueva}` : ""}
                  </p>
                </li>
              ))}
            </ol>
          )}
        </Section>

        <Section title="Proyectos" description="Siguiente paso según su relevo." className="lg:col-start-2 lg:row-start-3">
          {proyectos.isLoading ? (
            <Esqueleto filas={2} />
          ) : (proyectos.data?.proyectos.length ?? 0) === 0 ? (
            <Vacio>
              Sin proyectos registrados. Regístralos con <code className="font-mono text-[11px] text-ink">fabrica registrar &lt;ruta&gt;</code>.
            </Vacio>
          ) : (
            <ul className="divide-y divide-line-soft">
              {proyectos.data!.proyectos.map((p: ProyectoRegistrado) => (
                <ProyectoFila key={p.slug} proyecto={p} />
              ))}
            </ul>
          )}
        </Section>
      </div>

      <DialogoPermiso
        proyecto={permisoPara}
        nombre={permisoPara ? nombre(permisoPara) : ""}
        onClose={() => setPermisoPara(null)}
        onConfirm={(cuerpo) => {
          if (permisoPara) enviar("integrar", { proyecto: permisoPara, activo: true, ...cuerpo });
          setPermisoPara(null);
        }}
      />
      <ConfirmDialog
        open={confirmar !== null}
        title={
          confirmar?.tipo === "retirar"
            ? `Retirar el permiso de ${confirmar.nombre}`
            : confirmar?.accion === "aprobar"
              ? "Aprobar la propuesta"
              : "Rechazar la propuesta"
        }
        message={
          confirmar?.tipo === "retirar"
            ? "Lo que esté aprobado dejará de integrarse hasta que vuelvas a dar permiso. Lo que ya se está integrando termina."
            : confirmar?.accion === "aprobar"
              ? confirmar.pendiente.tipo === "skill"
                ? "La skill se instalará para los agentes."
                : "La entrada pasará a la memoria conjunta que leen todos los agentes."
              : "La propuesta se archiva como rechazada; no se borra."
        }
        confirmLabel={confirmar?.tipo === "retirar" ? "Retirar" : confirmar?.accion === "aprobar" ? "Aprobar" : "Rechazar"}
        danger={confirmar?.tipo === "brain" && confirmar.accion === "rechazar"}
        onClose={() => setConfirmar(null)}
        onConfirm={() => {
          if (confirmar?.tipo === "retirar") enviar("integrar", { proyecto: confirmar.proyecto, activo: false });
          if (confirmar?.tipo === "brain") enviar("brain", { id: confirmar.pendiente.id, accion: confirmar.accion });
          setConfirmar(null);
        }}
      />
    </div>
  );
}

function CopiarComando({ texto }: { texto: string }) {
  const [copiado, setCopiado] = useState<"si" | "no" | null>(null);
  return (
    <Button
      onClick={() => {
        navigator.clipboard
          ?.writeText(texto)
          .then(() => setCopiado("si"))
          .catch(() => setCopiado("no"));
        window.setTimeout(() => setCopiado(null), 2_000);
      }}
      title={texto}
    >
      <Copy size={14} />
      {copiado === "si" ? "Copiado" : copiado === "no" ? "No se pudo copiar" : "Copiar comando de reruteo"}
    </Button>
  );
}

function ActaModal({ proyecto, onClose }: { proyecto: ProyectoRegistrado; onClose: () => void }) {
  const [agente, setAgente] = useState<"claude" | "codex">("claude");
  const [copiado, setCopiado] = useState<"si" | "no" | null>(null);
  const acta = useQuery({
    queryKey: [...FABRICA_KEY, "acta", proyecto.slug, agente],
    queryFn: () => fabrica.acta(proyecto.slug, agente),
    staleTime: 30_000,
  });
  return (
    <Modal
      open
      onClose={onClose}
      width="max-w-3xl"
      title={`Acta de relevo · ${proyecto.nombre}`}
      description="Git, relevo, cola y el final de la última sesión del agente. Pégala al agente que siga."
      footer={
        <>
          <Button onClick={onClose}>Cerrar</Button>
          <Button
            variant="primary"
            disabled={!acta.data}
            onClick={() => {
              // Sin contexto seguro (http sin localhost) no hay portapapeles: se avisa.
              if (!navigator.clipboard) setCopiado("no");
              else
                navigator.clipboard
                  .writeText(acta.data?.texto ?? "")
                  .then(() => setCopiado("si"))
                  .catch(() => setCopiado("no"));
              window.setTimeout(() => setCopiado(null), 2_000);
            }}
          >
            <Copy size={14} />
            {copiado === "si" ? "Copiada" : copiado === "no" ? "No se pudo copiar" : "Copiar acta"}
          </Button>
        </>
      }
    >
      <div className="mb-3 flex items-center gap-2 text-[12px] text-muted" role="radiogroup" aria-label="Sesión de">
        Sesión de
        {(["claude", "codex"] as const).map((a) => (
          <Button key={a} variant={agente === a ? "primary" : "ghost"} role="radio" aria-checked={agente === a} onClick={() => setAgente(a)}>
            {a === "claude" ? "Claude Code" : "Codex"}
          </Button>
        ))}
      </div>
      {acta.isLoading ? (
        <p className="text-[12px] text-faint">Armando el acta…</p>
      ) : acta.error ? (
        <ErrorState error={acta.error} onRetry={() => acta.refetch()} />
      ) : (
        <>
          {acta.data && !acta.data.conSesion ? (
            <p className="mb-2 text-[11px] text-faint">Sin sesión reciente de ese agente en este proyecto: solo git, relevo y cola.</p>
          ) : null}
          <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap rounded-lg border border-line-soft bg-carbon-950 p-3 font-mono text-[11px] leading-5 text-muted">
            {acta.data?.texto}
          </pre>
        </>
      )}
    </Modal>
  );
}

function ProyectoFila({ proyecto }: { proyecto: ProyectoRegistrado }) {
  const [abierto, setAbierto] = useState(false);
  const [acta, setActa] = useState(false);
  const siguiente = proyecto.siguiente?.replace(/`/g, "") ?? null;
  return (
    <li className="px-4 py-2.5">
      <div className="flex items-center gap-2">
        <span className="truncate text-sm text-ink">{proyecto.nombre}</span>
        {proyecto.cliente ? <Badge tone="violet">cliente</Badge> : null}
        <Button variant="ghost" className="ml-auto" onClick={() => setActa(true)} title="Acta de relevo para pasar el trabajo a otro agente">
          <FileText size={14} />
          Acta
        </Button>
      </div>
      {acta ? <ActaModal proyecto={proyecto} onClose={() => setActa(false)} /> : null}
      {siguiente ? (
        <button
          type="button"
          onClick={() => setAbierto(!abierto)}
          aria-expanded={abierto}
          className="mt-1 block w-full text-left text-[11px] leading-5 text-muted hover:text-ink"
        >
          <span className={cn("whitespace-pre-line", !abierto && "line-clamp-2")}>{siguiente}</span>
        </button>
      ) : (
        <p className="mt-1 text-[11px] text-faint">Sin «siguiente paso» en su relevo.</p>
      )}
    </li>
  );
}
