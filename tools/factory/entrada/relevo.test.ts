import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { elegirAgente, geminiConCupo, parseUsoAntigravity, respaldoAntigravityDisponible, type CuotaAntigravity } from "./agentes.js";
import { cerrar, elegirRelevo, entrar, lineaCuota } from "./cli.js";
import { nuevoProyecto } from "./registro.js";
import {
  dirTranscriptsClaude,
  encabezadoRelevo,
  excluirTrasLimite,
  LectorTranscripts,
  limiteAntigravity,
  limiteEnLinea,
  opcionesRelevo,
  registroRelevos,
  respuestaRelevo,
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
  assert.deepEqual(excluirTrasLimite(limite, false), ["claude"]);
  assert.deepEqual(excluirTrasLimite(limite, true).sort(), ["claude", "opencode"], "un proyecto cliente nunca va a OpenCode");
  const agy = { ...limite, agente: "antigravity" as const, transcript: null };
  assert.deepEqual(excluirTrasLimite(agy, false), ["antigravity"], "Gemini agotado no vuelve a abrir Antigravity solo");
  const texto = encabezadoRelevo(limite, new Date("2026-12-09T00:53:00Z"));
  assert.match(texto, /RELEVO AUTOMÁTICO: Claude Code se quedó sin cupo a las 19:53 \(se renueva 10:40pm\)/);
  assert.match(texto, /\/t\/s\.jsonl/);
});

test("relevo: opciones para elegir tras agotarse Gemini (09-12: dejaba al dueño en Antigravity)", () => {
  const bin = carpeta();
  for (const b of ["agy", "claude", "codex", "opencode"]) {
    writeFileSync(join(bin, b), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, b), 0o755);
  }
  const env = { HOME: carpeta(), FACTORY_HOME: carpeta(), PATH: bin } as NodeJS.ProcessEnv;
  const cuota = (gemini: number, otros: number): CuotaAntigravity[] => [
    { grupo: "Gemini Models", ventana: "Weekly Limit Remaining", restante: gemini, renueva: "2026-12-13T00:15:28Z" },
    { grupo: "Claude and GPT models", ventana: "Weekly Limit Remaining", restante: otros, renueva: "2026-12-13T20:09:38Z" },
  ];
  const gemini = { agente: "antigravity" as const, mensaje: "Gemini sin cupo (Weekly Limit Remaining)", renueva: null, transcript: null };
  const excluir = excluirTrasLimite(gemini, false);
  const etiquetas = (o: { etiqueta: string }[]) => o.map((x) => x.etiqueta);

  // Respaldo con cupo: se ofrece, pero al final; lo recomendado es otra CLI.
  const conRespaldo = opcionesRelevo(gemini, null, cuota(0, 40), excluir, env);
  assert.deepEqual(etiquetas(conRespaldo), ["Codex", "Claude Code", "OpenCode", "Antigravity con claude-opus-5-5-high (cupo aparte de Antigravity)"]);
  assert.deepEqual(conRespaldo.at(-1), { agente: "antigravity", modelo: "claude-opus-5-5-high", etiqueta: conRespaldo.at(-1)!.etiqueta });
  // Respaldo agotado (como el 09-12) o sin datos de cupo: Antigravity no aparece.
  assert.ok(!opcionesRelevo(gemini, null, cuota(0, 0), excluir, env).some((o) => o.agente === "antigravity"));
  assert.ok(!opcionesRelevo(gemini, null, [], excluir, env).some((o) => o.agente === "antigravity"), "cupo ilegible no es «Gemini disponible»");
  // Agotado el respaldo, no se vuelve a ofrecer.
  const respaldo = { ...gemini, mensaje: "Antigravity sin cupo para claude-opus-5-5-high" };
  assert.ok(!opcionesRelevo(respaldo, "claude-opus-5-5-high", cuota(0, 40), excluirTrasLimite(respaldo, false), env).some((o) => o.agente === "antigravity"));
  // Proyecto cliente: sin OpenCode.
  assert.ok(!opcionesRelevo(gemini, null, cuota(0, 0), excluirTrasLimite(gemini, true), env).some((o) => o.agente === "opencode"));
  // Si se agota Claude y Gemini tiene cupo, Gemini es la recomendada (orden por defecto).
  const claude = { agente: "claude" as const, mensaje: "x", renueva: null, transcript: null };
  assert.deepEqual(etiquetas(opcionesRelevo(claude, null, cuota(50, 40), excluirTrasLimite(claude, false), env)), ["Antigravity con Gemini", "Codex", "OpenCode"]);
  // El orquestador fijado por el dueño va primero.
  writeFileSync(join(env.FACTORY_HOME!, "agentes.json"), JSON.stringify({ orquestador: "claude" }));
  assert.equal(opcionesRelevo(gemini, null, cuota(0, 0), excluir, env)[0]!.agente, "claude");
});

