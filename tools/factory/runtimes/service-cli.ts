/**
 * `factory servicio`: arranque del servicio de la cola sobre PostgreSQL,
 * estado, métricas y la unidad de systemd de usuario.
 *
 * Qué accede: PostgreSQL (`LISTEN factory_rt`, locks consultivos por runtime,
 * tablas de la cola), `~/.config/systemd/user/factory-cola.service` y
 * `~/.config/factory/servicio.env` (solo en `instalar`). Nunca imprime la
 * cadena de conexión.
 */

import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { runArgv } from "../exec.js";
import type { DispatchGuards } from "./dispatch.js";
import { guardsFromEnv } from "./dispatch.js";
import type { PgPoolLike, RtStore } from "./store.js";
import type { ProjectQueueState, RuntimeId } from "./types.js";
import type { QueueNotice } from "./service.js";

/** Ajustes por runtime que antes fijaba el piloto en bash; el entorno explícito manda. */
const PROFILE_DEFAULTS: Partial<Record<RuntimeId, Record<string, string>>> = {
  codex: { FACTORY_HEADLESS_CODEX: "1", FACTORY_CODEX_EFFORT: "xhigh", FACTORY_TASK_TIMEOUT_MINUTES: "50", FACTORY_MAX_ATTEMPTS: "3" },
  "claude-code": { FACTORY_HEADLESS_CLAUDE: "1", FACTORY_TASK_TIMEOUT_MINUTES: "30", FACTORY_MAX_ATTEMPTS: "3" },
  opencode: {
    FACTORY_HEADLESS_OPENCODE: "1",
    FACTORY_DEEPSEEK_MODEL: "deepseek/deepseek-flash",
    FACTORY_TASK_TIMEOUT_MINUTES: "50",
    FACTORY_MAX_ATTEMPTS: "3",
  },
  // Antigravity sigue siendo opt-in explícito (FACTORY_HEADLESS_ANTIGRAVITY=1).
  antigravity: { FACTORY_TASK_TIMEOUT_MINUTES: "30", FACTORY_MAX_ATTEMPTS: "3" },
};

/**
 * Entorno de un runtime: valores por defecto del perfil, después el entorno
 * del proceso, y por último las variables `<NOMBRE>__<RUNTIME>` (p. ej.,
 * `FACTORY_TASK_TIMEOUT_MINUTES__CODEX=40`) para afinar uno solo.
 */
export function runtimeEnv(runtime: RuntimeId, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = env.HOME ?? homedir();
  const defaults: Record<string, string> = { FACTORY_RESERVE_RATIO: "0.3", ...PROFILE_DEFAULTS[runtime] };
  if (runtime === "opencode") {
    defaults.FACTORY_OPENCODE_WORKER_HOME = join(home, ".local/share/factory/opencode-worker");
    defaults.FACTORY_OPENCODE_AUTH_HOME = join(home, ".local/share/factory/opencode-copy");
  }
  const out: NodeJS.ProcessEnv = { ...defaults, ...env };
  const suffix = `__${runtime.toUpperCase().replace(/-/g, "_")}`;
  for (const [key, value] of Object.entries(env)) {
    if (key.endsWith(suffix) && value !== undefined) out[key.slice(0, -suffix.length)] = value;
  }
  return out;
}

export function runtimeGuards(runtime: RuntimeId, env: NodeJS.ProcessEnv = process.env): DispatchGuards {
  return guardsFromEnv(runtimeEnv(runtime, env));
}

