import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveStartupOptions } from "../../plugins/factory/memory-config-guard.js";

test("sin config.json ni databaseUrl el plugin de memoria no arranca", () => {
  const decision = resolveStartupOptions(null, null, {});
  assert.equal(decision.ok, false);
});

test("opencode_memory exige allowProductionDatabase explícito", () => {
  const prod = "postgres://opencode@127.0.0.1:5433/opencode_memory";
  assert.equal(resolveStartupOptions({ databaseUrl: prod }, null, {}).ok, false);
  assert.equal(resolveStartupOptions(null, null, { OPENCODE_MEMORY_DATABASE_URL: prod }).ok, false);
  assert.equal(resolveStartupOptions({ databaseUrl: prod, allowProductionDatabase: true }, null, {}).ok, true);
  assert.equal(resolveStartupOptions({ databaseUrl: prod, allowProductionDatabase: "true" }, null, {}).ok, false);
});

test("un worktree nuevo del repo no trae config.json y por tanto no arranca contra opencode_memory", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: here }).toString().trim();
  const dir = mkdtempSync(join(tmpdir(), "memory-guard-"));
  const worktree = join(dir, "wt");
  try {
    execFileSync("git", ["-C", repo, "worktree", "add", "--detach", "-q", worktree, "HEAD"]);
    const configFile = join(worktree, "plugins", "opencode-memory", "config.json");
    assert.equal(existsSync(configFile), false, "config.json está en .gitignore");
    const fileOptions = existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : null;
    assert.equal(resolveStartupOptions(fileOptions, null, {}).ok, false);
    assert.ok(existsSync(resolve(worktree, "plugins/factory/memory-config-guard.ts")), "la guarda viaja con el repo (plugin de la fábrica)");
  } finally {
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", worktree]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("el puente de memoria del plugin factory aplica la misma guarda antes de conectar", async () => {
  const { createMemoryBridge } = await import("../../plugins/factory/memory-bridge.js");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "bridge-guard-"));
  try {
    const factoryDir = join(root, "factory");
    const memoryDir = join(root, "opencode-memory");
    mkdirSync(factoryDir, { recursive: true });
    mkdirSync(memoryDir, { recursive: true });
    const query = (async () => ({ rows: [] })) as never;
    await assert.rejects(() => createMemoryBridge(factoryDir, query).prepare(), /no arranca|sin config/);
    writeFileSync(join(memoryDir, "config.json"), JSON.stringify({ databaseUrl: "postgres://u@127.0.0.1:5433/opencode_memory" }));
    await assert.rejects(() => createMemoryBridge(factoryDir, query).prepare(), /opencode_memory/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