test("relevo: cupos parciales o ilegibles no confirman Gemini ni el respaldo", () => {
  const cuota = parseUsoAntigravity(
    [
      "Gemini Models\tWeekly Limit Remaining\tN/A\t2026-12-13T00:15:28Z",
      "Gemini Models\tFive Hour Limit Remaining\t85%\t2026-12-09T21:18:34Z",
      "Claude and GPT models\tWeekly Limit Remaining\t40%\t2026-12-13T20:09:38Z",
      "Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t",
    ].join("\n"),
  );
  assert.equal(cuota.length, 3, "la ventana «disabled» no aplica y se omite");
  assert.ok(Number.isNaN(cuota[0]!.restante), "N/A queda como desconocido");
  assert.equal(geminiConCupo(cuota), false);
  assert.equal(respaldoAntigravityDisponible(cuota), true, "la ventana disabled no bloquea el respaldo");
  const bin = carpeta();
  for (const b of ["agy", "claude", "codex"]) {
    writeFileSync(join(bin, b), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, b), 0o755);
  }
  const env = { HOME: carpeta(), FACTORY_HOME: carpeta(), PATH: bin } as NodeJS.ProcessEnv;
  const claude = { agente: "claude" as const, mensaje: "x", renueva: null, transcript: null };
  const tras = opcionesRelevo(claude, null, cuota, excluirTrasLimite(claude, false), env);
  assert.ok(!tras.some((o) => o.agente === "antigravity" && o.modelo === null), "Gemini con una ventana ilegible no se recomienda");
  const respaldoIlegible = parseUsoAntigravity(
    ["Gemini Models\tWeekly Limit Remaining\t0%\tx", "Claude and GPT models\tWeekly Limit Remaining\t40%\tx", "Claude and GPT models\tFive Hour Limit Remaining\tN/A\tx"].join("\n"),
  );
  const gemini = { agente: "antigravity" as const, mensaje: "Gemini sin cupo", renueva: null, transcript: null };
  assert.ok(!opcionesRelevo(gemini, null, respaldoIlegible, excluirTrasLimite(gemini, false), env).some((o) => o.agente === "antigravity"), "respaldo con una ventana sin confirmar no se ofrece");
});

test("cupo ilegible: no cierra una sesión en marcha, no recomienda Gemini y se pinta «?»", () => {
  const leer = (filas: string[]) => parseUsoAntigravity(filas.join("\n"));
  const respaldoIlegible = leer(["Claude and GPT models\tWeekly Limit Remaining\t40%\tx", "Claude and GPT models\tFive Hour Limit Remaining\tN/A\tx"]);
  assert.equal(limiteAntigravity(respaldoIlegible, "claude-opus-5-5-high"), null, "N/A no es «sin cupo»: la sesión sigue");
  const respaldoAgotado = leer(["Claude and GPT models\tWeekly Limit Remaining\t0%\tx", "Claude and GPT models\tFive Hour Limit Remaining\tN/A\tx"]);
  assert.equal(limiteAntigravity(respaldoAgotado, "claude-opus-5-5-high")?.mensaje, "Antigravity sin cupo para claude-opus-5-5-high");
  const geminiIlegible = leer(["Gemini Models\tWeekly Limit Remaining\tN/A\tx", "Gemini Models\tFive Hour Limit Remaining\t85%\tx", "Claude and GPT models\tWeekly Limit Remaining\t40%\tx"]);
  assert.equal(limiteAntigravity(geminiIlegible, null), null);
  // Gemini elegido a mano (--modelo): se vigila el cupo de Gemini, no el del respaldo.
  const gemini85 = leer(["Gemini Models\tWeekly Limit Remaining\t85%\tx", "Claude and GPT models\tWeekly Limit Remaining\t0%\tx"]);
  assert.equal(limiteAntigravity(gemini85, "gemini-4-neon-low"), null, "Gemini con cupo no se cierra por el respaldo agotado");
  const gemini0 = leer(["Gemini Models\tWeekly Limit Remaining\t0%\tx", "Claude and GPT models\tWeekly Limit Remaining\t40%\tx"]);
  assert.match(limiteAntigravity(gemini0, "gemini-4-neon-low")?.mensaje ?? "", /Gemini sin cupo/);
  const bin = carpeta();
  for (const b of ["agy", "codex"]) {
    writeFileSync(join(bin, b), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, b), 0o755);
  }
  const env = { HOME: carpeta(), FACTORY_HOME: carpeta(), PATH: bin } as NodeJS.ProcessEnv;
  const eleccion = elegirAgente(geminiIlegible, env)!;
  assert.deepEqual([eleccion.agente, eleccion.modelo], ["antigravity", "claude-opus-5-5-high"], "sin Gemini confirmado, el respaldo confirmado");
  assert.match(eleccion.motivo, /Gemini sin cupo confirmado/);
  assert.equal(elegirAgente(leer(["Gemini Models\tWeekly Limit Remaining\tN/A\tx"]), env)!.agente, "codex");
  assert.equal(lineaCuota(geminiIlegible), "Antigravity — Gemini: Weekly ? · Five Hour 85% | Claude/GPT: Weekly 40%");
});

