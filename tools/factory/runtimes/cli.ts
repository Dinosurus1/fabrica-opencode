/**
 * CLI `factory`: cola multi-runtime para OpenCode, Claude Code y Codex.
 *
 * Modo pull: el dueño abre Claude Code o Codex en una terminal y el agente usa
 * `factory next --runtime <id>`, `factory checkpoint`, `factory done`. El
 * orquestador usa `factory status`, `factory integrate`, etc.
 *
 * Qué accede: PostgreSQL en `FACTORY_DATABASE_URL` (obligatoria; se rechaza la
 * base de producción `opencode_memory` salvo `FACTORY_ALLOW_PRODUCTION_DB=1`),
 * git del proyecto y archivos `.factory/`. Nunca imprime la cadena de conexión.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { diagnosticoEntrada, HELP_ENTRADA, mainEntrada } from "../entrada/cli.js";
import { killAllChildren, redact, runArgv } from "../exec.js";
import { slugify } from "../paths.js";
import { modelFamily } from "../routing.js";
import { createAdapters, detectInstalledRuntimes, type RuntimeAdapter } from "./adapters.js";
import { leerConfigAgentes, RUNTIME_DE_AGENTE } from "../entrada/agentes.js";
import { nombreDueno } from "../entrada/dueno.js";
import { leerUsoAgy } from "./antigravity.js";
import { leerCupoReal } from "./cupo-real.js";
import { dispatchOnce, guardsFromEnv } from "./dispatch.js";
import { shortId } from "./handoff.js";
import { loadProjectConfig, Orchestrator, resolveRuntimeSettings, type RuntimeSettings } from "./orchestrator.js";
import { parseResumeArg, QUOTA_DISCLAIMER } from "./quota.js";
import { ownerId, QueueService } from "./service.js";
import {
  formatServiceReport,
  installService,
  lockRuntimePg,
  queueMetrics,
  readServiceEnvVar,
  runtimeEnv,
  runtimeGuards,
  serviceEnvFile,
  serviceReport,
  subscribePg,
} from "./service-cli.js";
import { createPgRtStore, type PgPoolLike, type RtStore } from "./store.js";
import { type FreeCatalogRow, liveOpencodeModels, mergeFreeModels } from "./opencode-models.js";
import { RUNTIME_IDS, TASK_ROLES, type Difficulty, type RtTaskStatus, type RuntimeId, type TaskRole } from "./types.js";


/**
 * Runtimes de la cola según `factory agentes`: los desactivados salen de los
 * detectados en el PATH (un contrato o FACTORY_RUNTIMES explícito manda) y el
 * orquestador va primero en arquitectura.
 */
function runtimesDeLaEntrada(): { detectedRuntimes: RuntimeId[]; lead: RuntimeId | null } {
  const config = leerConfigAgentes();
  const apagados = new Set(config.desactivados.map((a) => RUNTIME_DE_AGENTE[a]));
  return {
    detectedRuntimes: detectInstalledRuntimes().filter((runtime) => !apagados.has(runtime)),
    lead: config.orquestador ? RUNTIME_DE_AGENTE[config.orquestador] : null,
  };
}
const HELP = `factory — cola multi-runtime (OpenCode · Claude Code · Codex · Antigravity)

Uso: factory <comando> [opciones]   (--project <ruta> | FACTORY_PROJECT | git del cwd)

Agentes (modo pull):
  next --runtime <id>                 reclama la siguiente tarea asignada y muestra el brief
  claim <id> --runtime <id> [--force] reclama una tarea concreta
  checkpoint <id> -m <mensaje>        commit WIP en la rama de la tarea
  done <id>                           HANDOFF válido + checkpoint → lista para revisión
  review <id> --verdict approved|changes_requested --notes <texto>
  limit <runtime> --message <texto> [--group <g>] [--exit <n>]   reporta un límite de uso

Orquestador:
  init [--integration-branch <rama>]  crea .factory/ (config, .gitignore)
  enqueue-plan <plan.md> [--dry-run]  encola la ola (último bloque json) de un plan revisado
  enqueue --title <t> --role <rol> --acceptance <c> --files <g1,g2> [--difficulty easy|medium|hard]
          [--prefer codex:gpt-6.1-sol,claude-code:opus] [--depends <id,...>] [--description <d>]
  status [--json]                     runtimes, cuota estimada, tareas, aparcadas, modo espera
  tasks [--status <estado>]           lista tareas
  reroute <id> --reason <r> [--count-attempt]  mueve una tarea al siguiente runtime (checkpoint
                                      automático); manual no consume intentos salvo --count-attempt
  cancel <id> --reason <r>
  resume-due                          reanuda aparcadas cuyo resume_at ya pasó
  integrate <id> [--approve] [--accept-same-family]   compuertas + merge (solo con --approve)
  integrate-ready [--approve]         integra todas las entregas con revisión vigente (piloto)
  dispatch --runtime <id> --projects <ruta1,ruta2,…> [--max-runs <n>]
                                      ejecuta en headless tareas del runtime por orden de prioridad
                                      de proyectos, con guardas (FACTORY_RESERVE_RATIO,
                                      FACTORY_MAX_ATTEMPTS, FACTORY_TASK_TIMEOUT_MINUTES);
                                      una sola instancia por runtime (lock en PostgreSQL)
  run --runtime <id> [--no-done] [--timeout-minutes <n>]
                                      modo headless (opt-in FACTORY_HEADLESS_<RUNTIME>=1);
                                      --no-done deja checkpoint sin cerrar (traspaso)

Servicio de la cola (systemd de usuario factory-cola.service; sustituye al piloto):
  servicio estado [--dias <n>] [--json]   vivo/detenido, pausa, proyectos y métricas
  servicio pausar [--project <ruta>] [--motivo <t>]   sin --project pausa toda la cola
  servicio reanudar [--project <ruta>]
  servicio prioridad <n> --project <ruta>             menor va antes (100 por defecto)
  servicio integrar on --project <ruta> [--horas <n>|--sin-caducidad] [--max <n>] [--alcance <t>]
  servicio integrar off --project <ruta>              sin permiso no integra nada
  servicio instalar [--arrancar]       escribe la unidad (y ~/.config/factory/servicio.env)
  servicio run                         el proceso del servicio (lo lanza systemd)

Runtimes, auditor y cuota (estimación local, no saldo oficial):
  runtime enabled                     runtimes habilitados para el proyecto (uno por línea)
  runtime status | quota status
  runtime set-resume <runtime> <ISO|+2h> [--group <g>]
  runtime sync antigravity            lee el saldo oficial de Antigravity (agy usage) y lo
                                      vuelca en el estado (grupo "" = Gemini, claude-gpt)
  runtime disable|enable <runtime> [--group <g>] [--note <n>]
  runtime use <runtime> [--group <g>] [--count <n>]   contabiliza uso hecho fuera de la cola
  deepseek reconcile <execution_id> --cost <usd> --reason <r>   concilia un gasto sin coste verificable
  doctor                              versión y salud de claude, codex, opencode y agy
  db migrate                          aplica plugins/factory/migrations (base de pruebas)

Roles: ${TASK_ROLES.join(", ")} · Runtimes: ${RUNTIME_IDS.filter((r) => r !== "fake").join(", ")}

Con uno o varios runtimes: por defecto se usan los CLI instalados (claude, codex,
opencode; agy solo con FACTORY_HEADLESS_ANTIGRAVITY=1). Fíjalos con
FACTORY_RUNTIMES=antigravity,codex o "runtimes" en el contrato. Gemini (antigravity)
va primero en planificación e implementación cuando está habilitado.
Auditor: FACTORY_AUDITOR=codex | claude-code:opus | opencode:free:* (o "auditor" en el
contrato). Con un solo runtime se acepta que audite su misma familia (queda marcado);
FACTORY_ALLOW_SAME_FAMILY_AUDIT=0|1 o "allowSameFamilyAudit" lo fijan.
`;

