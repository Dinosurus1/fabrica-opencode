import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import type { CommandResult } from "../exec.js";
import {
  assertIsolatedOpencode,
  ClaudeCodeAdapter,
  CodexAdapter,
  extractOpencodeCost,
  FakeAdapter,
  OpencodeAdapter,
  type Runner,
} from "./adapters.js";
import { detectLimitSignal, parseResumeAt } from "./limits.js";
import { DEFAULT_DEEPSEEK_MODEL, decide, deepseekModelFromEnv, degradeModel, expandChain, quotaGroup, targetFamily } from "./policy.js";
import {
  applyDeepseekBudget,
  applyLimitSignal,
  deepseekBudgetFromEnv,
  effectiveState,
  initialState,
  parseResumeArg,
  recordUse,
  setManualResume,
  WINDOW_MS,
} from "./quota.js";
import type { RuntimeId, RuntimeState } from "./types.js";

const NOW = new Date("2026-11-17T14:00:00.000Z");

function result(overrides: Partial<CommandResult> = {}): CommandResult {
  return {
    command: "x",
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    stdoutBytes: 0,
    stdoutFile: null,
    timedOut: false,
    cancelled: false,
    captureTruncated: false,
    error: null,
    durationMs: 1,
    ...overrides,
  };
}

// --- señales de límite ---------------------------------------------------

test("detecta 429 sin hora de reinicio", () => {
  const signal = detectLimitSignal("Error: 429 Too Many Requests", 1, NOW);
  assert.equal(signal?.kind, "rate_limit");
  assert.equal(signal?.resumeAt, null);
});

test("detecta límite de Claude con epoch tras la barra", () => {
  const signal = detectLimitSignal("Claude AI usage limit reached|1763402400", 1, NOW);
  assert.equal(signal?.kind, "usage_window");
  assert.equal(signal?.resumeAt?.toISOString(), new Date(1763402400 * 1000).toISOString());
});

test("detecta «try again in» de Codex con duración relativa", () => {
  const signal = detectLimitSignal(
    "You've hit your usage limit. Upgrade to Pro or try again in 2 hours 5 minutes.",
    1,
    NOW,
  );
  assert.equal(signal?.kind, "usage_window");
  assert.equal(signal?.resumeAt?.getTime(), NOW.getTime() + (2 * 60 + 5) * 60_000);
});

test("detecta «resets 3pm» como próxima hora local", () => {
  const at = parseResumeAt("5-hour limit reached ∙ resets 3pm", NOW)!;
  assert.equal(at.getHours(), 15);
  assert.ok(at.getTime() > NOW.getTime());
});

test("spend limit de OpenCode y weekly se clasifican", () => {
  assert.equal(detectLimitSignal("429 Spend limit exhausted", 1, NOW)?.kind, "spend_limit");
  assert.equal(detectLimitSignal("You've reached your weekly limit", 1, NOW)?.kind, "weekly");
});

test("exit distinto de cero sin texto de límite no es límite", () => {
  assert.equal(detectLimitSignal("TypeError: boom", 1, NOW), null);
});

test("ISO y retry-after", () => {
  assert.equal(
    parseResumeAt("limit hit, resets at 2026-11-17T19:30:00Z", NOW)?.toISOString(),
    "2026-11-17T19:30:00.000Z",
  );
  assert.equal(parseResumeAt('{"retry-after": 120}', NOW)?.getTime(), NOW.getTime() + 120_000);
});

// --- estado de cuota -----------------------------------------------------

test("límite sin hora → cooling_down estimado desde el inicio de la ventana", () => {
  let state = initialState("codex", "", NOW);
  const start = new Date(NOW.getTime() - 60 * 60_000);
  state = recordUse(state, start, 30);
  const limited = applyLimitSignal(state, { kind: "usage_window", message: "x", resumeAt: null }, NOW);
  assert.equal(limited.status, "cooling_down");
  assert.equal(limited.source, "estimated");
  assert.equal(limited.resumeAt?.getTime(), start.getTime() + WINDOW_MS);
  assert.equal(limited.limitHits, 1);
});

test("límite con hora observada → source=observed", () => {
  const resumeAt = new Date(NOW.getTime() + 90 * 60_000);
  const limited = applyLimitSignal(initialState("claude-code", "", NOW), { kind: "usage_window", message: "x", resumeAt }, NOW);
  assert.equal(limited.source, "observed");
  assert.equal(limited.resumeAt?.getTime(), resumeAt.getTime());
});

test("cooling_down vencido vuelve a available y reinicia la ventana", () => {
  const limited = applyLimitSignal(
    initialState("claude-code", "", NOW),
    { kind: "usage_window", message: "x", resumeAt: new Date(NOW.getTime() + 60_000) },
    NOW,
  );
  const later = effectiveState(limited, new Date(NOW.getTime() + 61_000), 30);
  assert.equal(later.status, "available");
  assert.equal(later.requestsInWindow, 0);
  assert.equal(later.resumeAt, null);
});

test("near_limit es pista por estimación local", () => {
  let state = initialState("codex", "", NOW);
  for (let i = 0; i < 8; i++) state = recordUse(state, NOW, 10);
  assert.equal(state.status, "near_limit");
});

test("override manual y parseo de +2h", () => {
  const at = parseResumeArg("+1h30m", NOW);
  assert.equal(at.getTime(), NOW.getTime() + 90 * 60_000);
  const manual = setManualResume(initialState("codex", "", NOW), at, NOW);
  assert.equal(manual.status, "cooling_down");
  assert.equal(manual.source, "manual");
  assert.throws(() => parseResumeArg("+xx", NOW));
});

// --- política ------------------------------------------------------------