test("relevo: el respaldo de Antigravity sigue disponible en el segundo eslabón hasta que se agota", () => {
  const bin = carpeta();
  for (const b of ["agy", "codex"]) {
    writeFileSync(join(bin, b), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, b), 0o755);
  }
  const env = { HOME: carpeta(), FACTORY_HOME: carpeta(), PATH: bin } as NodeJS.ProcessEnv;
  const cuota: CuotaAntigravity[] = [
    { grupo: "Gemini Models", ventana: "Weekly Limit Remaining", restante: 0, renueva: "x" },
    { grupo: "Claude and GPT models", ventana: "Weekly Limit Remaining", restante: 40, renueva: "x" },
  ];
  // Cliente: Gemini se agota, el dueño elige Codex; luego Codex se agota.
  const gemini = { agente: "antigravity" as const, mensaje: "Gemini sin cupo", renueva: null, transcript: null };
  const codex = { agente: "codex" as const, mensaje: "x", renueva: null, transcript: null };
  const excluir = excluirTrasLimite(codex, true, excluirTrasLimite(gemini, true));
  assert.deepEqual(
    opcionesRelevo(codex, null, cuota, excluir, env).map((o) => [o.agente, o.modelo]),
    [["antigravity", "claude-opus-5-5-high"]],
    "el respaldo nunca usado sigue en el menú",
  );
  assert.deepEqual(opcionesRelevo(codex, null, cuota, excluir, env, true), [], "si el respaldo ya se agotó en la cadena, no vuelve");
  const respaldo = { ...gemini, mensaje: "Antigravity sin cupo para claude-opus-5-5-high" };
  assert.deepEqual(opcionesRelevo(respaldo, "claude-opus-5-5-high", cuota, excluirTrasLimite(respaldo, true, excluir), env), [], "el respaldo agotado no se vuelve a ofrecer");
  // Antigravity con otro modelo elegido a mano (no el respaldo): el respaldo sigue disponible.
  const otroModelo = { ...gemini, mensaje: "Gemini sin cupo" };
  assert.equal(opcionesRelevo(otroModelo, "gemini-4-neon-low", cuota, excluirTrasLimite(otroModelo, true, excluir), env).at(-1)?.modelo, "claude-opus-5-5-high");
});

