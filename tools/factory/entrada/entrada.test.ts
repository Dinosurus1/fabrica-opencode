import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  agenteArg,
  contextoInicial,
  elegirAgente,
  geminiAgotado,
  lanzamiento,
  ordenAgentes,
  parseUsoAntigravity,
  respaldoAntigravityDisponible,
  vetoHeadless,
} from "./agentes.js";
import { carpetaClaude, chatsClaude, chatsCodex, clasificar, coincideTitulo, metaCodex, tituloClaude, ultimoChat, type Alcance, type Chat } from "./chats.js";
import { fecha, lineaModo, parseEntrada, siguientePaso } from "./cli.js";
import { deDueno, dueno, duenoFile, guardarDueno, nombreDueno } from "./dueno.js";
import { extraerPrompt, guardarPrompt } from "./gemini.js";
import { aliasPorDefecto, cargarProyecto, detectarRelevo, guardarProyecto, listarProyectos, nuevoProyecto, type Proyecto } from "./registro.js";
import { aprobar, detectarSkills, fusionarPropuestas, modoDe, parseCatalogo, parseModos, parsePropuestas, planAplicar, rechazar, sugerirModo, yaCargados } from "./skills.js";

const raiz = mkdtempSync(join(tmpdir(), "factory-entrada-test-"));
after(() => rmSync(raiz, { recursive: true, force: true }));

