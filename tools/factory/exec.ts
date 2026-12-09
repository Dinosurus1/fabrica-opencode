/**
 * Utilidades de ejecución para las tools de la fábrica.
 *
 * Qué hace: ejecuta un comando con timeout, captura salida acotada, elimina ANSI
 * y redacta patrones obvios de secretos antes de devolver texto al modelo.
 * También puede volcar stdout completo a un archivo privado: así un escáner
 * puede entregar un JSON grande al parser sin pasar por la captura resumida.
 *
 * Dos caminos explícitos:
 *  - `runArgv(ejecutable, args)` lanza sin shell: los argumentos llegan literales
 *    al proceso y no se interpretan comillas, espacios ni metacaracteres.
 *  - `runCommand(comando)` conserva el shell para comandos configurados por el
 *    humano (scripts de npm, validadores) que pueden necesitar tuberías.
 *
 * Qué accede: lanza procesos hijos, en el directorio indicado, y escribe el
 * archivo de salida que se le indique. Las tools que ejecutan comandos de
 * perfil deben llamar antes a `ctx.permission.assert` con la acción `shell`;
 * las lecturas internas con `runArgv` (git, doctor) no reciben entrada del
 * modelo y no requieren esa aprobación.
 */

import { spawn } from "node:child_process";
import { closeSync, createWriteStream, openSync } from "node:fs";

export interface CommandResult {
  command: string;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  /** Bytes que produjo stdout, aunque se hayan volcado a archivo. */
  stdoutBytes: number;
  /** Archivo donde se volcó stdout completo, si se pidió. */
  stdoutFile: string | null;
  timedOut: boolean;
  /** `true` si la ejecución se canceló mediante `signal`. */
  cancelled: boolean;
  /** `true` si la captura en memoria se recortó por `maxCaptureBytes`. */
  captureTruncated: boolean;
  error: string | null;
  durationMs: number;
}

export interface RunCommandOptions {
  /**
   * Ruta donde volcar stdout completo. Se crea con `wx` (falla si existe) y
   * permisos `0600`. Cuando se usa, `stdout` queda vacío y el consumidor debe
   * leer el archivo y borrarlo.
   */
  stdoutFile?: string;
  /** Tope de bytes escritos al archivo. Al superarlo se mata el proceso. */
  maxStdoutBytes?: number;
  /** Tope de la captura en memoria (stdout y stderr por separado). */
  maxCaptureBytes?: number;
  /** Cancela el proceso (SIGKILL al grupo) y resuelve con `cancelled: true`. */
  signal?: AbortSignal;
  /** Entorno del hijo; por defecto hereda `process.env`. */
  env?: NodeJS.ProcessEnv;
  /**
   * `ignore` cierra stdin del hijo. Necesario para CLIs que leen stdin si no es
   * TTY (p. ej., `codex exec` espera EOF: «Reading additional input from stdin»).
   */
  stdin?: "pipe" | "ignore";
}

export type RunArgvOptions = RunCommandOptions;

export const MAX_CAPTURE = 64 * 1024;
export const MAX_STDOUT_FILE = 64 * 1024 * 1024;

function appendCapped(
  current: string,
  chunk: Buffer,
  max: number,
): { text: string; truncated: boolean } {
  if (current.length >= max) return { text: current, truncated: true };
  const next = current + chunk.toString("utf8");
  if (next.length <= max) return { text: next, truncated: false };
  return {
    text: `${next.slice(0, max / 2)}\n…[salida recortada]…\n${next.slice(-max / 2)}`,
    truncated: true,
  };
}

export function stripAnsi(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: quita los códigos ANSI reales del comando.
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

export function redact(text: string): string {
  return text
    .replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+@/gi, "$1***@")
    .replace(/(mysql:\/\/[^:\s/]+:)[^@\s]+@/gi, "$1***@")
    .replace(/(redis:\/\/[^:\s/]+:)[^@\s]+@/gi, "$1***@")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1***")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-***")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{8,}\b/g, "gh***")
    .replace(/\bAKIA[0-9A-Z]{12,}\b/g, "AKIA***")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, "xox***")
    .replace(
      /((?:password|passwd|contraseña|secret|token|api[_-]?key)\s*[:=]\s*)["']?[^\s"']{4,}/gi,
      "$1***",
    );
}