function states(entries: RuntimeState[]) {
  return (runtime: RuntimeId, group: string) =>
    entries.find((state) => state.runtime === runtime && state.group === group) ?? null;
}

function cooling(runtime: RuntimeId, group = "", minutes = 120): RuntimeState {
  return {
    ...initialState(runtime, group, NOW),
    status: "cooling_down",
    resumeAt: new Date(NOW.getTime() + minutes * 60_000),
  };
}

test("los modelos free se descubren del catálogo, no se escriben", () => {
  const chain = expandChain(["opencode:opencode-go/glm-5.3-flash", "opencode:free:*"], ["opencode/big-pickle", "opencode/qwen-free"]);
  assert.deepEqual(chain.map((t) => t.model), ["opencode-go/glm-5.3-flash", "opencode/big-pickle", "opencode/qwen-free"]);
  assert.deepEqual(expandChain(["opencode:free:*"], []), []);
});

test("impl_hard: Claude primero; si Claude enfría, Codex", () => {
  const task = { role: "impl_hard" as const, difficulty: "hard" as const, runtimePreference: [] };
  const first = decide({ task, freeModels: [], states: states([]), now: NOW });
  assert.equal(first.action, "assign");
  assert.equal(first.action === "assign" && first.target.runtime, "claude-code");
  const second = decide({ task, freeModels: [], states: states([cooling("claude-code")]), now: NOW });
  assert.equal(second.action === "assign" && second.target.runtime, "codex");
});

test("tarea difícil se aparca en vez de bajar a Go cuando Claude y Codex enfrían", () => {
  const task = { role: "impl_hard" as const, difficulty: "hard" as const, runtimePreference: [] };
  const decision = decide({
    task,
    freeModels: ["opencode/free-a"],
    states: states([cooling("claude-code", "", 60), cooling("codex", "", 30)]),
    now: NOW,
  });
  assert.equal(decision.action, "park");
  assert.equal(decision.action === "park" && decision.resumeAt?.getTime(), NOW.getTime() + 30 * 60_000);
});

test("impl_hard medium recurre a DeepSeek directo antes de Go en off-peak", () => {
  const task = { role: "impl_hard" as const, difficulty: "medium" as const, runtimePreference: [] };
  const decision = decide({ task, freeModels: [], states: states([cooling("claude-code"), cooling("codex")]), now: NOW });
  assert.equal(decision.action === "assign" && decision.target.model, DEFAULT_DEEPSEEK_MODEL);
});

test("Go agotado → free del catálogo en tareas repetitivas", () => {
  const task = { role: "impl_repetitive" as const, difficulty: "easy" as const, runtimePreference: [] };
  const decision = decide({
    task,
    freeModels: ["opencode/free-a"],
    states: states([cooling("opencode", "deepseek"), cooling("opencode", "opencode-go")]),
    now: NOW,
  });
  assert.equal(decision.action === "assign" && decision.target.model, "opencode/free-a");
});

test("near_limit degrada dentro del runtime si la tarea lo tolera", () => {
  const near: RuntimeState = { ...initialState("claude-code", "", NOW), requestsInWindow: 29, windowStartedAt: NOW };
  const task = { role: "impl_hard" as const, difficulty: "medium" as const, runtimePreference: [] };
  const decision = decide({ task, freeModels: [], states: states([near]), now: NOW, softLimit: () => 30 });
  assert.equal(decision.action, "assign");
  if (decision.action === "assign") {
    assert.equal(decision.target.runtime, "claude-code");
    assert.equal(decision.target.model, "sonnet");
    assert.equal(decision.degraded, true);
  }
});

test("near_limit en tarea hard no degrada: pasa al siguiente runtime", () => {
  const near: RuntimeState = { ...initialState("claude-code", "", NOW), requestsInWindow: 29, windowStartedAt: NOW };
  const task = { role: "impl_hard" as const, difficulty: "hard" as const, runtimePreference: [] };
  const decision = decide({ task, freeModels: [], states: states([near]), now: NOW, softLimit: () => 30 });
  assert.equal(decision.action === "assign" && decision.target.runtime, "codex");
});

test("escalera de degradado respeta la dificultad", () => {
  assert.equal(degradeModel({ runtime: "codex", model: "gpt-6.1-sol" }, "medium"), "gpt-6.1-terra");
  assert.equal(degradeModel({ runtime: "codex", model: "gpt-6.1-terra" }, "medium"), null);
  assert.equal(degradeModel({ runtime: "codex", model: "gpt-6.1-terra" }, "easy"), "gpt-6-luna");
  assert.equal(degradeModel({ runtime: "opencode", model: "opencode-go/glm-5.3-flash" }, "easy"), null);
});

test("revisión evita la familia del autor; si no queda otra espera, salvo que se permita la misma familia", () => {
  const task = { role: "review" as const, difficulty: "medium" as const, runtimePreference: [] };
  const ok = decide({ task, freeModels: [], states: states([]), now: NOW, authorFamily: "gpt" });
  assert.equal(ok.action === "assign" && ok.target.runtime, "claude-code");
  assert.equal(ok.action === "assign" && ok.independence, "ok");
  const onlySame = {
    task: { ...task, runtimePreference: ["codex:gpt-6.1-sol", "claude-code:opus"] },
    freeModels: [],
    states: states([cooling("claude-code")]),
    now: NOW,
    authorFamily: "gpt" as const,
  };
  // Por defecto espera a que vuelva la otra familia (autorrevisión en bucle, 09-12).
  const waits = decide(onlySame);
  assert.equal(waits.action, "park");
  assert.ok(waits.action === "park" && waits.resumeAt, "espera hasta que Claude salga de cooling_down");
  assert.match(waits.action === "park" ? waits.reason : "", /^Ninguna alternativa adecuada: solo queda codex:gpt-6\.1-sol, de la familia del autor/);
  const broken = decide({ ...onlySame, allowSameFamily: true });
  assert.equal(broken.action === "assign" && broken.independence, "broken");
});

