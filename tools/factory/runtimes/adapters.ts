/**
 * Adaptadores de runtime: OpenCode, Claude Code, Codex y uno falso para tests.
 *
 * Interfaz común: capabilities(), health(), spawn(), parseLimitSignal(),
 * quotaState(). El modo por defecto es pull (el agente, abierto por el dueño en una
 * terminal, toma la tarea con la CLI `factory`). El modo headless lanza el
 * binario oficial como subproceso y está apagado salvo opt-in por variable de
 * entorno.
 *
 * Reglas duras: solo binarios oficiales (`claude`, `codex`, `opencode`); no se
 * leen tokens OAuth ni archivos de credenciales; `ANTHROPIC_API_KEY` se retira
 * del entorno del hijo para que `claude -p` no facture a una API key por
 * accidente; nunca se usa `claude --bare` (no usa la suscripción).
 */

import { accessSync, constants as fsConstants, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runArgv, type CommandResult } from "../exec.js";
import { detectLimitSignal, type LimitSignal } from "./limits.js";
import type { Difficulty, RuntimeId, RuntimeState, TaskRole } from "./types.js";

export interface RuntimeCapabilities {
  runtime: RuntimeId;
  family: string;
  modes: Array<"pull" | "headless">;
  headlessEnabled: boolean;
  headlessReason: string;
  models: string[];
  binary: string | null;
}

export interface RuntimeHealth {
  ok: boolean;
  version: string | null;
  detail: string;
}

export interface SpawnTask {
  id: string;
  title: string;
  description: string;
  acceptance: string;
  filesAllowed: string[];
  role: TaskRole;
  difficulty: Difficulty;
  branch: string;
}

export interface SpawnRequest {
  task: SpawnTask;
  worktree: string;
  role: TaskRole;
  model: string | null;
  prompt: string;
  timeoutMs: number;
}

export interface SpawnResult {
  exitCode: number | null;
  output: string;
  limit: LimitSignal | null;
  durationMs: number;
  argv: string[];
  /** USD reportados por OpenCode; null si faltan o la captura está incompleta. */
  costUsd?: number | null;
}

export interface RuntimeAdapter {
  readonly id: RuntimeId;
  capabilities(): RuntimeCapabilities;
  health(): Promise<RuntimeHealth>;
  spawn(request: SpawnRequest): Promise<SpawnResult>;
  parseLimitSignal(output: string, exitCode: number | null, now?: Date): LimitSignal | null;
  quotaState(): Promise<RuntimeState[]>;
}

export type Runner = (argv: readonly string[], cwd: string, timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<CommandResult>;

/** Runner por defecto: `runArgv` sin shell, con entorno controlado. */
export const defaultRunner: Runner = (argv, cwd, timeoutMs, env) =>
  runArgv(argv, cwd, timeoutMs, { stdin: "ignore", ...(env ? { env } : {}),
    ...(argv[0] === "opencode" ? { maxCaptureBytes: 64 * 1024 * 1024 } : {}),
  });

/**
 * Cada step_finish contiene part.cost (USD), no el total acumulado de sesión.
 * Esquema: @opencode/schema v1 StepFinishPart. No se extraen costes de texto
 * del agente/herramientas. Los IDs repetidos cuentan una vez; ausencia != cero.
 */
export function extractOpencodeCost(output: string): number | null {
  const steps = new Map<string, number>();
  let anonymous = 0;
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: Record<string, any>;
    try { event = JSON.parse(trimmed) as Record<string, any>; }
    catch { return null; }
    if (!event || typeof event !== "object" || event.type === "error") return null;
    if (event.type !== "step_finish" || event.part?.type !== "step-finish") continue;
    const cost: unknown = event.part.cost;
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return null;
    const id = typeof event.part.id === "string" ? event.part.id : `anonymous:${anonymous++}`;
    steps.set(id, cost);
  }
  if (steps.size === 0) return null;
  const total = [...steps.values()].reduce((sum, cost) => sum + cost, 0);
  return Number.isFinite(total) ? total : null;
}

