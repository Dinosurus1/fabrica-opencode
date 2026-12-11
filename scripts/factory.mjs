#!/usr/bin/env node
// CLI de la fábrica (cola multi-runtime y entrada a proyectos), igual en Linux, macOS y Windows.
// Compila tools/factory a plugins/factory/.cli-build si falta o está desactualizada y la ejecuta
// en este mismo proceso. Las rutas salen de este archivo: funciona desde el clon, desde la
// instalación y a través de `npm link` o de un enlace simbólico.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(realpathSync(fileURLToPath(import.meta.url))), "..");
const plugin = join(root, "plugins", "factory");
const build = join(plugin, ".cli-build", "tools", "factory");
const entry = join(build, "runtimes", "cli.js");

/** ¿Hay algún .ts en `dir` más nuevo que `mtime`? */
function hayMasNuevo(dir, mtime) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) {
      if (hayMasNuevo(path, mtime)) return true;
    } else if (item.name.endsWith(".ts") && statSync(path).mtimeMs > mtime) {
      return true;
    }
  }
  return false;
}

if (!existsSync(entry) || hayMasNuevo(join(root, "tools", "factory"), statSync(entry).mtimeMs)) {
  const tsc = join(plugin, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(tsc)) {
    console.error(`factory: faltan las dependencias del plugin. Ejecuta: npm --prefix "${plugin}" ci`);
    process.exit(1);
  }
  const compilado = spawnSync(process.execPath, [tsc, "-p", join(plugin, "tsconfig.cli.json")], {
    stdio: ["ignore", process.stderr, process.stderr],
  });
  if (compilado.status !== 0) process.exit(compilado.status ?? 1);
}

const { main } = await import(pathToFileURL(entry).href);
const { redact } = await import(pathToFileURL(join(build, "exec.js")).href);
main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error) => {
    console.error(`factory: ${redact(error instanceof Error ? error.message : String(error))}`);
    process.exit(1);
  },
);