test("revisión: la hora de vuelta de la familia del autor no aparca la tarea si no se permite esa familia", () => {
  const task = { role: "review" as const, difficulty: "medium" as const, runtimePreference: ["codex:gpt-6.1-sol", "claude-code:opus"] };
  // Codex (familia del autor) vuelve en 30 min; Claude, en 5 h.
  const both = states([cooling("codex", "", 30), cooling("claude-code", "", 300)]);
  const waits = decide({ task, freeModels: [], states: both, now: NOW, authorFamily: "gpt" });
  assert.equal(waits.action, "park");
  assert.equal(
    waits.action === "park" && waits.resumeAt?.toISOString(),
    new Date(NOW.getTime() + 300 * 60_000).toISOString(),
    "espera a Claude; a los 30 min Codex se saltaría otra vez por familia",
  );
  // Si el contrato acepta la misma familia, la hora de Codex sí vale.
  const allowed = decide({ task, freeModels: [], states: both, now: NOW, authorFamily: "gpt", allowSameFamily: true });
  assert.equal(allowed.action === "park" && allowed.resumeAt?.toISOString(), new Date(NOW.getTime() + 30 * 60_000).toISOString());
  // Solo la familia del autor, en enfriamiento: sin hora falsa y con el motivo de la familia.
  const onlyAuthor = decide({
    task: { ...task, runtimePreference: ["codex:gpt-6.1-sol"] },
    freeModels: [],
    states: states([cooling("codex", "", 30)]),
    now: NOW,
    authorFamily: "gpt",
  });
  assert.equal(onlyAuthor.action === "park" && onlyAuthor.resumeAt, null);
  assert.match(onlyAuthor.action === "park" ? onlyAuthor.reason : "", /de la familia del autor.*allowSameFamilyAudit/);
});

test("familias y grupos de cuota", () => {
  assert.equal(targetFamily({ runtime: "claude-code", model: null }), "claude");
  assert.equal(targetFamily({ runtime: "codex", model: "gpt-6-luna" }), "gpt");
  assert.equal(targetFamily({ runtime: "opencode", model: "opencode-go/glm-5.3-flash" }), "glm");
  assert.equal(quotaGroup({ runtime: "opencode", model: "openai/gpt-6.1-sol#medium" }), "openai");
  assert.equal(quotaGroup({ runtime: "codex", model: "gpt-6.1-sol" }), "");
});

// --- adaptadores ---------------------------------------------------------

function recordingRunner(output: CommandResult) {
  const calls: Array<{ argv: readonly string[]; cwd: string; env?: NodeJS.ProcessEnv }> = [];
  const runner: Runner = async (argv, cwd, _timeout, env) => {
    calls.push({ argv, cwd, env });
    return output;
  };
  return { runner, calls };
}

const spawnRequest = {
  task: {
    id: "t1",
    title: "x",
    description: "",
    acceptance: "y",
    filesAllowed: ["a.txt"],
    role: "impl_hard" as const,
    difficulty: "medium" as const,
    branch: "factory/rt/t1",
  },
  worktree: "/tmp/wt",
  role: "impl_hard" as const,
  model: "sonnet",
  prompt: "haz la tarea",
  timeoutMs: 1000,
};

test("headless está apagado por defecto en Claude y Codex", async () => {
  const claude = new ClaudeCodeAdapter({ env: {} });
  const codex = new CodexAdapter({ env: {} });
  assert.equal(claude.capabilities().headlessEnabled, false);
  assert.equal(codex.capabilities().headlessEnabled, false);
  await assert.rejects(() => claude.spawn(spawnRequest), /Headless deshabilitado/);
});

test("claude -p usa la suscripción: sin --bare y sin ANTHROPIC_API_KEY en el hijo", async () => {
  const { runner, calls } = recordingRunner(result({ stdout: '{"result":"ok"}' }));
  const adapter = new ClaudeCodeAdapter({
    runner,
    env: { FACTORY_HEADLESS_CLAUDE: "1", ANTHROPIC_API_KEY: "sk-test", PATH: "/usr/bin" },
  });
  const out = await adapter.spawn(spawnRequest);
  assert.equal(out.limit, null);
  const argv = calls[0]!.argv;
  assert.equal(argv[0], "claude");
  assert.ok(argv.includes("-p"));
  assert.ok(!argv.includes("--bare"));
  assert.deepEqual(argv.slice(argv.indexOf("--model"), argv.indexOf("--model") + 2), ["--model", "sonnet"]);
  assert.equal(calls[0]!.env?.ANTHROPIC_API_KEY, undefined);
  assert.equal(calls[0]!.env?.PATH, "/usr/bin");
  assert.equal(calls[0]!.cwd, "/tmp/wt");
});

test("codex exec en el worktree con sandbox workspace-write y detección de límite", async () => {
  const { runner, calls } = recordingRunner(
    result({ exitCode: 1, stderr: "You've hit your usage limit. Try again in 3 hours." }),
  );
  const adapter = new CodexAdapter({ runner, env: { FACTORY_HEADLESS_CODEX: "1" } });
  const out = await adapter.spawn({ ...spawnRequest, model: "gpt-6.1-terra" });
  assert.deepEqual(calls[0]!.argv.slice(0, 7), ["codex", "exec", "-C", "/tmp/wt", "-s", "workspace-write", "--json"]);
  assert.equal(out.limit?.kind, "usage_window");
  assert.ok(out.limit?.resumeAt);
  assert.equal(out.argv.at(-1), "<prompt>");
});

