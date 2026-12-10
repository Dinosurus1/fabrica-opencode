/**
 * Servicio persistente de la cola (auditoría 19-11, bloque 2).
 *
 * Un proceso de larga vida (systemd de usuario, `factory servicio run`) que
 * sustituye al piloto en bash, a su archivo STOP y a los scripts de
 * desbloqueo y aviso:
 *
 * - Un trabajador por runtime habilitado. Cada uno lanza como mucho una
 *   ejecución headless a la vez, con la misma exclusión que `factory
 *   dispatch|run` (lock consultivo por runtime), y reparte entre proyectos por
 *   prioridad, antigüedad del trabajo pendiente y turnos.
 * - Un integrador que solo integra donde hay permiso vigente (`factory
 *   servicio integrar`) y consume ese permiso en cada integración.
 * - Se despierta con los avisos de PostgreSQL (`LISTEN factory_rt`), con un
 *   sondeo de respaldo y con un temporizador al próximo `resume_at` (tareas
 *   aparcadas o cupos que se renuevan).
 * - Late en sus claims. Los intentos que dejan de latir (proceso caído,
 *   reinicio) se recuperan: lo hecho queda en la rama y la tarea vuelve a la
 *   cola sin contar intento.
 * - La pausa global y la de cada proyecto viven en PostgreSQL: sobreviven a
 *   reinicios y la CLI las cambia sin tocar el proceso.
 * - Reintenta las tareas bloqueadas solo porque no había runtime libre y avisa
 *   (notificación de escritorio) cuando la cola de un proyecto se vacía, cuando
 *   algo necesita al dueño o cuando un proyecto lleva horas sin avanzar.
 */

import { hostname } from "node:os";
import { dispatchOnce, type DispatchGuards, type DispatchOutcome } from "./dispatch.js";
import type { Orchestrator } from "./orchestrator.js";
import type { RtStore } from "./store.js";
import type { IntegrationPermit, ProjectQueueState, RtClaim, RuntimeId } from "./types.js";

export interface QueueNotice {
  table: string;
  op: string;
  project: string | null;
  task: string | null;
  status: string | null;
}

export interface ServiceTiming {
  /** Sondeo de respaldo si no llega ningún aviso. */
  fallbackMs: number;
  /** Latido de los claims propios y del estado del servicio. */
  heartbeatMs: number;
  /** Un claim con latido más viejo que esto se considera huérfano. */
  leaseMs: number;
  /** Mínimo entre dos comprobaciones sin trabajo de un mismo trabajador. */
  minIdleMs: number;
  /** Cada cuánto de espera sube un punto la prioridad efectiva de un proyecto. */
  agingMs: number;
  /** Mínimo entre dos reintentos de una tarea bloqueada por falta de runtime. */
  unroutableRetryMs: number;
  /** Sin eventos en un proyecto con tareas abiertas durante esto → aviso de atasco. */
  stuckMs: number;
}

export const DEFAULT_TIMING: ServiceTiming = {
  fallbackMs: 60_000,
  heartbeatMs: 30_000,
  leaseMs: 180_000,
  minIdleMs: 2_000,
  agingMs: 2 * 3_600_000,
  unroutableRetryMs: 5 * 60_000,
  stuckMs: 12 * 3_600_000,
};

/** Motivo con el que la política bloquea una tarea que ningún runtime puede tomar ahora. */
export const UNROUTABLE_PREFIX = "Ninguna alternativa adecuada";

export interface QueueServiceDeps {
  store: RtStore;
  runtimes: RuntimeId[];
  /** Identidad de los claims de este proceso (ver `ownerId`). */
  owner: string;
  orchestratorFor(projectPath: string): Promise<Orchestrator>;
  guardsFor(runtime: RuntimeId): DispatchGuards;
  /** Avisos de cambios en la cola; devuelve cómo cancelar la suscripción. */
  subscribe(listener: (notice: QueueNotice) => void): Promise<() => Promise<void>>;
  /** Exclusión por runtime compartida con la CLI; `null` si otro proceso la tiene. */
  lockRuntime(runtime: RuntimeId): Promise<(() => Promise<void>) | null>;
  /** Antes de cada despacho (p. ej., leer el cupo oficial de Antigravity). */
  beforeDispatch?(runtime: RuntimeId, orchestrators: readonly Orchestrator[]): Promise<void>;
  /** ¿Sigue vivo el dueño de un claim? `null` si no se puede saber (otra máquina). */
  ownerAlive?(owner: string): boolean | null;
  /** Aviso al dueño (p. ej., notify-send); sin valor, solo queda en el registro. */
  notify?: (title: string, body: string) => Promise<void>;
  now?: () => Date;
  log?: (entry: Record<string, unknown>) => void;
  timing?: Partial<ServiceTiming>;
}

