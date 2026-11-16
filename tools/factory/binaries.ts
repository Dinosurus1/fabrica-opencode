/**
 * Resolución de ejecutables externos (escáneres) para las tools.
 *
 * Qué hace: busca un binario en el `PATH` y en los directorios de usuario donde
 * `uv` y `pipx` dejan sus shims (`~/.local/bin`, `~/bin`). Exige que sea un
 * archivo regular y ejecutable, y descarta entradas relativas del `PATH`.
 *
 * Qué accede: el sistema de archivos, solo para comprobar existencia y permiso.
 */

import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

/** Directorios de usuario; se consultan después del PATH. */
export function userBinDirectories(home = homedir()): string[] {
  return [join(home, ".local", "bin"), join(home, "bin")];
}

/** Busca un ejecutable en una lista de directorios absolutos, en orden. */
export function executableIn(directories: readonly string[], name: string): string | null {
  for (const directory of directories) {
    // Solo rutas absolutas: una entrada relativa del PATH se resolvería contra
    // el directorio del proyecto y podría ejecutar un archivo no deseado.
    if (!directory || !isAbsolute(directory)) continue;
    const candidate = join(directory, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Sigue buscando.
    }
  }
  return null;
}

/** Resuelve un ejecutable por nombre: PATH primero y luego los directorios de usuario. */
export function findExecutable(name: string): string | null {
  const pathDirectories = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  return executableIn([...pathDirectories, ...userBinDirectories()], name);
}