interface PgClientLike {
  query: PgPoolLike["query"];
  on(event: "notification", listener: (message: { channel: string; payload?: string }) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  connect(): Promise<unknown>;
  end(): Promise<void>;
}

/**
 * Suscripción a `NOTIFY factory_rt` con un cliente propio que se reconecta
 * solo. Tras reconectar emite un aviso vacío: pudo perderse alguno.
 */
export async function subscribePg(
  newClient: () => PgClientLike,
  listener: (notice: QueueNotice) => void,
  log: (entry: Record<string, unknown>) => void = () => undefined,
): Promise<() => Promise<void>> {
  let closed = false;
  let client: PgClientLike | null = null;
  /** Cliente que aún está conectando o suscribiéndose: también se cierra al cancelar. */
  let pending: PgClientLike | null = null;
  let retry: NodeJS.Timeout | null = null;
  let delay = 1_000;
  const connect = async (): Promise<void> => {
    if (closed) return;
    const next = newClient();
    pending = next;
    let failed = false;
    const fail = (error?: Error) => {
      if (failed || closed) return;
      failed = true;
      log({ at: new Date().toISOString(), event: "listen_lost", error: error?.message ?? "fin de la conexión" });
      next.end().catch(() => undefined);
      if (client === next) client = null;
      retry = setTimeout(() => void connect(), delay);
      delay = Math.min(delay * 2, 60_000);
    };
    next.on("error", fail);
    next.on("end", () => fail());
    next.on("notification", (message) => {
      if (message.channel !== "factory_rt") return;
      listener(parseNotice(message.payload));
    });
    try {
      // Una conexión colgada no debe dejar el servicio sin avisos para siempre.
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("LISTEN no respondió en 15 s")), 15_000);
      });
      try {
        await Promise.race([
          (async () => {
            await next.connect();
            await next.query("LISTEN factory_rt");
          })(),
          timeout,
        ]);
      } finally {
        clearTimeout(timer);
      }
      if (pending === next) pending = null;
      if (closed) {
        await next.end().catch(() => undefined);
        return;
      }
      client = next;
      delay = 1_000;
      listener({ table: "", op: "reconnect", project: null, task: null, status: null });
    } catch (error) {
      if (pending === next) pending = null;
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  };
  await connect();
  return async () => {
    closed = true;
    if (retry) clearTimeout(retry);
    await pending?.end().catch(() => undefined);
    await client?.end().catch(() => undefined);
  };
}

export function parseNotice(payload: string | undefined): QueueNotice {
  try {
    const value = JSON.parse(payload ?? "{}") as Record<string, unknown>;
    const text = (key: string) => (typeof value[key] === "string" ? (value[key] as string) : null);
    return { table: text("table") ?? "", op: text("op") ?? "", project: text("project"), task: text("task"), status: text("status") };
  } catch {
    return { table: "", op: "", project: null, task: null, status: null };
  }
}

interface PoolWithConnect {
  connect(): Promise<{ query: PgPoolLike["query"]; release(): void }>;
}

/** El mismo lock consultivo que `factory dispatch|run`: dos procesos no gastan el mismo saldo. */
export async function lockRuntimePg(pool: PoolWithConnect, runtime: RuntimeId): Promise<(() => Promise<void>) | null> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [`factory_dispatch:${runtime}`]);
    if (!rows[0]?.locked) {
      client.release();
      return null;
    }
  } catch (error) {
    client.release();
    throw error;
  }
  return async () => {
    await client.query("SELECT pg_advisory_unlock(hashtext($1))", [`factory_dispatch:${runtime}`]).catch(() => undefined);
    client.release();
  };
}

export interface QueueMetrics {
  days: number;
  approvalToStart: Percentiles;
  approvalToIntegrated: Percentiles;
  gates: Percentiles;
  queueWait: Percentiles;
}

export interface Percentiles {
  n: number;
  p50: number | null;
  p90: number | null;
}