test("opencode headless exige config aislada y nunca la de producción", async () => {
  assert.throws(() => assertIsolatedOpencode({}), /aislado/);
  assert.throws(
    () => assertIsolatedOpencode({ OPENCODE_CONFIG_DIR: `${process.env.HOME}/.config/opencode` }),
    /producción/,
  );
  assertIsolatedOpencode({ OPENCODE_CONFIG_DIR: "/tmp/isolated" });
  const { runner, calls } = recordingRunner(result());
  const adapter = new OpencodeAdapter({ runner, env: { FACTORY_HEADLESS_OPENCODE: "1", OPENCODE_CONFIG_DIR: "/tmp/iso" } });
  await adapter.spawn({ ...spawnRequest, model: "opencode-go/glm-5.3-flash" });
  assert.ok(calls[0]!.argv.includes("--standalone"));
});

test("adaptador falso emite señales de límite sin gastar cupo", async () => {
  const fake = new FakeAdapter([
    { exitCode: 1, output: "Error 429: rate limit exceeded" },
    { exitCode: 2, output: "5-hour limit reached ∙ resets 11pm" },
    { exitCode: 1, output: "segfault" },
  ]);
  assert.equal((await fake.spawn(spawnRequest)).limit?.kind, "rate_limit");
  const second = await fake.spawn(spawnRequest);
  assert.equal(second.limit?.kind, "usage_window");
  assert.ok(second.limit?.resumeAt);
  assert.equal((await fake.spawn(spawnRequest)).limit, null);
  assert.equal(fake.calls.length, 3);
});

test("extractAgentText entiende las salidas estructuradas de claude, codex y opencode", async () => {
  const { extractAgentText } = await import("./adapters.js");
  assert.equal(extractAgentText('{"type":"result","result":"Todo bien\\nVEREDICTO: approved","is_error":false}'), "Todo bien\nVEREDICTO: approved");
  const codex = [
    '{"type":"thread.started"}',
    '{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"ls"}}',
    '{"type":"item.completed","item":{"id":"item_4","type":"agent_message","text":"Sin hallazgos.\\nVEREDICTO: approved"}}',
    "Reading additional input from stdin...",
  ].join("\n");
  assert.equal(extractAgentText(codex), "Sin hallazgos.\nVEREDICTO: approved");
  assert.equal(extractAgentText('{"type":"text","part":{"type":"text","text":"hecho"}}'), "hecho");
  assert.equal(extractAgentText("texto plano"), "texto plano");
});

test("parsePlanWave toma el último bloque json y valida rol, dificultad y archivos", async () => {
  const { parsePlanWave } = await import("./cli.js");
  const md = [
    "# Plan", "```json", '[{"id":"X","title":"viejo","role":"impl_hard","files":["a"]}]', "```",
    "texto", "```json",
    '[{"id":"F1-01","title":"Tests de pedidos","role":"impl_repetitive","difficulty":"easy","files":["tests/x.py"],"acceptance":"pytest verde","depends":[],"description":"d"},',
    ' {"id":"F1-02","title":"Permisos","role":"impl_hard","difficulty":"hard","files":["app/a.py"],"acceptance":"ok","depends":["F1-01"]}]',
    "```",
  ].join("\n");
  const wave = parsePlanWave(md);
  assert.deepEqual(wave.map((t) => t.id), ["F1-01", "F1-02"]);
  assert.deepEqual(wave[1]!.depends, ["F1-01"]);
  assert.throws(() => parsePlanWave('```json\n[{"id":"a","role":"hacker","files":["x"]}]\n```'), /rol no válido/);
  assert.throws(() => parsePlanWave('```json\n[{"id":"a","role":"impl_hard","files":[]}]\n```'), /sin archivos/);
});

test("límites: solo con exit≠0 y nunca desde salidas de herramientas (falso positivo real del 17-11)", async () => {
  const { limitText, opencodeWorkerEnv } = await import("./adapters.js");
  const toolOutput = '{"type":"tool_use","part":{"state":{"output":"la auditoría habla de rate limit y quota"}}}';
  // Éxito con texto de límite en una herramienta → no es límite.
  const ok = new FakeAdapter([{ exitCode: 0, output: `${toolOutput}\nhecho` }]);
  assert.equal((await ok.spawn(spawnRequest)).limit, null);
  // Fallo cuyo error no es de límite, aunque una herramienta mencione «rate limit» → no es límite.
  assert.equal(detectLimitSignal(limitText({ stdout: toolOutput + '\n{"type":"error","message":"boom"}', stderr: "", error: null }), 1, NOW), null);
  // Error estructurado real → límite.
  const text = limitText({ stdout: '{"type":"turn.failed","error":{"message":"You\'ve hit your usage limit. Try again in 2 hours."}}', stderr: "", error: null });
  assert.equal(detectLimitSignal(text, 1, NOW)?.kind, "usage_window");
  const claudeJson = limitText({ stdout: '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Claude AI usage limit reached|1763402400"}', stderr: "", error: null });
  assert.equal(detectLimitSignal(claudeJson, 1, NOW)?.kind, "usage_window");
  // El aislamiento del worker solo afecta al hijo.
  const env = opencodeWorkerEnv({ FACTORY_OPENCODE_WORKER_HOME: "/tmp/w", PATH: "/usr/bin" });
  assert.equal(env.XDG_CONFIG_HOME, "/tmp/w/config");
  assert.equal(env.OPENCODE_CONFIG_DIR, "/tmp/w/config");
  assert.equal(env.PATH, "/usr/bin");
});

