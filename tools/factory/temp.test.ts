/**
 * Pruebas de `temp.ts`: directorio privado, topes, symlinks, JSON inválido y
 * el caso de regresión de P1-6 (JSON válido de más de 64 KB).
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createPrivateTempDir,
  readJsonFileCapped,
  readTextFileCapped,
  removeTempDir,
  requireStructuredText,
} from "./temp.js";

test("crea un directorio privado y lo elimina", async () => {
  const dir = await createPrivateTempDir("factory-temp-test-");
  try {
    if (process.platform !== "win32") {
      assert.equal((await stat(dir)).mode & 0o777, 0o700);
    }
    await writeFile(join(dir, "a.json"), "{}");
  } finally {
    await removeTempDir(dir);
  }
  await assert.rejects(stat(dir));
});

test("lee un JSON válido de más de 64 KB sin truncarlo", async () => {
  const dir = await mkdtemp(join(tmpdir(), "factory-temp-json-"));
  try {
    const file = join(dir, "big.json");
    const payload = { items: Array.from({ length: 8_000 }, (_, index) => ({ id: index, text: "x".repeat(20) })) };
    const serialized = JSON.stringify(payload);
    assert.ok(serialized.length > 64 * 1024, "el caso debe superar el límite anterior de captura");
    await writeFile(file, serialized, { mode: 0o600 });
    const { data, bytes } = await readJsonFileCapped<typeof payload>(file);
    assert.equal(data.items.length, 8_000);
    assert.equal(bytes, serialized.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rechaza un JSON inválido o truncado", async () => {
  const dir = await mkdtemp(join(tmpdir(), "factory-temp-json-"));
  try {
    const file = join(dir, "broken.json");
    await writeFile(file, '{"items": [1, 2,', { mode: 0o600 });
    await assert.rejects(readJsonFileCapped(file), /JSON inválido o truncado/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rechaza archivos que superan el tope", async () => {
  const dir = await mkdtemp(join(tmpdir(), "factory-temp-cap-"));
  try {
    const file = join(dir, "big.json");
    await writeFile(file, "x".repeat(2_048), { mode: 0o600 });
    await assert.rejects(readTextFileCapped(file, 1_024), /supera el límite de 1024 bytes/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rechaza un archivo ausente", async () => {
  await assert.rejects(readTextFileCapped("/tmp/factory-does-not-exist.json"), /ENOENT/);
});

test("rechaza symlinks", async () => {  const dir = await mkdtemp(join(tmpdir(), "factory-temp-link-"));
  try {
    const target = join(dir, "target.json");
    const link = join(dir, "link.json");
    await writeFile(target, "{}", { mode: 0o600 });
    await symlink(target, link);
    await assert.rejects(readTextFileCapped(link), /symlink/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("un resultado vacío no cuenta como auditoría limpia", () => {
  assert.throws(() => requireStructuredText({ text: "   \n", bytes: 4 }), /no escribió resultados/);
  assert.equal(requireStructuredText({ text: "[]", bytes: 2 }), "[]");
});