/** Duraciones en segundos de los últimos `days` días (objetivo: aprobación → inicio, p90 < 30 s). */
export async function queueMetrics(db: PgPoolLike, days = 7, project: string | null = null): Promise<QueueMetrics> {
  const pct = (expr: string) =>
    `count(*)::int AS n, percentile_cont(0.5) WITHIN GROUP (ORDER BY ${expr}) AS p50, percentile_cont(0.9) WITHIN GROUP (ORDER BY ${expr}) AS p90`;
  const scope = "e.created_at > now() - make_interval(days => $1) AND ($2::text IS NULL OR t.project_path = $2)";
  const approvalTo = (kind: string) => `
    WITH x AS (
      SELECT e.created_at AS at,
        (SELECT max(r.created_at) FROM factory_rt_events r
          WHERE r.task_id = e.task_id AND r.kind = 'review' AND r.detail->>'verdict' = 'approved' AND r.created_at <= e.created_at) AS approved_at
      FROM factory_rt_events e JOIN factory_rt_tasks t ON t.id = e.task_id
      WHERE e.kind = '${kind}' AND ${scope}
    )
    SELECT ${pct("extract(epoch FROM at - approved_at)")} FROM x WHERE approved_at IS NOT NULL`;
  const gates = `
    SELECT ${pct("((e.detail->>'duration_ms')::numeric / 1000)")}
    FROM factory_rt_events e JOIN factory_rt_tasks t ON t.id = e.task_id
    WHERE e.kind = 'gates' AND e.detail ? 'duration_ms' AND ${scope}`;
  // Primera toma de cada tarea sobre todo su historial; el filtro de días va después
  // (si no, un reintento reciente contaba como primera toma).
  const wait = `
    WITH x AS (
      SELECT t.project_path, t.created_at, min(e.created_at) AS claimed_at
      FROM factory_rt_tasks t JOIN factory_rt_events e ON e.task_id = t.id AND e.kind = 'claimed'
      GROUP BY t.id, t.project_path, t.created_at
    )
    SELECT ${pct("extract(epoch FROM claimed_at - created_at)")} FROM x
    WHERE claimed_at > now() - make_interval(days => $1) AND ($2::text IS NULL OR project_path = $2)`;
  const read = async (sql: string): Promise<Percentiles> => {
    const { rows } = await db.query<{ n: number; p50: string | number | null; p90: string | number | null }>(sql, [days, project]);
    const row = rows[0];
    const num = (v: string | number | null | undefined) => (v === null || v === undefined ? null : Math.round(Number(v) * 10) / 10);
    return { n: row?.n ?? 0, p50: num(row?.p50), p90: num(row?.p90) };
  };
  return {
    days,
    approvalToStart: await read(approvalTo("integration_started")),
    approvalToIntegrated: await read(approvalTo("integrated")),
    gates: await read(gates),
    queueWait: await read(wait),
  };
}

export interface ServiceReport {
  service: { alive: boolean; detail: Record<string, unknown> | null; ageSeconds: number | null };
  paused: { paused: boolean; reason: string | null; since: Date | null };
  projects: Array<ProjectQueueState & { counts: Record<string, number> }>;
}

export async function serviceReport(store: RtStore, now = new Date()): Promise<ServiceReport> {
  const detail = await store.getServiceStatus();
  const beat = typeof detail?.beat_at === "string" ? Date.parse(detail.beat_at) : Number.NaN;
  const every = typeof detail?.heartbeat_ms === "number" ? detail.heartbeat_ms : 30_000;
  const ageSeconds = Number.isFinite(beat) ? Math.round((now.getTime() - beat) / 1000) : null;
  const alive = ageSeconds !== null && !detail?.stopped_at && ageSeconds * 1000 < every * 3;
  const projects: ServiceReport["projects"] = [];
  for (const project of await store.listQueueProjects()) {
    const counts: Record<string, number> = {};
    for (const task of await store.listTasks(project.projectPath)) counts[task.status] = (counts[task.status] ?? 0) + 1;
    projects.push({ ...project, counts });
  }
  return { service: { alive, detail, ageSeconds }, paused: await store.getQueuePaused(), projects };
}

const seconds = (p: Percentiles) => (p.n === 0 ? "sin datos" : `p50 ${p.p50} s · p90 ${p.p90} s (n=${p.n})`);