interface Parsed {
  positional: string[];
  flags: Map<string, string | true>;
}

function parseArgs(argv: string[]): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-m") {
      flags.set("message", argv[++i] ?? "");
    } else if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      else if (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) flags.set(arg.slice(2), argv[++i]!);
      else flags.set(arg.slice(2), true);
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function flag(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function required(parsed: Parsed, name: string): string {
  const value = flag(parsed, name);
  if (!value) throw new Error(`Falta --${name}.`);
  return value;
}

function list(value: string | undefined): string[] {
  return value ? value.split(",").map((item) => item.trim()).filter(Boolean) : [];
}

function runtimeArg(value: string | undefined): RuntimeId {
  if (!value || !(RUNTIME_IDS as readonly string[]).includes(value)) {
    throw new Error(`Runtime no válido: ${value ?? "(vacío)"}. Usa ${RUNTIME_IDS.join(", ")}.`);
  }
  return value as RuntimeId;
}

/** Raíz del repositorio de la fábrica: sube desde el script hasta plugins/factory/migrations. */
function factoryRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, "plugins", "factory", "migrations"))) return dir;
    dir = dirname(dir);
  }
  throw new Error("No se encontró plugins/factory/migrations desde la CLI.");
}

/**
 * Contratos de proyectos que no tienen `.factory/config.json` propio.
 * Orden: `FACTORY_CONTRACTS_DIR` del entorno > la del archivo de entorno del
 * servicio (`~/.config/factory/servicio.env`) > `<raíz>/projects`.
 */
export function contractsDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.FACTORY_CONTRACTS_DIR;
  if (explicit) return resolve(explicit);
  const fromService = readServiceEnvVar("FACTORY_CONTRACTS_DIR", serviceEnvFile(env));
  if (fromService) return resolve(fromService);
  return join(factoryRoot(), "projects");
}

export function assertSafeDatabaseUrl(url: string | undefined, env: NodeJS.ProcessEnv): string {
  if (!url) throw new Error("Define FACTORY_DATABASE_URL (base de la fábrica). No hay valor por defecto.");
  let name = "";
  try {
    name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  } catch {
    throw new Error("FACTORY_DATABASE_URL no es una URL PostgreSQL válida.");
  }
  if (name === "opencode_memory" && env.FACTORY_ALLOW_PRODUCTION_DB !== "1") {
    throw new Error("FACTORY_DATABASE_URL apunta a opencode_memory (producción). Usa una base de pruebas o FACTORY_ALLOW_PRODUCTION_DB=1 tras la promoción.");
  }
  return url;
}

async function projectPath(parsed: Parsed): Promise<string> {
  const explicit = flag(parsed, "project") ?? process.env.FACTORY_PROJECT;
  const start = explicit ? resolve(explicit) : process.cwd();
  // Desde un worktree de tarea, el proyecto es el checkout principal.
  const result = await runArgv(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], start, 10_000);
  if (result.exitCode !== 0) throw new Error(`${start} no es un repositorio git.`);
  return dirname(result.stdout.trim());
}

function print(value: unknown, json: boolean): void {
  if (json || typeof value !== "string") console.log(JSON.stringify(value, null, 2));
  else console.log(value);
}

