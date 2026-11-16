/**
 * Archivos temporales privados para resultados estructurados de escáneres.
 *
 * Qué hace: crea un directorio temporal con permisos 0700, escribe o lee
 * resultados con tope de tamaño, parsea JSON y borra el directorio. Existe para
 * que la salida completa de un escáner no pase por la captura acotada que se
 * envía al modelo: el agente recibe un resumen, el parser recibe el archivo.
 *
 * Qué accede: el directorio temporal del sistema (`os.tmpdir()`). Nunca escribe
 * dentro del repositorio ni en la configuración del usuario.
 */

import { chmod, lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Tope por defecto para un resultado estructurado (64 MB). */
export const DEFAULT_MAX_RESULT_BYTES = 64 * 1024 * 1024;

export interface CappedText {
  text: string;
  bytes: number;
}

/**
 * Crea un directorio temporal exclusivo con permisos 0700. `mkdtemp` ya crea
 * con 0700 en POSIX; el `chmod` lo garantiza también en otros sistemas.
 */
export async function createPrivateTempDir(prefix = "factory-scan-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await chmod(dir, 0o700);
  return dir;
}

/**
 * Lee un archivo regular con tope de tamaño. Rechaza symlinks, directorios y
 * archivos que superen `maxBytes`; el error explica el motivo para que la
 * compuerta lo reporte como `error` y nunca como éxito.
 */
export async function readTextFileCapped(
  path: string,
  maxBytes = DEFAULT_MAX_RESULT_BYTES,
): Promise<CappedText> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error("la ruta de resultados es un symlink; se rechaza");
  if (!info.isFile()) throw new Error("la ruta de resultados no es un archivo regular");
  if (info.size > maxBytes) {
    throw new Error(`el resultado de ${info.size} bytes supera el límite de ${maxBytes} bytes`);
  }
  const text = await readFile(path, "utf8");
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > maxBytes) {
    throw new Error(`el resultado de ${bytes} bytes supera el límite de ${maxBytes} bytes`);
  }
  return { text, bytes };
}

/**
 * Lee y parsea un JSON con tope de tamaño. Un JSON inválido o truncado lanza
 * error: quien llama debe marcarlo como fallo, nunca como auditoría limpia.
 */
export async function readJsonFileCapped<T = unknown>(
  path: string,
  maxBytes = DEFAULT_MAX_RESULT_BYTES,
): Promise<{ data: T; bytes: number }> {
  const { text, bytes } = await readTextFileCapped(path, maxBytes);
  try {
    return { data: JSON.parse(text) as T, bytes };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`JSON inválido o truncado: ${detail}`);
  }
}

/** Borra el directorio temporal. Nunca lanza: la limpieza no debe ocultar el resultado. */
export async function removeTempDir(dir: string | null | undefined): Promise<void> {
  if (!dir) return;
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Exige que un resultado estructurado tenga contenido. Un archivo vacío no es
 * una auditoría limpia: es un escáner que no escribió nada.
 */
export function requireStructuredText(read: CappedText): string {
  if (!read.text.trim()) throw new Error("el escáner no escribió resultados");
  return read.text;
}
