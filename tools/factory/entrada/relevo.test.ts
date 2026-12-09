import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { CuotaAntigravity } from "./agentes.js";
import { entrar } from "./cli.js";
import { nuevoProyecto } from "./registro.js";
import {
  dirTranscriptsClaude,
  encabezadoRelevo,
  excluirTrasLimite,
  LectorTranscripts,
  limiteAntigravity,
  limiteEnLinea,
  registroRelevos,
  vigilarLimite,
} from "./relevo.js";

const raiz = mkdtempSync(join(tmpdir(), "factory-relevo-"));
after(() => rmSync(raiz, { recursive: true, force: true }));
let n = 0;
const carpeta = (nombre = `d${n++}`) => {
  const dir = join(raiz, nombre);
  mkdirSync(dir, { recursive: true });
  return dir;
};

// Líneas con la forma real de los transcripts (09-12).
const CLAUDE_LIMITE = JSON.stringify({
  type: "assistant",
  isApiErrorMessage: true,
  error: "rate_limit",
  apiError: "usage_limit_reached",
  message: { model: "<synthetic>", content: [{ type: "text", text: "You've hit your 5-hour limit · resets 10:40pm (America/Bogota)" }] },
});
const CLAUDE_SISTEMA = JSON.stringify({ type: "system", subtype: "informational", content: "Usage limit reached · set to continue automatically at 10:40pm" });
const CODEX_LIMITE = JSON.stringify({
  type: "event_msg",
  payload: {
    type: "task_complete",
    error: { message: "You’ve hit your usage limit. Upgrade to Pro, visit the settings or try again at 7:29 PM.", codex_error_info: "usage_limit_exceeded" },
  },
});

test("límites: detecta el error real de cada CLI y no un texto que solo los menciona", () => {
  assert.deepEqual(limiteEnLinea("claude", CLAUDE_LIMITE), { mensaje: "You've hit your 5-hour limit · resets 10:40pm (America/Bogota)", renueva: "10:40pm" });
  assert.equal(limiteEnLinea("claude", CLAUDE_SISTEMA)?.renueva, "10:40pm");
  assert.equal(limiteEnLinea("codex", CODEX_LIMITE)?.renueva, "7:29 PM");
  // Falsos positivos: salida de herramientas, mensajes del usuario o del agente que hablan de límites.
  const tool = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "Usage limit reached · resets 10pm; You've hit your usage limit" }] } });
  const texto = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Si te quedas sin cupo (usage limit reached)…" }] } });
  const codexTexto = JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "usage_limit_exceeded en el código" } });
  assert.equal(limiteEnLinea("claude", tool), null);
  assert.equal(limiteEnLinea("claude", texto), null);
  assert.equal(limiteEnLinea("codex", codexTexto), null);
  assert.equal(limiteEnLinea("claude", "no es json usage limit"), null);
  assert.equal(limiteEnLinea("codex", CLAUDE_LIMITE), null, "cada CLI con su formato");
});

test("transcripts: solo cuenta lo escrito después del lanzamiento", () => {
  const home = carpeta();
  const env = { HOME: home } as NodeJS.ProcessEnv;
  const cwd = "/proyectos/mi.proyecto";
  const dir = dirTranscriptsClaude(cwd, env);
  assert.equal(dir, join(home, ".claude", "projects", "-proyectos-mi-proyecto"));
  mkdirSync(dir, { recursive: true });
  const viejo = join(dir, "vieja.jsonl");
  writeFileSync(viejo, `${CLAUDE_LIMITE}\n`);
  const lector = new LectorTranscripts("claude", cwd, new Date(), env);
  assert.equal(lector.revisar(), null, "un límite de antes del lanzamiento no dispara el relevo");
  appendFileSync(viejo, `${JSON.stringify({ type: "user", message: { content: "hola" } })}\n`);
  assert.equal(lector.revisar(), null);
  // Línea partida en dos escrituras: se recompone.
  const nueva = join(dir, "nueva.jsonl");
  writeFileSync(nueva, CLAUDE_LIMITE.slice(0, 40));
  assert.equal(lector.revisar(), null);
  appendFileSync(nueva, `${CLAUDE_LIMITE.slice(40)}\n`);
  const limite = lector.revisar();
  assert.equal(limite?.agente, "claude");
  assert.equal(limite?.transcript, nueva);
});

