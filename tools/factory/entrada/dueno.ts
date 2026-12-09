/**
 * Nombre de quien usa la fábrica, para que los prompts hablen de su dueño
 * («la fábrica de Ana») sin llevar un nombre fijo en el código.
 *
 * Orden: `FACTORY_OWNER` → archivo `FACTORY_HOME/dueno` (o
 * `~/.local/share/factory/dueno`, fuera de git) → genérico «el dueño».
 * `factory dueno <nombre>` lo guarda.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const MAX = 60;

export function duenoFile(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.FACTORY_HOME) return join(env.FACTORY_HOME, "dueno");
  return env.HOME ? join(env.HOME, ".local/share/factory/dueno") : null;
}

function limpiar(valor: string): string | null {
  const nombre = valor.split("\n")[0]?.replace(/\s+/g, " ").trim().slice(0, MAX) ?? "";
  return nombre || null;
}

/** El nombre configurado, o `null` si no hay ninguno. */
export function nombreDueno(env: NodeJS.ProcessEnv = process.env): string | null {
  const sesion = env.FACTORY_OWNER ? limpiar(env.FACTORY_OWNER) : null;
  if (sesion) return sesion;
  const file = duenoFile(env);
  if (!file || !existsSync(file)) return null;
  return limpiar(readFileSync(file, "utf8"));
}

/** Para sujeto u objeto: «Ana decide», «aprobada por el dueño». */
export function dueno(env: NodeJS.ProcessEnv = process.env): string {
  return nombreDueno(env) ?? "el dueño";
}

/** Para complemento con «de»: «la fábrica de Ana», «la fábrica del dueño». */
export function deDueno(env: NodeJS.ProcessEnv = process.env): string {
  const nombre = nombreDueno(env);
  return nombre ? `de ${nombre}` : "del dueño";
}

export function guardarDueno(nombre: string, env: NodeJS.ProcessEnv = process.env): string {
  const valor = limpiar(nombre);
  if (!valor) throw new Error("El nombre está vacío.");
  const file = duenoFile(env);
  if (!file) throw new Error("Sin HOME ni FACTORY_HOME: no hay dónde guardar el nombre.");
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${valor}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return file;
}