function formatStatus(status: Record<string, unknown>): string {
  const out: string[] = [];
  const runtimes = status.runtimes as Array<Record<string, unknown>>;
  out.push(`Runtimes (${QUOTA_DISCLAIMER})`);
  const deepseek = status.deepseek as Record<string, unknown> | undefined;
  if (deepseek) {
    const localOffPeak = new Date(String(deepseek.next_off_peak)).toLocaleString("es-CO", { timeZone: "America/Bogota", hour12: false });
    out.push(`  DeepSeek · ${deepseek.period} (America/Bogota) · próxima disponibilidad off-peak ${localOffPeak} · gasto≈${deepseek.spent_usd}/${deepseek.budget_usd} USD · aviso ${deepseek.warn_usd} USD (estimación local)`);
  }
  for (const r of runtimes) {
    const resume = r.resume_at ? ` · reanuda ${new Date(String(r.resume_at)).toLocaleString()} (${r.source})` : "";
    const soft = r.soft_limit_estimate ? `/${r.soft_limit_estimate}` : "";
    out.push(`  ${String(r.runtime).padEnd(12)} ${String(r.group).padEnd(12)} ${String(r.status).padEnd(13)} uso≈${r.requests_in_window}${soft}${resume}`);
    if (r.group === "deepseek" && r.note) out.push(`    ${r.note}`);
  }
  if (status.waiting_mode) out.push("", "⏸  MODO ESPERA: los tres runtimes están agotados o deshabilitados.");
  const active = status.active as Array<Record<string, unknown>>;
  out.push("", `Tareas activas (${active.length})`);
  for (const t of active) {
    const extra = [t.degraded ? "degradada" : "", t.independence === "broken" ? "independencia rota" : ""].filter(Boolean).join(", ");
    out.push(`  ${t.id} ${String(t.status).padEnd(17)} ${String(t.role).padEnd(15)} ${t.runtime ?? "-"}${t.model ? `:${t.model}` : ""}  ${t.title}${extra ? ` [${extra}]` : ""}`);
    if (t.reason) out.push(`      ↳ ${t.reason}`);
  }
  const parked = status.parked as Array<Record<string, unknown>>;
  out.push("", `Aparcadas hasta reinicio (${parked.length})`);
  for (const t of parked) {
    out.push(`  ${t.id} ${t.resume_at ? new Date(String(t.resume_at)).toLocaleString() : "sin hora"}  ${t.title} — ${t.reason}`);
  }
  return out.join("\n");
}

function formatSettings(settings: RuntimeSettings): string {
  return [
    `  runtimes habilitados: ${settings.enabled?.join(", ") ?? "los tres"} (${settings.enabledSource})`,
    `  auditor: ${settings.auditor.join(" → ") || "cadena de revisión por defecto"} (${settings.auditorSource})`,
    `  auditoría de la misma familia: ${settings.sameFamily.allowed ? "aceptada" : "no aceptada"} (${settings.sameFamily.reason})`,
  ].join("\n");
}

async function migrate(pool: PgPoolLike): Promise<string[]> {
  const dir = join(factoryRoot(), "plugins", "factory", "migrations");
  const files = readdirSync(dir).filter((file) => file.endsWith(".sql")).sort();
  for (const file of files) await pool.query(readFileSync(join(dir, file), "utf8"));
  return files;
}

export interface PlanWaveTask {
  id: string;
  title: string;
  role: TaskRole;
  difficulty: Difficulty;
  files: string[];
  acceptance: string;
  depends: string[];
  description: string;
  /** Cadena preferida opcional, p. ej. ["codex:gpt-6.2-sol", "claude-code:opus"]. */
  prefer: string[];
}

/** Último bloque ```json del plan: la ola ejecutable. Valida rol, dificultad y archivos. */
export function parsePlanWave(markdown: string): PlanWaveTask[] {
  const blocks = [...markdown.matchAll(/```json\s*\n([\s\S]*?)```/g)];
  const last = blocks.at(-1);
  if (!last) throw new Error("El plan no tiene bloque ```json con la ola.");
  const raw = JSON.parse(last[1]!) as unknown;
  const list = Array.isArray(raw) ? raw : Array.isArray((raw as { tasks?: unknown }).tasks) ? (raw as { tasks: unknown[] }).tasks : null;
  if (!list) throw new Error("El bloque JSON debe ser una lista de tareas.");
  return list.map((entry, index) => {
    const item = entry as Record<string, unknown>;
    const role = String(item.role ?? "") as TaskRole;
    if (!TASK_ROLES.includes(role)) throw new Error(`Tarea ${index}: rol no válido ${role}.`);
    const difficulty = String(item.difficulty ?? "medium") as Difficulty;
    if (!["easy", "medium", "hard"].includes(difficulty)) throw new Error(`Tarea ${index}: dificultad no válida.`);
    const files = Array.isArray(item.files) ? item.files.map(String).filter(Boolean) : [];
    if (files.length === 0 && role !== "review") throw new Error(`Tarea ${index}: sin archivos permitidos.`);
    return {
      id: String(item.id ?? `T${index + 1}`),
      title: String(item.title ?? "").trim(),
      role,
      difficulty,
      files,
      acceptance: String(item.acceptance ?? "").trim(),
      depends: Array.isArray(item.depends) ? item.depends.map(String) : [],
      description: String(item.description ?? "").trim(),
      prefer: Array.isArray(item.prefer) ? item.prefer.map(String).filter(Boolean) : [],
    };
  });
}

/**
 * Ordena la ola para encolar: IDs únicos, dependencias internas antes que sus
 * dependientes y sin ciclos. Las dependencias que no están en el plan se
 * devuelven aparte para resolverlas contra la cola existente (antes se
 * descartaban en silencio y la tarea arrancaba sin esperar).
 */