test("transcripts de Codex: carpeta del día", () => {
  const home = carpeta();
  const env = { HOME: home } as NodeJS.ProcessEnv;
  const hoy = new Date();
  const dir = join(home, ".codex", "sessions", String(hoy.getFullYear()), String(hoy.getMonth() + 1).padStart(2, "0"), String(hoy.getDate()).padStart(2, "0"));
  mkdirSync(dir, { recursive: true });
  const lector = new LectorTranscripts("codex", "/x", new Date(), env);
  writeFileSync(join(dir, "rollout-a.jsonl"), `${CODEX_LIMITE}\n`);
  assert.equal(lector.revisar()?.renueva, "7:29 PM");
});

test("Antigravity: límite por cupo oficial, con y sin modelo de respaldo", async () => {
  const cuota = (gemini: number, otros: number): CuotaAntigravity[] => [
    { grupo: "Gemini Pro", ventana: "Weekly Limit Remaining", restante: gemini, renueva: "lunes 09:00" },
    { grupo: "Claude/GPT", ventana: "5h Limit Remaining", restante: otros, renueva: "21:00" },
  ];
  assert.equal(limiteAntigravity([], null), null, "sin datos de cupo no se adivina");
  assert.equal(limiteAntigravity(cuota(40, 50), null), null);
  assert.deepEqual(limiteAntigravity(cuota(0, 50), null), {
    agente: "antigravity",
    mensaje: "Gemini sin cupo (Weekly Limit Remaining)",
    renueva: "lunes 09:00",
    transcript: null,
  });
  assert.equal(limiteAntigravity(cuota(0, 50), "claude-opus-5-5-high"), null, "el respaldo aún tiene cupo");
  assert.equal(limiteAntigravity(cuota(0, 0), "claude-opus-5-5-high")?.agente, "antigravity");
  // La vigilancia consulta el cupo y dispara una sola vez.
  const detectado: string[] = [];
  let lecturas = 0;
  const vigilancia = vigilarLimite(
    { agente: "antigravity", cwd: "/x", modelo: null, cadaCupoMs: 10, leerCupo: async () => (++lecturas < 3 ? cuota(10, 50) : cuota(0, 50)) },
    (l) => detectado.push(l.mensaje),
  );
  await new Promise((r) => setTimeout(r, 120));
  vigilancia.parar();
  assert.deepEqual(detectado, ["Gemini sin cupo (Weekly Limit Remaining)"]);
});

test("relevo: a quién excluir y qué le dice al siguiente", () => {
  const limite = { agente: "claude" as const, mensaje: "x", renueva: "10:40pm", transcript: "/t/s.jsonl" };
  assert.deepEqual(excluirTrasLimite(limite, null, false), ["claude"]);
  assert.deepEqual(excluirTrasLimite(limite, null, true).sort(), ["claude", "opencode"], "un proyecto cliente nunca va a OpenCode");
  const agy = { ...limite, agente: "antigravity" as const, transcript: null };
  assert.deepEqual(excluirTrasLimite(agy, null, false), [], "con Gemini agotado aún vale su modelo de respaldo");
  assert.deepEqual(excluirTrasLimite(agy, "claude-opus-5-5-high", false), ["antigravity"]);
  const texto = encabezadoRelevo(limite, new Date("2026-12-09T00:53:00Z"));
  assert.match(texto, /RELEVO AUTOMÁTICO: Claude Code se quedó sin cupo a las 19:53 \(se renueva 10:40pm\)/);
  assert.match(texto, /\/t\/s\.jsonl/);
});

