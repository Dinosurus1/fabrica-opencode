import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { CommandResult } from "../exec.js";
import { AntigravityAdapter, detectInstalledRuntimes, extractAgentText, type Runner } from "./adapters.js";
import { agyGroup, parseAgyUsage, stateFromAgyUsage } from "./antigravity.js";
import { decide, quotaGroup, targetFamily } from "./policy.js";
import { effectiveState, initialState } from "./quota.js";
import type { RuntimeId, RuntimeState } from "./types.js";

const NOW = new Date("2026-12-08T23:00:00.000Z");
const dir = mkdtempSync(join(tmpdir(), "factory-agy-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const USO = [
  "Gemini Models\tWeekly Limit Remaining\t4%\t2026-12-13T00:15:28Z",
  "Gemini Models\tFive Hour Limit Remaining\t99%\t2026-12-08T22:50:38Z",
  "Claude and GPT models\tWeekly Limit Remaining\t50%\t2026-12-13T20:09:38Z",
  "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
].join("\n");

function ok(stdout: string): CommandResult {
  return {
    command: "agy",
    exitCode: 0,
    signal: null,
    stdout,
    stderr: "",
    stdoutBytes: stdout.length,
    stdoutFile: null,
    timedOut: false,
    cancelled: false,
    captureTruncated: false,
    error: null,
    durationMs: 1,
  };
}

function states(entries: RuntimeState[]) {
  return (runtime: RuntimeId, group: string) => entries.find((s) => s.runtime === runtime && s.group === group) ?? null;
}

test("agy: headless apagado por defecto; con opt-in corre en el worktree con accept-edits y sin claves de API", async () => {
  assert.equal(new AntigravityAdapter({ env: {} }).capabilities().headlessEnabled, false);
  const calls: Array<{ argv: readonly string[]; cwd: string; env?: NodeJS.ProcessEnv }> = [];
  const runner: Runner = async (argv, cwd, _t, env) => {
    calls.push({ argv, cwd, env });
    return ok('{"conversation_id":"c1","status":"SUCCESS","response":"VEREDICTO: approved\\n","num_turns":1}');
  };
  const adapter = new AntigravityAdapter({ runner, env: { FACTORY_HEADLESS_ANTIGRAVITY: "1", GEMINI_API_KEY: "k", PATH: "/usr/bin" } });
  const caps = adapter.capabilities();
  assert.equal(caps.family, "gemini");
  assert.equal(caps.binary, "agy");
  const out = await adapter.spawn({
    task: { id: "t1", title: "x", description: "", acceptance: "y", filesAllowed: ["a"], role: "impl_hard", difficulty: "hard", branch: "b" },
    worktree: "/tmp/wt",
    role: "impl_hard",
    model: "gemini-4-neon-high",
    prompt: "haz la tarea",
    timeoutMs: 1000,
  });
  assert.deepEqual(calls[0]!.argv, ["agy", "-p", "--output-format", "json", "--mode", "accept-edits", "--model", "gemini-4-neon-high", "haz la tarea"]);
  assert.equal(calls[0]!.cwd, "/tmp/wt");
  assert.equal(calls[0]!.env?.GEMINI_API_KEY, undefined);
  assert.equal(out.argv.at(-1), "<prompt>");
  assert.equal(extractAgentText(out.output), "VEREDICTO: approved\n");
});

test("agy: solo se detecta como runtime con FACTORY_HEADLESS_ANTIGRAVITY=1", () => {
  const bin = join(dir, "bin");
  rmSync(bin, { recursive: true, force: true });
  mkdirSync(bin, { recursive: true });
  for (const b of ["agy", "codex"]) {
    writeFileSync(join(bin, b), "#!/bin/sh\n");
    chmodSync(join(bin, b), 0o755);
  }
  assert.deepEqual(detectInstalledRuntimes({ PATH: bin }), ["codex"]);
  assert.deepEqual(detectInstalledRuntimes({ PATH: bin, FACTORY_HEADLESS_ANTIGRAVITY: "1" }), ["codex", "antigravity"]);
});

test("agy: grupos de cuota y familias (Claude/GPT servidos por Antigravity van aparte)", () => {
  assert.equal(agyGroup("gemini-4-neon-high"), "");
  assert.equal(agyGroup(null), "");
  assert.equal(agyGroup("claude-opus-5-5-high"), "claude-gpt");
  assert.equal(quotaGroup({ runtime: "antigravity", model: "gpt-oss-120b" }), "claude-gpt");
  assert.equal(targetFamily({ runtime: "antigravity", model: null }), "gemini");
  assert.equal(targetFamily({ runtime: "antigravity", model: "gemini-4-neon-low" }), "gemini");
  assert.equal(targetFamily({ runtime: "antigravity", model: "claude-opus-5-5-high" }), "claude");
});

test("agy usage: saldo oficial → available, near_limit o cooling_down hasta la renovación", () => {
  const cuota = parseAgyUsage(`Cabecera\n${USO}`);
  assert.equal(cuota.length, 4);
  const gemini = stateFromAgyUsage(null, cuota, "", NOW)!;
  assert.equal(gemini.status, "near_limit");
  assert.equal(gemini.source, "observed");
  assert.equal(gemini.note, "Weekly 4% · Five Hour 99%");
  // El near_limit observado sobrevive al cálculo de estado efectivo (sin límite blando).
  assert.equal(effectiveState(gemini, NOW, null).status, "near_limit");
  assert.equal(stateFromAgyUsage(null, cuota, "claude-gpt", NOW)!.status, "available");
  const agotada = parseAgyUsage(USO.replace("\t4%", "\t0%"));
  const fria = stateFromAgyUsage(gemini, agotada, "", NOW)!;
  assert.equal(fria.status, "cooling_down");
  assert.equal(fria.resumeAt?.toISOString(), "2026-12-13T00:15:28.000Z");
  const apagado = { ...initialState("antigravity", "", NOW), status: "disabled" as const };
  assert.equal(stateFromAgyUsage(apagado, agotada, "", NOW)!.status, "disabled");
  assert.equal(stateFromAgyUsage(null, [], "", NOW), null);
});

test("enrutado: Gemini primero solo si Antigravity está habilitado; casi sin cupo, lo difícil pasa a otro runtime", () => {
  const hard = { role: "impl_hard" as const, difficulty: "hard" as const, runtimePreference: [] };
  const easy = { role: "impl_repetitive" as const, difficulty: "easy" as const, runtimePreference: [] };
  const review = { role: "review" as const, difficulty: "medium" as const, runtimePreference: [] };
  const enabledRuntimes: RuntimeId[] = ["antigravity", "codex", "claude-code"];
  // Sin lista de habilitados (instalación sin detectar): no se asume Antigravity.
  const sinLista = decide({ task: hard, freeModels: [], states: states([]), now: NOW });
  assert.equal(sinLista.action === "assign" && sinLista.target.runtime, "claude-code");
  const a = decide({ task: hard, freeModels: [], states: states([]), now: NOW, enabledRuntimes });
  assert.deepEqual(a.action === "assign" && a.target, { runtime: "antigravity", model: "gemini-4-neon-high" });
  const near = stateFromAgyUsage(null, parseAgyUsage(USO), "", NOW)!;
  const b = decide({ task: hard, freeModels: [], states: states([near]), now: NOW, enabledRuntimes });
  assert.equal(b.action === "assign" && b.target.runtime, "claude-code");
  const c = decide({ task: easy, freeModels: [], states: states([near]), now: NOW, enabledRuntimes });
  assert.deepEqual(c.action === "assign" && c.target, { runtime: "antigravity", model: "gemini-4-neon-low" });
  assert.match(c.action === "assign" ? c.reason : "", /saldo oficial/);
  // Revisión de una entrega de Gemini: otra familia.
  const d = decide({ task: review, freeModels: [], states: states([]), now: NOW, enabledRuntimes, authorFamily: "gemini" });
  assert.equal(d.action === "assign" && d.target.runtime, "codex");
});
