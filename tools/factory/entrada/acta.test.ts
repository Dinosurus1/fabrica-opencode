import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { armarActa, estadoGit, promptResumen, ultimosMensajes } from "./acta.js";
import { nuevoProyecto } from "./registro.js";

const raiz = mkdtempSync(join(tmpdir(), "factory-acta-"));
after(() => rmSync(raiz, { recursive: true, force: true }));
let n = 0;
const carpeta = () => {
  const d = join(raiz, `d${n++}`);
  mkdirSync(d, { recursive: true });
  return d;
};

const claude = (tipo: "user" | "assistant", texto: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: tipo, message: { content: [{ type: "text", text: texto }] }, ...extra });

test("acta: lee el final de transcripts de Claude Code y de Codex", () => {
  const dir = carpeta();
  const cc = join(dir, "claude.jsonl");
  writeFileSync(
    cc,
    [
      claude("user", "Termina la ola G y promueve"),
      claude("assistant", "Primero integro G1."),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "salida larga" }] } }),
      claude("user", "<system-reminder>aviso</system-reminder>"),
      claude("user", "contexto", { isMeta: true }),
      claude("user", "RELEVO AUTOMÁTICO: …\nEntras al proyecto «Demo» (/p) desde la fábrica del dueño."),
      "no es json",
      claude("assistant", "G1 integrada. Siguiente paso: reanudar la cola."),
      claude("user", "This session is being continued from a previous conversation that ran out of context."),
      "",
    ].join("\n"),
  );
  const m = ultimosMensajes(cc);
  assert.equal(m.pedido, "Termina la ola G y promueve", "los resultados de herramientas y avisos del sistema no son pedidos");
  assert.deepEqual(m.agente, ["Primero integro G1.", "G1 integrada. Siguiente paso: reanudar la cola."]);

  const cx = join(dir, "codex.jsonl");
  writeFileSync(
    cx,
    [
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Revisa la rama" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Reviso." } }),
      JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "VEREDICTO: approved" } }),
    ].join("\n"),
  );
  assert.deepEqual(ultimosMensajes(cx, 1), { pedido: "Revisa la rama", agente: ["VEREDICTO: approved"] });
  // Codex 6.x: response_item/message; las instrucciones y el contexto que inyecta no son pedidos.
  const cx6 = join(dir, "codex6.jsonl");
  const msg = (role: string, tipo: string, text: string) => JSON.stringify({ type: "response_item", payload: { type: "message", role, content: [{ type: tipo, text }] } });
  writeFileSync(
    cx6,
    [
      msg("user", "input_text", "# AGENTS.md instructions for /p"),
      msg("user", "input_text", "<environment_context>…</environment_context>"),
      msg("user", "input_text", "# Tarea G3 · Cablear guardia"),
      msg("assistant", "output_text", "Reviso el HANDOFF."),
      JSON.stringify({ type: "response_item", payload: { type: "agent_message", author: "sub", recipient: "main", content: [{ type: "text", text: "mensaje entre subagentes" }] } }),
      msg("assistant", "output_text", "Faltan los tests del adaptador."),
    ].join("\n"),
  );
  assert.deepEqual(ultimosMensajes(cx6), { pedido: "# Tarea G3 · Cablear guardia", agente: ["Reviso el HANDOFF.", "Faltan los tests del adaptador."] });
  assert.deepEqual(ultimosMensajes(join(dir, "no-existe.jsonl")), { pedido: null, agente: [] });
});

test("acta: solo lee el final y recorta mensajes largos por el principio", () => {
  const dir = carpeta();
  const f = join(dir, "largo.jsonl");
  const relleno = Array.from({ length: 400 }, (_, i) => claude("assistant", `relleno ${i} ${"x".repeat(2000)}`));
  writeFileSync(f, [claude("user", "pedido viejo"), ...relleno, claude("assistant", `${"y".repeat(3000)} SIGUIENTE PASO`)].join("\n"));
  const m = ultimosMensajes(f, 2, 64 * 1024);
  assert.equal(m.pedido, null, "el pedido viejo queda fuera de la ventana leída");
  assert.equal(m.agente.length, 2);
  assert.ok(m.agente[1]!.endsWith("SIGUIENTE PASO"), "se conserva el final, que trae el siguiente paso");
  assert.ok(m.agente[1]!.length <= 1_201);
});

