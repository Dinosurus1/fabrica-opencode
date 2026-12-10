/**
 * Guardia rápida de la política «graves» para hooks `PreToolUse`.
 *
 * Qué hace: lee un payload JSON por stdin (formato Claude Code o Codex),
 * normaliza la herramienta y llama al clasificador puro `classifyToolAction`.
 * Si la acción es grave:
 *  - busca su fingerprint en `FACTORY_GUARD_APPROVED_FILE`; si hay aprobación
 *    vigente, la permite y anota el `id` en `FACTORY_GUARD_CONSUMED_FILE`;
 *  - si no, escribe el bloqueo de forma atómica en `FACTORY_GUARD_STATE_FILE`
 *    y responde con `continue: false` + `permissionDecision: "deny"` para que
 *    el runtime pare en el acto en vez de intentar rodear la política.
 *
 * Qué NO hace: no ejecuta el comando, no consulta PostgreSQL y no modifica el
 * worktree. Los archivos de guardia son temporales creados por el adaptador.
 */

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  categoryPriority,
  classifyToolAction,
  parsePatchPaths,
  shellProgramPayload,
  type GraveCategory,
  type GraveContext,
  type GraveFinding,
  type PatchPath,
  type ToolAction,
} from "./grave-policy.js";

export type HookFormat = "claude" | "codex";

export interface GuardApproval {
  id: string | null;
  fingerprint: string;
  status?: string;
  /**
   * Vencimiento en epoch ms. `undefined` = la entrada no trae caducidad (se
   * mantiene el comportamiento histórico); `null` = traía un valor que no se
   * pudo interpretar y se trata como vencida (falla cerrado).
   */
  expiresAt?: number | null;
}

export interface GuardEvaluation {
  decision: "allow" | "deny";
  classification?: GraveFinding;
  approvedId?: string | null;
  stateFile?: string | null;
  response: string;
  reason?: string;
}

