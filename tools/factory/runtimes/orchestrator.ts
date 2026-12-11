/**
 * Orquestador multi-runtime: cola, claims, worktrees, checkpoints, traspaso,
 * política de límites (degradar → rerutear → aparcar → reanudar), revisión
 * cruzada e integración con aprobación humana.
 *
 * Qué accede: el store (PostgreSQL o memoria), git del proyecto mediante
 * `runArgv` (sin shell), archivos `.factory/` del proyecto y de los worktrees,
 * y, solo para compuertas configuradas por el dueño en `.factory/config.json`,
 * `runCommand`. Nunca hace push ni toca ramas fuera de `factory/rt/*` salvo el
 * merge a la rama de integración con `approve: true`.
 */

import { type Dirent, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { runArgv, runCommand, tail } from "../exec.js";
import { globsOverlap, isSensitiveTask, matchesGlob, slugify, staticPrefix } from "../paths.js";
import { modelFamily } from "../routing.js";
import { extractAgentText, extractOpencodeCost, type RuntimeAdapter } from "./adapters.js";
import { BOGOTA_TIME_ZONE, isPeak, nextOffPeak, nextPeak } from "./offpeak.js";
import {
  agentBrief,
  handoffFromOutput,
  handoffPath,
  handoffTemplate,
  shortId,
  validateHandoff,
} from "./handoff.js";
import { detectLimitSignal, type LimitSignal } from "./limits.js";
import { AGY_GROUP_GEMINI, AGY_GROUP_OTHER, stateFromAgyUsage, type CuotaAgy } from "./antigravity.js";
import { stateFromCupoReal, type VentanaCupo } from "./cupo-real.js";
import {
  AUDITOR_PREFIX,
  decide,
  deepseekModelFromEnv,
  formatTarget,
  parseTarget,
  quotaGroup,
  ROLE_MATRIX,
  targetFamily,
  type Decision,
} from "./policy.js";
import {
  applyLimitSignal,
  applyDeepseekBudget,
  effectiveState,
  initialState,
  QUOTA_DISCLAIMER,
  recordUse,
  readDeepseekBudget,
  setDisabled,
  setManualResume,
  softLimitFor,
} from "./quota.js";
import type { NewRtTask, RtStore } from "./store.js";
import { RUNTIME_IDS, TASK_ROLES, type Difficulty, type RtClaim, type RtTask, type RuntimeId, type RuntimeState, type TaskRole } from "./types.js";

export interface GateConfig {
  name: string;
  command: string;
  timeoutMs?: number;
}

export interface ProjectConfig {
  integrationBranch: string;
  gates: GateConfig[];
  worktreeRoot?: string | null;
  /** Comandos de prueba que el agente puede y debe ejecutar antes de terminar. */
  agentCommands?: string[];
  /** Preparación de cada worktree nuevo (p. ej. enlazar node_modules); los define el dueño. */
  setupCommands?: string[];
  /** `false` prohíbe modelos gratuitos en todo el proyecto (entrenan con los datos). */
  allowFreeModels?: boolean;
  /**
   * Rama base del dueño. Si la rama de integración no existe, se crea desde
   * aquí. Nunca se mergea a la base: eso lo hace el dueño.
   */
  baseBranch?: string | null;
  /**
   * Globs que ningún agente lee ni escribe (.env, credenciales, datos de
   * clientes, volcados). No se materializan en los worktrees (sparse-checkout)
   * y cualquier diff que los toque se rechaza.
   */
  noTocar?: string[];
  /**
   * Runtimes que la fábrica puede usar en este proyecto (p. ej. `["codex"]`).
   * Sin valor: `FACTORY_RUNTIMES`, y si tampoco existe, los CLI detectados en el PATH.
   */
  runtimes?: RuntimeId[] | null;
  /**
   * Auditor preferido para las revisiones, en orden: `codex`, `claude-code:opus`,
   * `opencode:free:*` (modelos gratuitos), `opencode:<proveedor/modelo>`… Si no
   * está disponible (cupo, privacidad), se sigue con la cadena de revisión normal.
   * Sin valor: `FACTORY_AUDITOR`.
   */
  auditor?: string[];
  /**
   * Acepta revisiones de la misma familia que el autor (queda registrado como
   * independencia rota). Sin valor: `FACTORY_ALLOW_SAME_FAMILY_AUDIT`, y si
   * tampoco existe, solo cuando hay un único runtime habilitado.
   */
  allowSameFamilyAudit?: boolean | null;
  /**
   * Rondas seguidas de «cambios solicitados» antes de bloquear la tarea y avisar
   * al dueño. Sin valor: `FACTORY_MAX_REVIEW_ROUNDS`, y si tampoco existe, 3.
   */
  maxReviewRounds?: number | null;
  /**
   * Globs que no necesitan revisión de IA (p. ej. `docs/` entero y los `.md`): si
   * toda la entrega cae dentro, se aprueba sin revisor y deciden las compuertas
   * al integrar. Sin valor, todo se revisa. No incluir tests: una prueba
   * debilitada pasa las compuertas.
   */
  reviewSkipPaths?: string[];
  /** Cadenas propias por rol (sustituyen a la matriz por defecto). */
  roles?: Partial<Record<TaskRole, string[]>>;
}

export const DEFAULT_MAX_REVIEW_ROUNDS = 3;

/** Contrato, luego `FACTORY_MAX_REVIEW_ROUNDS`, luego 3; siempre un entero ≥ 1. */
export function maxReviewRounds(config: Pick<ProjectConfig, "maxReviewRounds">, env: NodeJS.ProcessEnv): number {
  for (const value of [config.maxReviewRounds, env.FACTORY_MAX_REVIEW_ROUNDS]) {
    if (value === null || value === undefined || value === "") continue;
    const rounds = Number(value);
    if (Number.isInteger(rounds) && rounds >= 1) return rounds;
  }
  return DEFAULT_MAX_REVIEW_ROUNDS;
}

/**
 * Secciones críticas por proyecto dentro del proceso: el servicio de la cola
 * tiene un trabajador por runtime y dos podían reanudar la misma tarea aparcada
 * a la vez (el segundo la devolvía a `queued` con el claim del primero activo).
 */
const projectLocks = new Map<string, Promise<unknown>>();
async function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = projectLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  const tailPromise = run.catch(() => undefined);
  projectLocks.set(key, tailPromise);
  try {
    return await run;
  } finally {
    if (projectLocks.get(key) === tailPromise) projectLocks.delete(key);
  }
}

const RUNTIME_ALIASES: Record<string, Exclude<RuntimeId, "fake">> = {
  opencode: "opencode",
  "claude-code": "claude-code",
  claude: "claude-code",
  codex: "codex",
  antigravity: "antigravity",
  agy: "antigravity",
  gemini: "antigravity",
};

/** `codex,claude` → `["codex","claude-code"]`. Rechaza nombres desconocidos. */
export function parseRuntimeList(value: unknown, source: string): RuntimeId[] {
  const items = Array.isArray(value) ? value.map(String) : typeof value === "string" ? value.split(",") : [];
  const out: RuntimeId[] = [];
  for (const raw of items.map((item) => item.trim().toLowerCase()).filter(Boolean)) {
    const runtime = raw === "fake" ? "fake" : RUNTIME_ALIASES[raw];
    if (!runtime) throw new Error(`${source}: runtime desconocido «${raw}». Usa opencode, claude-code, codex o antigravity.`);
    if (!out.includes(runtime)) out.push(runtime);
  }
  return out;
}

/** Normaliza un destino de auditor: `claude` → `claude-code`, `opencode:free` → `opencode:free:*`. */
export function parseAuditorList(value: unknown, source: string): string[] {
  const items = Array.isArray(value) ? value.map(String) : typeof value === "string" ? value.split(",") : [];
  return items.map((item) => item.trim()).filter(Boolean).map((spec) => {
    const index = spec.indexOf(":");
    const head = (index > 0 ? spec.slice(0, index) : spec).toLowerCase();
    const runtime = head === "fake" ? "fake" : RUNTIME_ALIASES[head];
    if (!runtime) throw new Error(`${source}: auditor desconocido «${spec}». Ejemplos: codex, claude-code:opus, opencode:free:*.`);
    const model = index > 0 ? spec.slice(index + 1) : "";
    if (runtime === "opencode" && model === "free") return "opencode:free:*";
    return model ? `${runtime}:${model}` : runtime;
  });
}

export interface RuntimeSettings {
  /** Runtimes habilitados; `undefined` = sin restricción (los tres). */
  enabled: RuntimeId[] | undefined;
  enabledSource: "contrato" | "FACTORY_RUNTIMES" | "detectados en el PATH" | "sin restricción";
  auditor: string[];
  auditorSource: "contrato" | "FACTORY_AUDITOR" | "cadena por defecto";
  sameFamily: { allowed: boolean; reason: string };
}

/**
 * Qué runtimes usa la fábrica y quién audita. Orden: contrato del proyecto,
 * variables de entorno y, para los runtimes, los CLI instalados.
 */
export function resolveRuntimeSettings(
  config: ProjectConfig,
  env: NodeJS.ProcessEnv,
  detected?: readonly RuntimeId[] | null,
): RuntimeSettings {
  let enabled: RuntimeId[] | undefined;
  let enabledSource: RuntimeSettings["enabledSource"] = "sin restricción";
  if (config.runtimes && config.runtimes.length > 0) {
    enabled = [...config.runtimes];
    enabledSource = "contrato";
  } else if (env.FACTORY_RUNTIMES?.trim()) {
    enabled = parseRuntimeList(env.FACTORY_RUNTIMES, "FACTORY_RUNTIMES");
    enabledSource = "FACTORY_RUNTIMES";
  } else if (detected && detected.length > 0) {
    enabled = [...detected];
    enabledSource = "detectados en el PATH";
  }
  let auditor: string[] = [];
  let auditorSource: RuntimeSettings["auditorSource"] = "cadena por defecto";
  if (config.auditor && config.auditor.length > 0) {
    auditor = [...config.auditor];
    auditorSource = "contrato";
  } else if (env.FACTORY_AUDITOR?.trim()) {
    auditor = parseAuditorList(env.FACTORY_AUDITOR, "FACTORY_AUDITOR");
    auditorSource = "FACTORY_AUDITOR";
  }
  let sameFamily: RuntimeSettings["sameFamily"];
  const envSame = env.FACTORY_ALLOW_SAME_FAMILY_AUDIT?.trim();
  if (typeof config.allowSameFamilyAudit === "boolean") {
    sameFamily = { allowed: config.allowSameFamilyAudit, reason: "contrato (allowSameFamilyAudit)" };
  } else if (envSame === "1" || envSame === "0") {
    sameFamily = { allowed: envSame === "1", reason: "FACTORY_ALLOW_SAME_FAMILY_AUDIT" };
  } else if (enabled && enabled.filter((runtime) => runtime !== "fake").length === 1) {
    sameFamily = { allowed: true, reason: `un solo runtime habilitado (${enabled[0]})` };
  } else {
    sameFamily = { allowed: false, reason: "por defecto se exige otra familia" };
  }
  return { enabled, enabledSource, auditor, auditorSource, sameFamily };
}

/** Siempre prohibidos, aunque el proyecto no los liste. */
export const ALWAYS_NO_TOCAR = [
  ".env",
  ".env.*",
  "**/.env",
  "**/.env.*",
  "**/*.pem",
  "**/*.key",
  "**/*.p12",
  "**/*.pfx",
  "**/id_rsa*",
  "**/*.dump",
  "**/*.sql.gz",
  "**/secrets/**",
  "**/credentials*",
];

/** `.env.example` y similares son plantillas, no secretos. */
function isTemplate(file: string): boolean {
  return /(^|\/)\.env\.(example|sample|template)$/.test(file);
}

export interface OrchestratorDeps {
  store: RtStore;
  projectPath: string;
  config: ProjectConfig;
  now?: () => Date;
  freeModels?: () => Promise<string[]>;
  adapters?: Partial<Record<RuntimeId, RuntimeAdapter>>;
  env?: NodeJS.ProcessEnv;
  /** CLI encontrados en el PATH (los pasa la CLI); sin valor no se restringe. */
  detectedRuntimes?: RuntimeId[] | null;
  /**
   * Orquestador elegido por el dueño (`factory agentes orquestador`): va
   * primero en las tareas de arquitectura (planear y repartir) si está habilitado.
   */
  lead?: RuntimeId | null;
  /**
   * Dueño de los claims de este proceso (el servicio de la cola). Con valor, cada
   * claim lleva un intento y un latido; sin él (modo pull, CLI) no caduca nunca.
   */
  claimOwner?: string | null;
}

/** Pone primero los destinos de un runtime (o el runtime con su modelo por defecto). */
export function preferRuntime(specs: readonly string[], runtime: RuntimeId): string[] {
  const own = specs.filter((spec) => parseTarget(spec).runtime === runtime);
  return [...(own.length > 0 ? own : [runtime]), ...specs.filter((spec) => parseTarget(spec).runtime !== runtime)];
}