/**
 * Texto final del agente a partir de la salida estructurada observada
 * (2026-11-17): `claude -p --output-format json` → objeto con `result`;
 * `codex exec --json` → JSONL con `item.completed` / `agent_message`;
 * `opencode run --format json` → partes `text`. Si nada encaja, la salida tal cual.
 */
export function extractAgentText(output: string): string {
  const texts: string[] = [];
  let result: string | null = null;
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: Record<string, any>;
    try {
      event = JSON.parse(trimmed) as Record<string, any>;
    } catch {
      continue;
    }
    if (typeof event.result === "string") result = event.result;
    // `agy -p --output-format json`: {"conversation_id","status","response",…} (verificado 08-12 con agy 1.5.26).
    else if (typeof event.response === "string" && typeof event.conversation_id === "string") result = event.response;
    else if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") {
      texts.push(event.item.text);
    } else if (event.part?.type === "text" && typeof event.part.text === "string") {
      texts.push(event.part.text);
    }
  }
  if (result !== null) return result;
  if (texts.length > 0) return texts.join("\n");
  return output;
}

export type QuotaReader = (runtime: RuntimeId) => Promise<RuntimeState[]>;

export interface AdapterDeps {
  runner?: Runner;
  env?: NodeJS.ProcessEnv;
  quota?: QuotaReader;
}

function headlessFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  return env[name] === "1" || env[name] === "true";
}

function childEnv(env: NodeJS.ProcessEnv, drop: readonly string[]): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of drop) delete out[key];
  return out;
}

function combined(result: CommandResult): string {
  return [result.stdout, result.stderr, result.error ?? ""].filter(Boolean).join("\n");
}

/**
 * Texto donde puede aparecer una señal de límite: stderr, error del proceso,
 * eventos de error estructurados (`type: error`, `turn.failed`, `is_error`) y
 * líneas no-JSON del final de stdout. Nunca las salidas de herramientas: un
 * agente que lee un documento que habla de «rate limit» no es un límite
 * (falso positivo observado el 2026-11-17 con OpenCode).
 */
export function limitText(result: Pick<CommandResult, "stdout" | "stderr" | "error">): string {
  const parts: string[] = [result.stderr ?? "", result.error ?? ""];
  const plain: string[] = [];
  for (const line of (result.stdout ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith("{")) {
      plain.push(trimmed);
      continue;
    }
    let event: Record<string, any>;
    try {
      event = JSON.parse(trimmed) as Record<string, any>;
    } catch {
      continue;
    }
    const type = String(event.type ?? "");
    const isError = event.is_error === true || type === "error" || type === "turn.failed" || type.endsWith(".error") || String(event.subtype ?? "").startsWith("error");
    if (!isError) continue;
    for (const value of [event.message, event.error, event.result, event.error?.message, event.error?.data?.message]) {
      if (typeof value === "string") parts.push(value);
    }
  }
  parts.push(...plain.slice(-20));
  return parts.filter(Boolean).join("\n");
}

async function versionOf(runner: Runner, argv: string[]): Promise<RuntimeHealth> {
  const result = await runner(argv, process.cwd(), 15_000);
  if (result.exitCode !== 0) {
    return { ok: false, version: null, detail: (result.error ?? result.stderr ?? "no responde").slice(0, 200) };
  }
  return { ok: true, version: result.stdout.trim().split(/\r?\n/)[0] ?? null, detail: "ok" };
}

abstract class BaseAdapter implements RuntimeAdapter {
  abstract readonly id: RuntimeId;
  protected readonly runner: Runner;
  protected readonly env: NodeJS.ProcessEnv;
  private readonly quota: QuotaReader | undefined;

  constructor(deps: AdapterDeps = {}) {
    this.runner = deps.runner ?? defaultRunner;
    this.env = deps.env ?? process.env;
    this.quota = deps.quota;
  }