export function formatServiceReport(report: ServiceReport, metrics: QueueMetrics | null, now = new Date()): string {
  const out: string[] = [];
  const d = report.service.detail;
  if (report.service.alive) {
    const current = d?.current && typeof d.current === "object" ? Object.keys(d.current as object) : [];
    out.push(`Servicio: activo (pid ${String(d?.pid)} en ${String(d?.host)}, latido hace ${report.service.ageSeconds} s)`);
    out.push(`  runtimes: ${Array.isArray(d?.runtimes) ? (d.runtimes as string[]).join(", ") : "-"}${current.length ? ` · trabajando: ${current.join(", ")}` : ""}`);
  } else {
    out.push(d ? `Servicio: detenido (último latido hace ${report.service.ageSeconds ?? "?"} s)` : "Servicio: nunca arrancado (factory servicio instalar)");
  }
  if (report.paused.paused) out.push(`Cola en PAUSA${report.paused.reason ? `: ${report.paused.reason}` : ""}`);
  out.push("", "Proyectos (prioridad: menor va antes)");
  if (report.projects.length === 0) out.push("  (sin proyectos con trabajo)");
  for (const p of report.projects) {
    const counts = Object.entries(p.counts).filter(([s]) => s !== "integrated" && s !== "cancelled").map(([s, n]) => `${s} ${n}`).join(" · ") || "sin tareas abiertas";
    const permit = p.integrate.enabled
      ? `integra${p.integrate.until ? ` hasta ${p.integrate.until.toLocaleString("es-CO", { hour12: false })}` : ""}${p.integrate.max ? ` (${p.integrate.count}/${p.integrate.max})` : ""}${p.integrate.until && p.integrate.until <= now ? " · CADUCADO" : ""}`
      : "sin permiso de integración";
    out.push(`  ${String(p.priority).padStart(3)} ${p.paused ? "⏸ " : ""}${p.projectPath}`);
    out.push(`      ${counts} · ${permit}${p.paused && p.pausedReason ? ` · pausa: ${p.pausedReason}` : ""}`);
  }
  if (metrics) {
    out.push("", `Métricas (últimos ${metrics.days} días)`);
    out.push(`  aprobación → inicio de integración: ${seconds(metrics.approvalToStart)}${metrics.approvalToStart.p90 !== null ? (metrics.approvalToStart.p90 < 30 ? " ✓ objetivo < 30 s" : " ✗ objetivo < 30 s") : ""}`);
    out.push(`  aprobación → integrada:             ${seconds(metrics.approvalToIntegrated)}`);
    out.push(`  compuertas:                         ${seconds(metrics.gates)}`);
    out.push(`  espera en cola (encolada → tomada): ${seconds(metrics.queueWait)}`);
  }
  return out.join("\n");
}

export const UNIT_NAME = "factory-cola.service";

export function unitPath(home = homedir()): string {
  return join(home, ".config/systemd/user", UNIT_NAME);
}

export function envFilePath(home = homedir()): string {
  return join(home, ".config/factory/servicio.env");
}

/** Archivo de entorno del servicio: `$XDG_CONFIG_HOME/factory/servicio.env` o `~/.config/...`. */
export function serviceEnvFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CONFIG_HOME || join(env.HOME ?? homedir(), ".config"), "factory", "servicio.env");
}

/**
 * Lee una variable del archivo de entorno del servicio (formato systemd:
 * `CLAVE=valor`, con el valor opcionalmente entre comillas simples o dobles).
 * Si se repite la clave, manda la última asignación, como en la consola.
 * Devuelve `undefined` si el archivo no existe, la clave no está o el valor
 * queda vacío. No muta el entorno del proceso.
 */
