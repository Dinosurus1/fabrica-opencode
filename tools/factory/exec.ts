/**
 * Utilidades de ejecución para las tools de la fábrica.
 *
 * Qué hace: ejecuta un comando con timeout, captura salida acotada, elimina ANSI
 * y redacta patrones obvios de secretos antes de devolver texto al modelo.
 * También puede volcar stdout completo a un archivo privado: así un escáner
 * puede entregar un JSON grande al parser sin pasar por la captura resumida.
 *
 * Qué accede: lanza procesos hijos con el shell del usuario, en el directorio
 * indicado, y escribe el archivo de salida que se le indique. Por eso las tools
 * que lo usan deben llamar antes a `ctx.permission.assert` con la acción `shell`.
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
}

export const MAX_CAPTURE = 64 * 1024;
export const MAX_STDOUT_FILE = 64 * 1024 * 1024;

function appendCapped(current: string, chunk: Buffer, max: number): string {
  if (current.length >= max) return current;
  const next = current + chunk.toString("utf8");
  if (next.length <= max) return next;
  return `${next.slice(0, max / 2)}\n…[salida recortada]…\n${next.slice(-max / 2)}`;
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

export function runCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const maxCapture = options.maxCaptureBytes ?? MAX_CAPTURE;
    const maxFileBytes = options.maxStdoutBytes ?? MAX_STDOUT_FILE;
    const stdoutFile = options.stdoutFile ?? null;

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
        resolve({
          command,
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: "",
          stdoutBytes: 0,
          stdoutFile,
          timedOut: false,
          error: `no se pudo crear el archivo de resultados: ${error instanceof Error ? error.message : String(error)}`,
          durationMs: Date.now() - started,
        });
        return;
      }
    }

    const child = spawn(command, {
      cwd,
      shell: true,
      env: process.env,
      detached: process.platform !== "win32",
    });

    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let settled = false;
    let timedOut = false;
    let overflowed = false;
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
      stdout = appendCapped(stdout, chunk, maxCapture);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendCapped(stderr, chunk, maxCapture);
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
      clearTimeout(timer);
      await closeStream();
      let finalError = error;
      if (!finalError && streamError) finalError = streamError;
      if (!finalError && overflowed) {
        finalError = `la salida del comando supera el límite de ${maxFileBytes} bytes`;
      }
      resolve({
        command,
        exitCode,
        signal,
        stdout,
        stderr,
        stdoutBytes,
        stdoutFile,
        timedOut,
        error: finalError,
        durationMs: Date.now() - started,
      });
    };

    child.on("error", (error) => void finish(null, null, error.message));
    child.on("close", (code, signal) => void finish(code, signal, null));
  });
}