export interface GuardOptions {
  format: HookFormat;
  env: NodeJS.ProcessEnv;
  now?: () => Date;
  cwd?: string;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function firstString(record: JsonRecord | null, keys: readonly string[]): string | null {
  if (!record) return null;
  for (const key of keys) {
    const value = asString(record[key]);
    if (value !== null) return value;
  }
  return null;
}

function firstValue(record: JsonRecord | null, keys: readonly string[]): unknown {
  if (!record) return undefined;
  for (const key of keys) {
    if (record[key] !== undefined) return record[key];
  }
  return undefined;
}

function inputRecord(payload: JsonRecord): JsonRecord | null {
  const value = firstValue(payload, ["tool_input", "toolInput", "input", "arguments", "params"]);
  if (isRecord(value)) return value;
  return null;
}

const SHELL_EXECUTABLES = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

/**
 * Entrecomilla un elemento de un argv ya separado. Codex ejecuta el array sin
 * shell: unir con espacios convertía `["rm","-rf","dist","#","src"]` en
 * `rm -rf dist # src` y ocultaba el resto. Al citar, la política ve cada
 * elemento como un argumento literal.
 */
function quoteArgvElement(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

interface CommandFromValue {
  command: string;
  /** argv completo cuando el runtime entrega el comando separado (Codex). */
  argv?: readonly string[];
}

function commandFromValue(value: unknown): CommandFromValue | null {
  const direct = asString(value);
  if (direct !== null) return { command: direct };
  if (!Array.isArray(value)) return null;
  const parts = value.filter((item): item is string => typeof item === "string");
  if (parts.length === 0) return null;
  // Codex a veces manda `["bash", "-lc", "rm -rf x"]`: solo se pela `-c`
  // cuando el ejecutable real es un shell. `["git","-c","cfg=1","push"]`
  // debe conservar `git` para que la política vea el `push`.
  const executable = parts.find(
    (part) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(part) && !part.startsWith("-"),
  );
  if (executable && SHELL_EXECUTABLES.has(basename(executable))) {
    const executableIndex = parts.indexOf(executable);
    // Mismo extractor que el clasificador: salta `--` y reconoce el código
    // pegado al flag (`["fish","-crm -rf src"]`).
    const shellPayload = shellProgramPayload(parts.slice(executableIndex + 1), basename(executable));
    // El argv completo (incluidos los posicionales que usa el script) viaja a
    // la huella: una aprobación no puede reutilizarse cambiando argumentos.
    if (shellPayload !== null) return { command: shellPayload, argv: parts };
  }
  return { command: parts.map(quoteArgvElement).join(" "), argv: parts };
}

function shellAction(payload: JsonRecord, input: JsonRecord | null, cwd: string): ToolAction | null {
  const value =
    firstValue(input, ["command", "cmd", "script", "shell_command", "argv", "arguments"]) ??
    firstValue(payload, ["command", "cmd", "script", "shell_command", "argv"]);
  const parsed = commandFromValue(value);
  if (!parsed) return null;
  return {
    tool: "shell",
    command: parsed.command,
    cwd,
    ...(parsed.argv ? { argv: parsed.argv } : {}),
  };
}

function filePath(payload: JsonRecord, input: JsonRecord | null): string | null {
  return firstString(input, ["file_path", "path", "filePath", "filename", "target_file", "notebook_path", "target"]) ??
    firstString(payload, ["file_path", "path", "filePath", "filename", "target_file", "notebook_path"]);
}

const FILE_CONTENT_KEYS = [
  "content",
  "new_string",
  "new_str",
  "newText",
  "new_text",
  "old_string",
  "old_str",
  "oldText",
  "old_text",
  "replace_all",
  "replaceAll",
  "file_text",
  "fileText",
  "text",
  "diff",
  "patch",
  "edits",
  "changes",
  "new_source",
  // `str_replace_editor` inserta en una línea concreta: el mismo texto en otra
  // línea es otra modificación y no puede compartir aprobación.
  "insert_line",
  "insertLine",
  // NotebookEdit modifica una celda concreta y puede cambiar su tipo; la
  // aprobación debe quedar ligada a la celda y a la operación, no solo al
  // contenido nuevo.
  "cell_id",
  "cellId",
  "cell_type",
  "cellType",
  "edit_mode",
  "editMode",
] as const;

/**
 * Firma de la modificación que la tool va a aplicar. Se incluye en la huella
 * para que una aprobación de `Edit`/`Write`/`apply_patch` no autorice después
 * otra edición distinta sobre la misma ruta. Incluye todos los parámetros que
 * deciden qué se escribe (`content`, `old_string`, `new_string`,
 * `replace_all`, listas de `edits`…): cambiar cualquiera cambia la huella.
 */
function fileContent(payload: JsonRecord, input: JsonRecord | null): string | null {
  const signature: JsonRecord = {};
  for (const key of FILE_CONTENT_KEYS) {
    const fromInput = input?.[key];
    const value = fromInput !== undefined ? fromInput : payload[key];
    if (value !== undefined) signature[key] = value;
  }
  if (Object.keys(signature).length === 0) return null;
  try {
    return JSON.stringify(signature);
  } catch {
    return null;
  }
}

function fileAction(tool: "read" | "edit" | "write" | "delete", payload: JsonRecord, input: JsonRecord | null, cwd: string): ToolAction | null {
  const path = filePath(payload, input);
  if (!path) return null;
  // Igual que en `shellAction`: no se confía en el `cwd`/`workdir` del modelo.
  const content = tool === "write" || tool === "edit" ? fileContent(payload, input) : null;
  return { tool, path, cwd, ...(content !== null ? { content } : {}) };
}

export { parsePatchPaths };
export type { PatchPath };

function patchText(payload: JsonRecord, input: JsonRecord | null): string | null {
  return (
    firstString(input, ["patch", "input", "diff", "text", "content"]) ??
    firstString(payload, ["patch", "input", "diff", "text", "content"])
  );
}

/**
 * Envuelve un parche no interpretable como `apply_patch` con heredoc para que
 * la política lo clasifique como opaco en vez de analizarlo como shell.
 */
function syntheticPatchCommand(patch: string): string {
  let delimiter = "FACTORY_PATCH_EOF";
  while (patch.split(/\r?\n/).includes(delimiter)) delimiter += "_";
  return `apply_patch <<'${delimiter}'\n${patch}\n${delimiter}`;
}

/**
 * Traduce el payload del hook a una o más acciones normalizadas. No clasifica
 * todavía; las tools desconocidas o de solo lectura quedan fuera salvo `read`.
 * `trustWorkdir` solo debe activarse con runtimes que ejecutan realmente en el
 * `workdir` del payload (Codex): ahí el directorio efectivo forma parte de la
 * clasificación y de la huella. Claude lo ignora porque lo controla el modelo.
 */
export function hookActions(
  payload: unknown,
  worktree: string,
  cwd?: string,
  options: { trustWorkdir?: boolean } = {},
): ToolAction[] {
  if (typeof payload === "string") return [{ tool: "shell", command: payload, cwd: cwd ?? worktree }];
  if (!isRecord(payload)) return [];
  const input = inputRecord(payload);
  const rawTool =
    firstString(payload, ["tool_name", "toolName", "tool", "name"]) ??
    firstString(input, ["tool_name", "toolName", "tool", "name"]) ??
    "";
  const tool = rawTool.toLowerCase();
  const requestedWorkdir = options.trustWorkdir
    ? firstString(input, ["workdir", "working_directory", "cwd"])
    : null;
  const baseCwd =
    requestedWorkdir ?? cwd ?? firstString(payload, ["cwd", "workdir", "working_directory"]) ?? worktree;

  if (tool === "") {
    const action = shellAction(payload, input, baseCwd);
    return action ? [action] : [];
  }

  if (/^(?:bash|shell|exec_command|exec|unified_exec|shell_command|local_shell|run_command|command)$/.test(tool)) {
    const action = shellAction(payload, input, baseCwd);
    return action ? [action] : [];
  }

  if (tool === "apply_patch" || tool === "applypatch" || tool === "patch") {
    const patch = patchText(payload, input);
    if (!patch) {
      const single = fileAction("write", payload, input, baseCwd);
      return single ? [single] : [];
    }
    const paths = parsePatchPaths(patch);
    if (paths.length > 0) {
      // El contenido del parche entra en la huella de las escrituras: aprobar
      // un parche no autoriza otro distinto sobre la misma ruta.
      return paths.map((entry) => ({
        tool: entry.mode,
        path: entry.path,
        cwd: baseCwd,
        ...(entry.mode === "write" ? { content: patch } : {}),
      }));
    }
    // Un parche que no se puede interpretar (por ejemplo un diff unificado
    // `--- a/x` / `+++ /dev/null`) no debe reevaluarse como shell: eso lo
    // dejaba pasar. Se envuelve como `apply_patch` para que el clasificador lo
    // marque opaco, igual que el mismo parche lanzado desde un shell.
    return [{ tool: "shell", command: syntheticPatchCommand(patch), cwd: baseCwd }];
  }

  if (tool === "str_replace_editor" || tool === "str-replace-editor") {
    const command = (firstString(input, ["command"]) ?? "").toLowerCase();
    const mode = command === "view" ? "read" : command === "create" ? "write" : "edit";
    const action = fileAction(mode, payload, input, baseCwd);
    return action ? [action] : [];
  }

  if (/^(?:write|notebookedit|notebook_edit|create_file|write_file|update_file)$/.test(tool)) {
    const action = fileAction("write", payload, input, baseCwd);
    return action ? [action] : [];
  }

  if (/^(?:edit|multiedit|multi_edit)$/.test(tool)) {
    // Se conserva el tipo real de la tool: `Edit` y `Write` no deben compartir
    // huella aunque la ruta y el contenido nuevo coincidan.
    const action = fileAction("edit", payload, input, baseCwd);
    return action ? [action] : [];
  }

  if (/^(?:delete|remove|rm|unlink|delete_file)$/.test(tool)) {
    const action = fileAction("delete", payload, input, baseCwd);
    return action ? [action] : [];
  }

  if (/^(?:read|view|read_file|readfile|grep|grep_search|search|search_files|ripgrep|glob|glob_search|list_directory)$/.test(tool)) {
    const actions: ToolAction[] = [];
    const action = fileAction("read", payload, input, baseCwd);
    if (action) actions.push(action);
    // `Grep {glob: ".env*"}` sin `path` no se clasificaba. El patrón de glob no
    // es la regex de contenido (`pattern`), así que solo se revisan `glob` e
    // `include`; en `Glob`, en cambio, `pattern` sí es el patrón de rutas.
    const globKeys = /^(?:glob|glob_search)$/.test(tool)
      ? ["pattern", "glob", "include", "file_pattern"]
      : ["glob", "include", "file_pattern"];
    const glob =
      firstString(input, globKeys) ??
      firstString(payload, globKeys);
    if (glob && !(action && "path" in action && action.path === glob)) {
      actions.push({ tool: "read", path: glob, cwd: baseCwd });
    }
    return actions;
  }

  return [];
}

function parseNoTocar(raw: string | undefined): string[] {
  if (!raw || raw.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === "string" && item.trim() !== "");
    if (typeof parsed === "string" && parsed.trim() !== "") return [parsed];
  } catch {
    // Cae al formato separado por comas.
  }
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Campos donde el emisor de aprobaciones puede declarar el vencimiento. */
const APPROVAL_EXPIRY_KEYS = [
  "expiresAt",
  "expires_at",
  "expires",
  "expiry",
  "expiresOn",
  "expires_on",
  "validUntil",
  "valid_until",
  "notAfter",
  "not_after",
] as const;

/**
 * Normaliza el vencimiento a epoch ms. Acepta ISO-8601, epoch en segundos o en
 * milisegundos. Un valor presente pero no interpretable devuelve `null`: la
 * aprobación se considera vencida en vez de ignorar la caducidad.
 */
function parseExpiry(value: unknown): number | null | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return numeric < 1e12 ? numeric * 1000 : numeric;
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/**
 * Vencimiento efectivo de una entrada. Se miran todas las claves (`expiresAt`,
 * `expires_at`…) y no solo la primera presente: un `expiresAt` en blanco no
 * puede ocultar un `expires_at` ya vencido. Si alguna clave no vacía no se
 * interpreta, la entrada se considera vencida (fail closed). Sin ninguna clave
 * con valor, se mantiene el comportamiento histórico (vigente).
 */
function approvalExpiry(record: JsonRecord): number | null | undefined {
  let earliest: number | undefined;
  let invalid = false;
  for (const key of APPROVAL_EXPIRY_KEYS) {
    if (!(key in record)) continue;
    const parsed = parseExpiry(record[key]);
    if (parsed === undefined) continue;
    if (parsed === null) {
      invalid = true;
      continue;
    }
    if (earliest === undefined || parsed < earliest) earliest = parsed;
  }
  if (invalid) return null;
  return earliest;
}

/** Acepta un array JSON, `{ approvals: [...] }`, JSONL o líneas `id fingerprint`. */
export function parseApprovals(text: string): GuardApproval[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  const normalize = (value: unknown): GuardApproval | null => {
    if (!isRecord(value)) return null;
    const fingerprint = firstString(value, ["fingerprint", "sha256", "hash"])?.trim();
    if (!fingerprint) return null;
    // El registro de consumos guarda una entrada por línea y la lectura
    // recorta espacios: un id con espacios exteriores nunca volvería a
    // coincidir y la aprobación podría reutilizarse. Un id con saltos de
    // línea rompería el ledger, así que se descarta y cuenta el fingerprint.
    const rawId = firstString(value, ["id", "approval_id", "approvalId"])?.trim();
    const id = rawId && !/[\r\n]/.test(rawId) ? rawId : null;
    const status = firstString(value, ["status"])?.trim();
    const expiresAt = approvalExpiry(value);
    return {
      id,
      fingerprint,
      ...(status ? { status } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
  };

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed.map(normalize).filter((entry): entry is GuardApproval => entry !== null);
    if (isRecord(parsed)) {
      const list = firstValue(parsed, ["approvals", "items", "data"]);
      if (Array.isArray(list)) return list.map(normalize).filter((entry): entry is GuardApproval => entry !== null);
      const single = normalize(parsed);
      if (single) return [single];
      // Mapa `{ "<fingerprint>": { id, status } }`.
      const mapped: GuardApproval[] = [];
      for (const [fingerprint, value] of Object.entries(parsed)) {
        if (!/^[0-9a-f]{64}$/i.test(fingerprint) || !isRecord(value)) continue;
        const rawId = firstString(value, ["id", "approval_id", "approvalId"])?.trim();
        const id = rawId && !/[\r\n]/.test(rawId) ? rawId : null;
        const status = firstString(value, ["status"])?.trim();
        const expiresAt = approvalExpiry(value);
        mapped.push({
          id,
          fingerprint,
          ...(status ? { status } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        });
      }
      if (mapped.length > 0) return mapped;
      return [];
    }
  } catch {
    // JSONL o texto plano.
  }

  const approvals: GuardApproval[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const value = line.trim();
    if (!value) continue;
    try {
      const parsed: unknown = JSON.parse(value);
      const entry = normalize(parsed);
      if (entry) {
        approvals.push(entry);
        continue;
      }
    } catch {
      // Sigue con el formato de dos columnas.
    }
    const parts = value.split(/\s+/);
    if (parts.length === 1) approvals.push({ id: null, fingerprint: parts[0]! });
    else approvals.push({ id: parts[0]!, fingerprint: parts[1]! });
  }
  return approvals;
}

function isApproved(approval: GuardApproval, nowMs: number): boolean {
  if (approval.status !== undefined && approval.status !== "approved") return false;
  if (approval.expiresAt !== undefined) {
    // Una caducidad ilegible (`null`) no se ignora: la entrada no es vigente.
    if (approval.expiresAt === null || !Number.isFinite(approval.expiresAt)) return false;
    if (approval.expiresAt <= nowMs) return false;
  }
  return true;
}

function readApprovals(file: string | undefined): GuardApproval[] {
  if (!file) return [];
  try {
    return parseApprovals(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}

function readConsumed(file: string): Set<string> {
  const consumed = new Set<string>();
  try {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const value = line.trim();
      if (value) consumed.add(value);
    }
  } catch (error) {
    // Solo ENOENT significa que no hubo consumos. Un fallo de lectura deniega.
    if (!isRecord(error) || error.code !== "ENOENT") throw error;
  }
  return consumed;
}

/** Una aprobación consume por id (preferente) o por fingerprint. */
function wasConsumed(consumed: ReadonlySet<string>, approval: GuardApproval): boolean {
  if (consumed.has(approval.fingerprint)) return true;
  return approval.id !== null && consumed.has(approval.id);
}

/** Selección y consumo bajo exclusión entre procesos. Nunca permite sin fsync. */
function claimApprovals(findings: GraveFinding[], env: NodeJS.ProcessEnv, nowMs: number): {
  matched: GuardApproval[];
  missing: GraveFinding[];
  error?: string;
} {
  const file = env.FACTORY_GUARD_CONSUMED_FILE;
  if (!file) return { matched: [], missing: findings, error: "Falta configurar el registro de consumos." };
  const lock = `${file}.lock`;
  let lockFd: number | undefined;
  try {
    mkdirSync(dirname(file), { recursive: true });
    // Sin espera ni recuperación automática: un lock ocupado o dejado por un
    // proceso interrumpido deniega. Nunca se roba una reserva de otro hook.
    lockFd = openSync(lock, "wx", 0o600);
    const consumed = readConsumed(file);
    const approvals = readApprovals(env.FACTORY_GUARD_APPROVED_FILE);
    const matched: GuardApproval[] = [];
    const missing: GraveFinding[] = [];
    for (const finding of findings) {
      const approval = approvals.find(
        (entry) => entry.fingerprint === finding.fingerprint && isApproved(entry, nowMs) && !wasConsumed(consumed, entry),
      );
      if (approval) {
        matched.push(approval);
        consumed.add(approval.id ?? approval.fingerprint);
      } else missing.push(finding);
    }
    if (missing.length) return { matched: [], missing };
    // Un ledger externo puede no terminar en salto de línea. Añadir el id
    // directamente lo pegaría al anterior y ambos dejarían de reconocerse.
    let prefix = "";
    try {
      const existing = readFileSync(file);
      if (existing.length > 0 && existing[existing.length - 1] !== 0x0a) prefix = "\n";
    } catch (error) {
      if (!isRecord(error) || error.code !== "ENOENT") throw error;
    }
    const fd = openSync(file, "a", 0o600);
    try {
      writeFileSync(fd, `${prefix}${matched.map((approval) => `${approval.id ?? approval.fingerprint}\n`).join("")}`, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return { matched, missing: [] };
  } catch {
    return { matched: [], missing: findings, error: "No se pudo reservar y registrar el consumo exclusivo de las aprobaciones." };
  } finally {
    if (lockFd !== undefined) {
      closeSync(lockFd);
      unlinkSync(lock);
    }
  }
}

function writeStateAtomically(file: string | undefined, state: Record<string, unknown>): boolean {
  if (!file) return false;
  const directory = dirname(file);
  const temporary = join(directory, `.${basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, file);
    return true;
  } catch {
    return false;
  }
}

function denialReason(finding: GraveFinding): string {
  return [
    `Acción grave bloqueada por la política factory (${finding.category}): ${finding.summary}.`,
    `Comando/ruta: ${finding.commandOrPath}.`,
    "Requiere aprobación humana explícita. No la repitas ni intentes rodearla.",
  ].join(" ");
}

function denialPayload(finding: GraveFinding | null, reason: string): string {
  const finalReason = finding ? denialReason(finding) : reason;
  return JSON.stringify({
    continue: false,
    stopReason: finalReason,
    suppressOutput: true,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: finalReason,
    },
  });
}

function pickWorst(findings: GraveFinding[]): GraveFinding | null {
  if (findings.length === 0) return null;
  let best = findings[0]!;
  for (const finding of findings) {
    if (categoryPriority(finding.category) < categoryPriority(best.category)) best = finding;
  }
  return best;
}

/**
 * Evalúa el payload completo. Hace la única I/O permitida: leer aprobaciones,
 * anotar consumos y escribir el estado del bloqueo.
 */
export function evaluateGuard(payload: unknown, options: GuardOptions): GuardEvaluation {
  const { env } = options;
  const format = options.format;
  const now = options.now ?? (() => new Date());
  const nowMs = now().getTime();

  // Sin worktree configurado no hay frontera fiable: denegar en vez de usar el
  // `cwd` del payload (que el propio agente controla).
  const configuredWorktree = env.FACTORY_GUARD_WORKTREE?.trim();
  if (!configuredWorktree) {
    const reason = "Falta FACTORY_GUARD_WORKTREE; el guardia no puede delimitar el worktree.";
    const stateFile = env.FACTORY_GUARD_STATE_FILE ?? null;
    const written = writeStateAtomically(stateFile ?? undefined, {
      category: "outside_worktree_write",
      summary: reason,
      commandOrPath: "",
      worktree: "",
      format,
      createdAt: now().toISOString(),
      reason,
    });
    return {
      decision: "deny",
      stateFile: written ? stateFile : null,
      reason,
      response: denialPayload(null, reason),
    };
  }

  const worktree = resolve(configuredWorktree);
  const actions = hookActions(payload, worktree, options.cwd, { trustWorkdir: format === "codex" });

  if (actions.length === 0) {
    return { decision: "allow", response: "" };
  }

  const guardPaths = [
    env.FACTORY_GUARD_APPROVED_FILE,
    env.FACTORY_GUARD_CONSUMED_FILE,
    env.FACTORY_GUARD_CONSUMED_FILE ? `${env.FACTORY_GUARD_CONSUMED_FILE}.lock` : undefined,
    env.FACTORY_GUARD_STATE_FILE,
  ].filter((path): path is string => Boolean(path && path.trim()));
  const ctx: GraveContext = {
    worktree,
    noTocar: parseNoTocar(env.FACTORY_GUARD_NO_TOCAR_JSON),
    home: env.HOME?.trim() || homedir(),
    protectedPaths: guardPaths,
  };

  const findings = actions
    .map((action) => classifyToolAction(action, ctx))
    .filter((result): result is GraveFinding => result.decision === "grave");

  if (findings.length === 0) {
    return { decision: "allow", response: "" };
  }

  // Un parche o payload puede producir varios hallazgos: todos necesitan su
  // propia aprobación. Aprobar el borrado de `src/a.ts` no autoriza `src/b.ts`.
  const distinct: GraveFinding[] = [];
  const seen = new Set<string>();
  for (const finding of findings) {
    if (seen.has(finding.fingerprint)) continue;
    seen.add(finding.fingerprint);
    distinct.push(finding);
  }

  const { matched, missing, error: consumptionError } = claimApprovals(distinct, env, nowMs);

  if (missing.length === 0) {
    const approved = pickWorst(distinct);
    const approvedId =
      (approved ? matched.find((entry) => entry.fingerprint === approved.fingerprint)?.id : null) ?? null;
    return {
      decision: "allow",
      classification: approved ?? undefined,
      approvedId,
      response: "",
    };
  }

  const finding = pickWorst(missing)!;
  const createdAt = now().toISOString();
  const stateFile = env.FACTORY_GUARD_STATE_FILE ?? null;
  const written = writeStateAtomically(stateFile ?? undefined, {
    category: finding.category,
    summary: finding.summary,
    commandOrPath: finding.commandOrPath,
    fingerprint: finding.fingerprint,
    worktree,
    format,
    createdAt,
    ...(consumptionError ? { reason: consumptionError } : {}),
    findings: distinct.map((entry) => ({
      category: entry.category,
      summary: entry.summary,
      fingerprint: entry.fingerprint,
    })),
  });

  return {
    decision: "deny",
    classification: finding,
    stateFile: written ? stateFile : null,
    ...(consumptionError ? { reason: consumptionError } : {}),
    response: denialPayload(finding, "Acción no permitida por la política graves."),
  };
}

export function parseFormat(argv: readonly string[]): HookFormat {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--format") {
      const value = argv[index + 1];
      if (value === "codex" || value === "claude") return value;
    }
    if (arg?.startsWith("--format=")) {
      const value = arg.slice("--format=".length);
      if (value === "codex" || value === "claude") return value;
    }
  }
  return "claude";
}

/** Punto de entrada CLI. Devuelve el código de salida (siempre 0: niega por JSON). */
export function main(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): number {
  const format = parseFormat(argv);
  let payload: unknown;
  try {
    const raw = readFileSync(0, "utf8");
    if (!raw.trim()) {
      return 0;
    }
    payload = JSON.parse(raw);
  } catch {
    const reason = "El guardia graves recibió un payload inválido; se deniega por seguridad.";
    process.stdout.write(`${denialPayload(null, reason)}\n`);
    return 0;
  }

  try {
    const result = evaluateGuard(payload, { format, env });
    if (result.response) process.stdout.write(`${result.response}\n`);
  } catch (error) {
    const reason = `El guardia graves falló al evaluar la acción: ${
      error instanceof Error ? error.message : String(error)
    }. Se deniega por seguridad.`;
    process.stdout.write(`${denialPayload(null, reason)}\n`);
  }
  return 0;
}

const invokedAsScript = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href === import.meta.url : false;
if (invokedAsScript) {
  process.exitCode = main();
}

// Reexports útiles para el adaptador y las pruebas.
export type { GraveCategory };