function repo(): string {
  const ruta = carpeta();
  const g = (...args: string[]) => execFileSync("git", ["-C", ruta, ...args], { stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.invalid");
  g("config", "user.name", "Test");
  writeFileSync(join(ruta, "a.txt"), "uno\n");
  g("add", "a.txt");
  g("commit", "-q", "-m", "feat: primer commit");
  writeFileSync(join(ruta, "b.txt"), "dos\n");
  return ruta;
}

test("acta: git, archivos de relevo con su antigüedad, cola y sesión, sin secretos", async () => {
  const ruta = repo();
  writeFileSync(join(ruta, "TRASPASO.md"), "# Relevo\n");
  const viejo = (Date.now() - 3 * 86_400_000) / 1000;
  utimesSync(join(ruta, "TRASPASO.md"), viejo, viejo);
  const t = join(carpeta(), "s.jsonl");
  writeFileSync(t, [claude("user", "sigue con postgres://u:clave-secreta@h/db"), claude("assistant", "Siguiente: tsc y tests.")].join("\n"));
  const home = carpeta();
  const env = { HOME: home, FACTORY_HOME: join(home, "factory"), PATH: process.env.PATH } as NodeJS.ProcessEnv;
  writeFileSync(join(ruta, "AGENTS.md"), "# Reglas\n");
  utimesSync(join(ruta, "AGENTS.md"), viejo, viejo);
  const proyecto = { ...nuevoProyecto(ruta, { nombre: "Demo acta" }), relevo: ["TRASPASO.md", "AGENTS.md"] };
  const acta = await armarActa(proyecto, { agente: "claude", mensaje: "You've hit your limit · resets 7pm", renueva: "7pm", transcript: t }, env, {
    cola: async () => ["Tareas activas (1)", "  9f22ef75 claimed  impl_hard  codex  G3 · Cablear guardia"],
  });
  assert.match(acta.texto, /ACTA DEL RELEVO \(automática, sin IA\) · Demo acta · Claude Code: You've hit your limit/);
  assert.match(acta.texto, /Rama: main/);
  assert.match(acta.texto, /\?\? b\.txt/);
  assert.match(acta.texto, /feat: primer commit/);
  assert.match(acta.texto, /TRASPASO\.md: actualizado hace 3 días \(puede estar desfasado/);
  assert.match(acta.texto, /AGENTS\.md: actualizado hace 3 días\n/, "las reglas no se marcan como desfasadas");
  assert.match(acta.texto, /9f22ef75 claimed/);
  assert.match(acta.texto, /Siguiente: tsc y tests\./);
  assert.doesNotMatch(acta.texto, /clave-secreta/, "las cadenas de conexión salen enmascaradas");
  assert.equal(acta.resumen, null);
  assert.ok(acta.archivo && existsSync(acta.archivo));
  assert.equal(statSync(acta.archivo).mode & 0o777, 0o600, "la copia solo la lee el dueño");
  assert.doesNotMatch(readFileSync(acta.archivo, "utf8"), /clave-secreta/);
  assert.deepEqual(await estadoGit(carpeta(), env), [], "sin repo git, sin sección");
});

test("acta: resumen opcional con modelo local, encima del acta y sin bloquear si falla", async () => {
  const ruta = repo();
  const home = carpeta();
  const env = { HOME: home, FACTORY_HOME: join(home, "factory"), PATH: process.env.PATH, FACTORY_ACTA_MODELO: "ollama:gpt-oss:20b" } as NodeJS.ProcessEnv;
  const proyecto = nuevoProyecto(ruta, { nombre: "Demo resumen" });
  const limite = { agente: "codex" as const, mensaje: "usage limit", renueva: null, transcript: null };
  let recibido = "";
  const conResumen = await armarActa(proyecto, limite, env, {
    cola: async () => [],
    modelo: async (modelo, prompt) => {
      recibido = `${modelo}\n${prompt}`;
      return "- Se integraba G1.\n- Siguiente: reanudar la cola.";
    },
    ahora: new Date("2026-12-09T21:00:00Z"),
  });
  assert.match(recibido, /^gpt-oss:20b\n/);
  assert.match(recibido, /No inventes comandos/);
  assert.equal(conResumen.resumen, "gpt-oss:20b");
  assert.match(conResumen.texto, /^RESUMEN DEL ACTA \(gpt-oss:20b, local; si choca con el acta, manda el acta\):\n- Se integraba G1\./);
  assert.match(conResumen.texto, /\n\nACTA DEL RELEVO/, "el acta va completa debajo del resumen");
  assert.doesNotMatch(readFileSync(conResumen.archivo!, "utf8"), /RESUMEN/, "la copia guarda solo los datos, no el resumen");

  const sinModelo = await armarActa(proyecto, limite, env, {
    cola: async () => [],
    modelo: async () => {
      throw new Error("ECONNREFUSED");
    },
    ahora: new Date("2026-12-09T21:01:00Z"),
  });
  assert.equal(sinModelo.resumen, null);
  assert.match(sinModelo.texto, /^ACTA DEL RELEVO/, "sin Ollama el acta sale igual");
  assert.match(promptResumen("ACTA X"), /ACTA X$/);
});

test("acta: tope de tamaño para no inflar el prompt", async () => {
  const ruta = repo();
  for (let i = 0; i < 40; i++) writeFileSync(join(ruta, `nuevo-${i}-${"n".repeat(150)}.txt`), "x");
  const home = carpeta();
  const env = { HOME: home, FACTORY_HOME: join(home, "factory"), PATH: process.env.PATH } as NodeJS.ProcessEnv;
  const t = join(carpeta(), "s.jsonl");
  writeFileSync(t, [claude("assistant", "a".repeat(5000)), claude("assistant", "b".repeat(5000))].join("\n"));
  const acta = await armarActa(nuevoProyecto(ruta, { nombre: "Grande" }), { agente: "claude", mensaje: "x", renueva: null, transcript: t }, env, { cola: async () => [] });
  assert.match(acta.texto, /Cambios sin commit \(41\):/);
  assert.match(acta.texto, /… y 26 más/, "como mucho 15 archivos cambiados");
  assert.ok(acta.texto.length <= 6_100);
  // El final (lo último del agente) sobrevive al recorte: es lo que no está en otro sitio.
  assert.match(acta.texto, /\[2\] …?b{100}/);
});

test("acta: al pasar el tope se recorta el contexto y se conservan el pedido y los mensajes", async () => {
  const ruta = repo();
  for (let i = 0; i < 15; i++) writeFileSync(join(ruta, `nuevo-${i}-${"n".repeat(150)}.txt`), "x");
  const home = carpeta();
  const env = { HOME: home, FACTORY_HOME: join(home, "factory"), PATH: process.env.PATH } as NodeJS.ProcessEnv;
  const t = join(carpeta(), "s.jsonl");
  writeFileSync(t, [claude("user", "Arregla el relevo y deja las pruebas en verde"), claude("assistant", "c".repeat(1100)), claude("assistant", "d".repeat(1100))].join("\n"));
  const cola = async () => Array.from({ length: 12 }, (_, i) => `tarea-${i} ${"q".repeat(200)}`);
  const acta = await armarActa(nuevoProyecto(ruta, { nombre: "Llena" }), { agente: "claude", mensaje: "x", renueva: null, transcript: t }, env, { cola, guardar: false });
  assert.ok(acta.texto.length <= 6_000, `largo ${acta.texto.length}`);
  assert.match(acta.texto, /contexto recortado/);
  assert.match(acta.texto, /Lo último que pidió el dueño:\nArregla el relevo/);
  assert.match(acta.texto, /\[2\] d{100}/);
});

test("acta: un pedido que empieza por HTML cuenta; un bloque <etiqueta>…</etiqueta> entero, no", () => {
  const t = join(carpeta(), "html.jsonl");
  writeFileSync(t, [claude("user", "<div class=\"x\"> no se ve, arréglalo"), claude("user", "<local-command-stdout>ok</local-command-stdout>")].join("\n"));
  assert.equal(ultimosMensajes(t).pedido, "<div class=\"x\"> no se ve, arréglalo");
  writeFileSync(t, [claude("user", "<div class=\"x\">arréglalo</div>"), claude("user", "<task-notification>listo</task-notification>")].join("\n"));
  assert.equal(ultimosMensajes(t).pedido, "<div class=\"x\">arréglalo</div>", "HTML entero pegado por el dueño");
  const lp = join(carpeta(), "last-prompt.jsonl");
  writeFileSync(lp, JSON.stringify({ type: "last-prompt", lastPrompt: "<button> sin contraste" }));
  assert.equal(ultimosMensajes(lp).pedido, "<button> sin contraste");
});

test("acta: git también en un proyecto registrado en una subcarpeta del repo", async () => {
  const ruta = repo();
  mkdirSync(join(ruta, "modulo"), { recursive: true });
  writeFileSync(join(ruta, "modulo", "a.txt"), "x");
  execFileSync("git", ["-C", ruta, "add", "modulo/a.txt"], { stdio: "ignore" });
  execFileSync("git", ["-C", ruta, "commit", "-q", "-m", "feat: módulo"], { stdio: "ignore" });
  writeFileSync(join(ruta, "modulo", "guía.md"), "x");
  writeFileSync(join(ruta, "fuera.txt"), "x");
  const lineas = await estadoGit(join(ruta, "modulo"), { PATH: process.env.PATH } as NodeJS.ProcessEnv);
  assert.match(lineas[0] ?? "", /^Rama: /);
  const texto = lineas.join("\n");
  assert.match(texto, /\?\? guía\.md/, "rutas con acentos tal cual");
  assert.doesNotMatch(texto, /fuera\.txt/, "solo los cambios de la subcarpeta");
  assert.match(texto, /feat: módulo/);
  assert.doesNotMatch(texto, /primer commit/, "solo los commits que tocan la subcarpeta");
  assert.deepEqual(await estadoGit(carpeta(), { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: raiz } as NodeJS.ProcessEnv), []);
});

test("acta: con la sesión al máximo y el contexto lleno, no pasa del tope", async () => {
  const ruta = repo();
  for (let i = 0; i < 15; i++) writeFileSync(join(ruta, `nuevo-${i}-${"n".repeat(150)}.txt`), "x");
  const home = carpeta();
  const env = { HOME: home, FACTORY_HOME: join(home, "factory"), PATH: process.env.PATH } as NodeJS.ProcessEnv;
  const t = join(carpeta(), "s.jsonl");
  writeFileSync(t, [claude("user", "p".repeat(5000)), claude("assistant", "c".repeat(5000)), claude("assistant", "d".repeat(5000))].join("\n"));
  const cola = async () => Array.from({ length: 12 }, (_, i) => `tarea-${i} ${"q".repeat(200)}`);
  const proyecto = nuevoProyecto(ruta, { nombre: "N".repeat(300) });
  const acta = await armarActa(proyecto, { agente: "claude", mensaje: "m".repeat(5000), renueva: null, transcript: t }, env, { cola, guardar: false });
  assert.ok(acta.texto.length <= 6_000, `largo ${acta.texto.length}`);
  assert.match(acta.texto, /\[2\] …?d{100}/);
});