export function orderPlanWave(tasks: PlanWaveTask[]): { ordered: PlanWaveTask[]; external: string[] } {
  const byId = new Map<string, PlanWaveTask>();
  for (const task of tasks) {
    if (byId.has(task.id)) throw new Error(`ID repetido en el plan: ${task.id}.`);
    byId.set(task.id, task);
  }
  const external = new Set<string>();
  const ordered: PlanWaveTask[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (task: PlanWaveTask, path: string[]) => {
    if (state.get(task.id) === "done") return;
    if (state.get(task.id) === "visiting") throw new Error(`Ciclo de dependencias en el plan: ${[...path, task.id].join(" → ")}.`);
    state.set(task.id, "visiting");
    for (const dep of task.depends) {
      const inner = byId.get(dep);
      if (inner) visit(inner, [...path, task.id]);
      else external.add(dep);
    }
    state.set(task.id, "done");
    ordered.push(task);
  };
  for (const task of tasks) visit(task, []);
  return { ordered, external: [...external] };
}

const AGENTS_START = "<!-- factory:multi-runtime:start -->";

/**
 * Instala el modo pull en el proyecto: comando `/factory-next` de Claude Code,
 * prompt guardado para Codex y la sección de AGENTS.md (leída por Codex y
 * OpenCode). No sobrescribe archivos existentes.
 */
export async function installPullTemplates(project: string, templatesDir = join(factoryRoot(), "templates", "runtimes")): Promise<string[]> {
  const written: string[] = [];
  const copy = async (template: string, target: string) => {
    const file = join(project, target);
    if (existsSync(file)) return;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, readFileSync(join(templatesDir, template), "utf8"));
    written.push(target);
  };
  await copy("claude-factory-next.md", ".claude/commands/factory-next.md");
  await copy("codex-next.md", ".factory/prompts/codex-next.md");
  const agents = join(project, "AGENTS.md");
  const current = existsSync(agents) ? readFileSync(agents, "utf8") : "";
  if (!current.includes(AGENTS_START)) {
    const section = readFileSync(join(templatesDir, "agents-section.md"), "utf8");
    await writeFile(agents, current ? `${current.trimEnd()}\n\n${section}` : section);
    written.push("AGENTS.md");
  }
  return written;
}

async function freeModels(pool: PgPoolLike): Promise<string[]> {
  let catalog: FreeCatalogRow[];
  try {
    const { rows } = await pool.query<FreeCatalogRow>(
      `SELECT provider_id || '/' || model_id AS ref,
              (pricing_kind = 'free' AND enabled AND authorized AND NOT prohibited
               AND COALESCE((capabilities->>'tools')::boolean, true)) AS usable,
              (status IS NOT DISTINCT FROM 'missing') AS missing
         FROM factory_models
        WHERE pricing_kind = 'free' OR (provider_id = 'opencode' AND model_id LIKE '%-free')
        ORDER BY provider_id, model_id`,
    );
    catalog = rows;
  } catch {
    // Sin catálogo no se sabe qué prohibió el dueño: ningún gratuito (fail-closed).
    return [];
  }
  // Cruce con lo que el worker de OpenCode ve hoy: el catálogo de la base de la cola no se sincroniza solo.
  const refs = mergeFreeModels(catalog, await liveOpencodeModels());
  // Primero los de familia conocida: una familia `other` no acredita independencia.
  const known = (ref: string) => (modelFamily(ref) === "other" ? 1 : 0);
  return refs.sort((a, b) => known(a) - known(b));
}

interface ServicioContext {
  pool: import("pg").Pool;
  db: PgPoolLike;
  url: string;
  json: boolean;
}

/** `factory servicio …`: el servicio de la cola y sus ajustes en PostgreSQL. */
async function servicioCommand(parsed: Parsed, action: string, rest: string[], ctx: ServicioContext): Promise<number> {
  const store = createPgRtStore(ctx.db);
  const target = async () => projectPath(parsed);
  switch (action) {
    case "run":
      return runServicio(store, ctx);
    case "estado": {
      const days = Number(flag(parsed, "dias") ?? "7");
      if (!Number.isInteger(days) || days <= 0 || days > 3650) throw new Error("--dias debe ser un entero entre 1 y 3650.");
      const project = flag(parsed, "project") ? await target() : null;
      const report = await serviceReport(store);
      const metrics = await queueMetrics(ctx.db, days, project);
      print(ctx.json ? { ...report, metrics } : formatServiceReport(report, metrics), ctx.json);
      return 0;
    }
    case "pausar":
    case "reanudar": {
      const paused = action === "pausar";
      const reason = paused ? (flag(parsed, "motivo") ?? null) : null;
      if (flag(parsed, "project")) {
        const project = await target();
        await store.updateQueueProject(project, { paused, pausedReason: reason });
        print(paused ? `En pausa: ${project}. Lo que esté en curso termina; no se toma nada nuevo.` : `Reanudado: ${project}.`, ctx.json);
      } else {
        await store.setQueuePaused(paused, reason);
        print(paused ? "Cola en pausa. Lo que esté en curso termina; no se toma nada nuevo." : "Cola reanudada.", ctx.json);
      }
      return 0;
    }
    case "prioridad": {
      const priority = Number(rest[0]);
      if (!Number.isInteger(priority) || priority < 0 || priority > 1000) throw new Error("Uso: factory servicio prioridad <0-1000> --project <ruta> (menor va antes).");
      const project = await target();
      await store.updateQueueProject(project, { priority });
      print(`Prioridad ${priority}: ${project}.`, ctx.json);
      return 0;
    }
    case "integrar": {
      const mode = rest[0];
      if (mode !== "on" && mode !== "off") throw new Error("Uso: factory servicio integrar on|off --project <ruta> [--horas <n>|--sin-caducidad] [--max <n>] [--alcance <t>]");
      const project = await target();
      if (mode === "off") {
        await store.updateQueueProject(project, { integrate: { enabled: false } });
        print(`Sin permiso de integración: ${project}.`, ctx.json);
        return 0;
      }
      const hours = parsed.flags.has("sin-caducidad") ? null : Number(flag(parsed, "horas") ?? "24");
      if (hours !== null && (!Number.isFinite(hours) || hours <= 0)) throw new Error("--horas debe ser un número > 0.");
      const max = flag(parsed, "max") ? Number(flag(parsed, "max")) : null;
      if (max !== null && (!Number.isInteger(max) || max <= 0)) throw new Error("--max debe ser un entero > 0.");
      const until = hours === null ? null : new Date(Date.now() + hours * 3_600_000);
      const state = await store.updateQueueProject(project, {
        integrate: {
          enabled: true,
          until,
          max,
          scope: flag(parsed, "alcance") ?? null,
          grantedBy: nombreDueno() ?? "dueño",
          grantedAt: new Date(),
          resetCount: true,
        },
      });
      print(
        ctx.json
          ? state
          : `Permiso de integración en ${project}: ${until ? `hasta ${until.toLocaleString("es-CO", { hour12: false })}` : "sin caducidad"}${max ? `, máximo ${max}` : ""}. Solo entra lo aprobado por revisión independiente y con compuertas en verde.`,
        ctx.json,
      );
      return 0;
    }
    case "instalar": {
      const launcher = join(factoryRoot(), "scripts", "factory");
      for (const line of await installService({ launcher, env: process.env, start: parsed.flags.has("arrancar") })) console.log(line);
      return 0;
    }
    default:
      throw new Error(`Subcomando desconocido: servicio ${action}. Usa factory help.`);
  }
}