  abstract capabilities(): RuntimeCapabilities;
  abstract health(): Promise<RuntimeHealth>;
  protected abstract headlessArgv(request: SpawnRequest): { argv: string[]; env: NodeJS.ProcessEnv };

  parseLimitSignal(output: string, exitCode: number | null, now = new Date()): LimitSignal | null {
    return detectLimitSignal(output, exitCode, now);
  }

  async quotaState(): Promise<RuntimeState[]> {
    return this.quota ? this.quota(this.id) : [];
  }

  async spawn(request: SpawnRequest): Promise<SpawnResult> {
    const caps = this.capabilities();
    if (!caps.headlessEnabled) {
      throw new Error(`Headless deshabilitado para ${this.id}: ${caps.headlessReason}. Usa el modo pull.`);
    }
    const { argv, env } = this.headlessArgv(request);
    const result = await this.runner(argv, request.worktree, request.timeoutMs, env);
    const output = combined(result);
    return {
      exitCode: result.exitCode,
      output,
      // Solo un proceso fallido puede traer una señal de límite.
      limit: result.exitCode === 0 ? null : this.parseLimitSignal(limitText(result), result.exitCode),
      durationMs: result.durationMs,
      argv: argv.map((arg, index) => (index === argv.length - 1 && arg === request.prompt ? "<prompt>" : arg)),
      ...(this.id === "opencode" ? {
        costUsd: result.captureTruncated || result.timedOut || result.cancelled || result.error !== null || result.exitCode !== 0
          ? null : extractOpencodeCost(result.stdout),
      } : {}),
    };
  }
}

/**
 * Comandos que `claude -p` puede ejecutar sin aprobación (verificado con el CLI
 * 2.1.326 el 17-11: el comodín inicial funciona y las lecturas fuera del
 * worktree siguen denegadas). Sin esto el agente no puede correr pruebas.
 * Sobrescribible con FACTORY_CLAUDE_ALLOWED_TOOLS (reglas separadas por «|»).
 */
export const DEFAULT_CLAUDE_ALLOWED_TOOLS = [
  "Bash(*/.venv/bin/pytest *)",
  "Bash(*/.venv/bin/python -m pytest *)",
  "Bash(*/.venv/bin/ruff *)",
  "Bash(git status *)",
  "Bash(git diff *)",
  "Bash(git log *)",
  "Bash(bash -n *)",
  "Bash(npm --prefix * run lint)",
  "Bash(npm --prefix * run build)",
  "Bash(npm --prefix * test*)",
];

export class ClaudeCodeAdapter extends BaseAdapter {
  readonly id = "claude-code" as const;

  capabilities(): RuntimeCapabilities {
    const enabled = headlessFlag(this.env, "FACTORY_HEADLESS_CLAUDE");
    return {
      runtime: this.id,
      family: "claude",
      modes: ["pull", "headless"],
      headlessEnabled: enabled,
      headlessReason: enabled
        ? "opt-in FACTORY_HEADLESS_CLAUDE=1; consume la misma ventana de la suscripción (verificado 2026-11-17)"
        : "apagado por defecto; activar con FACTORY_HEADLESS_CLAUDE=1",
      models: ["opus", "sonnet", "haiku"],
      binary: "claude",
    };
  }

  health(): Promise<RuntimeHealth> {
    return versionOf(this.runner, ["claude", "--version"]);
  }

  protected headlessArgv(request: SpawnRequest) {
    const argv = [
      "claude",
      "-p",
      "--output-format",
      "json",
      "--permission-mode",
      "acceptEdits",
      "--permission-prompts",
      "none",
    ];
    const allowed = this.env.FACTORY_CLAUDE_ALLOWED_TOOLS
      ? this.env.FACTORY_CLAUDE_ALLOWED_TOOLS.split("|").map((rule) => rule.trim()).filter(Boolean)
      : DEFAULT_CLAUDE_ALLOWED_TOOLS;
    if (allowed.length > 0) argv.push("--allowedTools", ...allowed);
    if (request.model) argv.push("--model", request.model);
    // `--allowedTools` es variádico: `--` separa el prompt.
    argv.push("--", request.prompt);
    return { argv, env: childEnv(this.env, ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) };
  }
}