export interface EnqueueInput {
  title: string;
  description?: string;
  role: TaskRole;
  difficulty?: Difficulty;
  acceptance: string;
  filesAllowed: string[];
  runtimePreference?: string[];
  dependsOn?: string[];
  baseRef?: string;
}

export interface ClaimInfo {
  task: RtTask;
  claim: RtClaim;
  worktree: string;
  brief: string;
}

const KNOWN_GROUPS: Array<[RuntimeId, string]> = [
  ["claude-code", ""],
  ["codex", ""],
  ["opencode", "opencode-go"],
  ["opencode", "openai"],
  ["opencode", "deepseek"],
];

export const DEFAULT_CONFIG: ProjectConfig = { integrationBranch: "main", gates: [] };

/**
 * Contrato del proyecto. Orden: `.factory/config.json` del propio repo; si no
 * existe, `<contracts>/<slug>.json` en la copia de la fábrica (así no se
 * escribe nada en el checkout del proyecto). `<contracts>` es
 * `FACTORY_CONTRACTS_DIR` o el que pase la CLI.
 */
export async function loadProjectConfig(projectPath: string, contractsDir?: string | null): Promise<ProjectConfig> {
  const own = join(projectPath, ".factory", "config.json");
  const contract = contractsDir ? join(contractsDir, `${slugify(basename(projectPath))}.json`) : null;
  const file = existsSync(own) ? own : contract && existsSync(contract) ? contract : null;
  if (!file) return { ...DEFAULT_CONFIG };
  const raw = JSON.parse(await readFile(file, "utf8")) as Partial<ProjectConfig>;
  return {
    integrationBranch: raw.integrationBranch || DEFAULT_CONFIG.integrationBranch,
    baseBranch: raw.baseBranch ?? null,
    gates: Array.isArray(raw.gates) ? raw.gates.filter((gate) => gate && gate.name && gate.command) : [],
    worktreeRoot: raw.worktreeRoot ?? null,
    noTocar: Array.isArray(raw.noTocar) ? raw.noTocar.map(String).filter(Boolean) : [],
    agentCommands: Array.isArray(raw.agentCommands) ? raw.agentCommands.map(String).filter(Boolean) : [],
    allowFreeModels: raw.allowFreeModels !== false,
    setupCommands: Array.isArray(raw.setupCommands) ? raw.setupCommands.map(String).filter(Boolean) : [],
    runtimes: raw.runtimes ? parseRuntimeList(raw.runtimes, file) : null,
    auditor: raw.auditor ? parseAuditorList(raw.auditor, file) : [],
    allowSameFamilyAudit: typeof raw.allowSameFamilyAudit === "boolean" ? raw.allowSameFamilyAudit : null,
    maxReviewRounds: typeof raw.maxReviewRounds === "number" ? raw.maxReviewRounds : null,
    reviewSkipPaths: Array.isArray(raw.reviewSkipPaths) ? raw.reviewSkipPaths.map(String).filter(Boolean) : [],
    roles: parseRoles(raw.roles, file),
  };
}

function parseRoles(value: unknown, source: string): Partial<Record<TaskRole, string[]>> {
  if (!value || typeof value !== "object") return {};
  const out: Partial<Record<TaskRole, string[]>> = {};
  for (const [role, chain] of Object.entries(value as Record<string, unknown>)) {
    if (!(TASK_ROLES as readonly string[]).includes(role)) throw new Error(`${source}: rol desconocido en roles: ${role}.`);
    const list = parseAuditorList(chain, `${source} roles.${role}`);
    if (list.length > 0) out[role as TaskRole] = list;
  }
  return out;
}