export type WorkResult =
  | DispatchOutcome
  | { status: "paused"; reason: string | null }
  | { status: "locked" }
  | { status: "no_projects" }
  | { status: "error"; error: string };

/** Permiso vigente: activado, sin caducar y por debajo del tope. */
export function permitValid(permit: IntegrationPermit, now: Date): boolean {
  if (!permit.enabled) return false;
  if (permit.until && permit.until.getTime() <= now.getTime()) return false;
  return permit.max === null || permit.count < permit.max;
}

/** `servicio:<equipo>:<pid>:<arranque>`: único por proceso. */
export function ownerId(pid = process.pid, host = hostname(), started = new Date()): string {
  return `servicio:${host}:${pid}:${started.toISOString()}`;
}

export function parseOwner(owner: string): { host: string; pid: number } | null {
  const match = /^servicio:([^:]+):(\d+):/.exec(owner);
  return match ? { host: match[1]!, pid: Number(match[2]) } : null;
}

/** En la misma máquina se puede comprobar el pid; en otra, no se sabe. */
export function ownerAliveLocal(owner: string, host = hostname()): boolean | null {
  const parsed = parseOwner(owner);
  if (!parsed || parsed.host !== host) return null;
  try {
    process.kill(parsed.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Orden de atención: prioridad (menor antes) que mejora un punto por cada
 * `agingMs` que lleva esperando la tarea más vieja del proyecto, y a igualdad,
 * el que hace más que no se atiende (turnos).
 */
export function orderProjects(
  projects: readonly ProjectQueueState[],
  oldestWaiting: ReadonlyMap<string, Date | null>,
  lastServed: ReadonlyMap<string, number>,
  now: Date,
  agingMs: number,
): ProjectQueueState[] {
  const effective = (p: ProjectQueueState) => {
    const oldest = oldestWaiting.get(p.projectPath);
    const waited = oldest ? Math.max(0, now.getTime() - oldest.getTime()) : 0;
    return p.priority - Math.floor(waited / Math.max(1, agingMs));
  };
  return [...projects].sort(
    (a, b) =>
      effective(a) - effective(b) ||
      (lastServed.get(a.projectPath) ?? 0) - (lastServed.get(b.projectPath) ?? 0) ||
      a.projectPath.localeCompare(b.projectPath),
  );
}

export class QueueService {
  private readonly deps: QueueServiceDeps;
  private readonly timing: ServiceTiming;
  private readonly now: () => Date;
  private readonly log: (entry: Record<string, unknown>) => void;
  private readonly startedAt: Date;
  private stopping = false;
  private waiters = new Set<() => void>();
  /** Sube con cada aviso: un aviso que llega mientras se trabaja no se pierde. */
  private wakeGen = 0;
  private loops: Promise<void>[] = [];
  private beatTimer: NodeJS.Timeout | null = null;
  private unsubscribe: (() => Promise<void>) | null = null;
  private readonly lastServed = new Map<string, number>();
  private readonly current = new Map<RuntimeId, { since: string }>();
  private lastIntegration: Array<Record<string, unknown>> = [];
  private integrating = false;
  private readonly lastUnroutableRetry = new Map<string, number>();
  /** Avisos ya dados, para no repetirlos: clave → huella del estado avisado. */
  private readonly noticed = new Map<string, string>();
  /** Proyectos vistos con trabajo abierto: al vaciarse dejan de listarse, pero hay que avisar. */
  private readonly watched = new Set<string>();

  constructor(deps: QueueServiceDeps) {
    this.deps = deps;
    this.timing = { ...DEFAULT_TIMING, ...deps.timing };
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? ((entry) => console.log(JSON.stringify(entry)));
    this.startedAt = this.now();
  }

  async start(): Promise<void> {
    this.log({ at: this.now().toISOString(), event: "start", owner: this.deps.owner, runtimes: this.deps.runtimes });
    await this.recoverStale();
    this.unsubscribe = await this.deps.subscribe((notice) => this.wake(notice));
    await this.beat();
    this.beatTimer = setInterval(() => {
      this.beat().catch((error) => this.log({ at: this.now().toISOString(), event: "beat_error", error: message(error) }));
    }, this.timing.heartbeatMs);
    for (const runtime of this.deps.runtimes) this.loops.push(this.workerLoop(runtime));
    this.loops.push(this.integratorLoop());
  }

  /** Deja de tomar trabajo, espera a que terminen las rondas en curso y publica el cierre. */
  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    if (this.beatTimer) clearInterval(this.beatTimer);
    this.wake(null);
    try {
      await this.unsubscribe?.();
    } catch {
      // La conexión de avisos ya estaba caída: nada que cerrar.
    }
    await Promise.allSettled(this.loops);
    await this.deps.store.putServiceStatus({ ...this.snapshot(), stopped_at: this.now().toISOString() }).catch(() => undefined);
    this.log({ at: this.now().toISOString(), event: "stop", owner: this.deps.owner });
  }

  /** ¿Hay una ejecución headless o una integración en curso? */
  busy(): boolean {
    return this.current.size > 0 || this.integrating;
  }

  /** Orquestadores de los proyectos que se pueden abrir; los demás se registran y se saltan. */
  private async orchestratorsFor(projects: readonly ProjectQueueState[]): Promise<Orchestrator[]> {
    const out: Orchestrator[] = [];
    for (const project of projects) {
      try {
        out.push(await this.deps.orchestratorFor(project.projectPath));
      } catch (error) {
        this.log({ at: this.now().toISOString(), event: "project_error", project: project.projectPath, error: message(error) });
      }
    }
    return out;
  }

  /** Despierta a todos los trabajadores y al integrador. */
  wake(_notice: QueueNotice | null): void {
    this.wakeGen++;
    const waiters = [...this.waiters];
    this.waiters.clear();
    for (const resolve of waiters) resolve();
  }

  snapshot(): Record<string, unknown> {
    const parsed = parseOwner(this.deps.owner);
    return {
      owner: this.deps.owner,
      host: parsed?.host ?? null,
      pid: parsed?.pid ?? null,
      started_at: this.startedAt.toISOString(),
      beat_at: this.now().toISOString(),
      heartbeat_ms: this.timing.heartbeatMs,
      runtimes: this.deps.runtimes,
      current: Object.fromEntries(this.current),
      last_integration: this.lastIntegration,
    };
  }

  /**
   * Recupera claims huérfanos: con latido caducado, o de un servicio de esta
   * máquina cuyo proceso ya no existe (tras un reinicio no hace falta esperar
   * a que caduque el latido).
   */
  async recoverStale(): Promise<Array<{ taskId: string; recovered: boolean; reason: string }>> {
    const now = this.now();
    const out: Array<{ taskId: string; recovered: boolean; reason: string }> = [];
    const withBeat = await this.deps.store.staleClaims(new Date(now.getTime() + 1));
    for (const claim of withBeat) {
      if (claim.owner === this.deps.owner) continue;
      const reason = this.staleReason(claim, now);
      if (!reason) continue;
      try {
        const orchestrator = await this.deps.orchestratorFor(claim.projectPath);
        const result = await orchestrator.recoverStaleClaim(claim.taskId, reason, { attemptId: claim.attemptId });
        out.push({ taskId: claim.taskId, recovered: result.recovered, reason });
        this.log({ at: now.toISOString(), event: "stale_claim", task: claim.taskId, runtime: claim.runtime, reason, ...result });
      } catch (error) {
        this.log({ at: now.toISOString(), event: "stale_claim_error", task: claim.taskId, error: message(error) });
      }
    }
    return out;
  }

  private staleReason(claim: RtClaim, now: Date): string | null {
    if (!claim.owner || !claim.heartbeatAt) return null;
    // Un proceso de esta máquina que ya no existe no vuelve a latir: no hace falta
    // esperar al plazo. El plazo manda siempre (también si el pid se reutilizó).
    const alive = (this.deps.ownerAlive ?? ownerAliveLocal)(claim.owner);
    if (alive === false) return `el proceso ${claim.owner} ya no existe`;
    const age = now.getTime() - claim.heartbeatAt.getTime();
    if (age > this.timing.leaseMs) return `sin latido desde hace ${Math.round(age / 1000)} s`;
    return null;
  }

  private async beat(): Promise<void> {
    await this.deps.store.heartbeat(this.deps.owner);
    await this.deps.store.putServiceStatus(this.snapshot());
    await this.recoverStale();
  }

  /** Espera un aviso o hasta `ms` (lo que llegue antes); no espera si ya llegó uno desde `since`. */
  private waitForWake(ms: number, since?: number): Promise<void> {
    if (this.stopping || (since !== undefined && since !== this.wakeGen)) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      this.waiters.add(done);
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  }

  /** Cuánto dormir sin avisos: respaldo, o hasta el próximo `resume_at` si llega antes. */
  private async idleDelay(hint: string | null = null): Promise<number> {
    const now = this.now().getTime();
    let delay = this.timing.fallbackMs;
    let next = Number.NaN;
    try {
      next = (await this.deps.store.nextWakeAt())?.getTime() ?? Number.NaN;
    } catch (error) {
      // Sin base no hay temporizador: queda el sondeo de respaldo (el bucle sigue vivo).
      this.log({ at: this.now().toISOString(), event: "wake_query_error", error: message(error) });
    }
    const candidates = [hint ? Date.parse(hint) : Number.NaN, next];
    for (const at of candidates) if (Number.isFinite(at)) delay = Math.min(delay, Math.max(this.timing.minIdleMs, at - now + 1_000));
    return delay;
  }

  private async activeProjects(): Promise<ProjectQueueState[]> {
    return (await this.deps.store.listQueueProjects()).filter((p) => !p.paused);
  }

  async workOnce(runtime: RuntimeId): Promise<WorkResult> {
    const pause = await this.deps.store.getQueuePaused();
    if (pause.paused) return { status: "paused", reason: pause.reason };
    // Mantenimiento antes de filtrar: un proyecto con solo bloqueadas por falta de
    // runtime también se reintenta.
    const active = await this.activeProjects();
    await this.retryUnroutable(active);
    // Solo proyectos con algo que tomar, retomar o reanudar: los demás (sin tareas, o
    // una ruta que ya no existe) no se abren en cada aviso.
    const projects: ProjectQueueState[] = [];
    const oldest = new Map<string, Date | null>();
    for (const project of active) {
      const pending = await this.deps.store.listTasks(project.projectPath, ["queued", "claimed", "parked_until_reset"]);
      if (pending.length === 0) continue;
      projects.push(project);
      const waiting = pending.filter((t) => t.status === "queued");
      oldest.set(project.projectPath, waiting.reduce<Date | null>((min, t) => (!min || t.createdAt < min ? t.createdAt : min), null));
    }
    if (projects.length === 0) return { status: "no_projects" };
    const ordered = orderProjects(projects, oldest, this.lastServed, this.now(), this.timing.agingMs);
    const release = await this.deps.lockRuntime(runtime);
    if (!release) return { status: "locked" };
    this.current.set(runtime, { since: this.now().toISOString() });
    try {
      const orchestrators = await this.orchestratorsFor(ordered);
      await this.deps.beforeDispatch?.(runtime, orchestrators);
      const outcome = await dispatchOnce(orchestrators, runtime, this.deps.guardsFor(runtime));
      if (outcome.status === "ran") this.lastServed.set(outcome.project, this.now().getTime());
      return outcome;
    } finally {
      this.current.delete(runtime);
      await release();
    }
  }

  private async workerLoop(runtime: RuntimeId): Promise<void> {
    let errors = 0;
    let lastQuiet = "";
    while (!this.stopping) {
      const gen = this.wakeGen;
      let result: WorkResult;
      try {
        result = await this.workOnce(runtime);
        errors = 0;
      } catch (error) {
        result = { status: "error", error: message(error) };
        errors++;
      }
      // Lo que ejecuta o falla se registra siempre; las esperas (pausa, cupo,
      // lock), solo cuando cambian, para no llenar el registro en cada aviso.
      const quiet = result.status === "ran" || result.status === "error" ? "" : JSON.stringify(result);
      if (result.status !== "idle" && result.status !== "no_projects" && (quiet === "" || quiet !== lastQuiet)) {
        this.log({ at: this.now().toISOString(), event: "work", runtime, ...result });
      }
      lastQuiet = quiet;
      if (this.stopping) break;
      if (result.status === "ran") continue;
      if (result.status === "error") {
        await this.waitForWake(Math.min(this.timing.fallbackMs, this.timing.minIdleMs * 2 ** Math.min(errors, 6)));
        continue;
      }
      const started = Date.now();
      await this.waitForWake(await this.idleDelay(result.status === "waiting" ? result.resumeAt : null), gen);
      // Los avisos que provoca el propio trabajo no deben convertir la espera en un sondeo continuo.
      const elapsed = Date.now() - started;
      if (!this.stopping && elapsed < this.timing.minIdleMs) await this.sleep(this.timing.minIdleMs - elapsed);
    }
  }

  /** Integra lo aprobado en los proyectos con permiso vigente. */
  async integrateOnce(): Promise<Array<Record<string, unknown>>> {
    const pause = await this.deps.store.getQueuePaused();
    if (pause.paused) return [];
    const out: Array<Record<string, unknown>> = [];
    this.integrating = true;
    try {
      for (const project of await this.activeProjects()) {
        if (!permitValid(project.integrate, this.now())) continue;
        const [orchestrator] = await this.orchestratorsFor([project]);
        if (!orchestrator) continue;
        const path = project.projectPath;
        const results = await orchestrator.integrateReady({
          approve: true,
          // Antes de cada intento: pausa (global y del proyecto) y permiso vigente.
          permit: async () => {
            if ((await this.deps.store.getQueuePaused()).paused) return false;
            const current = await this.deps.store.getQueueProject(path);
            return !current.paused && permitValid(current.integrate, this.now());
          },
          // Se descuenta justo antes de publicar y de forma atómica: una base en rojo
          // o compuertas fallidas no gastan permiso, y uno revocado a mitad no publica.
          beforePublish: () => this.deps.store.consumeIntegrationPermit(path, this.now()),
        });
        for (const result of results) out.push({ project: project.projectPath, ...result });
      }
    } finally {
      this.integrating = false;
    }
    if (out.length > 0) this.lastIntegration = out.slice(-10);
    return out;
  }

  /**
   * Reintenta las tareas que la política bloqueó porque ningún runtime podía
   * tomarlas en ese momento (sustituye al script de desbloqueo): sin contar
   * intento ni excluir el runtime anterior, y como mucho una vez cada
   * `unroutableRetryMs` por tarea.
   */
  async retryUnroutable(projects: readonly ProjectQueueState[]): Promise<string[]> {
    const retried: string[] = [];
    const now = this.now().getTime();
    for (const project of projects) {
      for (const task of await this.deps.store.listTasks(project.projectPath, ["blocked"])) {
        if (!task.parkedReason?.startsWith(UNROUTABLE_PREFIX)) continue;
        if (now - (this.lastUnroutableRetry.get(task.id) ?? 0) < this.timing.unroutableRetryMs) continue;
        this.lastUnroutableRetry.set(task.id, now);
        try {
          const orchestrator = await this.deps.orchestratorFor(project.projectPath);
          const decision = await orchestrator.reroute(task.id, "reintento automático: runtime libre", { excludeCurrent: false, countAttempt: false });
          retried.push(task.id);
          this.log({ at: this.now().toISOString(), event: "unroutable_retry", task: task.id, action: decision.action });
        } catch (error) {
          this.log({ at: this.now().toISOString(), event: "unroutable_retry_error", task: task.id, error: message(error) });
        }
      }
    }
    return retried;
  }

  /** Estado de un proyecto para los avisos al dueño. */
  async projectWatch(projectPath: string): Promise<ProjectWatch> {
    const tasks = await this.deps.store.listTasks(projectPath);
    const open = tasks.filter((t) => t.status !== "integrated" && t.status !== "cancelled");
    const blocked = open
      .filter((t) => t.status === "blocked" && !t.parkedReason?.startsWith(UNROUTABLE_PREFIX))
      .map((t) => ({ id: t.id, title: t.title, reason: t.parkedReason, since: t.updatedAt?.toISOString() ?? null }));
    let lastEventAt: Date | null = null;
    for (const task of open) {
      const at = task.updatedAt;
      if (at && (!lastEventAt || at > lastEventAt)) lastEventAt = at;
    }
    return { open: open.length, blocked, lastEventAt, integrated: tasks.filter((t) => t.status === "integrated").length };
  }

  /**
   * Avisos (sustituye al vigilante de fase): cola vacía tras integrar algo,
   * tareas bloqueadas que necesitan al dueño y proyectos sin avance. Cada
   * situación se avisa una vez mientras no cambie.
   */
  async watch(): Promise<Array<{ title: string; body: string }>> {
    const sent: Array<{ title: string; body: string }> = [];
    const say = async (key: string, fingerprint: string, title: string, body: string) => {
      if (this.noticed.get(key) === fingerprint) return;
      this.noticed.set(key, fingerprint);
      sent.push({ title, body });
      this.log({ at: this.now().toISOString(), event: "notice", title, body });
      await this.deps.notify?.(title, body).catch(() => undefined);
    };
    const now = this.now().getTime();
    // Con toda la cola en pausa, que nada avance es lo esperado: no se avisa de atascos.
    const globalPause = (await this.deps.store.getQueuePaused()).paused;
    const projects = new Map((await this.deps.store.listQueueProjects()).map((p) => [p.projectPath, p] as const));
    for (const path of this.watched) if (!projects.has(path)) projects.set(path, await this.deps.store.getQueueProject(path));
    for (const [path, project] of projects) {
      const name = path.split("/").filter(Boolean).pop() ?? path;
      const state = await this.projectWatch(path);
      if (state.open === 0) {
        // Solo si este proceso lo vio con trabajo: al arrancar no se avisa de colas viejas.
        if (this.watched.delete(path) && state.integrated > 0) {
          await say(`empty:${path}`, String(state.integrated), `Fábrica · ${name}`, `Cola terminada: ${state.integrated} tareas integradas.`);
        }
        continue;
      }
      this.watched.add(path);
      this.noticed.delete(`empty:${path}`);
      if (state.blocked.length > 0) {
        // La huella lleva cuándo se bloqueó cada una: si la misma tarea sale y vuelve a
        // bloquearse (aunque sea entre dos sondeos), se avisa otra vez.
        const ids = state.blocked.map((t) => `${t.id}@${t.since ?? ""}`).sort().join(",");
        const first = state.blocked[0]!;
        await say(`blocked:${path}`, ids, `Fábrica · ${name}: ${state.blocked.length} bloqueada(s)`, `${first.title}${first.reason ? ` — ${first.reason}` : ""}`);
      }
      if (!globalPause && !project.paused && state.lastEventAt && now - state.lastEventAt.getTime() > this.timing.stuckMs) {
        const hours = Math.round((now - state.lastEventAt.getTime()) / 3_600_000);
        await say(`stuck:${path}`, state.lastEventAt.toISOString(), `Fábrica · ${name} sin avanzar`, `${state.open} tareas abiertas y nada nuevo en ${hours} h.`);
      }
    }
    return sent;
  }

  private async integratorLoop(): Promise<void> {
    let errors = 0;
    let lastLogged = "";
    while (!this.stopping) {
      const gen = this.wakeGen;
      try {
        const results = await this.integrateOnce();
        await this.watch();
        errors = 0;
        // Una base en rojo ya diagnosticada se repite en cada ronda: solo se registra si cambia.
        const fingerprint = JSON.stringify(results);
        if (results.length > 0 && fingerprint !== lastLogged) this.log({ at: this.now().toISOString(), event: "integrate", results });
        lastLogged = fingerprint;
        // Si algo se integró, puede haber más (dependencias recién desbloqueadas).
        if (results.some((r) => r.status === "integrated")) continue;
      } catch (error) {
        errors++;
        this.log({ at: this.now().toISOString(), event: "integrate_error", error: message(error) });
        await this.waitForWake(Math.min(this.timing.fallbackMs, this.timing.minIdleMs * 2 ** Math.min(errors, 6)));
        continue;
      }
      if (this.stopping) break;
      const started = Date.now();
      await this.waitForWake(await this.idleDelay(), gen);
      const elapsed = Date.now() - started;
      if (!this.stopping && elapsed < this.timing.minIdleMs) await this.sleep(this.timing.minIdleMs - elapsed);
    }
  }
}

export interface ProjectWatch {
  open: number;
  blocked: Array<{ id: string; title: string; reason: string | null; since: string | null }>;
  lastEventAt: Date | null;
  integrated: number;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