export function readServiceEnvVar(name: string, file: string = serviceEnvFile()): string | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const key = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^\\s*${key}=(.*)$`);
  let result: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const match = pattern.exec(line);
    if (!match) continue;
    let value = match[1]!.trim();
    if (value.length >= 2 && (value[0] === "'" || value[0] === '"') && value.endsWith(value[0]!)) value = value.slice(1, -1);
    result = value || undefined;
  }
  return result;
}

/**
 * Valor entre comillas para systemd: escapa `\\`, `"` y los especificadores `%`.
 * `$` solo se dobla en ExecStart, que es donde systemd expande variables.
 */
export function systemdQuote(value: string, options: { exec?: boolean } = {}): string {
  if (/[\n\r]/.test(value)) throw new Error("Un valor de la unidad systemd no puede tener saltos de línea.");
  let out = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  if (options.exec) out = out.replace(/\$/g, "$$$$");
  return `"${out}"`;
}

/** Unidad de systemd de usuario. KillMode=mixed: el servicio sale y lo que quede a medias se recupera al volver. */
export function systemdUnit(options: { launcher: string; path: string; envFile: string }): string {
  return `[Unit]
Description=Fábrica: servicio de la cola (factory servicio)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${systemdQuote(options.launcher, { exec: true })} servicio run
EnvironmentFile=${options.envFile.replace(/%/g, "%%")}
Environment=${systemdQuote(`PATH=${options.path}`)}
Restart=on-failure
RestartSec=30
KillMode=mixed
TimeoutStopSec=30

[Install]
WantedBy=default.target
`;
}

/** Valor para un EnvironmentFile de systemd: entre comillas simples, que no interpretan barras. */
function envFileQuote(value: string): string {
  if (/[\n\r']/.test(value)) throw new Error("FACTORY_DATABASE_URL no puede tener saltos de línea ni comillas simples para el archivo de entorno.");
  return `'${value}'`;
}

async function writeAtomic(file: string, content: string, mode: number): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, content, { mode });
  await chmod(tmp, mode);
  await rename(tmp, file);
}

/**
 * Escribe la unidad y, si falta, el archivo de entorno (0600, con la base de
 * datos actual). Solo arranca el servicio con `start`: a partir de ahí trabaja
 * todas las colas no pausadas.
 */
export async function installService(options: { launcher: string; env: NodeJS.ProcessEnv; start: boolean }): Promise<string[]> {
  const home = options.env.HOME ?? homedir();
  const out: string[] = [];
  const envFile = envFilePath(home);
  if (!existsSync(envFile)) {
    const url = options.env.FACTORY_DATABASE_URL;
    if (!url) throw new Error("Define FACTORY_DATABASE_URL para crear el archivo de entorno del servicio.");
    const lines = [`FACTORY_DATABASE_URL=${envFileQuote(url)}`];
    if (options.env.FACTORY_ALLOW_PRODUCTION_DB === "1") lines.push("FACTORY_ALLOW_PRODUCTION_DB=1");
    await writeAtomic(envFile, `# Entorno del servicio de la cola (factory servicio). Modo 0600.\n${lines.join("\n")}\n`, 0o600);
    out.push(`Entorno: ${envFile} (creado, 0600)`);
  } else {
    out.push(`Entorno: ${envFile} (se conserva)`);
  }
  const unit = unitPath(home);
  await writeAtomic(unit, systemdUnit({ launcher: options.launcher, path: options.env.PATH ?? "/usr/bin:/bin", envFile }), 0o644);
  out.push(`Unidad: ${unit}`);
  const reload = await runArgv(["systemctl", "--user", "daemon-reload"], home, 30_000);
  out.push(reload.exitCode === 0 ? "systemctl --user daemon-reload: ok" : `daemon-reload falló: ${reload.stderr.trim()}`);
  if (options.start) {
    const start = await runArgv(["systemctl", "--user", "enable", "--now", UNIT_NAME], home, 60_000);
    out.push(start.exitCode === 0 ? `${UNIT_NAME} habilitado y en marcha` : `No arrancó: ${start.stderr.trim()}`);
  } else {
    out.push(`Para arrancarlo: systemctl --user enable --now ${UNIT_NAME}`);
  }
  return out;
}