test("límite real de modelo gratuito (17-11, glm free): por modelo y espera corta estimada", () => {
  const observed =
    '{"type":"error","error":{"type":"provider.free-limit","message":"Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.","status":429}}';
  const signal = detectLimitSignal(observed, 1, NOW);
  assert.equal(signal?.kind, "free_limit");
  const state = applyLimitSignal(initialState("opencode", quotaGroup({ runtime: "opencode", model: "opencode/glm-5.3-flash-free" }), NOW), signal!, NOW);
  assert.equal(state.group, "opencode/glm-5.3-flash-free");
  assert.equal(state.source, "estimated");
  assert.equal(state.resumeAt?.getTime(), NOW.getTime() + 10 * 60_000);
  // El siguiente free sigue disponible.
  const decision = decide({
    task: { role: "impl_repetitive", difficulty: "easy", runtimePreference: [] },
    freeModels: ["opencode/glm-5.3-flash-free", "opencode/mimo-v2.6-flash-free"],
    states: states([cooling("opencode", "deepseek"), cooling("opencode", "opencode-go"), state]),
    now: NOW,
  });
  assert.equal(decision.action === "assign" && decision.target.model, "opencode/mimo-v2.6-flash-free");
});

test("límite real de Claude Code (17-11 15:00): «resets 6:10pm», no la caducidad de la credencial", async () => {
  const { limitText } = await import("./adapters.js");
  const observed =
    '{"type":"result","subtype":"success","is_error":true,"result":"You\'ve hit your 5-hour limit · resets 6:10pm (America/Bogota)","credential_expires_at":"2026-12-15T11:04:27.637Z"}';
  const now = new Date(2026, 10, 17, 15, 0, 18);
  const raw = detectLimitSignal(observed, 1, now);
  assert.equal(raw?.kind, "usage_window");
  assert.equal(raw?.resumeAt?.getHours(), 18);
  assert.equal(raw?.resumeAt?.getMinutes(), 10);
  assert.equal(raw?.resumeAt?.getDate(), 17);
  const viaText = detectLimitSignal(limitText({ stdout: observed, stderr: "", error: null }), 1, now);
  assert.equal(viaText?.resumeAt?.getTime(), raw?.resumeAt?.getTime());
});

test("claude -p recibe la lista cerrada de comandos de prueba y el prompt tras «--»", async () => {
  const { runner, calls } = recordingRunner(result({ stdout: '{"result":"ok"}' }));
  const adapter = new ClaudeCodeAdapter({ runner, env: { FACTORY_HEADLESS_CLAUDE: "1" } });
  await adapter.spawn(spawnRequest);
  const argv = calls[0]!.argv;
  const i = argv.indexOf("--allowedTools");
  assert.ok(i > 0);
  assert.ok(argv.includes("Bash(*/.venv/bin/pytest *)"));
  assert.equal(argv.at(-2), "--");
  assert.equal(argv.at(-1), "haz la tarea");
  assert.ok(!argv.some((a) => a === "Bash" || a === "Bash(*)"), "nunca Bash sin restricción");
});

// --- DeepSeek directo: horario, familia y presupuesto ---------------------

const PEAK = new Date("2026-11-17T20:00:00-05:00");
const DEEPSEEK_ONLY = ["opencode:offpeak:deepseek"];
const BUDGET = { spentUsd: 0, budgetUsd: 10, warnUsd: 5, unknownRuns: 0 };

test("DeepSeek off-peak es primero en repetitivas y seguridad; en peak pasa a Go", () => {
  for (const role of ["impl_repetitive", "security_qa"] as const) {
    const task = { role, difficulty: "medium" as const, runtimePreference: [] };
    const offpeak = decide({ task, freeModels: [], states: states([]), now: NOW });
    assert.equal(offpeak.action === "assign" && offpeak.target.model, DEFAULT_DEEPSEEK_MODEL, role);
    const peak = decide({ task, freeModels: [], states: states([]), now: PEAK });
    assert.equal(peak.action === "assign" && quotaGroup(peak.target), "opencode-go", role);
  }
});

test("sin alternativa, aparca hasta off-peak; un modelo directo explícito tampoco elude horario", () => {
  for (const runtimePreference of [DEEPSEEK_ONLY, [`opencode:${DEFAULT_DEEPSEEK_MODEL}`]]) {
    const task = { role: "impl_repetitive" as const, difficulty: "easy" as const, runtimePreference };
    const parked = decide({ task, freeModels: [], states: states([]), now: PEAK });
    assert.equal(parked.action, "park");
    assert.equal(parked.action === "park" && parked.resumeAt?.toISOString(), "2026-11-18T04:00:00.000Z");
    assert.ok(parked.action === "park" && parked.skipped.some((reason) => reason.includes("peak de Colombia")));
    const resumed = decide({ task, freeModels: [], states: states([]), now: new Date("2026-11-17T23:00:00-05:00") });
    assert.equal(resumed.action, "assign");
  }
});

test("aparcado DeepSeek combina fin de cuota y horario de la siguiente madrugada", () => {
  const resumeAt = new Date("2026-11-18T02:00:00-05:00");
  const task = { role: "impl_repetitive" as const, difficulty: "easy" as const, runtimePreference: DEEPSEEK_ONLY };
  for (const now of [NOW, PEAK]) {
    const state: RuntimeState = { ...initialState("opencode", "deepseek", now), status: "cooling_down", resumeAt };
    const decision = decide({ task, freeModels: [], states: states([state]), now });
    assert.equal(decision.action === "park" && decision.resumeAt?.toISOString(), "2026-11-18T10:00:00.000Z");
  }
});

test("trabajo difícil de implementación, arquitectura o revisión nunca baja a DeepSeek directo", () => {
  for (const role of ["impl_hard", "architecture", "review"] as const) {
    const task = { role, difficulty: "hard" as const, runtimePreference: DEEPSEEK_ONLY };
    const decision = decide({ task, freeModels: [], states: states([]), now: NOW });
    assert.equal(decision.action, "park", role);
    assert.equal(decision.action === "park" && decision.resumeAt, null);
  }
});