export class CodexAdapter extends BaseAdapter {
  readonly id = "codex" as const;

  capabilities(): RuntimeCapabilities {
    const enabled = headlessFlag(this.env, "FACTORY_HEADLESS_CODEX");
    return {
      runtime: this.id,
      family: "gpt",
      modes: ["pull", "headless"],
      headlessEnabled: enabled,
      headlessReason: enabled
        ? "opt-in FACTORY_HEADLESS_CODEX=1; comparte el cupo del plan (la doc no indica cupo aparte para codex exec)"
        : "apagado por defecto; activar con FACTORY_HEADLESS_CODEX=1",
      models: ["gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna"],
      binary: "codex",
    };
  }

  health(): Promise<RuntimeHealth> {
    return versionOf(this.runner, ["codex", "--version"]);
  }

  private lastMessageFile: string | null = null;

  /**
   * El JSONL de `codex exec --json` incluye las salidas de comandos y supera la
   * captura de 64 KB: el mensaje final (con el veredicto) se perdía (17-11).
   * `-o/--output-last-message` lo escribe aparte y se añade como último evento.
   */
  override async spawn(request: SpawnRequest): Promise<SpawnResult> {
    const dir = mkdtempSync(join(tmpdir(), "factory-codex-"));
    this.lastMessageFile = join(dir, "last-message.md");
    try {
      const out = await super.spawn(request);
      let last = "";
      try {
        last = readFileSync(this.lastMessageFile, "utf8");
      } catch {
        // Sin archivo: el proceso falló antes de responder.
      }
      if (last.trim()) {
        out.output = `${out.output}\n${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: last } })}`;
      }
      return out;
    } finally {
      this.lastMessageFile = null;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  protected headlessArgv(request: SpawnRequest) {
    const argv = ["codex", "exec", "-C", request.worktree, "-s", "workspace-write", "--json"];
    if (request.model) argv.push("-m", request.model);
    // Esfuerzo opcional (low|medium|high|xhigh); sin él manda ~/.codex/config.toml.
    // Las revisiones van con su propio esfuerzo (por defecto medium): leen un diff
    // acotado y en xhigh gastaban la semana de Codex en pocas rondas.
    const effort = request.role === "review" ? (this.env.FACTORY_CODEX_REVIEW_EFFORT ?? "medium") : this.env.FACTORY_CODEX_EFFORT;
    if (effort && /^(low|medium|high|xhigh|max)$/.test(effort)) argv.push("-c", `model_reasoning_effort="${effort}"`);
    if (this.lastMessageFile) argv.push("-o", this.lastMessageFile);
    argv.push(request.prompt);
    return { argv, env: childEnv(this.env, ["OPENAI_API_KEY"]) };
  }
}

/**
 * Antigravity CLI (`agy`), modelos Gemini 4 Neon. Headless con `agy -p` en el
 * worktree (Antigravity toma el cwd como workspace) y `--mode accept-edits`:
 * edita sin preguntar; las compuertas las ejecuta la fábrica, no el agente.
 * El cupo se lee de `agy usage` (saldo oficial): `factory runtime sync antigravity`.
 */
export class AntigravityAdapter extends BaseAdapter {
  readonly id = "antigravity" as const;

  capabilities(): RuntimeCapabilities {
    const enabled = headlessFlag(this.env, "FACTORY_HEADLESS_ANTIGRAVITY");
    return {
      runtime: this.id,
      family: "gemini",
      modes: ["pull", "headless"],
      headlessEnabled: enabled,
      headlessReason: enabled
        ? "opt-in FACTORY_HEADLESS_ANTIGRAVITY=1; consume el cupo de Antigravity (Gemini semanal y de 5 h, agy usage)"
        : "apagado por defecto; activar con FACTORY_HEADLESS_ANTIGRAVITY=1",
      models: ["gemini-4-neon-high", "gemini-4-neon-medium", "gemini-4-neon-low", "claude-opus-5-5-high"],
      binary: "agy",
    };
  }

  health(): Promise<RuntimeHealth> {
    return versionOf(this.runner, ["agy", "--version"]);
  }

  protected headlessArgv(request: SpawnRequest) {
    const argv = ["agy", "-p", "--output-format", "json", "--mode", "accept-edits"];
    if (request.model) argv.push("--model", request.model);
    argv.push(request.prompt);
    return { argv, env: childEnv(this.env, ["GEMINI_API_KEY", "GOOGLE_API_KEY"]) };
  }
}

/** Rechaza el directorio de configuración de producción salvo autorización. */
/**
 * Entorno del hijo `opencode` con `FACTORY_OPENCODE_WORKER_HOME`: config y XDG
 * propios solo para ese proceso (el despachador conserva el entorno normal,
 * p. ej. la identidad git de ~/.config/git).
 */
export function opencodeWorkerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const home = env.FACTORY_OPENCODE_WORKER_HOME;
  if (!home) return { ...env };
  // Las credenciales de OpenCode viven en XDG_DATA_HOME: con
  // FACTORY_OPENCODE_AUTH_HOME el worker usa las de la instancia de la copia
  // (un solo /connect), sin copiar ni leer archivos de credenciales.
  const authHome = env.FACTORY_OPENCODE_AUTH_HOME;
  return {
    ...env,
    OPENCODE_CONFIG_DIR: resolve(home, "config"),
    XDG_CONFIG_HOME: resolve(home, "config"),
    XDG_DATA_HOME: resolve(authHome ?? home, "data"),
    XDG_STATE_HOME: resolve(home, "state"),
    XDG_CACHE_HOME: resolve(home, "cache"),
    XDG_RUNTIME_DIR: resolve(home, "runtime"),
  };
}

export function assertIsolatedOpencode(env: NodeJS.ProcessEnv): void {
  if (env.FACTORY_OPENCODE_SERVER) return;
  const configDir = env.OPENCODE_CONFIG_DIR;
  if (!configDir) {
    throw new Error("opencode headless exige OPENCODE_CONFIG_DIR aislado o FACTORY_OPENCODE_SERVER.");
  }
  const production = resolve(homedir(), ".config", "opencode");
  if (resolve(configDir) === production && env.FACTORY_ALLOW_PRODUCTION_OPENCODE !== "1") {
    throw new Error("opencode headless apunta a ~/.config/opencode (producción); usa una config aislada.");
  }
}

export class OpencodeAdapter extends BaseAdapter {
  readonly id = "opencode" as const;