export function tail(text: string, max = 2_000): string {
  const clean = redact(stripAnsi(text)).trim();
  return clean.length <= max ? clean : `…${clean.slice(-max)}`;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const SAFE_ARG = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * Representación legible y sin ambigüedad de un argv para auditoría y permisos.
 * No se ejecuta: solo se guarda en `resources` y en la evidencia.
 */
export function displayArgv(argv: readonly string[]): string {
  if (!Array.isArray(argv)) return String(argv);
  return argv
    .map((arg) => {
      const text = typeof arg === "string" ? arg : String(arg);
      return text && SAFE_ARG.test(text) ? text : shellQuote(text);
    })
    .join(" ");
}

interface SpawnPlan {
  /** Etiqueta estable para auditoría; nunca se ejecuta con shell. */
  command: string;
  file: string;
  args: string[];
  shell: boolean;
}

function emptyResult(
  command: string,
  stdoutFile: string | null,
  started: number,
  error: string,
  cancelled = false,
): CommandResult {
  return {
    command,
    exitCode: null,
    signal: null,
    stdout: "",
    stderr: "",
    stdoutBytes: 0,
    stdoutFile,
    timedOut: false,
    cancelled,
    captureTruncated: false,
    error,
    durationMs: Date.now() - started,
  };
}

function spawnPlan(
  plan: SpawnPlan,
  cwd: string,
  timeoutMs: number,
  options: RunCommandOptions,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const maxCapture = options.maxCaptureBytes ?? MAX_CAPTURE;
    const maxFileBytes = options.maxStdoutBytes ?? MAX_STDOUT_FILE;
    const stdoutFile = options.stdoutFile ?? null;

    if (options.signal?.aborted) {
      resolve(emptyResult(plan.command, stdoutFile, started, "comando cancelado", true));
      return;
    }

    // El archivo se crea antes de lanzar el proceso, con `wx`: si ya existe, no
    // se sobrescribe y el comando ni siquiera se ejecuta.
    let fileStream: ReturnType<typeof createWriteStream> | null = null;
    if (stdoutFile) {
      let fd: number | null = null;
      try {
        fd = openSync(stdoutFile, "wx", 0o600);
        fileStream = createWriteStream(stdoutFile, { fd, mode: 0o600 });
      } catch (error) {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            // El descriptor ya estaba cerrado.
          }
        }
        resolve(
          emptyResult(
            plan.command,
            stdoutFile,
            started,
            `no se pudo crear el archivo de resultados: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return;
      }
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = plan.shell
        // Excepción revisada: solo comandos de perfil que configura y aprueba un
        // humano (`permission.assert`); el camino sin shell es `runArgv`. Ver
        // SECURITY.md, «Ejecución de comandos».
        // nosemgrep: javascript.lang.security.audit.spawn-shell-true.spawn-shell-true
        ? spawn(plan.file, {
            cwd,
            shell: true,
            env: options.env ?? process.env,
            stdio: [options.stdin ?? "pipe", "pipe", "pipe"],
            detached: process.platform !== "win32",
          })
        : spawn(plan.file, plan.args, {
            cwd,
            shell: false,
            env: options.env ?? process.env,
            stdio: [options.stdin ?? "pipe", "pipe", "pipe"],
            detached: process.platform !== "win32",
          });
    } catch (error) {
      fileStream?.destroy();
      resolve(
        emptyResult(
          plan.command,
          stdoutFile,
          started,
          `no se pudo lanzar el proceso: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      return;
    }

    liveChildren.add(child);
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let overflowed = false;
    let captureTruncated = false;
    let streamError: string | null = null;

    const killChild = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // El proceso ya terminó.
        }
      }
    };

    const onAbort = () => {
      cancelled = true;
      killChild();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    // El abort puede llegar entre el chequeo inicial y el alta del listener.
    if (options.signal?.aborted) onAbort();

    fileStream?.on("error", (error) => {
      streamError = `no se pudo escribir el resultado: ${error.message}`;
      killChild();
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (fileStream) {
        if (overflowed) return;
        if (stdoutBytes > maxFileBytes) {
          overflowed = true;
          killChild();
          return;
        }
        fileStream.write(chunk);
        return;
      }
      const appended = appendCapped(stdout, chunk, maxCapture);
      stdout = appended.text;
      if (appended.truncated) captureTruncated = true;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const appended = appendCapped(stderr, chunk, maxCapture);
      stderr = appended.text;
      if (appended.truncated) captureTruncated = true;
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    const closeStream = () =>
      new Promise<void>((done) => {
        if (!fileStream || fileStream.closed || fileStream.destroyed) {
          done();
          return;
        }
        fileStream.end(() => done());
      });

    const finish = async (exitCode: number | null, signal: string | null, error: string | null) => {
      if (settled) return;
      settled = true;
      liveChildren.delete(child);
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      await closeStream();
      let finalError = error;
      if (!finalError && streamError) finalError = streamError;
      if (!finalError && cancelled) finalError = "comando cancelado";
      if (!finalError && overflowed) {
        finalError = `la salida del comando supera el límite de ${maxFileBytes} bytes`;
      }
      resolve({
        command: plan.command,
        exitCode,
        signal,
        stdout,
        stderr,
        stdoutBytes,
        stdoutFile,
        timedOut,
        cancelled,
        captureTruncated,
        error: finalError,
        durationMs: Date.now() - started,
      });
    };

    child.on("error", (error) => void finish(null, null, error.message));
    child.on("close", (code, signal) => void finish(code, signal, null));
  });
}