test("revisión filtra la familia DeepSeek y solo marca broken si se permite la misma familia", () => {
  const task = { role: "review" as const, difficulty: "medium" as const, runtimePreference: [...DEEPSEEK_ONLY, "opencode:opencode-go/glm-5.3-flash"] };
  const ok = decide({ task, freeModels: [], states: states([]), now: NOW, authorFamily: "deepseek" });
  assert.equal(ok.action === "assign" && ok.target.model, "opencode-go/glm-5.3-flash");
  assert.equal(ok.action === "assign" && ok.independence, "ok");
  const blocked = decide({ task: { ...task, runtimePreference: DEEPSEEK_ONLY }, freeModels: [], states: states([]), now: NOW, authorFamily: "deepseek" });
  assert.equal(blocked.action === "park" && blocked.resumeAt, null, "sin otra familia ni hora de vuelta: requiere al dueño");
  assert.match(blocked.action === "park" ? blocked.reason : "", /allowSameFamilyAudit/);
  const broken = decide({ task: { ...task, runtimePreference: DEEPSEEK_ONLY }, freeModels: [], states: states([]), now: NOW, authorFamily: "deepseek", allowSameFamily: true });
  assert.equal(broken.action === "assign" && broken.independence, "broken");
  const peak = decide({ task: { ...task, runtimePreference: DEEPSEEK_ONLY }, freeModels: [], states: states([]), now: PEAK, authorFamily: "deepseek" });
  assert.equal(peak.action, "park");
  // El off-peak de DeepSeek no sirve a una revisión de DeepSeek: sin hora falsa.
  assert.equal(peak.action === "park" && peak.resumeAt, null);
  assert.match(peak.action === "park" ? peak.reason : "", /de la familia del autor.*allowSameFamilyAudit/);
  const peakAllowed = decide({ task: { ...task, runtimePreference: DEEPSEEK_ONLY }, freeModels: [], states: states([]), now: PEAK, authorFamily: "deepseek", allowSameFamily: true });
  assert.ok(peakAllowed.action === "park" && peakAllowed.resumeAt, "con la misma familia permitida, espera al off-peak");
});

test("modelo DeepSeek configurable conserva grupo, familia y restricción off-peak", () => {
  assert.equal(deepseekModelFromEnv({}), DEFAULT_DEEPSEEK_MODEL);
  const model = deepseekModelFromEnv({ FACTORY_DEEPSEEK_MODEL: "deepseek/custom-catalog-id" });
  const [target] = expandChain(DEEPSEEK_ONLY, [], model);
  assert.deepEqual(target, { runtime: "opencode", model, offPeakOnly: true });
  assert.equal(targetFamily(target!), "deepseek");
  assert.equal(quotaGroup(target!), "deepseek");
  assert.throws(() => deepseekModelFromEnv({ FACTORY_DEEPSEEK_MODEL: "opencode-go/wrong-provider" }), /deepseek/);
  const decision = decide({ task: { role: "impl_repetitive", difficulty: "easy", runtimePreference: DEEPSEEK_ONLY }, freeModels: [], states: states([]), now: NOW, deepseekModel: model });
  assert.equal(decision.action === "assign" && decision.target.model, model);
});

test("presupuesto USD: defaults 10/5, reducción admitida y máximo autorizado inamovible", () => {
  assert.deepEqual(deepseekBudgetFromEnv({}), { budgetUsd: 10, warnUsd: 5 });
  assert.deepEqual(deepseekBudgetFromEnv({ FACTORY_DEEPSEEK_BUDGET_USD: "3", FACTORY_DEEPSEEK_WARN_USD: "2" }), { budgetUsd: 3, warnUsd: 2 });
  assert.deepEqual(deepseekBudgetFromEnv({ FACTORY_DEEPSEEK_BUDGET_USD: "3" }), { budgetUsd: 3, warnUsd: 3 });
  assert.deepEqual(deepseekBudgetFromEnv({ FACTORY_DEEPSEEK_BUDGET_USD: "0" }), { budgetUsd: 0, warnUsd: 0 });
  for (const value of ["10.01", "-1", "NaN", "", "Infinity"]) {
    assert.throws(() => deepseekBudgetFromEnv({ FACTORY_DEEPSEEK_BUDGET_USD: value }));
  }
  assert.throws(() => deepseekBudgetFromEnv({ FACTORY_DEEPSEEK_WARN_USD: "-1" }));
});

test("presupuesto USD: aviso en 5, disabled desde 10 o coste desconocido, sin reinicio por ventanas", () => {
  const state = initialState("opencode", "deepseek", NOW);
  const later = new Date(NOW.getTime() + 2 * WINDOW_MS);
  assert.equal(applyDeepseekBudget(state, { ...BUDGET, spentUsd: 4.99 }, NOW).status, "available");
  const warned = applyDeepseekBudget(state, { ...BUDGET, spentUsd: 5 }, NOW);
  assert.equal(warned.status, "near_limit");
  assert.match(warned.note!, /estimación local/);
  assert.equal(applyDeepseekBudget(effectiveState(warned, later), { ...BUDGET, spentUsd: 5 }, later).status, "near_limit");
  for (const spentUsd of [10, 10.25]) {
    const disabled = applyDeepseekBudget(state, { ...BUDGET, spentUsd }, NOW);
    assert.equal(disabled.status, "disabled");
    assert.match(disabled.note!, /tope/);
    assert.equal(effectiveState(disabled, later).status, "disabled");
  }
  assert.equal(applyDeepseekBudget(state, { ...BUDGET, unknownRuns: 1 }, NOW).status, "disabled");
  const go = initialState("opencode", "opencode-go", NOW);
  assert.equal(applyDeepseekBudget(go, { ...BUDGET, spentUsd: 10 }, NOW), go);
});