test("relevo: menú en terminal — número, inválido, Ctrl+C, Ctrl+D y tiempo vencido", async () => {
  const opciones = [
    { agente: "codex" as const, modelo: null, etiqueta: "Codex" },
    { agente: "claude" as const, modelo: null, etiqueta: "Claude Code" },
  ];
  const terminal = () => {
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    return { input, output, tty: true };
  };
  const env = {} as NodeJS.ProcessEnv;
  let t = terminal();
  let r = elegirRelevo(opciones, env, t);
  t.input.write("x\n");
  // Una persona escribe después de ver la nueva pregunta, no antes.
  await new Promise((ok) => setTimeout(ok, 20));
  t.input.write("2\n");
  assert.equal((await r)?.agente, "claude", "un inválido vuelve a preguntar; luego vale el número");
  t = terminal();
  r = elegirRelevo(opciones, env, t);
  t.input.write("\n");
  assert.equal((await r)?.agente, "codex", "Enter = la recomendada");
  t = terminal();
  r = elegirRelevo(opciones, env, t);
  t.input.write("\x03");
  assert.equal(await r, null, "Ctrl+C cancela, no abre la recomendada");
  t = terminal();
  r = elegirRelevo(opciones, env, t);
  t.input.end();
  assert.equal(await r, null, "Ctrl+D / fin de entrada cancela");
  t = terminal();
  assert.equal((await elegirRelevo(opciones, { FACTORY_RELEVO_ESPERA_S: "0.05" } as NodeJS.ProcessEnv, t))?.agente, "codex", "sin respuesta a tiempo: la recomendada");
  assert.equal(await elegirRelevo(opciones, env, { ...terminal(), tty: false }), null, "sin terminal y sin plazo: no abre nada solo");
  assert.equal((await elegirRelevo(opciones, { FACTORY_RELEVO_ESPERA_S: "1" } as NodeJS.ProcessEnv, { ...terminal(), tty: false }))?.agente, "codex", "sin terminal con plazo configurado: la recomendada");
  t = terminal();
  const r2 = elegirRelevo(opciones, { FACTORY_RELEVO_ESPERA_S: "Infinity" } as NodeJS.ProcessEnv, t);
  await new Promise((ok) => setTimeout(ok, 30));
  t.input.write("2\n");
  assert.equal((await r2)?.agente, "claude", "un plazo enorme no vence al instante");
});

test("relevo: un proyecto cliente nunca entra ni releva a OpenCode", async () => {
  const home = carpeta();
  const ruta = carpeta();
  const bin = carpeta();
  const env = { HOME: home, FACTORY_HOME: carpeta(), FACTORY_BRAIN_DIR: carpeta(), AGENT_SKILLS_HOME: carpeta(), PATH: bin, FACTORY_RELEVO_CADA_MS: "50", FACTORY_RELEVO_GRACIA_MS: "50" } as NodeJS.ProcessEnv;
  const transcript = join(dirTranscriptsClaude(ruta, env), "sesion.jsonl");
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\n/usr/bin/sleep 0.3\n/usr/bin/mkdir -p '${join(transcript, "..")}'\nprintf '%s\\n' '${CLAUDE_LIMITE.replace(/'/g, "'\\''")}' >> '${transcript}'\nexec /usr/bin/sleep 30\n`,
  );
  const marca = join(home, "opencode-abierto");
  writeFileSync(join(bin, "opencode"), `#!/bin/sh\ntouch '${marca}'\nexit 0\n`);
  chmodSync(join(bin, "claude"), 0o755);
  chmodSync(join(bin, "opencode"), 0o755);
  const cliente = nuevoProyecto(ruta, { nombre: "Cliente demo", cliente: true });
  await assert.rejects(entrar(cliente, { agente: "opencode", modo: "nuevo", sinCierre: true }, env, []), /proyectos de cliente/);
  await assert.rejects(cerrar(cliente, "opencode", null, env), /proyectos de cliente/, "el cierre tampoco reanuda sesiones de OpenCode");
  const soloOpencode = { ...env, PATH: carpeta() } as NodeJS.ProcessEnv;
  writeFileSync(join(soloOpencode.PATH!, "opencode"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(soloOpencode.PATH!, "opencode"), 0o755);
  await assert.rejects(entrar(cliente, { modo: "nuevo", sinCierre: true }, soloOpencode, []), /No hay ningún agente/, "la entrada recomendada tampoco elige OpenCode");
  const code = await entrar(cliente, { agente: "claude", modo: "nuevo", sinCierre: true }, env, []);
  assert.equal(typeof code, "number");
  assert.ok(!existsSync(marca), "tras agotarse Claude no se abrió OpenCode");
  const registro = readFileSync(registroRelevos(env), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual([registro.at(-1).de, registro.at(-1).a], ["claude", null]);
});

test("relevo: respuestas al menú", () => {
  assert.equal(respuestaRelevo("", 3), 0, "Enter = la recomendada");
  assert.equal(respuestaRelevo(" 2 ", 3), 1);
  assert.equal(respuestaRelevo("n", 3), null);
  assert.equal(respuestaRelevo("No", 3), null);
  assert.equal(respuestaRelevo("4", 3), "invalida");
  assert.equal(respuestaRelevo("0", 3), "invalida");
  assert.equal(respuestaRelevo("codex", 3), "invalida");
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
    // Sin terminal no hay a quién preguntar: el relevo automático se activa a propósito.
    FACTORY_RELEVO_ESPERA_S: "1",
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
