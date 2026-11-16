/**
 * Resolución de ejecutables de escáneres (`binaries.ts`).
 *
 * Cubre el caso real: `uv tool install semgrep` y `pipx install semgrep` dejan
 * el binario en `~/.local/bin`, que no siempre está en el PATH del servicio.
 */

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { executableIn, userBinDirectories } from "./binaries.js";

test("encuentra un ejecutable en el primer directorio que lo contiene", async () => {
  const dir = await mkdtemp(join(tmpdir(), "factory-exec-path-"));
  try {
    const binary = join(dir, "fake-scanner");
    await writeFile(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await chmod(binary, 0o755);
    assert.equal(executableIn(["/no-existe", dir], "fake-scanner"), binary);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ignora archivos sin permiso de ejecución y nombres ausentes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "factory-exec-path-"));
  try {
    const plain = join(dir, "no-ejecutable");
    await writeFile(plain, "texto", { mode: 0o644 });
    assert.equal(executableIn([dir], "no-ejecutable"), null);
    assert.equal(executableIn([dir], "otro"), null);
    assert.equal(executableIn([], "cualquiera"), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("no acepta directorios ni entradas relativas del PATH", async () => {
  const dir = await mkdtemp(join(tmpdir(), "factory-exec-path-"));
  try {
    const directory = join(dir, "semgrep");
    await mkdir(directory, { recursive: true });
    assert.equal(executableIn([dir], "semgrep"), null);
    assert.equal(executableIn(["relative-bin"], "semgrep"), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("los directorios de usuario incluyen ~/.local/bin antes que ~/bin", () => {
  assert.deepEqual(userBinDirectories("/home/persona"), [
    "/home/persona/.local/bin",
    "/home/persona/bin",
  ]);
});