test("decide aplica presupuesto después de estado efectivo: aviso admite respaldo, tope/unknown no", () => {
  const task = { role: "impl_repetitive" as const, difficulty: "easy" as const, runtimePreference: DEEPSEEK_ONLY };
  const warned = decide({ task, freeModels: [], states: states([]), now: NOW, deepseekBudget: { ...BUDGET, spentUsd: 5 } });
  assert.equal(warned.action, "assign");
  assert.ok(warned.action === "assign" && warned.warnings.length > 0);
  for (const deepseekBudget of [{ ...BUDGET, spentUsd: 10 }, { ...BUDGET, unknownRuns: 1 }]) {
    for (const now of [NOW, PEAK]) {
      const decision = decide({ task, freeModels: [], states: states([]), now, deepseekBudget });
      assert.equal(decision.action, "park");
      assert.equal(decision.action === "park" && decision.resumeAt, null);
    }
    const fallback = decide({ task: { ...task, runtimePreference: [] }, freeModels: [], states: states([]), now: NOW, deepseekBudget });
    assert.equal(fallback.action === "assign" && quotaGroup(fallback.target), "opencode-go");
  }
});

// --- JSONL sintético: no es una captura exitosa del CLI --------------------

async function syntheticCostFixture(): Promise<string> {
  // npm test se ejecuta desde plugins/factory; tsc no copia los fixtures.
  return readFile(resolve(process.cwd(), "../../tools/factory/runtimes/fixtures/opencode-step-finish-synthetic.jsonl"), "utf8");
}

test("coste JSONL sintético: suma pasos y deduplica IDs; no suma costes en texto o tools", async () => {
  const fixture = await syntheticCostFixture();
  assert.ok(Math.abs(extractOpencodeCost(fixture)! - 0.00035) < 1e-12);
  assert.equal(extractOpencodeCost('{"type":"step_finish","part":{"type":"step-finish","id":"zero","cost":0}}'), 0);
});

test("coste JSONL inválido o ausente nunca se confunde con coste cero", () => {
  for (const output of [
    "", "texto sin eventos", '{"type":"text","part":{"type":"text","text":"cost: 0"}}',
    '{"type":"tool_use","part":{"type":"tool","cost":99,"state":{"output":"cost 7"}}}',
    '{"type":"step_finish","part":{"type":"step-finish"}}',
    '{"type":"step_finish","part":{"type":"step-finish","cost":-1}}',
    '{"type":"step_finish","part":{"type":"step-finish","cost":"0.2"}}',
    '{"type":"step_finish","part":{"type":"step-finish","cost":null}}',
    '{"type":"step_finish","part":{"type":"step-finish","cost":1e999}}',
    '{"type":"step_finish","part":{"type":"step-finish","cost":0.3}}\n{"type":',
  ]) assert.equal(extractOpencodeCost(output), null, output);
});

test("OpencodeAdapter extrae coste exclusivamente de stdout y descarta capturas truncadas", async () => {
  const fixture = await syntheticCostFixture();
  const env = { FACTORY_HEADLESS_OPENCODE: "1", OPENCODE_CONFIG_DIR: "/tmp/deepseek-test-config" };
  const adapter = new OpencodeAdapter({ env, runner: async () => result({ stdout: fixture, stderr: '{"type":"step_finish","part":{"type":"step-finish","cost":123}}' }) });
  const output = await adapter.spawn({ ...spawnRequest, model: DEFAULT_DEEPSEEK_MODEL });
  assert.ok(Math.abs(output.costUsd! - 0.00035) < 1e-12);
  const truncated = new OpencodeAdapter({ env, runner: async () => result({ stdout: fixture, captureTruncated: true }) });
  assert.equal((await truncated.spawn({ ...spawnRequest, model: DEFAULT_DEEPSEEK_MODEL })).costUsd, null);
  const stderrOnly = new OpencodeAdapter({ env, runner: async () => result({ stderr: fixture }) });
  assert.equal((await stderrOnly.spawn({ ...spawnRequest, model: DEFAULT_DEEPSEEK_MODEL })).costUsd, null);
  for (const incomplete of [{ timedOut: true }, { cancelled: true }, { error: "interrumpido" }, { exitCode: 1 }]) {
    const adapter = new OpencodeAdapter({ env, runner: async () => result({ stdout: fixture, ...incomplete }) });
    assert.equal((await adapter.spawn({ ...spawnRequest, model: DEFAULT_DEEPSEEK_MODEL })).costUsd, null);
  }
});

test("error real del CLI aislado no se interpreta como ejecución gratis", async () => {
  const fixture = await readFile(resolve(process.cwd(), "../../tools/factory/runtimes/fixtures/opencode-free-real-error.jsonl"), "utf8");
  assert.equal(extractOpencodeCost(fixture), null);
  assert.equal(extractOpencodeCost('{"type":"step_finish","part":{"type":"step-finish","cost":0.2}}\n' + fixture), null);
});