  capabilities(): RuntimeCapabilities {
    const enabled = headlessFlag(this.env, "FACTORY_HEADLESS_OPENCODE");
    return {
      runtime: this.id,
      family: "per-model",
      modes: ["pull", "headless"],
      headlessEnabled: enabled,
      headlessReason: enabled
        ? "opt-in FACTORY_HEADLESS_OPENCODE=1; servidor aislado (--standalone o FACTORY_OPENCODE_SERVER)"
        : "en producción lo orquesta el plugin (subtask_run); headless con FACTORY_HEADLESS_OPENCODE=1",
      models: [],
      binary: "opencode",
    };
  }

  health(): Promise<RuntimeHealth> {
    return versionOf(this.runner, ["opencode", "--version"]);
  }

  protected headlessArgv(request: SpawnRequest) {
    const directDeepseek = request.model?.startsWith("deepseek/") === true;
    // El timeout debe terminar también el servidor: uno externo podría seguir
    // trabajando en peak cuando el cliente ya murió.
    const env = opencodeWorkerEnv(directDeepseek
      ? childEnv(this.env, ["FACTORY_OPENCODE_SERVER", "FACTORY_ALLOW_PRODUCTION_OPENCODE"])
      : this.env);
    assertIsolatedOpencode(env);
    const argv = ["opencode", "run", "--format", "json", "--auto"];
    if (!directDeepseek && this.env.FACTORY_OPENCODE_SERVER) argv.push("--server", this.env.FACTORY_OPENCODE_SERVER);
    else argv.push("--standalone");
    if (request.model) argv.push("--model", request.model);
    argv.push(request.prompt);
    return { argv, env };
  }
}

export interface FakeStep {
  exitCode: number;
  output: string;
  /** Efecto en el worktree (p. ej., escribir archivos) antes de devolver. */
  effect?: (worktree: string) => Promise<void> | void;
}

/** Adaptador falso: reproduce una secuencia de resultados sin gastar cupo. */
export class FakeAdapter extends BaseAdapter {
  readonly id: RuntimeId;
  readonly calls: SpawnRequest[] = [];
  private readonly steps: FakeStep[];
  private readonly family: string;