let n = 0;
function carpeta(nombre = `p${n++}`): string {
  const dir = join(raiz, nombre);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function binarios(...nombres: string[]): string {
  const dir = carpeta(`bin${n++}`);
  for (const b of nombres) {
    writeFileSync(join(dir, b), "#!/bin/sh\nexit 0\n");
    chmodSync(join(dir, b), 0o755);
  }
  return dir;
}

const CATALOGO = parseCatalogo(
  ["@pack design Diseño web", "auto impeccable", "@pack blender Blender", "@pack gamedev Juegos", "@pack react React", "@pack remotion Vídeo"].join("\n"),
);

function proyectoDe(ruta: string, extra: Partial<Proyecto> = {}): Proyecto {
  return { ...nuevoProyecto(ruta, { nombre: "Juego Rio Verde" }), ...extra };
}

// --- registro ---------------------------------------------------------------

test("registro: guarda fuera del repo, lista y encuentra por slug, nombre, trozo o ruta", () => {
  const home = carpeta();
  const env = { FACTORY_HOME: home, HOME: home } as NodeJS.ProcessEnv;
  const ruta = carpeta("juego-rio-verde");
  writeFileSync(join(ruta, "TRASPASO.md"), "# Traspaso\n");
  writeFileSync(join(ruta, "plan-mundo-vivo.md"), "x");
  const p = nuevoProyecto(ruta, { nombre: "Juego Rio Verde" });
  assert.equal(p.slug, "juego-rio-verde");
  assert.deepEqual(p.relevo, ["TRASPASO.md", "plan-mundo-vivo.md"]);
  assert.deepEqual(p.alias, ["rio verde"]);
  const file = guardarProyecto(p, env);
  assert.ok(file.startsWith(join(home, "proyectos")));
  assert.equal(existsSync(join(ruta, ".factory")), false, "no escribe en el proyecto");
  assert.equal(listarProyectos(env).length, 1);
  assert.equal(cargarProyecto("juego-rio-verde", env).ruta, ruta);
  assert.equal(cargarProyecto("Juego Rio Verde", env).ruta, ruta);
  assert.equal(cargarProyecto("verde", env).ruta, ruta);
  assert.equal(cargarProyecto(ruta, env).slug, "juego-rio-verde");
  assert.throws(() => cargarProyecto("nada", env), /No hay proyecto/);
});

test("registro: alias por defecto sin palabras genéricas ni alias demasiado cortos", () => {
  assert.deepEqual(aliasPorDefecto("Cañón Ëlia"), ["canon elia"]);
  assert.deepEqual(aliasPorDefecto("Torre Magica Remix"), ["torre magica"]);
  assert.deepEqual(aliasPorDefecto("Juego"), []);
});

test("registro: relevo solo con los archivos que existen", () => {
  const ruta = carpeta();
  assert.deepEqual(detectarRelevo(ruta), []);
  mkdirSync(join(ruta, "docs"));
  writeFileSync(join(ruta, "docs/TRASPASO.md"), "x");
  writeFileSync(join(ruta, "AGENTS.md"), "x");
  assert.deepEqual(detectarRelevo(ruta), ["docs/TRASPASO.md", "AGENTS.md"]);
  // status.md del Brain (projects/<slug> o local-only/<slug>) va tras el traspaso del repo y antes de las reglas.
  const brain = carpeta();
  mkdirSync(join(brain, "projects/local-only/mi-app"), { recursive: true });
  writeFileSync(join(brain, "projects/local-only/mi-app/status.md"), "x");
  writeFileSync(join(ruta, "plan-b.md"), "x");
  const env = { FACTORY_BRAIN_DIR: brain } as NodeJS.ProcessEnv;
  assert.deepEqual(detectarRelevo(ruta, "mi-app", env), ["docs/TRASPASO.md", join(brain, "projects/local-only/mi-app/status.md"), "plan-b.md", "AGENTS.md"]);
  assert.deepEqual(detectarRelevo(ruta, "otra", env), ["docs/TRASPASO.md", "plan-b.md", "AGENTS.md"]);
});

// --- agentes ----------------------------------------------------------------

const USO = [
  "Gemini Models\tWeekly Limit Remaining\t4%\t2026-12-13T00:15:28Z",
  "Gemini Models\tFive Hour Limit Remaining\t99%\t2026-12-08T22:50:38Z",
  "Claude and GPT models\tWeekly Limit Remaining\t50%\t2026-12-13T20:09:38Z",
  "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
].join("\n");

test("agentes: interpreta agy usage y detecta Gemini agotado", () => {
  const cuota = parseUsoAntigravity(`cabecera\n${USO}\n`);
  assert.equal(cuota.length, 4);
  assert.equal(cuota[0]!.restante, 4);
  assert.equal(geminiAgotado(cuota), null);
  const agotada = parseUsoAntigravity(USO.replace("\t4%", "\t0%"));
  assert.equal(geminiAgotado(agotada)?.ventana, "Weekly Limit Remaining");
  assert.equal(respaldoAntigravityDisponible(agotada), true);
  assert.equal(respaldoAntigravityDisponible(parseUsoAntigravity(USO.replace("\t50%", "\t0%"))), false);
});

test("agentes: Gemini primero; sin cupo pasa a Claude/GPT dentro de Antigravity y luego al siguiente CLI", () => {
  const env = { PATH: binarios("agy", "codex", "claude") } as NodeJS.ProcessEnv;
  const cuota = parseUsoAntigravity(USO);
  assert.deepEqual(elegirAgente(cuota, env), { agente: "antigravity", modelo: null, motivo: "Gemini en Antigravity (principal)" });
  const sinGemini = parseUsoAntigravity(USO.replace("\t4%", "\t0%"));
  const respaldo = elegirAgente(sinGemini, env)!;
  assert.equal(respaldo.agente, "antigravity");
  assert.equal(respaldo.modelo, "claude-opus-5-5-high");
  const nada = parseUsoAntigravity(USO.replace("\t4%", "\t0%").replace("\t50%", "\t0%"));
  assert.equal(elegirAgente(nada, env)!.agente, "codex");
  assert.equal(elegirAgente(cuota, { PATH: binarios("claude") } as NodeJS.ProcessEnv)!.agente, "claude");
  assert.equal(elegirAgente(cuota, { PATH: binarios() } as NodeJS.ProcessEnv), null);
});

test("agentes: FACTORY_ENTRADA_ORDEN cambia el orden y los alias se normalizan", () => {
  assert.deepEqual(ordenAgentes({ FACTORY_ENTRADA_ORDEN: "claude, gemini" } as NodeJS.ProcessEnv), ["claude", "antigravity", "codex", "opencode"]);
  assert.equal(agenteArg("agy"), "antigravity");
  assert.equal(agenteArg("Claude-Code"), "claude");
  assert.throws(() => agenteArg("gpt"), /Agente no válido/);
});

test("agentes: argv de entrada por agente y modo", () => {
  const p = proyectoDe(carpeta());
  const prompt = contextoInicial(p, ["TRASPASO.md"], ["design"], null, {} as NodeJS.ProcessEnv);
  assert.match(prompt, /desde la fábrica del dueño\./);
  assert.match(prompt, /proponla y el dueño decide/);
  assert.match(contextoInicial(p, [], [], null, { FACTORY_OWNER: "Ana" } as NodeJS.ProcessEnv), /desde la fábrica de Ana\..*proponla y Ana decide/s);
  assert.match(prompt, /Lee primero `TRASPASO.md`/);
  assert.match(prompt, /actualiza `TRASPASO.md`/);
  assert.deepEqual(lanzamiento(p, "claude", "nuevo", "hola").argv, ["claude", "hola"]);
  assert.deepEqual(lanzamiento(p, "claude", "continuar", "x", { chat: "abc", cwd: "/home/x" }), { agente: "claude", cwd: "/home/x", argv: ["claude", "--resume", "abc"] });
  assert.deepEqual(lanzamiento(p, "codex", "nuevo", "hola").argv, ["codex", "-C", p.ruta, "hola"]);
  assert.deepEqual(lanzamiento(p, "codex", "continuar", "x", { chat: "id1" }).argv, ["codex", "resume", "id1"]);
  assert.deepEqual(lanzamiento(p, "opencode", "nuevo", "hola").argv, ["opencode", p.ruta, "--prompt", "hola"]);
  assert.deepEqual(lanzamiento(p, "antigravity", "nuevo", "hola").argv, ["agy", "-i", "hola"]);
  assert.deepEqual(lanzamiento(p, "antigravity", "nuevo", "hola", { modelo: "claude-opus-5-5-high", antigravityProyecto: "P1" }).argv, [
    "agy", "--project", "P1", "--model", "claude-opus-5-5-high", "-i", "hola",
  ]);
  assert.deepEqual(lanzamiento(p, "antigravity", "continuar", "x", { chat: "c1" }).argv, ["agy", "--conversation", "c1"]);
});

test("agentes: un proyecto cliente no va a OpenCode/DeepSeek y DeepSeek solo en horas valle", () => {
  const env = {} as NodeJS.ProcessEnv;
  const valle = new Date("2026-12-08T17:00:00-05:00");
  const punta = new Date("2026-12-08T21:00:00-05:00");
  const propio = proyectoDe(carpeta());
  const cliente = { ...propio, cliente: true };
  assert.equal(vetoHeadless(propio, "opencode", env, valle), null);
  assert.match(vetoHeadless(propio, "opencode", env, punta) ?? "", /hora punta/);
  assert.match(vetoHeadless(cliente, "opencode", env, valle) ?? "", /cliente/);
  assert.equal(vetoHeadless(cliente, "codex", env, punta), null);
  assert.equal(vetoHeadless(cliente, "opencode", env, punta, true), null);
});

// --- skills -----------------------------------------------------------------

test("skills: detecta por stack solo paquetes del catálogo", () => {
  const ruta = carpeta();
  mkdirSync(join(ruta, "web"));
  writeFileSync(join(ruta, "web/package.json"), JSON.stringify({ dependencies: { three: "1", react: "19" } }));
  mkdirSync(join(ruta, "arte"));
  writeFileSync(join(ruta, "arte/casa.blend"), "");
  mkdirSync(join(ruta, "node_modules/remotion"), { recursive: true });
  writeFileSync(join(ruta, "node_modules/remotion/package.json"), JSON.stringify({ dependencies: { remotion: "1" } }));
  const packs = detectarSkills(ruta, CATALOGO).map((p) => p.pack);
  assert.deepEqual(packs, ["gamedev", "react", "design", "blender"]);
  assert.deepEqual(detectarSkills(carpeta(), CATALOGO), []);
});

test("skills: propuestas sin duplicar ni repetir lo decidido o global; aprobar y rechazar las mueven", () => {
  let d = fusionarPropuestas({ aprobadas: [], rechazadas: ["react"], propuestas: [] }, [
    { pack: "gamedev", motivo: "a", origen: "deteccion" },
    { pack: "react", motivo: "b", origen: "deteccion" },
    { pack: "design", motivo: "c", origen: "deteccion" },
    { pack: "nuevo", repo: "x/y", motivo: "d", origen: "agente" },
  ], ["design"]);
  assert.deepEqual(d.propuestas.map((p) => p.pack), ["gamedev", "nuevo"]);
  d = fusionarPropuestas(d, [{ pack: "gamedev", motivo: "otra", origen: "agente" }]);
  assert.equal(d.propuestas.length, 2);
  assert.equal(d.propuestas[0]!.motivo, "otra");
  d = aprobar(d, ["gamedev", "nuevo:x/y"]);
  assert.deepEqual(d.aprobadas, ["gamedev", "nuevo:x/y"]);
  assert.equal(d.propuestas.length, 0);
  d = rechazar(d, ["gamedev"]);
  assert.deepEqual(d.aprobadas, ["nuevo:x/y"]);
  assert.deepEqual(d.rechazadas, ["react", "gamedev"]);
});

test("skills: valida la respuesta del agente", () => {
  const texto = 'Veo three.js.\n```json\n{"propuestas":[{"pack":"gamedev","motivo":"three"},{"pack":"inventado","motivo":"x"},{"pack":"nuevo","repo":"dueno/repo","motivo":"y"},{"pack":"nuevo","repo":"mal repo","motivo":"z"}]}\n```';
  assert.deepEqual(parsePropuestas(texto, CATALOGO), [
    { pack: "gamedev", motivo: "three", origen: "agente" },
    { pack: "nuevo", motivo: "y", origen: "agente", repo: "dueno/repo" },
  ]);
  assert.throws(() => parsePropuestas("sin json", CATALOGO), /JSON/);
});

test("skills: plan para aplicar respeta globales y apaga lo que ya no está aprobado", () => {
  const p = proyectoDe(carpeta(), { skills: { aprobadas: ["gamedev", "design", "nuevo:a/b"], rechazadas: [], propuestas: [] } });
  const plan = planAplicar(p, { global: ["design"], projects: { [p.ruta]: ["remotion"] }, modos: {} }, CATALOGO);
  assert.deepEqual(plan, { encender: ["gamedev"], apagar: ["remotion"], yaGlobales: ["design"], yaEnModo: [], reposPendientes: ["a/b"] });
});

const MODOS = parseModos(
  [
    "@pack gamedev Juegos",
    "@modo juegos      gamedev,blender  Juegos en three.js.",
    "@modo web         react  Páginas web.",
    "@modo proyectos   remotion",
    "  @modo aprendizaje -  Estudiar desde cero.",
    "@modo roto",
  ].join("\n"),
);

test("modos: lee @modo de packs.conf (con «-» = sin paquetes) e ignora líneas incompletas", () => {
  assert.deepEqual(MODOS.map((m) => [m.nombre, m.packs]), [["juegos", ["gamedev", "blender"]], ["web", ["react"]], ["proyectos", ["remotion"]], ["aprendizaje", []]]);
  assert.equal(MODOS[0]!.descripcion, "Juegos en three.js.");
});

test("modos: lo que trae el modo cuenta como cargado y no se enciende aparte", () => {
  const p = proyectoDe(carpeta(), { skills: { aprobadas: ["gamedev", "react", "design"], rechazadas: [], propuestas: [] } });
  const estado = { global: ["design"], projects: { [p.ruta]: [] }, modos: { [p.ruta]: "juegos" } };
  assert.equal(modoDe(p.ruta, estado, MODOS)?.nombre, "juegos");
  assert.deepEqual(yaCargados(p.ruta, estado, MODOS), ["design", "gamedev", "blender"]);
  const plan = planAplicar(p, estado, CATALOGO, MODOS);
  assert.deepEqual(plan.encender, ["react"]);
  assert.deepEqual(plan.yaEnModo, ["gamedev"]);
  assert.deepEqual(plan.yaGlobales, ["design"]);
  // Las propuestas no repiten lo que ya trae el modo.
  const d = fusionarPropuestas({ aprobadas: [], rechazadas: [], propuestas: [] }, [{ pack: "blender", motivo: "x", origen: "deteccion" }], yaCargados(p.ruta, estado, MODOS));
  assert.equal(d.propuestas.length, 0);
  // Las ya guardadas de paquetes que el modo acaba de cargar dejan de estar por decidir.
  const guardadas = { aprobadas: [], rechazadas: [], propuestas: [{ pack: "blender", motivo: "x", origen: "deteccion" as const }, { pack: "remotion", motivo: "y", origen: "deteccion" as const }] };
  assert.deepEqual(fusionarPropuestas(guardadas, [], yaCargados(p.ruta, estado, MODOS)).propuestas.map((x) => x.pack), ["remotion"]);
  // Un modo que ya no existe en packs.conf no aporta paquetes.
  const huerfano = { ...estado, modos: { [p.ruta]: "borrado" } };
  assert.equal(modoDe(p.ruta, huerfano, MODOS), null);
  assert.match(lineaModo(p, huerfano, MODOS), /«borrado» ya no existe/);
});

test("modos: sugerencia por stack y línea de estado", () => {
  const juego = carpeta();
  writeFileSync(join(juego, "package.json"), JSON.stringify({ dependencies: { three: "1", react: "19" } }));
  assert.deepEqual(sugerirModo(juego, MODOS), { modo: "juegos", motivo: "usa three" });
  const web = carpeta();
  writeFileSync(join(web, "package.json"), JSON.stringify({ dependencies: { next: "16" } }));
  assert.equal(sugerirModo(web, MODOS)?.modo, "web");
  const cli = carpeta();
  mkdirSync(join(cli, "app"));
  writeFileSync(join(cli, "app/pyproject.toml"), "[project]\n");
  assert.deepEqual(sugerirModo(cli, MODOS), { modo: "proyectos", motivo: "código (app/pyproject.toml)" });
  assert.equal(sugerirModo(carpeta(), MODOS), null, "sin código no se adivina (aprendizaje es a mano)");
  assert.equal(sugerirModo(juego, MODOS.filter((m) => m.nombre !== "juegos"))?.modo, "web", "solo modos que existen");
  const p = proyectoDe(web);
  const sin = { global: [], projects: {}, modos: {} };
  assert.equal(lineaModo(p, sin, MODOS), `Modo: — (sugerido: web, interfaz web con next → factory skills ${p.slug} modo web)`);
  assert.equal(lineaModo(p, { ...sin, modos: { [web]: "aprendizaje" } }, MODOS), "Modo: aprendizaje (sin paquetes)");
  assert.match(lineaModo(p, sin, []), /^Modo: — \(agent-skills sin @modo/);
  assert.match(lineaModo(p, { ...sin, modos: { [web]: "juegos" } }, []), /^Modo: «juegos», pero \(agent-skills sin @modo/);
});

// --- chats ------------------------------------------------------------------

test("chats: carpeta de Claude, títulos y cabecera de Codex", () => {
  assert.equal(carpetaClaude("/home/ana/.local/share/x_y"), "-home-ana--local-share-x-y");
  assert.equal(tituloClaude('{"type":"ai-title","aiTitle":"Uno"}\n{"type":"ai-title","aiTitle":"Casas \\"nuevas\\""}', ""), 'Casas "nuevas"');
  assert.equal(tituloClaude("", '{"type":"user","message":{"content":"Arregla   el mapa"}}'), "Arregla el mapa");
  assert.deepEqual(metaCodex('{"type":"session_meta","payload":{"id":"abc","cwd":"/home/ana/p","x":1}}\n{}'), { id: "abc", cwd: "/home/ana/p" });
  assert.equal(metaCodex("{}"), null);
});

test("chats: clasifica por carpeta, por título desde el home o como cola", () => {
  const a: Alcance = { ruta: "/h/p/juego", home: "/h", alias: ["rio verde"], cola: "/h/.f/worktrees/juego" };
  assert.equal(clasificar("/h/p/juego", "x", a), "ruta");
  assert.equal(clasificar("/h/p/juego/sub", "x", a), "ruta");
  assert.equal(clasificar("/h/p/juego-otro", "Rio Verde", a), null);
  assert.equal(clasificar("/h", "Auditoría Castillo de Rio Verde", a), "titulo");
  assert.equal(clasificar("/h", "Black Ops 3 mods", a), null);
  assert.equal(clasificar("/h/.f/worktrees/juego/1a-codex", "x", a), "cola");
  assert.equal(clasificar("/h/.f/worktrees/juego/1a-codex", "x", { ...a, cola: null }), null);
  assert.equal(coincideTitulo("Cañón Ëlia: tienda", ["canon elia"]), true);
  assert.equal(coincideTitulo("Canonelia2", ["canon elia"]), false);
});

test("chats: lee Claude y Codex de un HOME falso", () => {
  const home = carpeta();
  const ruta = join(home, "Projects/juego");
  mkdirSync(ruta, { recursive: true });
  const claudeDir = join(home, ".claude/projects", carpetaClaude(ruta));
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(claudeDir, "s1.jsonl"), '{"type":"ai-title","aiTitle":"En carpeta"}\n');
  const claudeHome = join(home, ".claude/projects", carpetaClaude(home));
  mkdirSync(claudeHome, { recursive: true });
  writeFileSync(join(claudeHome, "s2.jsonl"), '{"type":"ai-title","aiTitle":"Casas de Rio Verde"}\n');
  writeFileSync(join(claudeHome, "s3.jsonl"), '{"type":"ai-title","aiTitle":"Otra cosa"}\n');
  const a: Alcance = { ruta, home, alias: ["rio verde"], cola: null };
  const claude = chatsClaude(a).sort((x, y) => x.id.localeCompare(y.id));
  assert.deepEqual(claude.map((c) => [c.id, c.coincidencia, c.cwd]), [["s1", "ruta", ruta], ["s2", "titulo", home]]);

  const hoy = new Date();
  const dia = join(home, ".codex/sessions", String(hoy.getUTCFullYear()), String(hoy.getUTCMonth() + 1).padStart(2, "0"), "01");
  mkdirSync(dia, { recursive: true });
  writeFileSync(join(dia, "rollout-a.jsonl"), `{"type":"session_meta","payload":{"id":"c1","cwd":"${ruta}"}}\n`);
  writeFileSync(join(dia, "rollout-b.jsonl"), `{"type":"session_meta","payload":{"id":"c2","cwd":"${home}"}}\n`);
  writeFileSync(join(home, ".codex/session_index.jsonl"), '{"id":"c2","thread_name":"Modela el castillo de Rio Verde"}\n');
  const codex = chatsCodex(a, new Date(hoy.getTime() - 86_400_000)).sort((x, y) => x.id.localeCompare(y.id));
  assert.deepEqual(codex.map((c) => [c.id, c.coincidencia]), [["c1", "ruta"], ["c2", "titulo"]]);
});

test("chats: continuar prefiere el chat abierto en la carpeta del proyecto", () => {
  const base = { titulo: "t", cwd: "/x" };
  const chats: Chat[] = [
    { ...base, agente: "codex", id: "home", actualizado: new Date(3), coincidencia: "titulo" },
    { ...base, agente: "codex", id: "cola", actualizado: new Date(2), coincidencia: "cola" },
    { ...base, agente: "codex", id: "carpeta", actualizado: new Date(1), coincidencia: "ruta" },
  ];
  assert.equal(ultimoChat(chats, "codex")?.id, "carpeta");
  assert.equal(ultimoChat(chats.slice(0, 2), "codex")?.id, "home");
  assert.equal(ultimoChat(chats, "claude"), null);
});

// --- cli y prompt para Gemini -----------------------------------------------

test("cli: siguiente paso elige el encabezado más específico", () => {
  const texto = "# T\n## Pendientes del equipo\n- a\n## Siguiente paso\n1. Hacer X\n### detalle\n- y\n## Otra\n- z\n";
  assert.equal(siguientePaso(texto), "Siguiente paso\n1. Hacer X\n### detalle\n- y");
  assert.equal(siguientePaso("# T\n## Pendientes\n- a\n"), "Pendientes\n- a");
  assert.equal(siguientePaso("# Nada\ntexto"), null);
});

test("cli: banderas booleanas no se comen el siguiente argumento", () => {
  const a = parseEntrada(["entrar", "--nuevo", "mi-proyecto", "--agente", "codex"]);
  assert.deepEqual(a.pos, ["entrar", "mi-proyecto"]);
  assert.equal(a.flags.get("nuevo"), true);
  assert.equal(a.flags.get("agente"), "codex");
  assert.equal(fecha(new Date("2026-12-08T19:05:00Z")), "2026-12-08 14:05");
});

test("gemini: recorta el preámbulo y guarda el prompt fuera del repo sin pisar", () => {
  assert.throws(() => extraerPrompt("corto"), /utilizable/);
  const cuerpo = `# Prompt para Gemini\n${"detalle ".repeat(40)}`;
  assert.equal(extraerPrompt(`Aquí va:\n${cuerpo}`), `${cuerpo.trim()}\n`);
  const home = carpeta();
  const p = proyectoDe(carpeta());
  const ahora = new Date("2026-12-08T22:00:00Z");
  const file = guardarPrompt(p, "Casas de la capital", extraerPrompt(cuerpo), "codex", { FACTORY_HOME: home } as NodeJS.ProcessEnv, ahora);
  assert.equal(file, join(home, "prompts", p.slug, "PROMPT-GEMINI-20261208-2200-casas-de-la-capital.md"));
  assert.match(readFileSync(file, "utf8"), /Redactado por: codex/);
  assert.throws(() => guardarPrompt(p, "Casas de la capital", "x", "codex", { FACTORY_HOME: home } as NodeJS.ProcessEnv, ahora), /EEXIST/);
});

// --- Brain: memoria, pendientes, skills propias y cierre ---------------------

import { agregarMemoria, aprobarPendiente, asegurarPack, contenidoSkill, esPrivado, guardarPendiente, listarPendientes, memoriaAgente, memoriaConjunta, packDeSkill, rechazarPendiente, sustituirMemoria, terminosPrivados, validarSkill } from "./brain.js";
import { aplicarCierre, argvReanudar, parseCierre, promptCierre } from "./cierre.js";

function entornoBrain() {
  const home = carpeta();
  const brain = join(home, "brain");
  const factory = join(home, "factory");
  const skills = join(home, "skills");
  mkdirSync(join(brain, "projects/local-only/secreto"), { recursive: true });
  mkdirSync(skills, { recursive: true });
  writeFileSync(join(skills, "packs.conf"), "@pack design Diseño\n");
  const env = { HOME: home, FACTORY_BRAIN_DIR: brain, FACTORY_HOME: factory, AGENT_SKILLS_HOME: skills, PATH: binarios("agent-skills") } as NodeJS.ProcessEnv;
  return { home, brain, factory, skills, env };
}

test("brain: rutas por agente (OpenCode usa la memoria de deepseek) y conjunta", () => {
  const { brain, env } = entornoBrain();
  assert.equal(memoriaAgente("opencode", env), join(brain, "agents/deepseek/memory.md"));
  assert.equal(memoriaAgente("antigravity", env, true), join(brain, "agents/antigravity/memory.local.md"));
  assert.equal(memoriaConjunta(env), join(brain, "shared/memory.md"));
});

test("brain: memoria con cabecera, sin duplicados y con tope de líneas", () => {
  const { env } = entornoBrain();
  const file = memoriaAgente("codex", env);
  const r1 = agregarMemoria(file, ["Ana prefiere respuestas cortas", "- Gemini es el principal"], env);
  assert.deepEqual(r1.agregadas, ["Ana prefiere respuestas cortas", "Gemini es el principal"]);
  assert.match(readFileSync(file, "utf8"), /^# Memoria — Agente codex\n\n- Ana prefiere respuestas cortas\n- Gemini es el principal\n$/);
  const r2 = agregarMemoria(file, ["Gemini es el  principal", "nuevo hecho"], env, 4);
  assert.deepEqual(r2.repetidas, ["Gemini es el principal"]);
  assert.deepEqual(r2.sinEspacio, ["nuevo hecho"]);
});

test("brain: lo que nombra un proyecto privado o cliente se detecta", () => {
  const { env } = entornoBrain();
  const ruta = carpeta();
  guardarProyecto({ ...nuevoProyecto(ruta, { nombre: "Tienda Lunar", cliente: true }), alias: ["lunar"] }, env);
  const terminos = terminosPrivados(env);
  assert.ok(terminos.includes("tienda-lunar") && terminos.includes("lunar") && terminos.includes("secreto"));
  assert.equal(esPrivado("El checkout de Lunar usa Wompi", terminos), true);
  assert.equal(esPrivado("Proyecto secreto: exportar GLB", terminos), true);
  assert.equal(esPrivado("Ana usa CachyOS", terminos), false);
});

test("brain: sustituir memoria guarda copia en ~/backups", () => {
  const { home, env } = entornoBrain();
  const file = memoriaAgente("claude", env);
  agregarMemoria(file, ["uno"], env);
  const copia = sustituirMemoria(file, "# Memoria\n- compacta", env, new Date("2026-12-08T23:00:00Z"));
  assert.ok(copia?.startsWith(join(home, "backups/brain-memoria")));
  assert.match(readFileSync(copia!, "utf8"), /- uno/);
  assert.equal(readFileSync(file, "utf8"), "# Memoria\n- compacta\n");
});

test("brain: pendientes se aprueban (conjunta y skill) o se archivan, nunca se borran", async () => {
  const { brain, factory, skills, env } = entornoBrain();
  const c = guardarPendiente({ tipo: "conjunta", agente: "claude", proyecto: null, motivo: "todos", texto: "Gemini va primero" }, env);
  const priv = guardarPendiente({ tipo: "conjunta", agente: "claude", proyecto: null, motivo: "x", texto: "secreto usa three.js" }, env);
  const skill = { nombre: "exportar-glb", descripcion: "Úsala al exportar modelos de Blender a GLB para la web", cuerpo: "1. Aplicar escala.\n2. Exportar con Draco.\n3. Verificar tamaño y normales en el visor antes de entregar.", ambito: "global" as const };
  const sk = guardarPendiente({ tipo: "skill", agente: "codex", proyecto: null, motivo: "x", skill }, env);
  const malo = guardarPendiente({ tipo: "conjunta", agente: "codex", proyecto: null, motivo: "x", texto: "ruido" }, env);
  assert.equal(listarPendientes(env).length, 4);
  assert.match((await aprobarPendiente(c.id, env)).detalle, /shared\/memory\.md/);
  assert.match((await aprobarPendiente(priv.id, env)).detalle, /memory\.local\.md/);
  assert.match(readFileSync(join(brain, "shared/memory.md"), "utf8"), /- Gemini va primero/);
  assert.doesNotMatch(readFileSync(join(brain, "shared/memory.md"), "utf8"), /secreto/);
  const r = await aprobarPendiente(sk.id, env);
  assert.match(r.detalle, /paquete propias activo para todos/);
  assert.match(readFileSync(join(skills, "repos/propias/exportar-glb/SKILL.md"), "utf8"), /^---\nname: exportar-glb\ndescription: "Úsala al exportar/);
  assert.match(readFileSync(join(skills, "packs.conf"), "utf8"), /@pack propias .*\npropias\s+auto\s+propias\/\*/);
  await rechazarPendiente(malo.id, env);
  assert.equal(listarPendientes(env).length, 0);
  assert.ok(existsSync(join(factory, "pendientes/_archivo/rechazado", `${malo.id}.json`)));
  assert.ok(existsSync(join(factory, "pendientes/_archivo/aprobado", `${sk.id}.json`)));
});

test("brain: aprobar una skill que se creó pero no se activó reintenta la activación (09-12: 500 en el panel)", async () => {
  const { skills, env } = entornoBrain();
  const skill = { nombre: "promocion-limpia", descripcion: "Úsala al promover la fábrica a producción", cuerpo: "1. Rama limpia.\n2. check-publico.\n3. Backup y restore-check antes de migrar en producción.", ambito: "global" as const };
  const sk = guardarPendiente({ tipo: "skill", agente: "claude", proyecto: null, motivo: "x", skill }, env);
  // Primer intento como el de la consola bajo systemd: sin agent-skills en el PATH.
  await assert.rejects(aprobarPendiente(sk.id, { ...env, PATH: binarios() }), /Skill creada en .*agent-skills on propias.*falló/);
  assert.ok(existsSync(join(skills, "repos/propias/promocion-limpia/SKILL.md")));
  assert.equal(listarPendientes(env).length, 1, "sigue pendiente");
  // Reintento otro día (cambia la fecha de origen): no choca con «Ya existe», solo activa.
  const r = await aprobarPendiente(sk.id, env, new Date("2026-12-10T12:00:00Z"));
  assert.match(r.detalle, /paquete propias activo para todos/);
  assert.equal(listarPendientes(env).length, 0);
  // Otra skill distinta con el mismo nombre no se pisa.
  const otra = guardarPendiente({ tipo: "skill", agente: "codex", proyecto: null, motivo: "x", skill: { ...skill, cuerpo: `${skill.cuerpo}\n4. Otra cosa distinta para el ejemplo.` } }, env);
  await assert.rejects(aprobarPendiente(otra.id, env), /Ya existe otra skill propias\/promocion-limpia/);
  assert.doesNotMatch(readFileSync(join(skills, "repos/propias/promocion-limpia/SKILL.md"), "utf8"), /Otra cosa/);
  // Reenviar la aprobación ya hecha (se perdió la respuesta) no es un error.
  assert.equal((await aprobarPendiente(sk.id, env)).detalle, "ya estaba aprobado");
});

test("brain: aprobar a la vez no activa dos veces; rechazar retira la skill a medio activar", async () => {
  const { skills, factory, env } = entornoBrain();
  const skill = { nombre: "doble-clic", descripcion: "Úsala para comprobar aprobaciones simultáneas", cuerpo: "1. Uno.\n2. Dos.\n3. Tres pasos con texto suficiente para que la validación de la skill la acepte.", ambito: "global" as const };
  const sk = guardarPendiente({ tipo: "skill", agente: "claude", proyecto: null, motivo: "x", skill }, env);
  // agent-skills lento: la segunda aprobación llega mientras corre la primera.
  const bin = binarios();
  writeFileSync(join(bin, "agent-skills"), "#!/bin/sh\n/usr/bin/sleep 0.4\nexit 0\n");
  chmodSync(join(bin, "agent-skills"), 0o755);
  const lento = { ...env, PATH: bin };
  const primera = aprobarPendiente(sk.id, lento);
  await new Promise((ok) => setTimeout(ok, 100));
  await assert.rejects(aprobarPendiente(sk.id, lento), (e: Error & { publico?: string }) => /en curso/.test(e.publico ?? ""));
  assert.match((await primera).detalle, /paquete propias activo/);
  assert.ok(!existsSync(join(factory, "pendientes", `${sk.id}.lock`)), "el candado se retira al terminar");
  // Rechazo tras una activación fallida: la skill sale del paquete (a _archivo, no se borra).
  const otra = guardarPendiente({ tipo: "skill", agente: "codex", proyecto: null, motivo: "x", skill: { ...skill, nombre: "a-medias" } }, env);
  await assert.rejects(aprobarPendiente(otra.id, { ...env, PATH: binarios() }));
  assert.ok(existsSync(join(skills, "repos/propias/a-medias/SKILL.md")));
  await rechazarPendiente(otra.id, env);
  assert.ok(!existsSync(join(skills, "repos/propias/a-medias")), "ya no está en el paquete");
  assert.ok(existsSync(join(skills, "_archivo", `propias-a-medias-${otra.id}`, "SKILL.md")), "archivada, no borrada");
  // Rechazar un duplicado de una skill ya aprobada no la retira: no la creó ese pendiente.
  const dup = guardarPendiente({ tipo: "skill", agente: "codex", proyecto: null, motivo: "x", skill }, env);
  await rechazarPendiente(dup.id, env);
  assert.ok(existsSync(join(skills, "repos/propias/doble-clic/SKILL.md")), "la skill aprobada sigue en su paquete");
  // Panel y CLI a la vez: el segundo ve el pendiente ya archivado al tomar el candado.
  const tarde = guardarPendiente({ tipo: "conjunta", agente: "claude", proyecto: null, motivo: "x", texto: "- Dato duradero de prueba para la carrera." }, env);
  await aprobarPendiente(tarde.id, env);
  assert.equal((await aprobarPendiente(tarde.id, env)).detalle, "ya estaba aprobado");
});

test("brain: validación de skills y paquete según ámbito", () => {
  const ok = { nombre: "mi-skill", descripcion: "Úsala cuando haya que hacer X en el proyecto", cuerpo: "x".repeat(100), ambito: "proyecto" as const };
  assert.doesNotThrow(() => validarSkill(ok));
  assert.throws(() => validarSkill({ ...ok, nombre: "Mi Skill" }), /no válido/);
  assert.throws(() => validarSkill({ ...ok, cuerpo: "corto" }), /instrucciones/);
  assert.equal(packDeSkill(ok, "rio"), "propias-rio");
  assert.equal(packDeSkill({ ...ok, ambito: "global" }, "rio"), "propias");
  assert.match(contenidoSkill(ok, "antigravity", "rio", new Date("2026-12-08T00:00:00Z"), { FACTORY_OWNER: "Ana" } as NodeJS.ProcessEnv), /origen: "creada por antigravity en rio el 2026-12-08; aprobada por Ana"/);
  assert.match(contenidoSkill(ok, "antigravity", null, new Date("2026-12-08T00:00:00Z"), {} as NodeJS.ProcessEnv), /aprobada por el dueño"/);
  assert.match(contenidoSkill(ok, "antigravity", null, new Date("2026-12-08T00:00:00Z"), { FACTORY_OWNER: 'Ana "Luz"' } as NodeJS.ProcessEnv), /origen: "creada por antigravity el 2026-12-08; aprobada por Ana \\"Luz\\""/);
  const { env, skills } = entornoBrain();
  assert.equal(asegurarPack("propias-rio", "x", env), true);
  assert.equal(asegurarPack("propias-rio", "x", env), false);
  assert.equal(readFileSync(join(skills, "packs.conf"), "utf8").match(/@pack propias-rio/g)?.length, 1);
});

test("cierre: prompt, parseo tolerante y argv para reanudar el mismo chat", () => {
  const p = promptCierre({ agente: "codex", proyecto: null, memoriaPropia: "- a", conjunta: "(vacía)", skillsExistentes: ["design (paquete)"] });
  assert.match(p, /fuera de proyectos/);
  assert.match(p, /≥ 5 pasos/);
  const texto = 'Balance:\n{"memoria_propia":[{"texto":"A"},{"texto":""}],"conjunta":[{"texto":"B","motivo":"m"}],"skills":[{"nombre":"s","descripcion":"d","cuerpo":"c","ambito":"global"},{"nombre":"","cuerpo":"x"}],"relevo":"","descartado":[{"texto":"C","motivo":"log"}]}';
  const c = parseCierre(texto);
  assert.deepEqual(c.memoria_propia, [{ texto: "A", privado: false }]);
  assert.equal(c.skills.length, 1);
  assert.equal(c.relevo, null);
  assert.throws(() => parseCierre("nada"), /JSON de cierre/);
  assert.deepEqual(argvReanudar("codex", "id1", "P", "/o").slice(0, 4), ["codex", "exec", "resume", "id1"]);
  assert.ok(argvReanudar("codex", "id1", "P", "/o").includes('sandbox_mode="read-only"'));
  assert.deepEqual(argvReanudar("antigravity", "c1", "P", "/o"), ["agy", "-p", "P", "--conversation", "c1", "--mode", "plan", "--output-format", "text"]);
  assert.deepEqual(argvReanudar("claude", "s1", "P", "/o").slice(0, 4), ["claude", "-p", "--resume", "s1"]);
  assert.deepEqual(argvReanudar("opencode", "o1", "P", "/o"), ["opencode", "run", "--standalone", "--session", "o1", "--agent", "plan", "P"]);
});

test("cierre: aplica memoria propia (privado aparte), deja pendientes y anota el relevo en el Brain", () => {
  const { brain, env } = entornoBrain();
  const ruta = carpeta();
  mkdirSync(join(brain, "projects/mi-app"), { recursive: true });
  writeFileSync(join(brain, "projects/mi-app/status.md"), "# Estado\n");
  const proyecto = { ...nuevoProyecto(ruta, { nombre: "Mi App", slug: "mi-app", env }) };
  assert.ok(proyecto.relevo.some((r) => r.endsWith("projects/mi-app/status.md")));
  const res = aplicarCierre(
    {
      memoria_propia: [{ texto: "Ana usa pnpm" }, { texto: "secreto: escala 0.01", privado: false }],
      conjunta: [{ texto: "Gemini va primero", motivo: "todos" }],
      skills: [{ nombre: "x-y", descripcion: "d", cuerpo: "c", ambito: "proyecto" }],
      relevo: "Hecho A. Falta B. Siguiente: C.",
      descartado: [{ texto: "log", motivo: "efímero" }],
    },
    "antigravity",
    proyecto,
    env,
    new Date("2026-12-08T23:30:00Z"),
  );
  assert.match(readFileSync(memoriaAgente("antigravity", env), "utf8"), /- Ana usa pnpm/);
  assert.match(readFileSync(memoriaAgente("antigravity", env, true), "utf8"), /- secreto: escala 0.01/);
  assert.equal(res.pendientes.length, 2);
  assert.equal(res.pendientes[1]!.skill?.nombre, "x-y");
  assert.match(readFileSync(join(brain, "projects/mi-app/status.md"), "utf8"), /## Cierre 2026-12-08 18:30 \(antigravity\)\nHecho A\. Falta B\. Siguiente: C\.\n$/);
  assert.equal(res.relevo?.archivo, join(brain, "projects/mi-app/status.md"));
});

// --- Agentes: orquestador, desactivados y modos de Gemini --------------------

import { activarAgentes, agenteActivo, conModoGemini, desactivarAgentes, fijarOrquestador, leerConfigAgentes, orquestador as orquestadorDe } from "./agentes.js";

test("agentes: sin HOME ni FACTORY_HOME no se lee ninguna configuración", () => {
  assert.deepEqual(leerConfigAgentes({} as NodeJS.ProcessEnv), { orquestador: null, desactivados: [] });
  assert.equal(orquestadorDe({} as NodeJS.ProcessEnv), "antigravity");
});

test("agentes: el orquestador va primero, los desactivados salen del orden y de la elección", () => {
  const env = { FACTORY_HOME: carpeta(), PATH: binarios("agy", "codex", "claude", "opencode") } as NodeJS.ProcessEnv;
  fijarOrquestador("codex", env);
  assert.deepEqual(ordenAgentes(env), ["codex", "antigravity", "claude", "opencode"]);
  desactivarAgentes(["antigravity", "opencode"], env);
  assert.deepEqual(ordenAgentes(env), ["codex", "claude"]);
  assert.deepEqual(ordenAgentes(env, true), ["codex", "antigravity", "claude", "opencode"]);
  assert.equal(agenteActivo("antigravity", env), false);
  assert.equal(elegirAgente(parseUsoAntigravity(USO), env)!.agente, "codex");
  assert.throws(() => desactivarAgentes(["codex"], env), /orquestador/);
  // Elegir como orquestador a uno apagado lo vuelve a activar.
  fijarOrquestador("antigravity", env);
  assert.deepEqual(leerConfigAgentes(env), { orquestador: "antigravity", desactivados: ["opencode"] });
  activarAgentes(["opencode"], env);
  assert.deepEqual(leerConfigAgentes(env).desactivados, []);
  // La sesión (FACTORY_ENTRADA_ORDEN) manda sobre el orquestador guardado.
  assert.deepEqual(ordenAgentes({ ...env, FACTORY_ENTRADA_ORDEN: "claude" } as NodeJS.ProcessEnv), ["claude", "antigravity", "codex", "opencode"]);
});

test("agentes: un agentes.json roto da un error claro", () => {
  const home = carpeta();
  writeFileSync(join(home, "agentes.json"), "{no");
  assert.throws(() => leerConfigAgentes({ FACTORY_HOME: home } as NodeJS.ProcessEnv), /no es JSON válido/);
  writeFileSync(join(home, "agentes.json"), JSON.stringify({ orquestador: "gpt" }));
  assert.throws(() => leerConfigAgentes({ FACTORY_HOME: home } as NodeJS.ProcessEnv), /Agente no válido/);
});

test("agentes: swarm y boost solo en Antigravity", () => {
  assert.equal(conModoGemini("hola", "boost", "antigravity"), "/boost hola");
  assert.equal(conModoGemini("hola", "swarm", "antigravity"), "/swarm hola");
  assert.equal(conModoGemini("hola", null, "codex"), "hola");
  assert.throws(() => conModoGemini("hola", "boost", "codex"), /solo existe en Antigravity/);
});

test("dueño: FACTORY_OWNER, archivo local y genérico", () => {
  const home = carpeta();
  const env = { FACTORY_HOME: home } as NodeJS.ProcessEnv;
  assert.equal(nombreDueno(env), null);
  assert.equal(dueno(env), "el dueño");
  assert.equal(deDueno(env), "del dueño");
  assert.equal(guardarDueno("  Ana  María \notra línea", env), duenoFile(env));
  assert.equal(nombreDueno(env), "Ana María");
  assert.equal(deDueno(env), "de Ana María");
  assert.equal(nombreDueno({ ...env, FACTORY_OWNER: "Luis" }), "Luis");
  assert.equal(nombreDueno({ ...env, FACTORY_OWNER: "   " }), "Ana María");
  assert.throws(() => guardarDueno("   ", env), /vacío/);
  assert.equal(nombreDueno({ FACTORY_OWNER: "x".repeat(80) } as NodeJS.ProcessEnv)?.length, 60);
});