async function git(cwd: string, args: string[], timeoutMs = 60_000): Promise<string> {
  // Las listas de rutas alimentan el chequeo de alcance: con el tope por defecto (64 KB)
  // se recortaba el centro y esas rutas no se revisaban. Tope amplio y, si aun así se
  // recorta, error (fail-closed).
  const result = await runArgv(["git", ...args], cwd, timeoutMs, { maxCaptureBytes: 16 * 1024 * 1024 });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} falló: ${tail(result.stderr || result.error || result.stdout, 600)}`);
  }
  if (result.captureTruncated) throw new Error(`git ${args.join(" ")}: salida demasiado larga para revisarla entera.`);
  return result.stdout;
}

/** Carpetas donde agent-skills instala las skills de un proyecto (locales, fuera de git). */
const PROJECT_SKILL_DIRS = [".claude/skills", ".agents/skills"] as const;

/**
 * Copia al worktree de una tarea las skills del proyecto (las de su modo y las
 * encendidas a mano con agent-skills), que no viajan con git: sin ellas la tarea
 * headless solo ve las globales. Solo copia carpetas marcadas por agent-skills
 * (`.agent-skills`) que git ya ignora (su bloque de `info/exclude` es común a todos
 * los worktrees), así no cuentan como cambios fuera de alcance. Es una copia sin
 * enlaces: el agente no puede tocar las skills del proyecto ni los repos de
 * agent-skills. Una skill que no se puede copiar (permisos, enlaces cíclicos) se
 * retira entera y se sigue con las demás. Devuelve las copiadas y las fallidas.
 */
export async function copyProjectSkills(projectPath: string, worktree: string): Promise<{ copied: string[]; failed: string[] }> {
  const copied: string[] = [];
  const failed: string[] = [];
  for (const dir of PROJECT_SKILL_DIRS) {
    let entries: Dirent[];
    try {
      entries = await readdir(join(projectPath, dir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const rel = `${dir}/${entry.name}`;
      const src = join(projectPath, rel);
      const dest = join(worktree, rel);
      // Versionada en el proyecto (ya está en el worktree) o ajena a agent-skills: no se toca.
      if (existsSync(dest) || !existsSync(join(src, ".agent-skills"))) continue;
      if (!(await gitOk(worktree, ["check-ignore", "-q", `${rel}/`]))) continue;
      await mkdir(dirname(dest), { recursive: true });
      try {
        // Fuera los enlaces rotos (con dereference, cp fallaría en ellos) y cualquier
        // `.git` de un repo enlazado: la copia tiene que ser autocontenida.
        await cp(src, dest, { recursive: true, dereference: true, filter: (source) => basename(source) !== ".git" && existsSync(source) });
        copied.push(rel);
      } catch {
        // Copia propia a medias dentro del worktree: mejor sin la skill que con una rota.
        await rm(dest, { recursive: true, force: true });
        failed.push(rel);
      }
    }
  }
  return { copied, failed };
}

async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  return (await runArgv(["git", ...args], cwd, 30_000)).exitCode === 0;
}

function lines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/**
 * Veredicto de una revisión headless: la última línea `VEREDICTO: …` manda;
 * sin ella no se infiere nada (evita aprobar por una mención casual).
 */
export function parseVerdict(output: string): "approved" | "changes_requested" | null {
  const matches = [...output.matchAll(/VEREDICTO:\s*(approved|changes_requested)\b/gi)];
  const last = matches.at(-1)?.[1]?.toLowerCase();
  return last === "approved" || last === "changes_requested" ? last : null;
}

export class Orchestrator {
  readonly store: RtStore;
  readonly projectPath: string;
  readonly config: ProjectConfig;
  private readonly clock: () => Date;
  private readonly freeModelsFn: () => Promise<string[]>;
  private readonly adapters: Partial<Record<RuntimeId, RuntimeAdapter>>;
  private readonly env: NodeJS.ProcessEnv;
  private readonly detectedRuntimes: RuntimeId[] | null;
  private readonly lead: RuntimeId | null;
  private readonly claimOwner: string | null;
  /** Resultado de compuertas sobre la base de integración, por `sha\0compuerta` (vida del proceso). */
  private readonly baseGateCache = new Map<string, boolean>();

  constructor(deps: OrchestratorDeps) {
    this.store = deps.store;
    this.projectPath = resolve(deps.projectPath);
    this.config = deps.config;
    this.clock = deps.now ?? (() => new Date());
    this.freeModelsFn = deps.freeModels ?? (async () => []);
    this.adapters = deps.adapters ?? {};
    this.env = deps.env ?? process.env;
    this.detectedRuntimes = deps.detectedRuntimes ?? null;
    this.lead = deps.lead ?? null;
    this.claimOwner = deps.claimOwner ?? null;
  }

  runtimeSettings(): RuntimeSettings {
    return resolveRuntimeSettings(this.config, this.env, this.detectedRuntimes);
  }

  /**
   * Cadena efectiva de una tarea: preferencia explícita (plan) > `roles` del
   * contrato > un solo runtime habilitado (su modelo por defecto) > matriz.
   * En revisiones, el auditor elegido va primero.
   */
  chainSpecsFor(task: Pick<RtTask, "role" | "runtimePreference">): string[] {
    if (task.runtimePreference.length > 0) return task.runtimePreference;
    const settings = this.runtimeSettings();
    const enabled = settings.enabled?.filter((runtime) => runtime !== "fake");
    const single = enabled && enabled.length === 1 ? enabled[0]! : null;
    const fromContract = this.config.roles?.[task.role];
    let base = fromContract ?? (single ? [single] : ROLE_MATRIX[task.role]);
    const lead = this.lead;
    if (!fromContract && !single && task.role === "architecture" && lead && lead !== "fake" && (!enabled || enabled.includes(lead))) {
      base = preferRuntime(base, lead);
    }
    const auditor = task.role === "review" ? settings.auditor.map((spec) => `${AUDITOR_PREFIX}${spec}`) : [];
    return [...auditor, ...base];
  }

  now(): Date {
    return this.clock();
  }

  // -------------------------------------------------------------------------
  // Rutas

  worktreeRoot(): string {
    if (this.config.worktreeRoot) return resolve(this.projectPath, this.config.worktreeRoot);
    const data = this.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
    return join(data, "factory", "worktrees", slugify(basename(this.projectPath)));
  }

  worktreeFor(task: RtTask, runtime: RuntimeId): string {
    return join(this.worktreeRoot(), `${shortId(task.id)}-${runtime}`);
  }

  /** Bandeja: en `.factory/inbox` si el repo ya la usa; si no, junto a los worktrees. */
  inboxFile(runtime: RuntimeId, task: RtTask): string {
    const base = existsSync(join(this.projectPath, ".factory"))
      ? join(this.projectPath, ".factory", "inbox")
      : join(this.worktreeRoot(), "_inbox");
    return join(base, runtime, `${shortId(task.id)}.md`);
  }

  /** Crea la rama de integración desde la base si no existe (solo la ref). */
  async ensureIntegrationBranch(): Promise<void> {
    const branch = this.config.integrationBranch;
    if (await gitOk(this.projectPath, ["rev-parse", "--verify", `refs/heads/${branch}`])) return;
    const base = this.config.baseBranch;
    if (!base) throw new Error(`La rama de integración ${branch} no existe y el contrato no define baseBranch.`);
    await git(this.projectPath, ["branch", branch, base]);
  }

  integrationWorktree(): string {
    return join(this.worktreeRoot(), "_integration");
  }

  /** Quita un worktree desechable de compuertas (si existe) sin fallar. */
  private async removeGateWorktree(dir: string): Promise<void> {
    if (existsSync(dir)) await runArgv(["git", "worktree", "remove", "--force", dir], this.projectPath, 60_000, { stdin: "ignore" });
    await runArgv(["git", "worktree", "prune"], this.projectPath, 60_000, { stdin: "ignore" });
  }

  // -------------------------------------------------------------------------
  // Estado de runtimes

  async state(runtime: RuntimeId, group: string): Promise<RuntimeState> {
    const stored = (await this.store.getState(runtime, group)) ?? initialState(runtime, group, this.now());
    const state = effectiveState(stored, this.now(), softLimitFor(runtime, group, this.env));
    return runtime === "opencode" && group === "deepseek"
      ? applyDeepseekBudget(state, await readDeepseekBudget(this.store, this.env), this.now()) : state;
  }

  private async stateMap(): Promise<Map<string, RuntimeState>> {
    const map = new Map<string, RuntimeState>();
    for (const state of await this.store.getStates()) map.set(`${state.runtime}\u0000${state.group}`, state);
    return map;
  }

  /**
   * ¿Puede la tarea ir a un modelo gratuito? No si es sensible (isSensitiveTask),
   * si sus archivos tocan no_tocar o si el contrato pone `allowFreeModels: false`.
   */
  isSensitiveForFree(task: Pick<RtTask, "title" | "description" | "filesAllowed">): boolean {
    if (this.config.allowFreeModels === false) return true;
    if (isSensitiveTask({ title: task.title, description: task.description, filesOwned: task.filesAllowed })) return true;
    // Coincidencia real, no el solapamiento conservador: `**/.env` no debe marcar `src/lista.ts`.
    return task.filesAllowed.some((glob) =>
      this.noTocar().some((guarded) => matchesGlob(guarded, glob) || (staticPrefix(guarded) !== "" && globsOverlap(glob, guarded))),
    );
  }

  async decideFor(
    task: Pick<RtTask, "role" | "difficulty" | "runtimePreference">,
    options: { exclude?: RuntimeId[]; authorFamily?: ReturnType<typeof modelFamily> | null; sensitive?: boolean } = {},
  ): Promise<Decision> {
    const states = await this.stateMap();
    const settings = this.runtimeSettings();
    return decide({
      task: { ...task, runtimePreference: this.chainSpecsFor(task) },
      enabledRuntimes: settings.enabled,
      freeModels: await this.freeModelsFn(),
      states: (runtime, group) => states.get(`${runtime}\u0000${group}`) ?? null,
      now: this.now(),
      deepseekModel: deepseekModelFromEnv(this.env),
      deepseekBudget: await readDeepseekBudget(this.store, this.env),
      exclude: options.exclude,
      sensitive: options.sensitive ?? false,
      authorFamily: options.authorFamily ?? null,
      allowSameFamily: settings.sameFamily.allowed,
      softLimit: (runtime, group) => softLimitFor(runtime, group, this.env),
    });
  }

  async reportLimit(input: {
    runtime: RuntimeId;
    group?: string;
    message: string;
    exitCode?: number | null;
    taskId?: string | null;
  }): Promise<{ state: RuntimeState; signal: LimitSignal; rerouted: Array<{ taskId: string; decision: Decision }> }> {
    const now = this.now();
    const signal = detectLimitSignal(input.message, input.exitCode ?? null, now);
    if (!signal) throw new Error("El mensaje no parece una señal de límite (429, usage limit, rate limit…).");
    const group = input.group ?? "";
    const current = (await this.store.getState(input.runtime, group)) ?? initialState(input.runtime, group, now);
    let state = applyLimitSignal(current, signal, now);
    if (input.runtime === "opencode" && group === "deepseek") {
      state = applyDeepseekBudget(state, await readDeepseekBudget(this.store, this.env), now);
    }
    await this.store.putState(state);
    await this.store.addEvent({
      taskId: input.taskId ?? null,
      runtime: input.runtime,
      kind: "limit_hit",
      detail: {
        group,
        kind: signal.kind,
        message: signal.message,
        resume_at: state.resumeAt?.toISOString() ?? null,
        source: state.source,
        estimate: state.source !== "observed",
      },
    });
    const rerouted: Array<{ taskId: string; decision: Decision }> = [];
    const claimed = await this.store.listTasks(this.projectPath, ["claimed"]);
    for (const task of claimed) {
      if (task.assignedRuntime !== input.runtime) continue;
      if (group && quotaGroup({ runtime: input.runtime, model: task.assignedModel }) !== group) continue;
      // El servicio solo mueve sus propios intentos: un claim del modo pull es de
      // una persona trabajando en una terminal y su worktree no se toca.
      if (this.claimOwner && (await this.store.activeClaim(task.id))?.owner !== this.claimOwner) continue;
      rerouted.push({ taskId: task.id, decision: await this.reroute(task.id, `límite en ${input.runtime}: ${signal.kind}`, {
        excludeCurrent: group !== "deepseek",
      }) });
    }
    return { state, signal, rerouted };
  }

  /**
   * Vuelca el saldo oficial de Antigravity (`agy usage`) en el estado de sus
   * dos grupos (Gemini y Claude/GPT). Registra un `limit_hit` observado cuando
   * un grupo pasa a `cooling_down`.
   */
  async syncAntigravityQuota(cuota: CuotaAgy[]): Promise<RuntimeState[]> {
    const now = this.now();
    const out: RuntimeState[] = [];
    for (const group of [AGY_GROUP_GEMINI, AGY_GROUP_OTHER]) {
      const current = await this.store.getState("antigravity", group);
      const state = stateFromAgyUsage(current, cuota, group, now);
      if (!state) continue;
      await this.store.putState(state);
      if (state.status === "cooling_down" && current?.status !== "cooling_down") {
        await this.store.addEvent({
          taskId: null,
          runtime: "antigravity",
          kind: "limit_hit",
          detail: { group, kind: "quota", message: state.note, resume_at: state.resumeAt?.toISOString() ?? null, source: "observed", estimate: false },
        });
      }
      out.push(state);
    }
    return out;
  }

  /**
   * Cupo real de la cuenta (Codex o Claude Code, ver `cupo-real.ts`): si una
   * ventana vigente pasa su tope, el runtime pasa a `cooling_down` hasta que se
   * renueve. Nunca desbloquea: sin datos o por debajo del tope no toca nada.
   */
  async syncCupoReal(runtime: "claude-code" | "codex", ventanas: VentanaCupo[]): Promise<RuntimeState | null> {
    const now = this.now();
    const current = await this.state(runtime, "");
    const state = stateFromCupoReal(current, runtime, ventanas, now, this.env);
    if (!state) return null;
    await this.store.putState(state);
    await this.store.addEvent({
      taskId: null,
      runtime,
      kind: "limit_hit",
      detail: { group: "", kind: "quota", message: state.note, resume_at: state.resumeAt?.toISOString() ?? null, source: "observed", estimate: false },
    });
    return state;
  }

  async setResume(runtime: RuntimeId, group: string, resumeAt: Date): Promise<RuntimeState> {
    const now = this.now();
    const current = (await this.store.getState(runtime, group)) ?? initialState(runtime, group, now);
    const state = setManualResume(current, resumeAt, now);
    await this.store.putState(state);
    await this.store.addEvent({
      taskId: null,
      runtime,
      kind: "manual_resume",
      detail: { group, resume_at: state.resumeAt?.toISOString() ?? null },
    });
    return state;
  }

  async setRuntimeDisabled(runtime: RuntimeId, group: string, disabled: boolean, note: string): Promise<RuntimeState> {
    const now = this.now();
    const current = (await this.store.getState(runtime, group)) ?? initialState(runtime, group, now);
    const state = setDisabled(current, disabled, note, now);
    await this.store.putState(state);
    await this.store.addEvent({ taskId: null, runtime, kind: disabled ? "disabled" : "enabled", detail: { group, note } });
    return state;
  }

  async recordExternalUse(runtime: RuntimeId, group: string, count: number): Promise<RuntimeState> {
    const now = this.now();
    const current = (await this.store.getState(runtime, group)) ?? initialState(runtime, group, now);
    const state = recordUse(current, now, softLimitFor(runtime, group, this.env), Math.max(1, Math.round(count)));
    await this.store.putState(state);
    await this.store.addEvent({ taskId: null, runtime, kind: "external_use", detail: { group, count } });
    return state;
  }

  private async recordUse(runtime: RuntimeId, model: string | null): Promise<void> {
    const group = quotaGroup({ runtime, model });
    const now = this.now();
    const current = (await this.store.getState(runtime, group)) ?? initialState(runtime, group, now);
    await this.store.putState(recordUse(current, now, softLimitFor(runtime, group, this.env)));
  }

  // -------------------------------------------------------------------------
  // Cola

  async enqueue(input: EnqueueInput): Promise<{ task: RtTask; decision: Decision }> {
    if (!input.title.trim()) throw new Error("La tarea necesita título.");
    if (!input.acceptance.trim()) throw new Error("La tarea necesita criterios de aceptación.");
    if (input.role !== "review" && input.filesAllowed.length === 0) {
      throw new Error("La tarea necesita archivos permitidos (globs).");
    }
    if (!input.baseRef) await this.ensureIntegrationBranch();
    const baseRef = input.baseRef ?? this.config.integrationBranch;
    await git(this.projectPath, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
    const dependsOn: string[] = [];
    for (const dep of input.dependsOn ?? []) dependsOn.push(await this.store.resolveTaskId(this.projectPath, dep));
    const newTask: NewRtTask = {
      projectPath: this.projectPath,
      title: input.title.trim(),
      description: input.description?.trim() ?? "",
      role: input.role,
      difficulty: input.difficulty ?? "medium",
      acceptance: input.acceptance.trim(),
      filesAllowed: input.filesAllowed,
      runtimePreference: input.runtimePreference ?? [],
      dependsOn,
      baseRef,
    };
    const task = await this.store.insertTask(newTask);
    await this.store.addEvent({ taskId: task.id, runtime: null, kind: "enqueued", detail: { role: task.role } });
    const decision = await this.route(task.id);
    return { task: (await this.store.getTask(task.id))!, decision };
  }

  /** Asigna (o aparca) una tarea según la política; escribe la bandeja. */
  async route(taskId: string, exclude: RuntimeId[] = []): Promise<Decision> {
    const task = (await this.store.getTask(taskId))!;
    // Un listado previo (reintento, reanudación) pudo quedarse viejo: lo cerrado no se reabre,
    // y lo que otro runtime ya reclamó no se toca (todos los llamadores pasan antes a queued).
    if (task.status === "cancelled" || task.status === "integrated" || task.status === "claimed") {
      return { action: "park", resumeAt: null, reason: `tarea ${task.status}; no se reasigna`, skipped: [] };
    }
    if (task.role === "review" && task.reviewOf) {
      const parent = await this.store.getTask(task.reviewOf);
      if (parent?.status !== "ready_for_review") {
        // Sin esto, una revisión aparcada o bloqueada de una tarea cancelada se reintentaba sin fin.
        const reason = `revisión obsoleta: la tarea está en ${parent?.status ?? "?"}`;
        await this.clearInbox(task);
        await this.store.updateTask(task.id, { status: "cancelled", assignedRuntime: null, assignedModel: null, resumeAt: null });
        await this.store.addEvent({ taskId: task.id, runtime: null, kind: "cancelled", detail: { reason } });
        return { action: "park", resumeAt: null, reason, skipped: [] };
      }
    }
    let authorFamily: ReturnType<typeof modelFamily> | null = null;
    if (task.role === "review" && task.authorRuntime) {
      authorFamily = targetFamily({ runtime: task.authorRuntime, model: task.authorModel });
    }
    // Una revisión expone el diff de la tarea revisada: hereda su sensibilidad.
    const reviewed = task.reviewOf ? await this.store.getTask(task.reviewOf) : null;
    const sensitive = this.isSensitiveForFree(reviewed ?? task);
    const decision = await this.decideFor(task, { exclude, authorFamily, sensitive });
    // Se relee justo antes de escribir: el almacén no tiene escrituras condicionales y un
    // cancel o un claim concurrente no debe deshacerse (la ventana queda en milisegundos).
    const fresh = await this.store.getTask(task.id);
    if (!fresh || fresh.status === "cancelled" || fresh.status === "integrated" || fresh.status === "claimed") {
      return { action: "park", resumeAt: null, reason: `tarea ${fresh?.status ?? "desaparecida"}; no se reasigna`, skipped: [] };
    }
    await this.clearInbox(task);
    if (decision.action === "assign") {
      const updated = await this.store.updateTask(task.id, {
        status: "queued",
        assignedRuntime: decision.target.runtime,
        assignedModel: decision.target.model,
        degraded: decision.degraded,
        resumeAt: null,
        parkedReason: null,
        independence: decision.independence,
      });
      await this.writeInbox(updated);
      await this.store.addEvent({
        taskId: task.id,
        runtime: decision.target.runtime,
        kind: decision.degraded ? "assigned_degraded" : "assigned",
        detail: { target: formatTarget(decision.target), reason: decision.reason, warnings: decision.warnings },
      });
    } else {
      await this.store.updateTask(task.id, {
        status: decision.resumeAt ? "parked_until_reset" : "blocked",
        assignedRuntime: null,
        assignedModel: null,
        resumeAt: decision.resumeAt,
        parkedReason: decision.reason,
      });
      await this.store.addEvent({
        taskId: task.id,
        runtime: null,
        kind: decision.resumeAt ? "parked" : "blocked",
        detail: { reason: decision.reason, resume_at: decision.resumeAt?.toISOString() ?? null, skipped: decision.skipped },
      });
    }
    return decision;
  }

  private async writeInbox(task: RtTask): Promise<void> {
    if (!task.assignedRuntime) return;
    const file = this.inboxFile(task.assignedRuntime, task);
    await mkdir(dirname(file), { recursive: true });
    const reviewOfTask = task.reviewOf ? await this.store.getTask(task.reviewOf) : null;
    const brief = agentBrief({
      task,
      worktree: this.worktreeFor(task, task.assignedRuntime),
      runtime: task.assignedRuntime,
      reviewOfTask,
      noTocar: this.noTocar(), agentCommands: this.config.agentCommands,
    });
    await writeFile(file, `${brief}\n\n> Reclama con: \`factory next --runtime ${task.assignedRuntime}\` o \`factory claim ${shortId(task.id)} --runtime ${task.assignedRuntime}\`\n`);
  }

  private async clearInbox(task: RtTask): Promise<void> {
    for (const runtime of RUNTIME_IDS) {
      await rm(this.inboxFile(runtime, task), { force: true });
    }
  }

  /** Reanuda tareas aparcadas cuyo `resume_at` pasó, re-evaluando runtimes. */
  async resumeDue(): Promise<Array<{ taskId: string; decision: Decision }>> {
    return serialized(`resume:${this.projectPath}`, () => this.resumeDueNow());
  }

  private async resumeDueNow(): Promise<Array<{ taskId: string; decision: Decision }>> {
    const now = this.now().getTime();
    const out: Array<{ taskId: string; decision: Decision }> = [];
    for (const listed of await this.store.listTasks(this.projectPath, ["parked_until_reset"])) {
      // Otro proceso pudo reanudarla y reclamarla después del listado.
      const task = await this.store.getTask(listed.id);
      if (task?.status !== "parked_until_reset") continue;
      if (task.resumeAt && task.resumeAt.getTime() <= now) {
        const decision = await this.route(task.id);
        await this.store.addEvent({ taskId: task.id, runtime: null, kind: "resume_evaluated", detail: { action: decision.action } });
        out.push({ taskId: task.id, decision });
      }
    }
    return out;
  }

  private async depsReady(task: RtTask): Promise<boolean> {
    for (const dep of task.dependsOn) {
      const other = await this.store.getTask(dep);
      if (!other || other.status !== "integrated") return false;
    }
    return true;
  }

  /**
   * Orden de atención: primero las revisiones (cortas y desbloquean una
   * integración), luego las tareas de las que dependen otras y, al final, el
   * resto por antigüedad. Antes una revisión de 2 min esperaba detrás de una
   * implementación de 13 en el mismo runtime (medido el 19-11).
   */
  private byUrgency(queued: RtTask[], open: RtTask[]): RtTask[] {
    const unblocks = new Set(open.flatMap((task) => task.dependsOn));
    const rank = (task: RtTask) => (task.role === "review" ? 0 : unblocks.has(task.id) ? 1 : 2);
    return [...queued].sort((a, b) => rank(a) - rank(b));
  }

  /** Toma la siguiente tarea asignada a `runtime` y la reclama. */
  async next(
    runtime: RuntimeId,
    filter: (task: RtTask) => string | null = () => null,
    options: { supervised?: boolean } = {},
  ): Promise<{ claimed: ClaimInfo | null; skipped: string[] }> {
    await this.resumeDue();
    const state = await this.state(runtime, "");
    const skipped: string[] = [];
    if (runtime !== "opencode" && (state.status === "cooling_down" || state.status === "disabled")) {
      return { claimed: null, skipped: [`${runtime} en ${state.status} hasta ${state.resumeAt?.toISOString() ?? "?"}`] };
    }
    const queued = this.byUrgency(
      (await this.store.listTasks(this.projectPath, ["queued"])).filter((task) => task.assignedRuntime === runtime),
      await this.store.listTasks(this.projectPath, ["queued", "claimed", "ready_for_review", "parked_until_reset", "blocked"]),
    );
    for (const task of queued) {
      const veto = filter(task);
      if (veto) {
        skipped.push(`${shortId(task.id)}: ${veto}`);
        continue;
      }
      if (!(await this.depsReady(task))) {
        skipped.push(`${shortId(task.id)}: dependencias sin integrar`);
        continue;
      }
      try {
        return { claimed: await this.claim(task.id, runtime, options), skipped };
      } catch (error) {
        skipped.push(`${shortId(task.id)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { claimed: null, skipped };
  }

  async claim(taskIdOrPrefix: string, runtime: RuntimeId, options: { force?: boolean; supervised?: boolean } = {}): Promise<ClaimInfo> {
    const taskId = await this.store.resolveTaskId(this.projectPath, taskIdOrPrefix);
    const task = (await this.store.getTask(taskId))!;
    if (task.status === "queued" && runtime === "opencode" && await this.deepseekBlocked(task)) {
      const decision = await this.route(task.id);
      if (decision.action === "assign" && decision.target.runtime === runtime && quotaGroup(decision.target) !== "deepseek") {
        return this.claim(task.id, runtime, options);
      }
      throw new Error(`DeepSeek no disponible al reclamar: ${decision.reason}`);
    }
    if (!options.supervised && runtime === "opencode" && task.assignedRuntime === runtime
      && quotaGroup({ runtime, model: task.assignedModel }) === "deepseek") {
      throw new Error("DeepSeek directo exige headless supervisado (`factory run --runtime opencode`) para registrar el coste; pull no admitido.");
    }
    if (!options.force && task.assignedRuntime && task.assignedRuntime !== runtime) {
      throw new Error(`La tarea está asignada a ${task.assignedRuntime}; usa --force para tomarla desde ${runtime}.`);
    }
    if (!options.force && task.status === "queued" && task.role === "review" && task.authorRuntime && !this.runtimeSettings().sameFamily.allowed) {
      // Asignada antes de la regla (o con otra configuración): se revalida al reclamar.
      const author = targetFamily({ runtime: task.authorRuntime, model: task.authorModel });
      const reviewer = targetFamily({ runtime, model: task.assignedRuntime === runtime ? task.assignedModel : null });
      if (author !== "other" && reviewer === author) {
        const decision = await this.route(task.id);
        throw new Error(`Revisión de la misma familia que el autor (${author}); se reasignó: ${decision.action === "assign" ? formatTarget(decision.target) : decision.reason}`);
      }
    }
    if (!(await this.depsReady(task))) throw new Error("Dependencias sin integrar.");
    const worktree = this.worktreeFor(task, runtime);
    const result = await this.store.claim({
      taskId,
      projectPath: this.projectPath,
      runtime,
      worktree,
      files: task.role === "review" ? [] : task.filesAllowed,
      fromStatuses: ["queued"],
      owner: this.claimOwner,
    });
    if (!result.ok) {
      await this.store.addEvent({ taskId, runtime, kind: "claim_rejected", detail: { reason: result.reason } });
      throw new Error(result.reason);
    }
    try {
      await this.prepareWorktree(task, worktree);
    } catch (error) {
      await this.store.releaseClaim(taskId, "fallo al preparar el worktree");
      await this.store.updateTask(taskId, { status: "queued" });
      throw error;
    }
    if (task.assignedRuntime !== runtime) await this.store.updateTask(taskId, { assignedModel: null, degraded: false });
    await this.recordUse(runtime, task.assignedRuntime === runtime ? task.assignedModel : null);
    await this.clearInbox(task);
    await this.store.addEvent({ taskId, runtime, kind: "claimed", detail: { worktree, model: task.assignedModel } });
    const claimed = (await this.store.getTask(taskId))!;
    const reviewOfTask = claimed.reviewOf ? await this.store.getTask(claimed.reviewOf) : null;
    return {
      task: claimed,
      claim: result.claim,
      worktree,
      brief: agentBrief({ task: claimed, worktree, runtime, reviewOfTask, noTocar: this.noTocar(), agentCommands: this.config.agentCommands }),
    };
  }

  private async prepareWorktree(task: RtTask, worktree: string): Promise<void> {
    if (existsSync(worktree)) return;
    await mkdir(dirname(worktree), { recursive: true });
    if (task.role === "review" && task.reviewOf) {
      const parent = (await this.store.getTask(task.reviewOf))!;
      await git(this.projectPath, ["worktree", "add", "--no-checkout", "--detach", worktree, parent.branch]);
      await this.hideNoTocar(worktree);
      await this.runSetup(worktree);
      await this.addProjectSkills(task, worktree);
      return;
    }
    const exists = await gitOk(this.projectPath, ["rev-parse", "--verify", `refs/heads/${task.branch}`]);
    if (exists) await this.rescueStaleWorktree(task, worktree);
    if (exists) await git(this.projectPath, ["worktree", "add", "--no-checkout", worktree, task.branch]);
    else await git(this.projectPath, ["worktree", "add", "--no-checkout", "-b", task.branch, worktree, task.baseRef]);
    await this.hideNoTocar(worktree);
    await this.runSetup(worktree);
    await this.addProjectSkills(task, worktree);
    const handoff = join(worktree, handoffPath(task));
    if (!existsSync(handoff)) {
      await mkdir(dirname(handoff), { recursive: true });
      await writeFile(handoff, handoffTemplate(task));
    }
  }

  /**
   * Un intento anterior (otro runtime o un bloqueo por reintentos) puede haber
   * dejado su worktree con la rama montada, y git no deja montarla dos veces.
   * Sin claim activo ese worktree es huérfano: se guarda en la rama lo que esté
   * dentro del alcance, lo demás va a un parche de rescate, y se quita.
   */
  private async rescueStaleWorktree(task: RtTask, target: string): Promise<void> {
    const listing = await git(this.projectPath, ["worktree", "list", "--porcelain"]);
    let path: string | null = null;
    for (const block of listing.split(/\n\n+/)) {
      const dir = /^worktree (.+)$/m.exec(block)?.[1];
      if (dir && block.split("\n").includes(`branch refs/heads/${task.branch}`)) path = dir;
    }
    if (!path || resolve(path) === resolve(target) || resolve(path) === this.projectPath) return;
    const active = (await this.store.activeClaims(this.projectPath)).some((claim) => resolve(claim.worktree) === resolve(path!));
    if (active) throw new Error(`La rama ${task.branch} está montada en ${path}, que tiene un claim activo.`);
    let rescued: { committed: boolean; sha: string | null; outside: string[]; patch: string | null; copy: string | null } = {
      committed: false,
      sha: null,
      outside: [],
      patch: null,
      copy: null,
    };
    if (existsSync(path)) rescued = await this.scopedCommit(task, path, `wip(factory): rescate del intento anterior [${shortId(task.id)}]`);
    await this.removeWorktreeIfPresent(path);
    await runArgv(["git", "worktree", "prune"], this.projectPath, 60_000, { stdin: "ignore" });
    await this.store.addEvent({ taskId: task.id, runtime: null, kind: "stale_worktree_rescued", detail: { worktree: path, ...rescued } });
  }

  /** Skills del proyecto en el worktree; si falla, la tarea sigue con las globales. */
  private async addProjectSkills(task: RtTask, worktree: string): Promise<void> {
    try {
      const { copied, failed } = await copyProjectSkills(this.projectPath, worktree);
      if (copied.length > 0 || failed.length > 0) {
        await this.store.addEvent({ taskId: task.id, runtime: null, kind: failed.length ? "project_skills_error" : "project_skills", detail: { copied: copied.length, failed } });
      }
    } catch (error) {
      await this.store.addEvent({ taskId: task.id, runtime: null, kind: "project_skills_error", detail: { error: tail(error instanceof Error ? error.message : String(error), 400) } });
    }
  }

  /** Ejecuta los setupCommands del contrato en un worktree recién creado. */
  private async runSetup(worktree: string): Promise<void> {
    for (const command of this.config.setupCommands ?? []) {
      const setup = await runCommand(command, worktree, 5 * 60_000, { stdin: "ignore" });
      if (setup.exitCode !== 0) throw new Error(`Preparación del worktree falló (${command}): ${tail(setup.stderr || setup.stdout, 400)}`);
    }
  }

  private async requireClaim(taskIdOrPrefix: string): Promise<{ task: RtTask; claim: RtClaim }> {
    const taskId = await this.store.resolveTaskId(this.projectPath, taskIdOrPrefix);
    const task = (await this.store.getTask(taskId))!;
    const claim = await this.store.activeClaim(taskId);
    if (!claim) throw new Error(`La tarea ${shortId(taskId)} no tiene claim activo.`);
    return { task, claim };
  }

  /** Archivos cambiados respecto a la base, incluidos los no commiteados. */
  private async changedFiles(task: RtTask, worktree: string): Promise<string[]> {
    // Sin detección de renombres: mover src/x a docs/x cuenta como borrar src/x y crear
    // docs/x, así el alcance y reviewSkipPaths ven las dos rutas.
    // Con -z, una ruta por NUL y sin comillas ni escapes: acentos, espacios o « -> » en
    // un nombre no la parten ni la disfrazan.
    const committed = (await git(worktree, ["diff", "--name-only", "-z", "--no-renames", `${task.baseRef}...HEAD`])).split("\0").filter(Boolean);
    // Sin recortar: el formato porcelain usa dos columnas de estado + espacio.
    const pending = (await git(worktree, ["status", "--porcelain", "-z", "--untracked-files=all", "--no-renames"]))
      .split("\0")
      .filter((entry) => entry.length > 3)
      .map((entry) => entry.slice(3));
    return [...new Set([...committed, ...pending])];
  }

  noTocar(): string[] {
    return [...ALWAYS_NO_TOCAR, ...(this.config.noTocar ?? [])];
  }

  isNoTocar(file: string): boolean {
    return !isTemplate(file) && this.noTocar().some((glob) => matchesGlob(glob, file));
  }

  outsideAllowed(task: RtTask, files: string[]): string[] {
    const own = handoffPath(task);
    return files.filter(
      (file) => this.isNoTocar(file) || (file !== own && !task.filesAllowed.some((glob) => matchesGlob(glob, file))),
    );
  }

  /** Excluye del worktree los archivos no_tocar (sparse-checkout por worktree). */
  private async hideNoTocar(worktree: string): Promise<void> {
    const patterns = [
      "/*",
      ...this.noTocar().map((glob) => `!${glob.startsWith("**/") ? glob.slice(3) : `/${glob}`}`),
      // Las plantillas sí se ven: el patrón posterior gana.
      ".env.example",
      ".env.sample",
      ".env.template",
    ];
    await git(worktree, ["sparse-checkout", "set", "--no-cone", ...patterns]);
    // El worktree se crea con --no-checkout: poblar índice y archivos respetando el patrón.
    await git(worktree, ["read-tree", "-mu", "HEAD"]);
  }

  /** Commit WIP en la rama de la tarea. Rechaza archivos fuera de alcance. */
  async checkpoint(taskIdOrPrefix: string, message: string, options: { auto?: boolean } = {}): Promise<{ committed: boolean; sha: string | null }> {
    const { task, claim } = await this.requireClaim(taskIdOrPrefix);
    if (task.role === "review") return { committed: false, sha: null };
    const worktree = claim.worktree;
    const dirty = lines(await git(worktree, ["status", "--porcelain", "--untracked-files=all"]));
    if (dirty.length === 0) return { committed: false, sha: null };
    const outside = this.outsideAllowed(task, await this.changedFiles(task, worktree));
    if (outside.length > 0 && !options.auto) {
      throw new Error(`Archivos fuera de alcance: ${outside.join(", ")}. Reviértelos antes del checkpoint.`);
    }
    const prefix = options.auto ? "wip(factory): auto-checkpoint" : "wip(factory)";
    const result = await this.scopedCommit(task, worktree, `${prefix}: ${message} [${shortId(task.id)} · ${claim.runtime}]`);
    if (!result.committed) return { committed: false, sha: null };
    await this.store.addEvent({
      taskId: task.id,
      runtime: claim.runtime,
      kind: "checkpoint",
      detail: { sha: result.sha, auto: Boolean(options.auto), outside: result.outside, rescue_patch: result.patch, rescue_copy: result.copy },
    });
    return { committed: true, sha: result.sha };
  }

  /**
   * Commit de lo pendiente que está dentro del alcance (más el HANDOFF). Lo de
   * fuera (enlaces a dependencias, artefactos, archivos ajenos) no entra: un
   * symlink a node_modules acabó versionado con `git add -A` (18-11). Si lo de
   * fuera son cambios a archivos versionados, se guardan en un parche de rescate.
   */
  private async scopedCommit(
    task: RtTask,
    worktree: string,
    message: string,
  ): Promise<{ committed: boolean; sha: string | null; outside: string[]; patch: string | null; copy: string | null }> {
    // -z: rutas sin comillas ni escapes (un «guía.md» salía como "gu\303\255a.md" y `git add`
    // no lo encontraba); sin renombres, como en changedFiles: las dos rutas pasan por el alcance.
    const pending = (await git(worktree, ["status", "--porcelain", "-z", "--untracked-files=all", "--no-renames"]))
      .split("\0")
      .filter((entry) => entry.length > 3)
      .map((entry) => entry.slice(3));
    const outside = this.outsideAllowed(task, pending);
    const inside = pending.filter((file) => !outside.includes(file));
    let patch: string | null = null;
    let copy: string | null = null;
    if (outside.length > 0) {
      const stamp = `${shortId(task.id)}-${this.now().toISOString().replace(/[:.]/g, "-")}`;
      const diff = await runArgv(["git", "diff", "--binary", "HEAD", "--", ...outside], worktree, 60_000, { stdin: "ignore" });
      if (diff.exitCode === 0 && diff.stdout.trim()) {
        patch = join(this.worktreeRoot(), "_rescate", `${stamp}.patch`);
        await mkdir(dirname(patch), { recursive: true });
        await writeFile(patch, diff.stdout);
      }
      // El parche no incluye archivos nuevos y la captura puede recortarse: se
      // guarda además una copia completa de lo de fuera antes de retirar el worktree.
      const dir = join(this.worktreeRoot(), "_rescate", stamp);
      for (const file of outside) {
        const source = join(worktree, file);
        if (!existsSync(source)) continue;
        await mkdir(dirname(join(dir, file)), { recursive: true });
        await cp(source, join(dir, file), { recursive: true, verbatimSymlinks: true, errorOnExist: false });
      }
      if (existsSync(dir)) copy = dir;
    }
    if (inside.length === 0) return { committed: false, sha: null, outside, patch, copy };
    await git(worktree, ["add", "-A", "--", ...inside]);
    const staged = lines(await git(worktree, ["diff", "--cached", "--name-only"]));
    if (staged.length === 0) return { committed: false, sha: null, outside, patch, copy };
    await git(worktree, ["commit", "--no-verify", "-m", message]);
    return { committed: true, sha: (await git(worktree, ["rev-parse", "HEAD"])).trim(), outside, patch, copy };
  }

  async readHandoff(task: RtTask, worktree: string): Promise<string | null> {
    const file = join(worktree, handoffPath(task));
    return existsSync(file) ? readFile(file, "utf8") : null;
  }

  /** Cierra el trabajo de un runtime: HANDOFF válido, checkpoint, revisión. */
  /** `decision` es `null` cuando la entrega no necesita revisión de IA (`reviewSkipPaths`). */
  async done(taskIdOrPrefix: string): Promise<{ task: RtTask; review: RtTask; decision: Decision | null }> {
    const { task, claim } = await this.requireClaim(taskIdOrPrefix);
    if (task.role === "review") throw new Error("Las revisiones se cierran con `factory review`.");
    const handoff = await this.readHandoff(task, claim.worktree);
    const check = handoff ? validateHandoff(handoff) : { ok: false, missing: ["HANDOFF.md"], empty: [] };
    if (!check.ok) {
      throw new Error(
        `HANDOFF incompleto (${handoffPath(task)}): faltan [${check.missing.join(", ")}], vacías [${check.empty.join(", ")}].`,
      );
    }
    await this.checkpoint(task.id, "listo para revisión");
    const files = await this.changedFiles(task, claim.worktree);
    const outside = this.outsideAllowed(task, files);
    if (outside.length > 0) throw new Error(`El diff toca archivos fuera de alcance: ${outside.join(", ")}`);
    const authorModel = task.assignedRuntime === claim.runtime ? task.assignedModel : null;
    const sha = (await git(claim.worktree, ["rev-parse", "HEAD"])).trim();
    const updated = await this.store.updateTask(task.id, {
      status: "ready_for_review",
      authorRuntime: claim.runtime,
      authorModel,
      parkedReason: null,
    });
    // El SHA entregado ata la revisión y la integración a este commit exacto.
    await this.store.addEvent({ taskId: task.id, runtime: claim.runtime, kind: "ready_for_review", detail: { files, sha } });
    await this.cancelPendingReviews(task.id, "reemplazada por una entrega nueva");
    const review = await this.store.insertTask({
      projectPath: this.projectPath,
      title: `Revisión: ${task.title}`,
      description: `Revisión independiente de ${shortId(task.id)}`,
      role: "review",
      difficulty: task.difficulty,
      acceptance: task.acceptance,
      filesAllowed: [],
      // Con auditor elegido manda el auditor (route lo antepone). Si no, el trabajo
      // de modelos free lo revisa primero otro free de otra familia, para no gastar
      // ventanas de Claude/Codex en tareas mecánicas.
      runtimePreference:
        this.runtimeSettings().auditor.length === 0 && claim.runtime === "opencode" && authorModel
          && (await this.freeModelsFn()).includes(authorModel)
          ? ["opencode:free:*", ...ROLE_MATRIX.review]
          : [],
      dependsOn: [],
      branch: `${task.branch}-review`,
      baseRef: task.baseRef,
      reviewOf: task.id,
      authorRuntime: claim.runtime,
      authorModel,
    });
    const skip = this.config.reviewSkipPaths ?? [];
    const own = handoffPath(task);
    const delivered = files.filter((file) => file !== own);
    if (skip.length > 0 && delivered.length > 0 && delivered.every((file) => skip.some((glob) => matchesGlob(glob, file)))) {
      // Solo documentación (u otro patrón del contrato): una revisión de IA no aporta
      // y gasta cupo. La integración exige igual compuertas verdes sobre este SHA.
      await this.store.updateTask(review.id, { status: "integrated", independence: "ok" });
      await this.store.addEvent({
        taskId: task.id,
        runtime: null,
        kind: "review",
        detail: {
          review_task: review.id,
          verdict: "approved",
          sha,
          notes: `Sin revisión de IA: la entrega solo toca rutas de reviewSkipPaths (${delivered.join(", ")}); deciden las compuertas.`,
          reviewer_family: "compuertas",
          author_family: targetFamily({ runtime: claim.runtime, model: authorModel }),
          independence: "ok",
          skipped_ai: true,
        },
      });
      return { task: updated, review: (await this.store.getTask(review.id))!, decision: null };
    }
    const decision = await this.route(review.id);
    return { task: updated, review: (await this.store.getTask(review.id))!, decision };
  }

  async review(
    reviewIdOrPrefix: string,
    verdict: "approved" | "changes_requested",
    notes: string,
  ): Promise<{ parent: RtTask; reviewerFamily: string; independence: "ok" | "broken" }> {
    const { task, claim } = await this.requireClaim(reviewIdOrPrefix);
    if (task.role !== "review" || !task.reviewOf) throw new Error("No es una tarea de revisión.");
    const parent = (await this.store.getTask(task.reviewOf))!;
    if (parent.status !== "ready_for_review") {
      // Una revisión de una tarea que volvió a trabajo o ya se integró no puede decidir nada.
      await this.releaseWorktree(task, claim, "revisión obsoleta");
      await this.store.updateTask(task.id, { status: "cancelled" });
      await this.store.addEvent({ taskId: task.id, runtime: claim.runtime, kind: "cancelled", detail: { reason: `revisión obsoleta: la tarea está en ${parent.status}` } });
      throw new Error(`Revisión obsoleta: la tarea ${shortId(parent.id)} está en ${parent.status}; se canceló la revisión.`);
    }
    const model = task.assignedRuntime === claim.runtime ? task.assignedModel : null;
    const reviewerFamily = targetFamily({ runtime: claim.runtime, model });
    const authorFamily = parent.authorRuntime
      ? targetFamily({ runtime: parent.authorRuntime, model: parent.authorModel })
      : "other";
    const independence: "ok" | "broken" =
      reviewerFamily !== "other" && authorFamily !== "other" && reviewerFamily !== authorFamily ? "ok" : "broken";
    // El worktree de revisión se montó (detached) sobre la entrega: ese es el commit revisado.
    const reviewedSha = existsSync(claim.worktree)
      ? (await runArgv(["git", "rev-parse", "HEAD"], claim.worktree, 30_000)).stdout.trim() || null
      : null;
    await this.store.addEvent({
      taskId: parent.id,
      runtime: claim.runtime,
      kind: "review",
      detail: {
        review_task: task.id,
        verdict,
        sha: reviewedSha,
        notes,
        reviewer_family: reviewerFamily,
        author_family: authorFamily,
        independence,
      },
    });
    await this.store.updateTask(task.id, { status: "integrated", independence });
    await this.releaseWorktree(task, claim, "revisión emitida");
    let updatedParent = parent;
    if (verdict === "changes_requested") {
      // Las notas viajan en la rama: el siguiente runtime las lee del HANDOFF.
      const parentClaim = await this.store.activeClaim(parent.id);
      if (parentClaim && existsSync(parentClaim.worktree)) {
        const file = join(parentClaim.worktree, handoffPath(parent));
        const current = (await this.readHandoff(parent, parentClaim.worktree)) ?? handoffTemplate(parent);
        await writeFile(
          file,
          `${current.trimEnd()}\n\n## Revisión ${shortId(task.id)} · cambios solicitados (${reviewerFamily})\n\n${notes || "(sin notas)"}\n`,
        );
        await git(parentClaim.worktree, ["add", "-A", "--", handoffPath(parent)]);
        await git(parentClaim.worktree, [
          "commit",
          "--no-verify",
          "-m",
          `wip(factory): notas de revisión [${shortId(parent.id)} · ${claim.runtime}]`,
        ]);
        await this.releaseWorktree(parent, parentClaim, "cambios solicitados");
      } else {
        await this.store.releaseClaim(parent.id, "cambios solicitados");
      }
      const rounds = await this.reviewRoundsSinceReset(parent.id);
      const max = maxReviewRounds(this.config, this.env);
      if (rounds >= max) {
        // Sin tope, autor y revisor podían ir y venir sin fin (G1: 43 rondas el 09-12).
        // Bloqueada no se reintenta sola: el servicio avisa al dueño, que decide.
        const reason = `${rounds} rondas seguidas de revisión con cambios solicitados (tope ${max}): decide el dueño u orquestador; \`factory reroute ${shortId(parent.id)}\` abre otras ${max}`;
        // Primero el bloqueo, que es lo que ve el dueño. Si fallara después el evento que
        // reinicia el contador, la siguiente negativa tras un reroute vuelve a bloquear:
        // conservador, nunca un bucle ni una tarea sin revisión ni aviso.
        await this.clearInbox(parent);
        await this.store.updateTask(parent.id, { status: "blocked", assignedRuntime: null, assignedModel: null, resumeAt: null, parkedReason: reason });
        await this.store.addEvent({ taskId: parent.id, runtime: null, kind: "review_rounds_exhausted", detail: { rounds, max, review_task: task.id } });
        await this.cancelPendingReviews(parent.id, "tarea bloqueada por tope de rondas de revisión");
      } else {
        await this.store.updateTask(parent.id, { status: "queued" });
        await this.cancelPendingReviews(parent.id, "la tarea volvió a trabajo (cambios solicitados)");
        await this.route(parent.id);
      }
      updatedParent = (await this.store.getTask(parent.id))!;
    }
    return { parent: updatedParent, reviewerFamily, independence };
  }

  /** «Cambios solicitados» seguidos: una aprobación o un bloqueo por tope reinician la cuenta. */
  private async reviewRoundsSinceReset(taskId: string): Promise<number> {
    let rounds = 0;
    for (const event of await this.store.listEvents(taskId)) {
      if (event.kind === "review_rounds_exhausted") rounds = 0;
      else if (event.kind === "review") rounds = event.detail.verdict === "changes_requested" ? rounds + 1 : 0;
    }
    return rounds;
  }

  /**
   * Devuelve una tarea al autor: añade las notas al HANDOFF de su rama (commit),
   * libera claim y worktree y la vuelve a enrutar.
   */
  private async returnToAuthor(task: RtTask, title: string, notes: string): Promise<void> {
    const claim = await this.store.activeClaim(task.id);
    if (claim && existsSync(claim.worktree)) {
      const file = join(claim.worktree, handoffPath(task));
      const current = (await this.readHandoff(task, claim.worktree)) ?? handoffTemplate(task);
      await writeFile(file, `${current.trimEnd()}\n\n## ${title} (${this.now().toISOString()})\n\n${notes}\n`);
      await git(claim.worktree, ["add", "-A", "--", handoffPath(task)]);
      await git(claim.worktree, ["commit", "--no-verify", "-m", `wip(factory): ${title.toLowerCase()} [${shortId(task.id)}]`]);
      await this.releaseWorktree(task, claim, title);
    } else {
      await this.store.releaseClaim(task.id, title);
    }
    await this.store.updateTask(task.id, { status: "queued" });
    await this.cancelPendingReviews(task.id, `la tarea volvió al autor: ${title}`);
    await this.store.addEvent({ taskId: task.id, runtime: null, kind: "returned_to_author", detail: { reason: title } });
    await this.route(task.id);
  }

  /**
   * Cancela las revisiones pendientes de una tarea (en cola, reclamadas o
   * aparcadas). Sin esto quedaban revisiones duplicadas al reentregar y
   * huérfanas de tareas ya integradas (observado el 18-11).
   */
  async cancelPendingReviews(parentId: string, reason: string, keepId?: string): Promise<string[]> {
    const pending = (await this.store.listTasks(this.projectPath, ["queued", "claimed", "parked_until_reset", "blocked"]))
      .filter((review) => review.role === "review" && review.reviewOf === parentId && review.id !== keepId);
    for (const review of pending) {
      const claim = await this.store.activeClaim(review.id);
      if (claim) await this.releaseWorktree(review, claim, reason);
      await this.clearInbox(review);
      await this.store.updateTask(review.id, { status: "cancelled" });
      await this.store.addEvent({ taskId: review.id, runtime: null, kind: "cancelled", detail: { reason } });
    }
    return pending.map((review) => review.id);
  }

  private async removeWorktreeIfPresent(worktree: string): Promise<void> {
    if (!existsSync(worktree)) return;
    await git(this.projectPath, ["worktree", "remove", "--force", worktree]);
  }

  private async releaseWorktree(task: RtTask, claim: RtClaim, reason: string): Promise<void> {
    await this.store.releaseClaim(task.id, reason);
    await this.removeWorktreeIfPresent(claim.worktree);
  }

  /**
   * Un intento del servicio que dejó de latir (proceso caído, reinicio o
   * apagado): lo hecho se guarda en la rama (lo que esté fuera de alcance va a
   * un parche de rescate, como en cualquier auto-checkpoint), se liberan claim y
   * worktree y la tarea vuelve a la cola sin contar intento: no fue culpa suya.
   */
  async recoverStaleClaim(
    taskId: string,
    reason: string,
    expected: { attemptId: string | null } | null = null,
  ): Promise<{ recovered: boolean; sha: string | null }> {
    const task = await this.store.getTask(taskId);
    const claim = await this.store.activeClaim(taskId);
    if (!task || !claim) return { recovered: false, sha: null };
    // Entre el escaneo y el rescate pudo entrar otro intento (p. ej., una persona en
    // modo pull): solo se recupera el intento que se vio caducado.
    if (expected && claim.attemptId !== expected.attemptId) return { recovered: false, sha: null };
    let sha: string | null = null;
    if (existsSync(claim.worktree) && task.role !== "review") {
      try {
        sha = (await this.checkpoint(taskId, `rescate: ${reason}`, { auto: true })).sha;
      } catch (error) {
        // Sin checkpoint no se quita el worktree: el trabajo se queda donde está.
        await this.store.addEvent({ taskId, runtime: claim.runtime, kind: "stale_claim_kept", detail: { reason, error: error instanceof Error ? error.message : String(error) } });
        return { recovered: false, sha: null };
      }
    }
    // Primero el estado (claim liberado y tarea en cola), después Git: si retirar el
    // worktree falla, el siguiente claim lo rescata al montar la rama.
    await this.store.releaseClaim(taskId, `stale: ${reason}`);
    if (task.status === "claimed") await this.store.updateTask(taskId, { status: "queued" });
    try {
      await this.removeWorktreeIfPresent(claim.worktree);
    } catch (error) {
      await this.store.addEvent({ taskId, runtime: claim.runtime, kind: "stale_worktree_left", detail: { worktree: claim.worktree, error: error instanceof Error ? error.message : String(error) } });
    }
    await this.store.addEvent({
      taskId,
      runtime: claim.runtime,
      kind: "stale_claim_recovered",
      detail: { reason, owner: claim.owner, attempt: claim.attemptId, heartbeat_at: claim.heartbeatAt?.toISOString() ?? null, sha },
    });
    return { recovered: true, sha };
  }

  /**
   * Rerutea una tarea reclamada: checkpoint automático, libera claim y
   * worktree (la rama queda) y vuelve a decidir excluyendo el runtime actual.
   */
  async reroute(taskIdOrPrefix: string, reason: string, options: { excludeCurrent?: boolean; countAttempt?: boolean } = {}): Promise<Decision> {
    const taskId = await this.store.resolveTaskId(this.projectPath, taskIdOrPrefix);
    const task = (await this.store.getTask(taskId))!;
    if (task.status === "cancelled" || task.status === "integrated") {
      throw new Error(`La tarea ${shortId(task.id)} está ${task.status === "cancelled" ? "cancelada" : "integrada"}; no se reasigna.`);
    }
    const claim = await this.store.activeClaim(taskId);
    const from = claim?.runtime ?? task.assignedRuntime;
    if (claim) {
      if (existsSync(claim.worktree)) await this.checkpoint(taskId, reason, { auto: true });
      await this.releaseWorktree(task, claim, `rerouted: ${reason}`);
    }
    await this.store.updateTask(taskId, { status: "queued", attempts: task.attempts + (options.countAttempt === false ? 0 : 1) });
    await this.store.addEvent({ taskId, runtime: from, kind: "reroute_requested", detail: { reason } });
    return this.route(taskId, from && options.excludeCurrent !== false ? [from] : []);
  }

  async cancel(taskIdOrPrefix: string, reason: string): Promise<void> {
    const taskId = await this.store.resolveTaskId(this.projectPath, taskIdOrPrefix);
    const task = (await this.store.getTask(taskId))!;
    const claim = await this.store.activeClaim(taskId);
    if (claim) {
      if (existsSync(claim.worktree) && task.role !== "review") await this.checkpoint(taskId, `cancelada: ${reason}`, { auto: true });
      await this.releaseWorktree(task, claim, `cancelada: ${reason}`);
    }
    await this.clearInbox(task);
    await this.store.updateTask(taskId, { status: "cancelled" });
    await this.store.addEvent({ taskId, runtime: null, kind: "cancelled", detail: { reason } });
    if (task.role !== "review") await this.cancelPendingReviews(taskId, `tarea cancelada: ${reason}`);
  }

  // -------------------------------------------------------------------------
  // Headless

  /** Revalida asignaciones antiguas y claims propios antes de gastar. */
  private async deepseekBlocked(task: RtTask): Promise<boolean> {
    if (task.assignedRuntime !== "opencode" || quotaGroup({ runtime: "opencode", model: task.assignedModel }) !== "deepseek") return false;
    const state = await this.state("opencode", "deepseek");
    return isPeak(this.now()) || state.status === "disabled" || state.status === "cooling_down"
      || (task.difficulty === "hard" && ["impl_hard", "architecture", "review"].includes(task.role));
  }

  /**
   * Ejecuta la siguiente tarea de `runtime` en modo headless con su adaptador.
   * Si el adaptador reporta límite, marca cooling_down y rerutea.
   */
  async runHeadless(
    runtime: RuntimeId,
    options: {
      timeoutMs?: number;
      finish?: boolean;
      /** Devuelve un motivo para no tomar la tarea (guardas del despachador). */
      filter?: (task: RtTask) => string | null;
      /** Fallos headless permitidos por tarea antes de bloquearla. */
      maxAttempts?: number;
    } = {},
  ): Promise<Record<string, unknown>> {
    let timeoutMs = options.timeoutMs ?? 30 * 60_000;
    const adapter = this.adapters[runtime];
    if (!adapter) throw new Error(`No hay adaptador para ${runtime}.`);
    if (!adapter.capabilities().headlessEnabled) {
      throw new Error(`Headless deshabilitado para ${runtime}: ${adapter.capabilities().headlessReason}`);
    }
    // Primero retoma trabajo propio que quedó reclamado (p. ej., tras un fallo).
    let claimed: ClaimInfo | null = null;
    let skipped: string[] = [];
    for (const own of await this.store.listTasks(this.projectPath, ["claimed"])) {
      const claim = await this.store.activeClaim(own.id);
      // Con dueño (servicio), solo lo suyo: un claim del modo pull es de una sesión
      // abierta por una persona, y uno de otro proceso se recupera por latido.
      if (this.claimOwner && claim?.owner !== this.claimOwner) continue;
      if (claim?.runtime === runtime && existsSync(claim.worktree) && !options.filter?.(own)) {
        if (await this.deepseekBlocked(own)) {
          await this.reroute(own.id, "DeepSeek ya no disponible por horario o presupuesto", { excludeCurrent: false, countAttempt: false });
          continue;
        }
        claimed = { task: own, claim, worktree: claim.worktree, brief: "" };
        await this.store.addEvent({ taskId: own.id, runtime, kind: "resumed_own_claim", detail: {} });
        break;
      }
    }
    if (!claimed) ({ claimed, skipped } = await this.next(runtime, options.filter, { supervised: true }));
    if (!claimed) return { status: "idle", skipped };
    const { task, worktree } = claimed;
    const reviewOfTask = task.reviewOf ? await this.store.getTask(task.reviewOf) : null;
    if (task.role === "review" && reviewOfTask && reviewOfTask.status !== "ready_for_review") {
      // No gastar una ejecución en revisar algo que ya no espera revisión.
      const claimNow = await this.store.activeClaim(task.id);
      if (claimNow) await this.releaseWorktree(task, claimNow, "revisión obsoleta");
      await this.store.updateTask(task.id, { status: "cancelled" });
      await this.store.addEvent({ taskId: task.id, runtime, kind: "cancelled", detail: { reason: `revisión obsoleta: la tarea está en ${reviewOfTask.status}` } });
      return { status: "review_obsolete", taskId: task.id };
    }
    const brief = agentBrief({ task, worktree, runtime, reviewOfTask, headless: true, noTocar: this.noTocar(), agentCommands: this.config.agentCommands });
    if (await this.deepseekBlocked(task)) {
      return { status: "rerouted", taskId: task.id, decision: await this.reroute(task.id, "DeepSeek ya no disponible por horario o presupuesto", { excludeCurrent: false, countAttempt: false }) };
    }
    const directDeepseek = runtime === "opencode" && quotaGroup({ runtime, model: task.assignedModel }) === "deepseek";
    const executionId = randomUUID();
    if (directDeepseek) {
      // Un proceso caído deja un gasto pendiente: no permite empezar otro sin conciliarlo.
      await this.store.addEvent({ taskId: task.id, runtime, kind: "spend_pending", detail: { group: "deepseek", execution_id: executionId, estimate: true } });
      // Última guarda tras la escritura asíncrona, sin ningún await antes de spawn.
      const launchTime = this.now();
      if (isPeak(launchTime)) {
        await this.store.addEvent({ taskId: task.id, runtime, kind: "spend", detail: {
          group: "deepseek", execution_id: executionId, cost_usd: 0, estimate: true, source: "not-started-peak",
        } });
        return { status: "rerouted", taskId: task.id, decision: await this.reroute(task.id, "Inicio de peak antes de lanzar DeepSeek", { excludeCurrent: false, countAttempt: false }) };
      }
      const peakAt = nextPeak(launchTime);
      if (peakAt) timeoutMs = Math.min(timeoutMs, peakAt.getTime() - launchTime.getTime());
    }
    let result: Awaited<ReturnType<RuntimeAdapter["spawn"]>>;
    try {
      result = await adapter.spawn({
        task,
        worktree,
        role: task.role,
        model: task.assignedRuntime === runtime ? task.assignedModel : null,
        prompt: brief,
        timeoutMs,
      });
    } catch (error) {
      if (directDeepseek) await this.store.putState(await this.state("opencode", "deepseek"));
      throw error;
    }
    if (directDeepseek) {
      // Incluso los fallos pueden haber consumido tokens; ausencia de coste bloquea.
      let costUsd = result.costUsd === undefined ? extractOpencodeCost(result.output) : result.costUsd;
      // Sin ruta al modelo no hubo llamada facturable (observado el 18-11: «Model unavailable»).
      if (costUsd === null && /provider\.no-route|Model unavailable/.test(result.output) && !/"type":"step_start"/.test(result.output)) costUsd = 0;
      await this.store.addEvent({
        taskId: task.id, runtime, kind: "spend",
        detail: { group: "deepseek", execution_id: executionId, model: task.assignedModel, cost_usd: costUsd, estimate: true, source: "opencode-json", exit_code: result.exitCode },
      });
      await this.store.putState(await this.state("opencode", "deepseek"));
    }
    await this.store.addEvent({
      taskId: task.id,
      runtime,
      kind: "headless_run",
      detail: { exit_code: result.exitCode, duration_ms: result.durationMs, argv: result.argv, limit: result.limit?.kind ?? null },
    });
    if (result.limit) {
      const group = quotaGroup({ runtime, model: task.assignedModel });
      const limited = await this.reportLimit({ runtime, group, message: result.output, exitCode: result.exitCode, taskId: task.id });
      return { status: "limit", taskId: task.id, state: limited.state, rerouted: limited.rerouted };
    }
    if (result.exitCode !== 0) {
      await this.checkpoint(task.id, `fallo headless exit ${result.exitCode}`, { auto: true });
      await this.store.addEvent({ taskId: task.id, runtime, kind: "headless_failed", detail: { output: tail(result.output, 2_000) } });
      const attempts = task.attempts + 1;
      const blocked = attempts >= (options.maxAttempts ?? Number.POSITIVE_INFINITY);
      await this.store.updateTask(task.id, { attempts, ...(blocked ? { status: "blocked", parkedReason: `${attempts} fallos headless` } : {}) });
      if (blocked) {
        // Liberar solo la asignación dejaba la rama montada en este worktree y el
        // siguiente runtime no podía retomarla (relevo manual dos veces, 18-11).
        const current = await this.store.activeClaim(task.id);
        if (current) await this.releaseWorktree(task, current, "bloqueada por reintentos");
      }
      return { status: blocked ? "blocked" : "failed", taskId: task.id, exitCode: result.exitCode, attempts };
    }
    if (task.role === "review") {
      const text = extractAgentText(result.output);
      const verdict = parseVerdict(text);
      if (!verdict) {
        // Sin veredicto es un intento fallido: relanzarla sin tope era un bucle que gastaba cupo.
        await this.store.addEvent({ taskId: task.id, runtime, kind: "headless_failed", detail: { output: tail(result.output, 2_000), reason: "revisión sin VEREDICTO" } });
        const attempts = task.attempts + 1;
        const blocked = attempts >= (options.maxAttempts ?? Number.POSITIVE_INFINITY);
        await this.store.updateTask(task.id, { attempts, ...(blocked ? { status: "blocked", parkedReason: `${attempts} revisiones sin veredicto` } : {}) });
        if (blocked) {
          const current = await this.store.activeClaim(task.id);
          if (current) await this.releaseWorktree(task, current, "bloqueada por reintentos");
        }
        return { status: blocked ? "blocked" : "review_without_verdict", taskId: task.id, attempts };
      }
      // Texto completo (los hallazgos van al principio): recortar el final dejaba al
      // autor solo con la tabla de pruebas y sin los hallazgos (17-11).
      const reviewed = await this.review(task.id, verdict, text.length > 12_000 ? `${text.slice(0, 12_000)}\n…(recortado)` : text);
      return { status: "reviewed", taskId: task.id, verdict, independence: reviewed.independence };
    }
    if (options.finish === false) {
      const checkpoint = await this.checkpoint(task.id, `headless ${runtime} sin cerrar`, { auto: true });
      return { status: "checkpointed", taskId: task.id, sha: checkpoint.sha };
    }
    const handoff = await this.readHandoff(task, worktree);
    if (!handoff || !validateHandoff(handoff).ok) {
      const files = await this.changedFiles(task, worktree);
      await writeFile(join(worktree, handoffPath(task)), handoffFromOutput(task, files, extractAgentText(result.output), runtime));
    }
    let done: Awaited<ReturnType<Orchestrator["done"]>>;
    try {
      done = await this.done(task.id);
    } catch (error) {
      // Una entrega que no se puede cerrar (archivos fuera de alcance, HANDOFF
      // inválido) es un intento fallido. Antes la excepción dejaba la tarea
      // `claimed` sin sumar intentos y el servicio la retomaba sin fin (smoke de Qwen, 11-12).
      return this.failUndeliverable(task, runtime, worktree, error instanceof Error ? error.message : String(error), options.maxAttempts);
    }
    return { status: "ready_for_review", taskId: task.id, review: done.review.id, reviewRoute: done.decision };
  }

  /**
   * Intento headless que terminó bien pero no se pudo entregar: guarda lo de
   * dentro del alcance, rescata y retira lo de fuera (copia en `_rescate`) para
   * que el reintento empiece limpio, y cuenta el intento.
   */
  private async failUndeliverable(
    task: RtTask,
    runtime: RuntimeId,
    worktree: string,
    reason: string,
    maxAttempts: number | undefined,
  ): Promise<Record<string, unknown>> {
    // La limpieza es lo mejor posible: si falla (git bloqueado, disco lleno), el intento cuenta igual;
    // si no, la tarea se queda reclamada y el servicio la repite sin fin.
    let checkpoint: string | null = null;
    const removed: string[] = [];
    let cleanupError: string | null = null;
    try {
      checkpoint = (await this.checkpoint(task.id, `entrega rechazada: ${tail(reason, 200)}`, { auto: true })).sha;
      const pending = (await git(worktree, ["status", "--porcelain", "-z", "--untracked-files=all", "--no-renames"]))
        .split("\0")
        .filter((entry) => entry.length > 3)
        .map((entry) => entry.slice(3));
      const outside = this.outsideAllowed(task, pending);
      const tracked = new Set(lines(await git(worktree, ["ls-tree", "-r", "--name-only", "HEAD", "--", ...outside])));
      for (const file of outside) {
        if (tracked.has(file)) await git(worktree, ["checkout", "HEAD", "--", file]);
        else await rm(join(worktree, file), { recursive: true, force: true });
        removed.push(file);
      }
    } catch (error) {
      cleanupError = tail(error instanceof Error ? error.message : String(error), 500);
    }
    await this.store.addEvent({
      taskId: task.id,
      runtime,
      kind: "headless_failed",
      detail: { reason: tail(reason, 2_000), checkpoint, removed, ...(cleanupError ? { cleanupError } : {}) },
    });
    const attempts = task.attempts + 1;
    const blocked = attempts >= (maxAttempts ?? Number.POSITIVE_INFINITY);
    await this.store.updateTask(task.id, { attempts, ...(blocked ? { status: "blocked", parkedReason: `${attempts} entregas rechazadas: ${tail(reason, 200)}` } : {}) });
    if (blocked) {
      const current = await this.store.activeClaim(task.id);
      if (current) await this.releaseWorktree(task, current, "bloqueada por reintentos");
    }
    return { status: blocked ? "blocked" : "failed", taskId: task.id, reason, attempts };
  }

  // -------------------------------------------------------------------------
  // Integración

  /**
   * Revisión vigente de la entrega: la última revisión debe ser posterior a la
   * última entrega, aprobar y, si registró el commit revisado, coincidir con la
   * punta de la rama. Antes bastaba la última aprobación del historial y cuatro
   * tareas de un proyecto real entraron con commits posteriores sin revisar (19-11).
   */
  async currentApproval(task: RtTask): Promise<
    { ok: true; sha: string; independence: "ok" | "broken" } | { ok: false; reason: string }
  > {
    const events = await this.store.listEvents(task.id);
    let delivery: (typeof events)[number] | null = null;
    let review: (typeof events)[number] | null = null;
    for (const event of events) {
      if (event.kind === "ready_for_review") {
        delivery = event;
        review = null;
      } else if (event.kind === "review") {
        review = event;
      }
    }
    if (!review) {
      return { ok: false, reason: delivery ? "Falta la revisión independiente de la entrega vigente." : "Falta la revisión independiente." };
    }
    if (review.detail.verdict !== "approved") return { ok: false, reason: "La última revisión no aprobó la tarea." };
    const tip = (await git(this.projectPath, ["rev-parse", `refs/heads/${task.branch}`])).trim();
    const reviewed = typeof review.detail.sha === "string" ? review.detail.sha : null;
    const delivered = typeof delivery?.detail.sha === "string" ? delivery.detail.sha : null;
    const expected = reviewed ?? delivered;
    if (expected && expected !== tip) {
      return { ok: false, reason: `La rama cambió después de la revisión (revisado ${expected.slice(0, 8)}, punta ${tip.slice(0, 8)}).` };
    }
    return { ok: true, sha: tip, independence: review.detail.independence === "ok" ? "ok" : "broken" };
  }

  /** Base roja ya diagnosticada para esta misma pareja (base, entrega): no repetir compuertas. */
  private async knownBaseRed(task: RtTask, base: string, sha: string): Promise<string[] | null> {
    let found: string[] | null = null;
    for (const event of await this.store.listEvents(task.id)) {
      if (event.kind === "base_red" && event.detail.base === base && event.detail.sha === sha) {
        found = Array.isArray(event.detail.gates) ? event.detail.gates.map(String) : [];
      }
    }
    return found;
  }

  private async runGate(gate: GateConfig, dir: string, base: string): Promise<{ ok: boolean; output: string }> {
    const result = await runCommand(gate.command, dir, gate.timeoutMs ?? 10 * 60_000, {
      stdin: "ignore",
      // FACTORY_BASE_REF = punta de la integración: las compuertas incrementales
      // (semgrep --baseline-commit) solo juzgan lo que aporta la tarea.
      env: { ...process.env, FACTORY_BASE_REF: base },
    });
    return { ok: result.exitCode === 0, output: tail(`${result.stdout}\n${result.stderr}`, 800) };
  }

  async integrate(
    taskIdOrPrefix: string,
    options: { approve?: boolean; acceptSameFamily?: boolean; beforePublish?: (taskId: string) => Promise<boolean> } = {},
  ): Promise<Record<string, unknown>> {
    const taskId = await this.store.resolveTaskId(this.projectPath, taskIdOrPrefix);
    const task = (await this.store.getTask(taskId))!;
    if (task.status !== "ready_for_review") throw new Error(`La tarea está en ${task.status}; se integra desde ready_for_review.`);
    const approval = await this.currentApproval(task);
    if (!approval.ok) throw new Error(approval.reason);
    const sameFamily = this.runtimeSettings().sameFamily;
    if (approval.independence !== "ok" && !options.acceptSameFamily && !sameFamily.allowed) {
      throw new Error(
        "La revisión rompió la independencia (misma familia o desconocida); usa --accept-same-family o permite la misma familia en el contrato (allowSameFamilyAudit).",
      );
    }
    const files = (await git(this.projectPath, ["diff", "--name-only", "-z", "--no-renames", `${task.baseRef}...${approval.sha}`])).split("\0").filter(Boolean);
    const outside = this.outsideAllowed(task, files);
    if (outside.length > 0) throw new Error(`El diff toca archivos fuera de alcance: ${outside.join(", ")}`);
    await this.ensureIntegrationBranch();
    const base = (await git(this.projectPath, ["rev-parse", `refs/heads/${this.config.integrationBranch}`])).trim();
    const known = await this.knownBaseRed(task, base, approval.sha);
    if (known) {
      return { status: "base_red", base, gates: known, message: "Base de integración en rojo ya diagnosticada; se reintenta cuando cambie la base o la entrega." };
    }
    if (options.approve) {
      // Mide aprobación → inicio de integración (objetivo del servicio: p90 < 30 s).
      await this.store.addEvent({ taskId, runtime: null, kind: "integration_started", detail: { base, sha: approval.sha } });
    }

    // Candidato único: integración actual + commit revisado, en un worktree desechable.
    // Las compuertas prueban ese commit y es ese mismo commit el que se publica
    // (fast-forward): antes se volvía a mergear y, si la base avanzaba, se
    // publicaba un árbol distinto del probado.
    const gates: Array<{ name: string; ok: boolean; output: string }> = [];
    const gatesStarted = Date.now();
    const baseRed: string[] = [];
    let candidate: string | null = null;
    // Un worktree por intento: un `factory integrate` manual a la vez que el servicio
    // ya no retira el checkout donde el otro corre sus compuertas.
    const gateDir = join(this.worktreeRoot(), `_gates-${shortId(task.id)}-${randomUUID().slice(0, 8)}`);
    await this.removeGateWorktree(gateDir);
    await mkdir(dirname(gateDir), { recursive: true });
    await git(this.projectPath, ["worktree", "add", "--detach", gateDir, base]);
    try {
      const trial = await runArgv(
        ["git", "merge", "--no-ff", approval.sha, "-m", `merge(factory): ${task.title} [${shortId(task.id)}]`],
        gateDir,
        120_000,
        { stdin: "ignore" },
      );
      if (trial.exitCode !== 0) {
        gates.push({ name: "merge", ok: false, output: tail(`Conflicto con ${this.config.integrationBranch}:\n${trial.stdout}\n${trial.stderr}`, 800) });
      } else {
        candidate = (await git(gateDir, ["rev-parse", "HEAD"])).trim();
        for (const gate of this.config.gates) gates.push({ name: gate.name, ...(await this.runGate(gate, gateDir, base)) });
        const failedGates = this.config.gates.filter((gate) => gates.some((result) => result.name === gate.name && !result.ok));
        if (failedGates.length > 0) {
          // ¿Falla también la base sola? Entonces no es culpa de la tarea: devolverla
          // al autor solo gastaba sesiones (14 devoluciones en una tarea, 17-11).
          // Se repite la secuencia desde el principio hasta la última compuerta roja,
          // porque las primeras pueden ser de preparación (p. ej., enlazar dependencias).
          const key = (gate: GateConfig) => `${base}\u0000${gate.name}`;
          if (failedGates.some((gate) => !this.baseGateCache.has(key(gate)))) {
            const last = Math.max(...failedGates.map((gate) => this.config.gates.indexOf(gate)));
            await git(gateDir, ["checkout", "-q", "--force", "--detach", base]);
            await runArgv(["git", "clean", "-fdxq"], gateDir, 120_000, { stdin: "ignore" });
            for (const gate of this.config.gates.slice(0, last + 1)) {
              this.baseGateCache.set(key(gate), (await this.runGate(gate, gateDir, base)).ok);
            }
          }
          for (const gate of failedGates) if (this.baseGateCache.get(key(gate)) === false) baseRed.push(gate.name);
        }
      }
    } finally {
      await this.removeGateWorktree(gateDir);
    }
    // gitleaks es obligatorio antes de cualquier merge: bloquea si hay secretos
    // en los commits de la rama (salida redactada; nunca se imprime el secreto).
    const leaks = await runArgv(
      ["gitleaks", "git", "--no-banner", "--redact", "--exit-code", "1", "--log-opts", `${task.baseRef}..${approval.sha}`, this.projectPath],
      this.projectPath,
      5 * 60_000,
      { stdin: "ignore" },
    );
    gates.unshift({
      name: "gitleaks",
      ok: leaks.exitCode === 0,
      output: leaks.exitCode === 0 ? "sin secretos" : tail(`${leaks.stdout}\n${leaks.stderr}\n${leaks.error ?? ""}`, 800),
    });
    const failed = gates.filter((gate) => !gate.ok);
    await this.store.addEvent({
      taskId,
      runtime: null,
      kind: "gates",
      detail: { gates, ok: failed.length === 0, base, sha: approval.sha, candidate, base_red: baseRed, duration_ms: Date.now() - gatesStarted },
    });
    if (failed.length > 0) {
      const taskCaused = failed.filter((gate) => !baseRed.includes(gate.name));
      if (taskCaused.length === 0) {
        const reason = `Base de integración en rojo (${baseRed.join(", ")}) en ${base.slice(0, 8)}; se reintenta cuando cambie la base.`;
        await this.store.updateTask(taskId, { parkedReason: reason });
        await this.store.addEvent({ taskId, runtime: null, kind: "base_red", detail: { base, sha: approval.sha, gates: baseRed } });
        return { status: "base_red", base, gates, message: reason };
      }
      // Con --approve, una compuerta roja causada por la tarea vuelve al autor con
      // la evidencia: reintentar la integración sin cambios era un bucle (F1-10, 18-11).
      if (options.approve) {
        const evidence = taskCaused.map((gate) => `### ${gate.name}\n\n\`\`\`text\n${gate.output}\n\`\`\``).join("\n\n");
        const note = baseRed.length > 0 ? `\n\nTambién fallan en la base sin tu cambio (no son tuyas): ${baseRed.join(", ")}.` : "";
        await this.returnToAuthor(task, `Compuertas en rojo al integrar`, `${evidence}${note}`);
        return { status: "gates_failed_returned", gates };
      }
      return { status: "gates_failed", gates };
    }
    if (!options.approve) {
      return {
        status: "dry_run",
        message: "Compuertas y revisión en verde. Repite con --approve para mergear (aprobación humana).",
        branch: task.branch,
        reviewed: approval.sha,
        candidate,
        into: this.config.integrationBranch,
        files,
        gates,
        independence: approval.independence,
      };
    }
    // Se publica en un worktree propio de la rama de integración, o en el
    // checkout principal solo si ya está en esa rama (proyectos de prueba).
    const current = (await git(this.projectPath, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    let mergeDir = this.projectPath;
    if (current !== this.config.integrationBranch) {
      mergeDir = this.integrationWorktree();
      if (!existsSync(mergeDir)) {
        await mkdir(dirname(mergeDir), { recursive: true });
        await git(this.projectPath, ["worktree", "add", mergeDir, this.config.integrationBranch]);
      }
    }
    const dirty = lines(await git(mergeDir, ["status", "--porcelain", "--untracked-files=no"]));
    if (dirty.length > 0) throw new Error(`El checkout de integración (${mergeDir}) tiene cambios sin commitear.`);
    // Mientras corrían las compuertas alguien pudo cancelar, reencolar o volver a
    // entregar la tarea: se revalida justo antes de publicar.
    const fresh = await this.store.getTask(taskId);
    const still = fresh?.status === "ready_for_review" ? await this.currentApproval(fresh) : null;
    if (!still?.ok || still.sha !== approval.sha) {
      await this.store.addEvent({ taskId, runtime: null, kind: "integration_aborted", detail: { reason: "la tarea cambió durante las compuertas", status: fresh?.status ?? null } });
      return { status: "changed_during_gates", message: "La tarea cambió durante las compuertas; no se publica." };
    }
    // El permiso del servicio se descuenta aquí, de forma atómica: si se revocó o
    // se agotó durante las compuertas, no se publica.
    if (options.beforePublish && !(await options.beforePublish(taskId))) {
      return { status: "sin_permiso", message: "El permiso de integración se agotó o se revocó durante las compuertas." };
    }
    const claimBefore = await this.store.activeClaim(taskId);
    const published = await runArgv(["git", "merge", "--ff-only", candidate!], mergeDir, 120_000, { stdin: "ignore" });
    if (published.exitCode !== 0) {
      // La integración avanzó mientras corrían las compuertas: la evidencia caducó.
      await this.store.addEvent({ taskId, runtime: null, kind: "integration_moved", detail: { base, candidate, output: tail(published.stdout + published.stderr, 400) } });
      return { status: "base_moved", message: "La rama de integración avanzó durante las compuertas; se repite sobre la base nueva." };
    }
    const sha = candidate!;
    const claim = await this.store.activeClaim(taskId);
    // Solo el claim que había al publicar: uno posterior es de otro intento.
    if (claim && claim.id === claimBefore?.id) await this.releaseWorktree(task, claim, "integrada");
    await this.store.updateTask(taskId, { status: "integrated", parkedReason: null });
    await this.store.addEvent({ taskId, runtime: null, kind: "integrated", detail: { sha, into: this.config.integrationBranch, reviewed: approval.sha, base } });
    return { status: "integrated", sha, into: this.config.integrationBranch, gates };
  }

  /**
   * Integra las entregas con revisión vigente (lo usa el piloto cada pocos
   * segundos). Las que esperan revisión se saltan sin error; una base roja ya
   * diagnosticada no vuelve a correr compuertas.
   */
  async integrateReady(
    options: {
      approve?: boolean;
      acceptSameFamily?: boolean;
      /** ¿Sigue vigente el permiso de integración? Se consulta antes de cada intento; `false` corta la ronda. */
      permit?: () => Promise<boolean>;
      /** Justo antes de publicar, tras compuertas en verde: `false` no publica (el servicio descuenta ahí el permiso). */
      beforePublish?: (taskId: string) => Promise<boolean>;
    } = {},
  ): Promise<Array<Record<string, unknown>>> {
    const out: Array<Record<string, unknown>> = [];
    for (const task of await this.store.listTasks(this.projectPath, ["ready_for_review"])) {
      if (task.role === "review") continue;
      const approval = await this.currentApproval(task);
      if (!approval.ok) continue;
      if (options.permit && !(await options.permit())) {
        out.push({ task: shortId(task.id), title: task.title, status: "sin_permiso" });
        break;
      }
      try {
        const result = await this.integrate(task.id, options);
        out.push({ task: shortId(task.id), title: task.title, status: result.status, ...(result.sha ? { sha: result.sha } : {}) });
      } catch (error) {
        out.push({ task: shortId(task.id), title: task.title, status: "error", reason: error instanceof Error ? error.message : String(error) });
      }
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Estado

  async status(): Promise<Record<string, unknown>> {
    await this.resumeDue();
    return statusSnapshot(this.store, this.projectPath, this.now(), this.env);
  }
}

/**
 * Fotografía de solo lectura: runtimes (estado efectivo, estimado), tareas
 * activas, aparcadas y modo espera. No reanuda ni escribe nada; la usan
 * `factory status` (tras `resumeDue`) y el RPC `runtime.status`.
 */
export async function statusSnapshot(
  store: RtStore,
  projectPath: string | null,
  now: Date,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, unknown>> {
  const stored = await store.getStates();
  const deepseekBudget = await readDeepseekBudget(store, env);
  const keys = new Map<string, [RuntimeId, string]>();
  for (const [runtime, group] of KNOWN_GROUPS) keys.set(`${runtime}\u0000${group}`, [runtime, group]);
  for (const state of stored) keys.set(`${state.runtime}\u0000${state.group}`, [state.runtime, state.group]);
  const runtimes: RuntimeState[] = [];
  for (const [runtime, group] of keys.values()) {
    const raw = stored.find((state) => state.runtime === runtime && state.group === group) ?? initialState(runtime, group, now);
    runtimes.push(applyDeepseekBudget(effectiveState(raw, now, softLimitFor(runtime, group, env)), deepseekBudget, now));
  }
  const tasks = await store.listTasks(projectPath);
  const parked = tasks.filter((task) => task.status === "parked_until_reset");
  const exhausted = (runtime: RuntimeId) =>
    runtimes
      .filter((state) => state.runtime === runtime)
      .every((state) => state.status === "cooling_down" || state.status === "disabled"
        || (state.runtime === "opencode" && state.group === "deepseek" && isPeak(now)));
  // Antigravity cuenta solo si ya tiene estado (se usó o se sincronizó con agy usage).
  const considered: RuntimeId[] = ["claude-code", "codex", "opencode", ...(stored.some((s) => s.runtime === "antigravity") ? ["antigravity" as const] : [])];
  const waiting = considered.every(exhausted);
  const counts: Record<string, number> = {};
  for (const task of tasks) counts[task.status] = (counts[task.status] ?? 0) + 1;
  return {
    now: now.toISOString(),
    disclaimer: QUOTA_DISCLAIMER,
    deepseek: {
      timezone: BOGOTA_TIME_ZONE,
      period: isPeak(now) ? "peak" : "off-peak",
      next_off_peak: nextOffPeak(now).toISOString(),
      spent_usd: deepseekBudget.spentUsd,
      budget_usd: deepseekBudget.budgetUsd,
      warn_usd: deepseekBudget.warnUsd,
      unknown_runs: deepseekBudget.unknownRuns,
      estimate: true,
    },
    waiting_mode: waiting,
    runtimes: runtimes.map((state) => ({
      runtime: state.runtime,
      group: state.group || (state.runtime === "antigravity" ? "gemini" : "(cuenta)"),
      status: state.status,
      resume_at: state.resumeAt?.toISOString() ?? null,
      source: state.source,
      estimate: state.source !== "observed",
      requests_in_window: state.requestsInWindow,
      soft_limit_estimate: softLimitFor(state.runtime, state.group, env),
      limit_hits: state.limitHits,
      note: state.note,
    })),
    counts,
    parked: parked.map((task) => ({
      id: shortId(task.id),
      title: task.title,
      role: task.role,
      project: task.projectPath,
      resume_at: task.resumeAt?.toISOString() ?? null,
      reason: task.parkedReason,
    })),
    active: tasks
      .filter((task) => ["queued", "claimed", "ready_for_review", "blocked"].includes(task.status))
      .map((task) => ({
        id: shortId(task.id),
        title: task.title,
        role: task.role,
        status: task.status,
        runtime: task.assignedRuntime,
        model: task.assignedModel,
        degraded: task.degraded,
        independence: task.independence,
        reason: task.parkedReason,
      })),
  };
}