test("DeepSeek directo exige servidor privado aunque exista FACTORY_OPENCODE_SERVER", async () => {
  const onlyServer = new OpencodeAdapter({ env: { FACTORY_HEADLESS_OPENCODE: "1", FACTORY_OPENCODE_SERVER: "http://localhost:9999" } });
  await assert.rejects(() => onlyServer.spawn({ ...spawnRequest, model: DEFAULT_DEEPSEEK_MODEL }), /OPENCODE_CONFIG_DIR aislado/);
  const { runner, calls } = recordingRunner(result({ stdout: '{"type":"step_finish","part":{"type":"step-finish","cost":0}}' }));
  const isolated = new OpencodeAdapter({ runner, env: {
    FACTORY_HEADLESS_OPENCODE: "1", FACTORY_OPENCODE_SERVER: "http://localhost:9999", OPENCODE_CONFIG_DIR: "/tmp/private-deepseek",
  } });
  await isolated.spawn({ ...spawnRequest, model: DEFAULT_DEEPSEEK_MODEL });
  assert.ok(calls[0]!.argv.includes("--standalone"));
  assert.ok(!calls[0]!.argv.includes("--server"));
  assert.equal(calls[0]!.env?.FACTORY_OPENCODE_SERVER, undefined);
});

test("privacidad: una tarea sensible nunca va a modelos gratuitos (entrenan con los datos)", () => {
  const task = { role: "impl_repetitive" as const, difficulty: "easy" as const, runtimePreference: ["opencode:free:*"] };
  const free = ["opencode/mimo-v2.6-flash-free"];
  const normal = decide({ task, freeModels: free, states: states([]), now: NOW });
  assert.equal(normal.action === "assign" && normal.target.model, "opencode/mimo-v2.6-flash-free");
  const sensitive = decide({ task, freeModels: free, states: states([]), now: NOW, sensitive: true });
  assert.equal(sensitive.action, "park");
  assert.ok(sensitive.action === "park" && sensitive.skipped.some((r) => r.includes("entrenar")));
});

test("coste de opencode: salida real capturada el 17-11 (step_finish con part.cost) se lee como 0 USD", async () => {
  const { readFile } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  const { extractOpencodeCost } = await import("./adapters.js");
  // npm test se ejecuta desde plugins/factory; tsc no copia los fixtures.
  const real = await readFile(resolve(process.cwd(), "../../tools/factory/runtimes/fixtures/opencode-step-finish-real.jsonl"), "utf8");
  assert.match(real, /"type":\s*"step_finish"/);
  assert.equal(extractOpencodeCost(real), 0);
});

test("codex exec guarda el mensaje final con -o y se añade a la salida aunque el JSONL se trunque", async () => {
  const { writeFileSync } = await import("node:fs");
  const calls: Array<readonly string[]> = [];
  const runner: Runner = async (argv) => {
    calls.push(argv);
    const out = argv[argv.indexOf("-o") + 1]!;
    writeFileSync(out, "Hallazgos…\nVEREDICTO: changes_requested");
    return result({ stdout: '{"type":"item.started"}', captureTruncated: true });
  };
  const adapter = new CodexAdapter({ runner, env: { FACTORY_HEADLESS_CODEX: "1" } });
  const out = await adapter.spawn(spawnRequest);
  assert.ok(calls[0]!.includes("-o"));
  assert.equal(calls[0]!.at(-1), "haz la tarea");
  const { extractAgentText } = await import("./adapters.js");
  assert.match(extractAgentText(out.output), /VEREDICTO: changes_requested$/);
});

test("DeepSeek: una conciliación manual sustituye al coste desconocido de la misma ejecución", async () => {
  const { createMemoryRtStore } = await import("./store.js");
  const { readDeepseekBudget } = await import("./quota.js");
  const store = createMemoryRtStore();
  const task = await store.insertTask({ projectPath: "/p", title: "t", description: "", role: "impl_repetitive", difficulty: "easy", acceptance: "a", filesAllowed: ["a"], runtimePreference: [], dependsOn: [], baseRef: "main" });
  const ev = (detail: Record<string, unknown>, kind = "spend") => store.addEvent({ taskId: task.id, runtime: "opencode", kind, detail: { group: "deepseek", ...detail } });
  await ev({ execution_id: "x1" }, "spend_pending");
  await ev({ execution_id: "x1", cost_usd: null });
  assert.equal((await readDeepseekBudget(store, {})).unknownRuns, 1);
  await ev({ execution_id: "x1", cost_usd: 0, source: "manual-reconcile" });
  const budget = await readDeepseekBudget(store, {});
  assert.equal(budget.unknownRuns, 0);
  assert.equal(budget.spentUsd, 0);
});

test("orderPlanWave: dependencias internas primero, externas aparte; IDs repetidos y ciclos se rechazan", async () => {
  const { orderPlanWave } = await import("./cli.js");
  const task = (id: string, depends: string[] = []) => ({
    id, title: id, role: "impl_hard" as const, difficulty: "medium" as const, files: [`src/${id}`], acceptance: "ok", depends, description: "", prefer: [],
  });
  const { ordered, external } = orderPlanWave([task("B", ["A", "F0-02"]), task("A"), task("C", ["B"])]);
  assert.deepEqual(ordered.map((item) => item.id), ["A", "B", "C"], "B ya no pierde su dependencia en A aunque aparezca antes");
  assert.deepEqual(external, ["F0-02"]);
  assert.throws(() => orderPlanWave([task("A"), task("A")]), /ID repetido/);
  assert.throws(() => orderPlanWave([task("A", ["B"]), task("B", ["A"])]), /Ciclo/);
});

test("detectInstalledRuntimes: solo los CLI presentes en el PATH", async () => {
  const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { detectInstalledRuntimes } = await import("./adapters.js");
  const dir = mkdtempSync(join(tmpdir(), "factory-path-"));
  try {
    writeFileSync(join(dir, "codex"), "#!/bin/sh\n");
    chmodSync(join(dir, "codex"), 0o755);
    assert.deepEqual(detectInstalledRuntimes({ PATH: dir }), ["codex"]);
    assert.deepEqual(detectInstalledRuntimes({ PATH: "" }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