  constructor(steps: FakeStep[], options: { id?: RuntimeId; family?: string } = {}) {
    super({ env: { FACTORY_HEADLESS_FAKE: "1" } });
    this.steps = [...steps];
    this.id = options.id ?? "fake";
    this.family = options.family ?? "other";
  }

  capabilities(): RuntimeCapabilities {
    return {
      runtime: this.id,
      family: this.family,
      modes: ["pull", "headless"],
      headlessEnabled: true,
      headlessReason: "adaptador de pruebas",
      models: [],
      binary: null,
    };
  }

  async health(): Promise<RuntimeHealth> {
    return { ok: true, version: "fake", detail: "ok" };
  }

  protected headlessArgv(request: SpawnRequest) {
    return { argv: ["fake", request.prompt], env: {} };
  }

  override async spawn(request: SpawnRequest): Promise<SpawnResult> {
    this.calls.push(request);
    const step = this.steps.shift() ?? { exitCode: 0, output: "ok" };
    await step.effect?.(request.worktree);
    return {
      exitCode: step.exitCode,
      output: step.output,
      limit: step.exitCode === 0 ? null : this.parseLimitSignal(limitText({ stdout: step.output, stderr: "", error: null }), step.exitCode),
      durationMs: 1,
      argv: ["fake", "<prompt>"],
    };
  }
}

export function createAdapters(deps: AdapterDeps = {}): Record<Exclude<RuntimeId, "fake">, RuntimeAdapter> {
  return {
    opencode: new OpencodeAdapter(deps),
    "claude-code": new ClaudeCodeAdapter(deps),
    codex: new CodexAdapter(deps),
    antigravity: new AntigravityAdapter(deps),
  };
}

/** Binario de cada runtime real. */
export const RUNTIME_BINARIES: Record<Exclude<RuntimeId, "fake">, string> = {
  opencode: "opencode",
  "claude-code": "claude",
  codex: "codex",
  antigravity: "agy",
};

/**
 * Runtimes cuyo CLI está en el PATH. Permite instalar la fábrica con solo uno
 * (p. ej., solo Codex) sin configurar nada; `FACTORY_RUNTIMES` o el contrato
 * del proyecto mandan sobre esta detección.
 *
 * Antigravity solo cuenta con FACTORY_HEADLESS_ANTIGRAVITY=1: tener `agy`
 * instalado no basta, porque sin un despachador suyo las tareas que la cadena
 * le asigna (va primero) se quedarían esperando.
 */
export function detectInstalledRuntimes(env: NodeJS.ProcessEnv = process.env): RuntimeId[] {
  const dirs = (env.PATH ?? "").split(":").filter(Boolean);
  const found: RuntimeId[] = [];
  for (const [runtime, binary] of Object.entries(RUNTIME_BINARIES) as Array<[RuntimeId, string]>) {
    if (runtime === "antigravity" && !headlessFlag(env, "FACTORY_HEADLESS_ANTIGRAVITY")) continue;
    const installed = dirs.some((dir) => {
      try {
        accessSync(join(dir, binary), fsConstants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
    if (installed) found.push(runtime);
  }
  return found;
}