/**
 * Ejecuta un comando a través del shell. Se conserva para comandos que el
 * humano configura como cadena (scripts con tuberías, `&&`, variables). Todo lo
 * interpolado por la fábrica debe pasar por `shellQuote`.
 */
export function runCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  return spawnPlan(
    { command, file: command, args: [], shell: true },
    cwd,
    timeoutMs,
    options,
  );
}

/**
 * Ejecuta un ejecutable con argumentos literales, sin shell. Los espacios,
 * comillas y metacaracteres de cada argumento no se reinterpretan.
 */
/**
 * Grupos de procesos hijos vivos. Se lanzan desacoplados (para poder matar el
 * árbol entero en un timeout), así que no mueren con el padre: el servicio de la
 * cola los mata al salir para que nadie siga escribiendo en un worktree que otro
 * proceso va a recuperar.
 */
const liveChildren = new Set<ReturnType<typeof spawn>>();

export function killAllChildren(signal: NodeJS.Signals = "SIGKILL"): number {
  let killed = 0;
  for (const child of liveChildren) {
    try {
      if (child.pid && process.platform !== "win32") process.kill(-child.pid, signal);
      else child.kill(signal);
      killed++;
    } catch {
      // Ya terminó.
    }
  }
  return killed;
}

export function runArgv(
  argv: readonly string[],
  cwd: string,
  timeoutMs: number,
  options: RunArgvOptions = {},
): Promise<CommandResult> {
  const label = displayArgv(argv);
  const started = Date.now();
  if (!Array.isArray(argv) || argv.length === 0) {
    return Promise.resolve(emptyResult(label, options.stdoutFile ?? null, started, "se requiere un ejecutable"));
  }
  for (const arg of argv) {
    if (typeof arg !== "string" || arg.includes("\u0000")) {
      return Promise.resolve(
        emptyResult(label, options.stdoutFile ?? null, started, "cada argumento debe ser texto sin NUL"),
      );
    }
  }
  const [file, ...args] = argv;
  return spawnPlan({ command: label, file: file!, args, shell: false }, cwd, timeoutMs, options);
}
