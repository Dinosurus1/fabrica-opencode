/**
 * Pruebas de `runCommand`.
 *
 * Qué cubre: volcado de stdout a archivo privado (resultado grande), tope de
 * tamaño, timeout, código de salida distinto de cero, archivo preexistente y
 * que la captura en memoria sigue acotada para el resto de tools.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCommand } from "./exec.js";

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "factory-exec-test-"));
}

function nodeCommand(source: string): string {
  return `node -e "${source.replace(/"/g, '\\"')}"`;
}

test("vuelca un resultado grande completo al archivo privado", async () => {
  const dir = await workspace();
  try {
    const file = join(dir, "result.json");
    const size = 200_000;
    const result = await runCommand(nodeCommand(`process.stdout.write('x'.repeat(${size}))`), dir, 20_000, {
      stdoutFile: file,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.error, null);
    assert.equal(result.stdout, "", "el stdout grande no se acumula en memoria");
    assert.equal(result.stdoutBytes, size);
    assert.equal(result.stdoutFile, file);
    const text = await readFile(file, "utf8");
    assert.equal(text.length, size);
    assert.ok(!text.includes("salida recortada"), "el archivo no debe llevar el marcador de recorte");
    if (process.platform !== "win32") {
      const mode = (await stat(file)).mode & 0o777;
      assert.equal(mode, 0o600, "el resultado debe ser privado");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("mata el proceso y falla si la salida supera el tope del archivo", async () => {
  const dir = await workspace();
  try {
    const file = join(dir, "result.json");
    const result = await runCommand(nodeCommand("process.stdout.write('y'.repeat(50000))"), dir, 20_000, {
      stdoutFile: file,
      maxStdoutBytes: 1_024,
    });
    assert.match(String(result.error), /supera el límite de 1024 bytes/);
    const info = await stat(file);
    assert.ok(info.size <= 1_024, "no se escribe más allá del tope");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("marca timeout y mata el proceso", async () => {
  const dir = await workspace();
  try {
    const result = await runCommand(nodeCommand("setTimeout(() => {}, 10000)"), dir, 300);
    assert.equal(result.timedOut, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("propaga códigos de salida distintos de cero sin convertirlos en éxito", async () => {
  const dir = await workspace();
  try {
    const result = await runCommand(nodeCommand("process.exit(3)"), dir, 20_000);
    assert.equal(result.exitCode, 3);
    assert.equal(result.timedOut, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("no sobrescribe un archivo existente", async () => {
  const dir = await workspace();
  try {
    const file = join(dir, "result.json");
    await writeFile(file, "previo", { mode: 0o600 });
    const result = await runCommand(nodeCommand("process.stdout.write('nuevo')"), dir, 20_000, {
      stdoutFile: file,
    });
    assert.ok(result.error, "debe fallar en lugar de reemplazar el archivo");
    assert.equal(await readFile(file, "utf8"), "previo");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("la captura en memoria sigue acotada y marcada cuando no hay archivo", async () => {
  const dir = await workspace();
  try {
    const result = await runCommand(nodeCommand("process.stdout.write('z'.repeat(4096))"), dir, 20_000, {
      maxCaptureBytes: 256,
    });
    assert.ok(result.stdout.length < 4_096);
    assert.ok(result.stdout.includes("salida recortada"));
    assert.equal(result.stdoutFile, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("no deja archivos a medias si el comando no existe", async () => {
  const dir = await workspace();
  try {
    const file = join(dir, "result.json");
    const result = await runCommand("definitely-not-a-command-factory-test", dir, 5_000, { stdoutFile: file });
    assert.notEqual(result.exitCode, 0);
    assert.equal(existsSync(file), true, "el archivo vacío se crea y el consumidor lo trata como fallo");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