test("de punta a punta: Claude se queda sin cupo y Codex toma el relevo en la misma terminal", async () => {
  const home = carpeta();
  const factory = carpeta();
  const ruta = carpeta();
  const bin = carpeta();
  const env = {
    HOME: home,
    FACTORY_HOME: factory,
    FACTORY_BRAIN_DIR: carpeta(),
    AGENT_SKILLS_HOME: carpeta(),
    PATH: bin,
    FACTORY_RELEVO_CADA_MS: "50",
    FACTORY_RELEVO_GRACIA_MS: "50",
  } as NodeJS.ProcessEnv;
  const transcript = join(dirTranscriptsClaude(ruta, env), "sesion.jsonl");
  // Claude falso: lanza un proceso hijo (como un build), registra el límite como el CLI real
  // y se queda esperando.
  const pidHijo = join(home, "hijo.pid");
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\n/usr/bin/sleep 300 &\necho $! > '${pidHijo}'\n/usr/bin/sleep 0.3\n/usr/bin/mkdir -p '${join(transcript, "..")}'\nprintf '%s\\n' '${CLAUDE_LIMITE.replace(/'/g, "'\\''")}' >> '${transcript}'\nexec /usr/bin/sleep 30\n`,
  );
  // Codex falso: guarda su primer mensaje y sale.
  const argsCodex = join(home, "codex-args.txt");
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsCodex}'\nexit 0\n`);
  chmodSync(join(bin, "claude"), 0o755);
  chmodSync(join(bin, "codex"), 0o755);

  const inicio = Date.now();
  const code = await entrar(nuevoProyecto(ruta, { nombre: "Demo relevo" }), { agente: "claude", modo: "nuevo", sinCierre: true }, env, []);
  assert.equal(code, 0);
  assert.ok(Date.now() - inicio < 15_000, "el Claude agotado se cerró sin esperar sus 30 s");
  assert.ok(existsSync(argsCodex), "Codex se abrió");
  const prompt = readFileSync(argsCodex, "utf8");
  assert.match(prompt, /RELEVO AUTOMÁTICO: Claude Code se quedó sin cupo/);
  assert.match(prompt, /se renueva 10:40pm/);
  assert.ok(prompt.includes(transcript), "el relevo sabe dónde quedó la sesión anterior");
  assert.match(prompt, /Entras al proyecto «Demo relevo»/);
  const registro = readFileSync(registroRelevos(env), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(registro.length, 1);
  assert.equal(registro[0].de, "claude");
  assert.equal(registro[0].a, "codex");
  const hijo = Number(readFileSync(pidHijo, "utf8").trim());
  assert.throws(() => process.kill(hijo, 0), "el proceso que lanzó el agente agotado no quedó huérfano");
});

test("lector: transcript truncado se relee y un carácter UTF-8 partido no se corrompe", () => {
  const home = carpeta();
  const env = { HOME: home } as NodeJS.ProcessEnv;
  const dir = dirTranscriptsClaude("/p", env);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "s.jsonl");
  writeFileSync(file, `${JSON.stringify({ type: "user", message: { content: "x".repeat(200) } })}\n`);
  const lector = new LectorTranscripts("claude", "/p", new Date(0), env);
  writeFileSync(file, "");
  assert.equal(lector.revisar(), null);
  const linea = Buffer.from(`${CLAUDE_LIMITE.replace("5-hour limit", "5-hour límite")}\n`, "utf8");
  const corte = linea.indexOf(Buffer.from("í")) + 1; // en mitad de «í»
  appendFileSync(file, linea.subarray(0, corte));
  assert.equal(lector.revisar(), null);
  appendFileSync(file, linea.subarray(corte));
  assert.match(lector.revisar()?.mensaje ?? "", /límite/);
});

test("descendientes: encuentra el árbol de un proceso", async () => {
  const { spawn } = await import("node:child_process");
  const { descendientes } = await import("./relevo.js");
  const padre = spawn("/bin/sh", ["-c", "/usr/bin/sleep 5 & /usr/bin/sleep 5 & wait"], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 200));
  try {
    assert.ok(descendientes(padre.pid!).length >= 2);
  } finally {
    for (const pid of descendientes(padre.pid!)) process.kill(pid, "SIGKILL");
    padre.kill("SIGKILL");
  }
});