/** Proceso de larga vida del servicio (lo lanza systemd). */
async function runServicio(store: RtStore, ctx: ServicioContext): Promise<number> {
  // Un solo servicio por base: el lock vive lo que vive el proceso.
  const singleton = await ctx.pool.connect();
  let locked = false;
  try {
    const { rows } = await singleton.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtext('factory_servicio')) AS locked");
    locked = rows[0]?.locked === true;
    if (!locked) throw new Error("Ya hay un servicio de la cola activo contra esta base (factory servicio estado).");
    return await runServicioLocked(store, ctx);
  } finally {
    // Si el desbloqueo falla, el cliente se descarta (release con error) para no
    // devolver al pool una conexión que aún tiene el lock.
    let unlockError: Error | undefined;
    if (locked) {
      await singleton.query("SELECT pg_advisory_unlock(hashtext('factory_servicio'))").catch((error: Error) => {
        unlockError = error;
      });
    }
    (singleton.release as (error?: Error) => void)(unlockError);
  }
}

async function runServicioLocked(store: RtStore, ctx: ServicioContext): Promise<number> {
  const owner = ownerId();
  const { detectedRuntimes, lead } = runtimesDeLaEntrada();
  const adapters: Partial<Record<RuntimeId, RuntimeAdapter>> = {};
  const runtimes: RuntimeId[] = [];
  for (const runtime of detectedRuntimes) {
    if (runtime === "fake") continue;
    const adapter = createAdapters({ env: runtimeEnv(runtime) })[runtime];
    adapters[runtime] = adapter;
    if (adapter.capabilities().headlessEnabled) runtimes.push(runtime);
  }
  if (runtimes.length === 0) {
    throw new Error("Ningún runtime instalado con headless habilitado (claude, codex, opencode o agy con FACTORY_HEADLESS_ANTIGRAVITY=1).");
  }
  const log = (entry: Record<string, unknown>) => console.log(JSON.stringify(entry));
  const cache = new Map<string, { at: number; orchestrator: Orchestrator }>();
  const require = createRequire(import.meta.url);
  const pg = require("pg") as typeof import("pg");
  const service = new QueueService({
    store,
    runtimes,
    owner,
    log,
    async orchestratorFor(path) {
      const hit = cache.get(path);
      // El contrato del proyecto puede cambiar: se relee cada pocos minutos.
      if (hit && Date.now() - hit.at < 5 * 60_000) return hit.orchestrator;
      if (!existsSync(path)) throw new Error(`No existe el proyecto ${path}.`);
      const orchestrator = new Orchestrator({
        store,
        projectPath: path,
        config: await loadProjectConfig(path, contractsDir()),
        freeModels: () => freeModels(ctx.db),
        adapters,
        detectedRuntimes,
        lead,
        claimOwner: owner,
      });
      cache.set(path, { at: Date.now(), orchestrator });
      return orchestrator;
    },
    guardsFor: (runtime) => runtimeGuards(runtime),
    subscribe: (listener) =>
      subscribePg(() => new pg.Client({ connectionString: ctx.url, application_name: "factory-servicio-listen" }), listener, log),
    lockRuntime: (runtime) => lockRuntimePg(ctx.pool, runtime),
    async beforeDispatch(runtime, orchestrators) {
      if (!orchestrators[0]) return;
      if (runtime === "codex" || runtime === "claude-code") {
        // Cupo real de la cuenta (la misma que usa el dueño a mano): estado global, basta un orquestador.
        await orchestrators[0].syncCupoReal(runtime, leerCupoReal(runtime));
        return;
      }
      if (runtime !== "antigravity") return;
      const cuota = await leerUsoAgy();
      if (cuota.length > 0) await orchestrators[0].syncAntigravityQuota(cuota);
    },
    notify:
      process.env.FACTORY_SERVICE_NOTIFY === "0"
        ? undefined
        : async (title, body) => {
            await runArgv(["notify-send", "-a", "Fábrica", title, body], process.env.HOME ?? "/", 10_000);
          },
  });
  await service.start();
  await new Promise<void>((done) => {
    const onSignal = (signal: NodeJS.Signals) => {
      if (service.busy()) {
        // Una ejecución de decenas de minutos no puede retener la parada: el
        // proceso sale ya y, al volver, el servicio recupera lo que quedó a medias
        // (checkpoint en la rama y de vuelta a la cola, sin contar intento).
        log({ at: new Date().toISOString(), event: "exit_busy", signal, owner, killed: killAllChildren("SIGKILL") });
        process.exit(0);
      }
      void service.stop().then(done, done);
    };
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
  });
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  const [command, sub, ...rest] = parsed.positional;
  const json = parsed.flags.has("json");
  if (!command || command === "help" || parsed.flags.has("help")) {
    console.log(`${HELP}\n${HELP_ENTRADA}`);
    return 0;
  }
  // Entrada a proyectos (registro, agentes, chats, skills): no necesita la base de datos.
  let contracts: string | null = null;
  try {
    contracts = contractsDir();
  } catch {
    contracts = null;
  }
  const entrada = await mainEntrada(argv, contracts);
  if (entrada !== null) return entrada;
  if (command === "doctor") {
    const adapters = createAdapters();
    for (const adapter of Object.values(adapters) as RuntimeAdapter[]) {
      const health = await adapter.health();
      const caps = adapter.capabilities();
      console.log(`${adapter.id.padEnd(12)} ${health.ok ? "ok" : "FALLA"} ${health.version ?? ""} · headless: ${caps.headlessReason}`);
    }
    console.log(`\nEntrada a proyectos\n${(await diagnosticoEntrada()).map((l) => `  ${l}`).join("\n")}`);
    try {
      const project = await projectPath(parsed);
      const settings = resolveRuntimeSettings(await loadProjectConfig(project, contractsDir()), process.env, runtimesDeLaEntrada().detectedRuntimes);
      console.log(`\nProyecto ${project}`);
      console.log(formatSettings(settings));
    } catch (error) {
      console.log(`\nSin proyecto (${error instanceof Error ? error.message : String(error)}).`);
    }
    return 0;
  }

  const url = assertSafeDatabaseUrl(process.env.FACTORY_DATABASE_URL, process.env);
  const require = createRequire(import.meta.url);
  const pg = require("pg") as typeof import("pg");
  const servicio = command === "servicio" && sub === "run";
  const pool = new pg.Pool({ connectionString: url, max: servicio ? 12 : 3, application_name: servicio ? "factory-servicio" : "factory-cli" });
  pool.on("error", (error) => console.error("[factory] pool:", redact(error.message)));
  const db = pool as unknown as PgPoolLike;
  try {
    if (command === "db" && sub === "migrate") {
      print({ applied: await migrate(db) }, true);
      return 0;
    }
    if (command === "servicio") {
      return await servicioCommand(parsed, sub ?? "estado", rest, { pool, db, url, json });
    }
    if (command === "dispatch") {
      const runtime = runtimeArg(flag(parsed, "runtime"));
      const paths = list(required(parsed, "projects"));
      const lockClient = await (pool as unknown as { connect(): Promise<{ query: PgPoolLike["query"]; release(): void }> }).connect();
      try {
        const { rows } = await lockClient.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
          [`factory_dispatch:${runtime}`],
        );
        if (!rows[0]?.locked) throw new Error(`Ya hay un despachador activo para ${runtime}.`);
        const orchestrators: Orchestrator[] = [];
        for (const path of paths) {
          const root = await projectPath({ positional: [], flags: new Map([["project", path]]) });
          orchestrators.push(
            new Orchestrator({
              store: createPgRtStore(db),
              projectPath: root,
              config: await loadProjectConfig(root, contractsDir()),
              freeModels: () => freeModels(db),
              adapters: createAdapters(),
              ...runtimesDeLaEntrada(),
            }),
          );
        }
        const guards = guardsFromEnv();
        const maxRuns = Number(flag(parsed, "max-runs") ?? "50");
        for (let run = 0; run < maxRuns; run++) {
          // Antigravity publica su saldo: se lee antes de cada ejecución (estado global, basta un orquestador).
          if (runtime === "antigravity" && orchestrators[0]) {
            const cuota = await leerUsoAgy();
            if (cuota.length > 0) await orchestrators[0].syncAntigravityQuota(cuota);
          }
          if ((runtime === "codex" || runtime === "claude-code") && orchestrators[0]) {
            await orchestrators[0].syncCupoReal(runtime, leerCupoReal(runtime));
          }
          const outcome = await dispatchOnce(orchestrators, runtime, guards);
          console.log(JSON.stringify({ at: new Date().toISOString(), runtime, ...outcome }));
          if (outcome.status !== "ran") break;
        }
        return 0;
      } finally {
        await lockClient.query("SELECT pg_advisory_unlock_all()").catch(() => undefined);
        lockClient.release();
      }
    }
    const project = await projectPath(parsed);
    const config = await loadProjectConfig(project, contractsDir());
    const orchestrator = new Orchestrator({
      store: createPgRtStore(db),
      projectPath: project,
      config,
      freeModels: () => freeModels(db),
      adapters: createAdapters(),
      ...runtimesDeLaEntrada(),
    });

    switch (command) {
      case "init": {
        const dir = join(project, ".factory");
        await mkdir(dir, { recursive: true });
        const configFile = join(dir, "config.json");
        const external = join(contractsDir(), `${slugify(basename(project))}.json`);
        if (existsSync(external)) {
          // .factory/config.json manda sobre el contrato externo: crearlo con gates: []
          // dejaba el proyecto sin compuertas sin avisar.
          console.error(`Contrato externo ${external}: no se crea .factory/config.json para no taparlo.`);
        } else if (!existsSync(configFile)) {
          await writeFile(
            configFile,
            `${JSON.stringify({ integrationBranch: flag(parsed, "integration-branch") ?? config.integrationBranch, gates: [] }, null, 2)}\n`,
          );
        }
        const ignore = join(dir, ".gitignore");
        if (!existsSync(ignore)) await writeFile(ignore, "inbox/\n");
        const written = await installPullTemplates(project);
        print(`Inicializado ${dir}. Archivos para commitear: .factory/config.json, .factory/.gitignore, ${written.join(", ")}.`, json);
        return 0;
      }
      case "enqueue": {
        const role = required(parsed, "role") as TaskRole;
        if (!TASK_ROLES.includes(role)) throw new Error(`Rol no válido: ${role}.`);
        const { task, decision } = await orchestrator.enqueue({
          title: required(parsed, "title"),
          description: flag(parsed, "description"),
          role,
          difficulty: (flag(parsed, "difficulty") ?? "medium") as Difficulty,
          acceptance: required(parsed, "acceptance"),
          filesAllowed: list(flag(parsed, "files")),
          runtimePreference: list(flag(parsed, "prefer")),
          dependsOn: list(flag(parsed, "depends")),
          baseRef: flag(parsed, "base"),
        });
        print(json ? { task, decision } : `${shortId(task.id)} ${task.status} → ${task.assignedRuntime ?? "-"}${task.assignedModel ? `:${task.assignedModel}` : ""} · ${decision.reason}`, json);
        return 0;
      }
      case "enqueue-plan": {
        // Encola la ola JSON (último bloque ```json) de un plan revisado.
        if (!sub) throw new Error("Uso: factory enqueue-plan <plan.md> [--dry-run]");
        const { ordered: tasks, external } = orderPlanWave(parsePlanWave(readFileSync(resolve(sub), "utf8")));
        // Dependencias fuera del plan: deben existir ya en la cola (ID o prefijo).
        const ids = new Map<string, string>();
        for (const dep of external) {
          try {
            ids.set(dep, await orchestrator.store.resolveTaskId(project, dep));
          } catch {
            throw new Error(`Dependencia desconocida en el plan: ${dep} (no está en el plan ni en la cola). No se encoló nada.`);
          }
        }
        if (parsed.flags.has("dry-run")) {
          print(tasks, true);
          return 0;
        }
        const out: string[] = [];
        for (const item of tasks) {
          const { task, decision } = await orchestrator.enqueue({
            title: `${item.id} · ${item.title}`,
            description: item.description,
            role: item.role,
            difficulty: item.difficulty,
            acceptance: item.acceptance,
            filesAllowed: item.files,
            runtimePreference: item.prefer,
            dependsOn: item.depends.map((dep) => ids.get(dep)!),
          });
          ids.set(item.id, task.id);
          out.push(`${item.id} → ${shortId(task.id)} ${task.status} ${task.assignedRuntime ?? "-"}${task.assignedModel ? `:${task.assignedModel}` : ""} · ${decision.reason}`);
        }
        print(json ? Object.fromEntries(ids) : out.join("\n"), json);
        return 0;
      }
      case "next": {
        const runtime = runtimeArg(flag(parsed, "runtime"));
        const { claimed, skipped } = await orchestrator.next(runtime);
        if (!claimed) {
          print(json ? { claimed: null, skipped } : `Sin tareas para ${runtime}.${skipped.length ? `\n${skipped.join("\n")}` : ""}`, json);
          return 0;
        }
        print(json ? { task: claimed.task, worktree: claimed.worktree, brief: claimed.brief } : `${claimed.brief}\n\ncd ${claimed.worktree}`, json);
        return 0;
      }
      case "claim": {
        if (!sub) throw new Error("Falta el id de la tarea.");
        const info = await orchestrator.claim(sub, runtimeArg(flag(parsed, "runtime")), { force: parsed.flags.has("force") });
        print(json ? { task: info.task, worktree: info.worktree } : `${info.brief}\n\ncd ${info.worktree}`, json);
        return 0;
      }
      case "checkpoint": {
        if (!sub) throw new Error("Falta el id de la tarea.");
        print(await orchestrator.checkpoint(sub, flag(parsed, "message") ?? "checkpoint"), true);
        return 0;
      }
      case "done": {
        if (!sub) throw new Error("Falta el id de la tarea.");
        const out = await orchestrator.done(sub);
        print(
          json
            ? out
            : out.decision
              ? `${shortId(out.task.id)} lista para revisión. Revisión ${shortId(out.review.id)} → ${out.review.assignedRuntime ?? out.review.status} · ${out.decision.reason}`
              : `${shortId(out.task.id)} aprobada sin revisión de IA (solo rutas de reviewSkipPaths); la integración exige compuertas verdes.`,
          json,
        );
        return 0;
      }
      case "review": {
        if (!sub) throw new Error("Falta el id de la revisión.");
        const verdict = required(parsed, "verdict");
        if (verdict !== "approved" && verdict !== "changes_requested") throw new Error("--verdict approved|changes_requested");
        const out = await orchestrator.review(sub, verdict, flag(parsed, "notes") ?? "");
        print(json ? out : `Veredicto ${verdict} registrado · familia revisora ${out.reviewerFamily} · independencia ${out.independence}`, json);
        return 0;
      }
      case "limit": {
        const out = await orchestrator.reportLimit({
          runtime: runtimeArg(sub),
          group: flag(parsed, "group"),
          message: required(parsed, "message"),
          exitCode: flag(parsed, "exit") ? Number(flag(parsed, "exit")) : null,
        });
        print(
          json
            ? out
            : `${sub} → cooling_down hasta ${out.state.resumeAt?.toLocaleString()} (${out.state.source}; estimación salvo observed). Reruteadas: ${out.rerouted.map((r) => `${shortId(r.taskId)}→${r.decision.action === "assign" ? r.decision.target.runtime : "aparcada"}`).join(", ") || "ninguna"}`,
          json,
        );
        return 0;
      }
      case "reroute": {
        if (!sub) throw new Error("Falta el id de la tarea.");
        // Un reruteo manual (reparto de carga) no es un fallo: no consume intentos
        // salvo --count-attempt. Los reruteos por límite sí cuentan.
        print(
          await orchestrator.reroute(sub, flag(parsed, "reason") ?? "manual", {
            countAttempt: parsed.flags.has("count-attempt"),
          }),
          true,
        );
        return 0;
      }
      case "cancel": {
        if (!sub) throw new Error("Falta el id de la tarea.");
        await orchestrator.cancel(sub, flag(parsed, "reason") ?? "manual");
        print("Cancelada.", json);
        return 0;
      }
      case "resume-due": {
        const out = await orchestrator.resumeDue();
        print(json ? out : out.length ? out.map((r) => `${shortId(r.taskId)} → ${r.decision.action}`).join("\n") : "Nada que reanudar.", json);
        return 0;
      }
      case "integrate": {
        if (!sub) throw new Error("Falta el id de la tarea.");
        print(
          await orchestrator.integrate(sub, {
            approve: parsed.flags.has("approve"),
            acceptSameFamily: parsed.flags.has("accept-same-family"),
          }),
          true,
        );
        return 0;
      }
      case "integrate-ready": {
        const out = await orchestrator.integrateReady({
          approve: parsed.flags.has("approve"),
          acceptSameFamily: parsed.flags.has("accept-same-family"),
        });
        if (out.length > 0 || json) print(out, true);
        return 0;
      }
      case "run": {
        // Comparte la exclusión de dispatch: dos CLI no gastan el mismo saldo a la vez.
        const runtime = runtimeArg(flag(parsed, "runtime"));
        const lockClient = await pool.connect();
        try {
          const { rows } = await lockClient.query<{ locked: boolean }>(
            "SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [`factory_dispatch:${runtime}`],
          );
          if (!rows[0]?.locked) throw new Error(`Ya hay una ejecución o despachador activo para ${runtime}.`);
          print(await orchestrator.runHeadless(runtime, {
            finish: !parsed.flags.has("no-done"),
            timeoutMs: flag(parsed, "timeout-minutes") ? Number(flag(parsed, "timeout-minutes")) * 60_000 : undefined,
          }), true);
        } finally {
          await lockClient.query("SELECT pg_advisory_unlock_all()").catch(() => undefined);
          lockClient.release();
        }
        return 0;
      }
      case "status": {
        const status = await orchestrator.status();
        print(json ? status : formatStatus(status), json);
        return 0;
      }
      case "tasks": {
        const statuses = list(flag(parsed, "status")) as RtTaskStatus[];
        const tasks = await orchestrator.store.listTasks(project, statuses);
        print(
          json
            ? tasks
            : tasks.map((t) => `${shortId(t.id)} ${t.status.padEnd(18)} ${t.role.padEnd(15)} ${t.assignedRuntime ?? "-"}  ${t.title}${t.resumeAt ? ` · reanuda ${t.resumeAt.toLocaleString()}` : ""}`).join("\n") || "(sin tareas)",
          json,
        );
        return 0;
      }
      case "deepseek": {
        // Conciliación manual de una ejecución sin coste verificable (consulta el panel de DeepSeek).
        if (sub !== "reconcile" || !rest[0]) throw new Error("Uso: factory deepseek reconcile <execution_id> --cost <usd> --reason <texto>");
        const cost = Number(required(parsed, "cost"));
        if (!Number.isFinite(cost) || cost < 0) throw new Error("--cost debe ser un importe USD ≥ 0.");
        const rows = await db.query<{ task_id: string | null }>(
          "SELECT task_id FROM factory_rt_events WHERE kind IN ('spend','spend_pending') AND detail->>'execution_id' = $1 LIMIT 1",
          [rest[0]],
        );
        if (!rows.rows[0]) throw new Error(`No hay gasto DeepSeek con execution_id ${rest[0]}.`);
        await orchestrator.store.addEvent({
          taskId: rows.rows[0].task_id,
          runtime: "opencode",
          kind: "spend",
          detail: { group: "deepseek", execution_id: rest[0], cost_usd: cost, estimate: true, source: "manual-reconcile", reason: flag(parsed, "reason") ?? "" },
        });
        print(`Ejecución ${rest[0]} conciliada en ${cost} USD.`, json);
        return 0;
      }
      case "quota":
      case "runtime": {
        const action = sub ?? "status";
        if (action === "enabled") {
          const settings = orchestrator.runtimeSettings();
          const enabled = (settings.enabled ?? RUNTIME_IDS).filter((runtime) => runtime !== "fake");
          print(json ? settings : enabled.join("\n"), json);
          return 0;
        }
        if (action === "status") {
          const status = await orchestrator.status();
          print(json ? { disclaimer: QUOTA_DISCLAIMER, runtimes: status.runtimes, deepseek: status.deepseek, waiting_mode: status.waiting_mode } : formatStatus(status).split("\n\nTareas")[0]!, json);
          return 0;
        }
        const runtime = runtimeArg(rest[0]);
        const group = flag(parsed, "group") ?? "";
        if (action === "sync") {
          if (runtime !== "antigravity") throw new Error("Solo Antigravity publica su saldo: factory runtime sync antigravity.");
          const cuota = await leerUsoAgy();
          if (cuota.length === 0) throw new Error("agy usage no devolvió datos (¿agy instalado y con sesión?).");
          print(await orchestrator.syncAntigravityQuota(cuota), true);
          return 0;
        }
        if (action === "set-resume") {
          const when = rest[1];
          if (!when) throw new Error("Uso: factory runtime set-resume <runtime> <ISO|+2h>");
          const state = await orchestrator.setResume(runtime, group, parseResumeArg(when, new Date()));
          print(state, true);
          return 0;
        }
        if (action === "use") {
          // Ejecuciones hechas fuera de la cola (p. ej., planificación) también cuentan en la estimación.
          print(await orchestrator.recordExternalUse(runtime, group, Number(flag(parsed, "count") ?? "1")), true);
          return 0;
        }
        if (action === "disable" || action === "enable") {
          print(await orchestrator.setRuntimeDisabled(runtime, group, action === "disable", flag(parsed, "note") ?? `manual ${action}`), true);
          return 0;
        }
        throw new Error(`Acción desconocida: ${action}`);
      }
      default:
        throw new Error(`Comando desconocido: ${command}. Usa factory help.`);
    }
  } finally {
    await (pool as unknown as { end(): Promise<void> }).end();
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`factory: ${redact(error instanceof Error ? error.message : String(error))}`);
      process.exit(1);
    },
  );
}
