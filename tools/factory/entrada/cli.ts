/**
 * Entrada de la fábrica: elegir proyecto, ver su estado, entrar con un agente
 * (Gemini primero), continuar chats, decidir skills y, si Gemini no puede,
 * pedir a otro agente un prompt para Gemini.
 *
 * Comandos sin base de datos: se resuelven antes de conectar a PostgreSQL.
 * `fabrica` (sin argumentos) abre el menú interactivo.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { loadProjectConfig, type ProjectConfig } from "../runtimes/orchestrator.js";
import {
  activarAgentes,
  AGENTE_IDS,
  AGENTES,
  agenteActivo,
  agenteArg,
  agenteInstalado,
  conModoGemini,
  desactivarAgentes,
  fijarOrquestador,
  leerConfigAgentes,
  MODOS_GEMINI,
  orquestador,
  contextoInicial,
  ejecutarHeadless,
  elegirAgente,
  enPath,
  geminiAgotado,
  lanzamiento,
  leerUsoAntigravity,
  modeloOpencode,
  modeloRespaldoAntigravity,
  ordenAgentes,
  proyectoAntigravity,
  vetoHeadless,
  type AgenteId,
  type CuotaAntigravity,
  type Modo,
  type ModoGemini,
} from "./agentes.js";
import { chatsDelProyecto, ultimoChat, type Chat } from "./chats.js";
import {
  aprobarPendiente,
  lineas,
  listarPendientes,
  memoriaAgente,
  memoriaConjunta,
  perfil,
  rechazarPendiente,
  sustituirMemoria,
  TOPE_LINEAS,
  type Pendiente,
} from "./brain.js";
import { aplicarCierre, leerMemorias, parseCierre, promptCierre, reanudarHeadless, type ResultadoCierre } from "./cierre.js";
import { isPeak } from "../runtimes/offpeak.js";
import { extraerPrompt, guardarPrompt, promptRedactor, redactores } from "./gemini.js";
import { armarActa, ultimoTranscript } from "./acta.js";
import { cargarProyecto, detectarRelevo, guardarProyecto, listarProyectos, nuevoProyecto, relevoVigente, rutaRelevo, type Proyecto } from "./registro.js";
import {
  agentSkillsHome,
  aplicarModo,
  aplicarSkills,
  aprobar,
  claveDe,
  detectarSkills,
  type EstadoSkills,
  fusionarPropuestas,
  leerCatalogo,
  leerEstadoSkills,
  leerModos,
  type ModoTrabajo,
  modoDe,
  parsePropuestas,
  planAplicar,
  promptPropuesta,
  rechazar,
  sugerirModo,
  yaCargados,
} from "./skills.js";
import { deDueno, duenoFile, guardarDueno, nombreDueno } from "./dueno.js";
import {
  anotarRelevo,
  descendientes,
  encabezadoRelevo,
  excluirTrasLimite,
  MAX_RELEVOS,
  opcionesRelevo,
  respuestaRelevo,
  vigilarLimite,
  type LimiteDetectado,
  type OpcionRelevo,
} from "./relevo.js";

export const COMANDOS_ENTRADA = ["fabrica", "proyectos", "registrar", "entrar", "chats", "skills", "prompt-gemini", "estado", "acta", "cerrar", "memoria", "agentes", "dueno"] as const;

export const HELP_ENTRADA = `Entrada (sin base de datos):
  fabrica                             menú: proyecto → estado → agente / chats / skills / prompt
  proyectos                           proyectos registrados
  registrar <ruta> [--nombre <n>] [--cliente] [--slug <s>] [--alias "a,b"] [--quitar-alias "a"]
            [--relevo "docs/TRASPASO.md,~/ruta/status.md"]   (va primero; también detecta el
                                      status.md del Brain: projects/<slug> o local-only/<slug>)
                                      registra (o refresca el relevo de) un proyecto
  estado <proyecto>                   relevo, siguiente paso, skills, últimos chats y cupo de Gemini
  acta <proyecto> [--agente a]        acta de relevo sin IA (git, cola, final de la última sesión de a);
                                      FACTORY_ACTA_MODELO=ollama:gpt-oss:20b añade un resumen local
  entrar <proyecto> [--agente gemini|codex|claude|opencode] [--nuevo|--continuar|--chat <id>]
         [--modelo <m>] [--dry-run]   abre el agente en el proyecto (por defecto Gemini;
                                      si no tiene cupo, el siguiente de FACTORY_ENTRADA_ORDEN)
  chats <proyecto> [--agente <a>] [--limite <n>] [--cola]
                                      chats de los 4 agentes (carpeta del proyecto, o desde ~ con el
                                      nombre en el título; --cola añade las ejecuciones de la cola)
  skills <proyecto> [detectar | proponer [--agente <a>] | aprobar <a,b> | rechazar <a,b> | aplicar]
                                      propuestas → el dueño aprueba/rechaza → aplicar (agent-skills --project)
  skills <proyecto> modo [<modo>|ninguno]
                                      modo de trabajo (grupo de paquetes de agent-skills): sin nombre,
                                      el actual y el sugerido por el stack; con nombre, lo aplica
  prompt-gemini <proyecto> --tarea <texto> [--agente codex|claude|opencode] [--forzar]
                                      otro agente redacta un prompt para Gemini (fuera del repo)
  cerrar [<proyecto>] --agente <a> [--chat <id>] [--modelo <m>] [--dry-run]
                                      balance estilo Hermes: el mismo agente reanuda su chat y
                                      decide qué guardar. Su memoria se escribe sola; memoria
                                      conjunta y skills nuevas quedan pendientes. Sin proyecto:
                                      el último chat abierto desde ~ (uso fuera de proyectos)
  memoria [estado | pendientes | aprobar <id> | rechazar <id> | compactar --agente <a> | compactar --conjunta [--aplicar]]
                                      Brain: memorias por agente y conjunta (tope ${TOPE_LINEAS} líneas)
  agentes [orquestador <a> | desactivar <a…> | activar <a…>]
                                      quién orquesta (entra por defecto, hace el cierre, va primero
                                      en arquitectura en la cola) y qué agentes están apagados
                                      (también salen de la cola, salvo contrato o FACTORY_RUNTIMES)
  dueno [<nombre>]                    nombre con el que los prompts hablan de ti («la fábrica de Ana»;
                                      FACTORY_OWNER lo cambia para una sesión)
  (entrar --swarm | --boost: modos multiagente de Gemini. swarm = trabajo largo pero no complejo;
   boost = tarea compleja pero no tan larga. Experimentales y gastan mucho cupo.
   Al salir del agente, la entrada pregunta si hacer el cierre; --sin-cierre lo evita.
   Si el agente se queda sin cupo, la entrada lo cierra y te pregunta con qué agente sigues
   (Enter = el recomendado) para abrirlo con un prompt de relevo en la misma terminal.
   FACTORY_RELEVO_ESPERA_S=<n> elige el recomendado si no contestas; FACTORY_RELEVO=0 lo desactiva.)
  (proyecto = slug, nombre o ruta; registro en ~/.local/share/factory/proyectos)
`;

const BOOLEANOS = new Set(["cliente", "nuevo", "continuar", "dry-run", "forzar", "json", "copiar", "cola", "swarm", "boost", "conjunta", "aplicar", "sin-cierre"]);

interface Args {
  pos: string[];
  flags: Map<string, string | true>;
}

export function parseEntrada(argv: string[]): Args {
  const pos: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      pos.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
    if (eq > 0) flags.set(name, arg.slice(eq + 1));
    else if (!BOOLEANOS.has(name) && i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) flags.set(name, argv[++i]!);
    else flags.set(name, true);
  }
  return { pos, flags };
}

const str = (a: Args, name: string) => {
  const v = a.flags.get(name);
  return typeof v === "string" ? v : undefined;
};

/** `2026-12-08 14:05`, hora de Bogotá. */
export function fecha(d: Date): string {
  return d.toLocaleString("sv-SE", { timeZone: "America/Bogota", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/** Encabezados que anuncian el siguiente paso, de más a menos específico. */
const PASO = [
  /next chat first|start here|empieza aqu[ií]|lee primero|siguiente paso|next step|retomar/i,
  /siguiente|pr[oó]xim|next/i,
  /pendiente|falta|todo\b/i,
];

/** Sección «siguiente paso» del relevo (el encabezado más específico que la anuncie), recortada. */
export function siguientePaso(texto: string, maxLineas = 8): string | null {
  const lines = texto.split(/\r?\n/);
  const heading = (l: string) => /^#{1,4}\s/.test(l);
  let i = -1;
  for (const re of PASO) {
    i = lines.findIndex((l) => heading(l) && re.test(l));
    if (i >= 0) break;
  }
  if (i < 0) return null;
  const nivel = lines[i]!.match(/^#+/)![0].length;
  const out: string[] = [];
  for (const l of lines.slice(i + 1)) {
    const h = l.match(/^(#{1,4})\s/);
    if (h && h[1]!.length <= nivel && out.some((x) => x.trim())) break;
    if (l.trim() || out.length) out.push(l.length > 150 ? `${l.slice(0, 149)}…` : l);
    if (out.length >= maxLineas) break;
  }
  const body = out.join("\n").trim();
  return body ? `${lines[i]!.replace(/^#+\s*/, "")}\n${body}` : null;
}

function contratosDir(env: NodeJS.ProcessEnv): string | null {
  if (env.FACTORY_CONTRACTS_DIR) return resolve(env.FACTORY_CONTRACTS_DIR);
  return null;
}

async function contrato(proyecto: Proyecto, env: NodeJS.ProcessEnv, dir: string | null): Promise<ProjectConfig | null> {
  try {
    return await loadProjectConfig(proyecto.ruta, dir ?? contratosDir(env));
  } catch {
    return null;
  }
}

export function lineaCuota(cuota: CuotaAntigravity[]): string {
  if (cuota.length === 0) return "Gemini: sin datos de cupo (agy no instalado o sin sesión).";
  const pct = (c: CuotaAntigravity) => `${c.ventana.replace(/ Limit Remaining/, "")} ${Number.isFinite(c.restante) ? `${c.restante}%` : "?"}`;
  const g = cuota.filter((c) => /gemini/i.test(c.grupo)).map(pct);
  const o = cuota.filter((c) => /claude|gpt/i.test(c.grupo)).map(pct);
  return `Antigravity — Gemini: ${g.join(" · ") || "?"} | Claude/GPT: ${o.join(" · ") || "?"}`;
}

const MARCA: Record<Chat["coincidencia"], string> = { ruta: "", titulo: "  (desde ~, por título)", cola: "  (cola)" };

function formatChats(chats: Chat[], limite: number): string {
  if (chats.length === 0) return "  (sin chats en la carpeta del proyecto)";
  return chats
    .slice(0, limite)
    .map((c, i) => `  ${String(i + 1).padStart(2)}. ${fecha(c.actualizado)}  ${c.agente.padEnd(11)} ${c.titulo.slice(0, 58)}${MARCA[c.coincidencia]}  [${c.id}]`)
    .join("\n");
}

export async function estado(proyecto: Proyecto, env: NodeJS.ProcessEnv, cuota: CuotaAntigravity[]): Promise<string> {
  const relevo = relevoVigente(proyecto);
  const out = [`${proyecto.nombre}  ·  ${proyecto.ruta}${proyecto.cliente ? "  ·  CLIENTE (sin DeepSeek ni gratuitos)" : ""}`];
  if (relevo.length === 0) out.push("Relevo: ninguno (el agente creará TRASPASO.md al cerrar).");
  for (const rel of relevo) out.push(`Relevo: ${rel} (${fecha(statSync(rutaRelevo(proyecto.ruta, rel)).mtime)})`);
  const principal = relevo.find((r) => !/^(AGENTS|CLAUDE)\.md$/.test(r));
  if (principal) {
    const paso = siguientePaso(readFileSync(rutaRelevo(proyecto.ruta, principal), "utf8"));
    if (paso) out.push("", paso.split("\n").map((l) => `  ${l}`).join("\n"));
  }
  const pend = proyecto.skills.propuestas.length;
  out.push("", lineaModo(proyecto, leerEstadoSkills(env), leerModos(env)));
  out.push(`Skills aprobadas: ${proyecto.skills.aprobadas.join(", ") || "ninguna"}${pend ? `  ·  ${pend} propuesta(s) por decidir (factory skills ${proyecto.slug})` : ""}`);
  out.push(lineaCuota(cuota));
  out.push("", "Últimos chats:", formatChats(await chatsDelProyecto(proyecto, env), 6));
  return out.join("\n");
}

function lanzar(argv: string[], cwd: string): number {
  const r = spawnSync(argv[0]!, argv.slice(1), { cwd, stdio: "inherit" });
  if (r.error) throw r.error;
  return r.status ?? 1;
}

/** Aviso de escritorio (si hay notify-send); nunca falla. */
function avisar(titulo: string, cuerpo: string): void {
  try {
    spawnSync("notify-send", ["-a", "Fábrica", titulo, cuerpo], { stdio: "ignore", timeout: 5_000 });
  } catch {
    // Sin entorno gráfico.
  }
}

/**
 * Lanza el agente en la terminal y vigila su cupo. Si se queda sin cupo, lo
 * cierra (la sesión queda guardada y se puede retomar) y devuelve el límite.
 */
async function lanzarVigilado(
  argv: string[],
  cwd: string,
  agente: AgenteId,
  modelo: string | null,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; limite: LimiteDetectado | null }> {
  if (env.FACTORY_RELEVO === "0") return { code: lanzar(argv, cwd), limite: null };
  const child = spawn(argv[0]!, argv.slice(1), { cwd, stdio: "inherit", env });
  // El agente maneja Ctrl-C; la entrada no debe morir con él.
  const ignorar = () => undefined;
  process.on("SIGINT", ignorar);
  let limite: LimiteDetectado | null = null;
  let gracia: NodeJS.Timeout | null = null;
  let matar: NodeJS.Timeout | null = null;
  // Procesos que lanzó el agente (shells, builds…): si siguieran vivos tras cerrarlo,
  // escribirían en la terminal del relevo.
  let arbol: number[] = [];
  const ms = (name: string, def: number) => (Number(env[name]) > 0 ? Number(env[name]) : def);
  const vigilancia = vigilarLimite({ agente, cwd, modelo, env, cadaMs: ms("FACTORY_RELEVO_CADA_MS", 5_000) }, (detectado) => {
    limite = detectado;
    avisar(`Fábrica · ${AGENTES[agente].nombre} sin cupo`, `${detectado.mensaje} — preparando el relevo`);
    // Unos segundos para que el agente termine de escribir su transcript.
    gracia = setTimeout(() => {
      arbol = child.pid ? descendientes(child.pid) : [];
      child.kill("SIGTERM");
      matar = setTimeout(() => {
        // No salió por las buenas: se fuerza.
        if (child.pid) arbol = [...new Set([...arbol, ...descendientes(child.pid)])];
        child.kill("SIGKILL");
      }, 10_000);
    }, ms("FACTORY_RELEVO_GRACIA_MS", 3_000));
  });
  try {
    const code = await new Promise<number>((done, fail) => {
      child.once("error", fail);
      child.once("exit", (status) => done(status ?? 1));
    });
    return { code, limite };
  } finally {
    vigilancia.parar();
    if (gracia) clearTimeout(gracia);
    if (matar) clearTimeout(matar);
    process.off("SIGINT", ignorar);
    if (arbol.length > 0) await terminarArbol(arbol);
    if (limite && process.stdout.isTTY) {
      // Un TUI cerrado por señal puede dejar la terminal en modo crudo o en la pantalla alternativa.
      spawnSync("stty", ["sane"], { stdio: "inherit" });
      process.stdout.write("\x1b[?1049l\x1b[?25h\n");
    }
  }
}

/** Termina los procesos que sigan vivos: SIGTERM y, si a los 2 s siguen, SIGKILL. */
async function terminarArbol(pids: number[]): Promise<void> {
  const senal = (sig: NodeJS.Signals) =>
    pids.filter((pid) => {
      try {
        process.kill(pid, sig);
        return true;
      } catch {
        return false; // ya terminó
      }
    });
  if (senal("SIGTERM").length === 0) return;
  await new Promise((r) => setTimeout(r, 2_000));
  senal("SIGKILL");
}

export interface TerminalRelevo {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  tty: boolean;
}

/**
 * Menú del relevo: el dueño elige a quién pasa el testigo. Enter = la
 * recomendada (la primera); «n», Ctrl+C o Ctrl+D cancelan. Espera sin límite
 * salvo FACTORY_RELEVO_ESPERA_S=<n>, que sigue con la recomendada si nadie
 * contesta. Sin terminal no hay a quién preguntar: solo sigue (con la
 * recomendada) si FACTORY_RELEVO_ESPERA_S está definido; si no, cancela.
 */
export async function elegirRelevo(
  opciones: OpcionRelevo[],
  env: NodeJS.ProcessEnv,
  term: TerminalRelevo = { input: process.stdin, output: process.stdout, tty: Boolean(process.stdin.isTTY) },
): Promise<OpcionRelevo | null> {
  console.error("¿Con quién sigues?");
  for (const [i, o] of opciones.entries()) console.error(`  ${i + 1}) ${o.etiqueta}${i === 0 ? "  (recomendado)" : ""}`);
  // Como mucho un día: un plazo enorme (o Infinity) desborda setTimeout y vence al instante.
  const segundos = Number(env.FACTORY_RELEVO_ESPERA_S) > 0 ? Math.min(Number(env.FACTORY_RELEVO_ESPERA_S), 86_400) : 0;
  if (!term.tty) return segundos > 0 ? opciones[0]! : null;
  const rl = createInterface({ input: term.input, output: term.output, terminal: true });
  // Ctrl+C (en modo terminal llega como evento, no como señal) y Ctrl+D cierran = cancelar.
  rl.on("SIGINT", () => rl.close());
  const cerrado = new Promise<never>((_, fallar) => rl.once("close", () => fallar(new Error("menú cerrado"))));
  cerrado.catch(() => undefined);
  const ac = new AbortController();
  let vencido = false;
  const timer =
    segundos > 0
      ? setTimeout(() => {
          vencido = true;
          ac.abort();
        }, segundos * 1_000)
      : null;
  const espera = segundos > 0 ? ` · en ${segundos} s sigue con 1` : "";
  try {
    for (;;) {
      const texto = await Promise.race([rl.question(`Número · Enter = 1 · n = cancelar${espera}: `, { signal: ac.signal }), cerrado]);
      const r = respuestaRelevo(texto, opciones.length);
      if (r === null) return null;
      if (r !== "invalida") return opciones[r]!;
      console.error(`Elige un número del 1 al ${opciones.length}, Enter o n.`);
    }
  } catch {
    term.output.write("\n");
    // Solo el tiempo vencido elige por el dueño; cerrar el menú es cancelar.
    return vencido ? opciones[0]! : null;
  } finally {
    if (timer) clearTimeout(timer);
    rl.close();
  }
}

interface EntrarOpts {
  agente?: AgenteId;
  modo: Modo;
  chat?: string | null;
  modelo?: string | null;
  dryRun?: boolean;
  /** Modo multiagente de Gemini (`/swarm` o `/boost`), solo Antigravity. */
  modoGemini?: ModoGemini | null;
  /** No preguntar por el cierre al salir del agente. */
  sinCierre?: boolean;
  /** Relevo automático: el agente anterior se quedó sin cupo. */
  relevoDe?: LimiteDetectado | null;
  /** Agentes ya agotados en esta cadena de relevos. */
  excluir?: AgenteId[];
  /** Relevos ya hechos en esta entrada (tope MAX_RELEVOS). */
  relevos?: number;
  /** El modelo de respaldo de Antigravity ya se agotó en esta cadena. */
  respaldoAgotado?: boolean;
}

/** Agentes vetados para un proyecto: un proyecto cliente nunca va a OpenCode. */
export function vetadosPara(proyecto: Pick<Proyecto, "cliente">): AgenteId[] {
  return proyecto.cliente ? ["opencode"] : [];
}

export async function entrar(proyecto: Proyecto, opts: EntrarOpts, env: NodeJS.ProcessEnv, cuota: CuotaAntigravity[]): Promise<number> {
  let agente = opts.agente;
  let modelo = opts.modelo ?? null;
  if (agente && vetadosPara(proyecto).includes(agente)) {
    throw new Error(`${AGENTES[agente].nombre} no se usa en proyectos de cliente: entra con Claude Code o Codex.`);
  }
  if (!agente) {
    const eleccion = elegirAgente(cuota, env, vetadosPara(proyecto));
    if (!eleccion) throw new Error("No hay ningún agente instalado con cupo.");
    agente = eleccion.agente;
    modelo ??= eleccion.modelo;
    console.error(`→ ${eleccion.motivo}`);
  } else if (!agenteInstalado(agente, env)) {
    throw new Error(`${AGENTES[agente].nombre} no está instalado. Prueba otro agente o factory prompt-gemini.`);
  } else if (!agenteActivo(agente, env)) {
    throw new Error(`${AGENTES[agente].nombre} está desactivado (factory agentes activar ${agente}).`);
  } else if (agente === "antigravity" && !modelo && geminiAgotado(cuota)) {
    console.error("Aviso: Gemini sin cupo; usa --modelo claude-opus-5-5-high o factory prompt-gemini.");
  }
  let chat = opts.chat ?? null;
  let cwdChat: string | null = null;
  let modo = opts.modo;
  if (modo === "continuar") {
    const chats = await chatsDelProyecto(proyecto, env, [agente], true);
    const elegido = chat ? (chats.find((c) => c.id === chat) ?? null) : ultimoChat(chats, agente);
    if (elegido) {
      chat = elegido.id;
      cwdChat = elegido.cwd;
    } else if (!chat) {
      console.error(`No hay chats de ${AGENTES[agente].nombre} en este proyecto: se abre uno nuevo.`);
      modo = "nuevo";
    }
  }
  const relevo = relevoVigente(proyecto);
  const globales = yaCargados(proyecto.ruta, leerEstadoSkills(env), leerModos(env));
  const agyProj = agente === "antigravity" ? (proyecto.antigravityProyecto ?? proyectoAntigravity(proyecto.ruta, env)) : null;
  const brain = { perfil: perfil(env), memoria: memoriaAgente(agente, env), conjunta: memoriaConjunta(env) };
  const base = contextoInicial(proyecto, relevo, globales, brain, env);
  let cabecera = "";
  if (opts.relevoDe && !opts.dryRun) {
    console.error(env.FACTORY_ACTA_MODELO ? `Preparando el acta del relevo (resumen con ${env.FACTORY_ACTA_MODELO})…` : "Preparando el acta del relevo…");
    const acta = await armarActa(proyecto, opts.relevoDe, env);
    cabecera = `${encabezadoRelevo(opts.relevoDe, new Date(), acta.archivo)}\n${acta.texto}\n\n`;
  } else if (opts.relevoDe) {
    cabecera = `${encabezadoRelevo(opts.relevoDe)}\n`;
  }
  const inicial = conModoGemini(`${cabecera}${base}`, opts.modoGemini, agente);
  const l = lanzamiento(proyecto, agente, modo, inicial, { chat, modelo, antigravityProyecto: agyProj, cwd: cwdChat });
  if (opts.dryRun) {
    console.log(JSON.stringify(l, null, 2));
    return 0;
  }
  console.error(`Abriendo ${AGENTES[agente].nombre} en ${proyecto.ruta}${chat ? ` (chat ${chat})` : ""}…`);
  const { code, limite } = await lanzarVigilado(l.argv, l.cwd, agente, modelo, env);
  if (limite) {
    // Sin cupo no hay cierre posible con este agente: se pasa el testigo.
    const excluir = excluirTrasLimite(limite, proyecto.cliente, opts.excluir ?? []);
    const respaldoAgotado = (opts.respaldoAgotado ?? false) || (agente === "antigravity" && modelo === modeloRespaldoAntigravity(env));
    // Cupo fresco: decide si Gemini o el respaldo de Antigravity siguen siendo opción.
    const cuotaNueva = await leerUsoAntigravity(env).catch(() => [] as CuotaAntigravity[]);
    const cadena = (opts.relevos ?? 0) + 1;
    const opciones = cadena > MAX_RELEVOS ? [] : opcionesRelevo(limite, modelo, cuotaNueva, excluir, env, respaldoAgotado);
    console.error(`\n⚠ ${AGENTES[agente].nombre} sin cupo: ${limite.mensaje}`);
    if (opciones.length === 0) {
      anotarRelevo({ proyecto: proyecto.ruta, de: limite, a: null, modelo: null }, env);
      avisar("Fábrica · sin relevo", "Ningún otro agente tiene cupo. La sesión quedó guardada.");
      console.error("Ningún otro agente instalado y activo tiene cupo. La sesión quedó guardada: retómala con «continuar» cuando se renueve.");
      return code;
    }
    avisar("Fábrica · relevo", `${AGENTES[agente].nombre} sin cupo: elige en la terminal con quién sigues.`);
    const siguiente = await elegirRelevo(opciones, env);
    if (!siguiente) {
      console.error("Relevo cancelado. La sesión quedó guardada.");
      return code;
    }
    anotarRelevo({ proyecto: proyecto.ruta, de: limite, a: siguiente.agente, modelo: siguiente.modelo }, env);
    return entrar(
      proyecto,
      { ...opts, agente: siguiente.agente, modelo: siguiente.modelo, modo: "nuevo", chat: null, modoGemini: null, relevoDe: limite, excluir, relevos: cadena, respaldoAgotado },
      env,
      cuotaNueva,
    );
  }
  if (!opts.sinCierre && process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const r = (await rl.question(`\n¿Cierre de sesión con ${AGENTES[agente].nombre}? Balance de memoria y skills (s/N): `)).trim();
    rl.close();
    if (/^s/i.test(r)) {
      try {
        console.log(formatCierre(await cerrar(proyecto, agente, chat, env)));
      } catch (error) {
        console.error(`Cierre no hecho: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return code;
}

/** Proyecto ficticio para chats abiertos desde el home (uso fuera de proyectos). */
function proyectoHome(env: NodeJS.ProcessEnv): Proyecto {
  const ruta = (env.HOME || homedir()).replace(/\/$/, "");
  const now = new Date(0).toISOString();
  return { slug: "home", nombre: "home", ruta, alias: [], relevo: [], cliente: false, skills: { aprobadas: [], rechazadas: [], propuestas: [] }, antigravityProyecto: null, creado: now, actualizado: now };
}

function skillsExistentes(env: NodeJS.ProcessEnv): string[] {
  const out = leerCatalogo(env).map((p) => `${p.nombre} (paquete)`);
  const repos = join(agentSkillsHome(env), "repos");
  if (existsSync(repos)) {
    for (const pack of readdirSync(repos).filter((d) => d.startsWith("propias"))) {
      for (const s of readdirSync(join(repos, pack))) out.push(s);
    }
  }
  return out;
}

/**
 * Cierre estilo Hermes con el mismo agente. `proyecto` null = uso fuera de
 * proyectos: el último chat de ese agente abierto desde el home.
 */
export async function cerrar(
  proyecto: Proyecto | null,
  agente: AgenteId,
  chatId: string | null,
  env: NodeJS.ProcessEnv,
  dryRun = false,
  modelo: string | null = null,
): Promise<ResultadoCierre | null> {
  if (proyecto && vetadosPara(proyecto).includes(agente)) {
    throw new Error(`${AGENTES[agente].nombre} no se usa en proyectos de cliente: el cierre no puede reanudar sus sesiones.`);
  }
  if (agente === "opencode" && /deepseek/i.test(modeloOpencode(env)) && isPeak(new Date())) {
    throw new Error("DeepSeek está en hora punta: haz el cierre de OpenCode en horas valle.");
  }
  const base = proyecto ?? proyectoHome(env);
  let chats = await chatsDelProyecto(base, env, [agente], true);
  if (!proyecto) chats = chats.filter((c) => c.cwd === base.ruta);
  const chat = chatId ? chats.find((c) => c.id === chatId || c.id.startsWith(chatId)) : (proyecto ? ultimoChat(chats, agente) : chats[0]);
  if (!chat) throw new Error(`No encuentro ${chatId ? `el chat ${chatId}` : "un chat"} de ${AGENTES[agente].nombre}${proyecto ? ` en ${proyecto.nombre}` : " abierto desde ~"}.`);
  const mem = leerMemorias(agente, env);
  const prompt = promptCierre({ agente, proyecto, memoriaPropia: mem.propia, conjunta: mem.conjunta, skillsExistentes: skillsExistentes(env), env });
  console.error(`${AGENTES[agente].nombre} hace balance de «${chat.titulo}» (${chat.id.slice(0, 12)})…`);
  const cierre = parseCierre(await reanudarHeadless(agente, chat.id, prompt, chat.cwd, env, modelo));
  if (dryRun) {
    console.log(JSON.stringify(cierre, null, 2));
    return null;
  }
  return aplicarCierre(cierre, agente, proyecto, env);
}

export function formatCierre(r: ResultadoCierre | null): string {
  if (!r) return "";
  const out = ["Cierre:"];
  for (const m of r.memoria) {
    if (m.agregadas.length) out.push(`  memoria ${m.archivo.split("/").slice(-2).join("/")}: +${m.agregadas.length}`, ...m.agregadas.map((e) => `    + ${e}`));
    if (m.sinEspacio.length) out.push(`  SIN ESPACIO (tope ${TOPE_LINEAS}): ${m.sinEspacio.length} entrada(s). Compacta: factory memoria compactar --agente …`, ...m.sinEspacio.map((e) => `    ! ${e}`));
  }
  if (r.pendientes.length) out.push(`  pendientes de aprobar: ${r.pendientes.length} (factory memoria pendientes)`, ...r.pendientes.map((p) => `    ? ${formatPendiente(p)}`));
  if (r.relevo) out.push(r.relevo.archivo ? `  relevo anotado en ${r.relevo.archivo}` : `  relevo (cópialo al del repo si el agente no lo hizo):\n${r.relevo.texto.split("\n").map((l) => `    ${l}`).join("\n")}`);
  if (r.descartado.length) out.push(`  descartado: ${r.descartado.length}`, ...r.descartado.map((d) => `    - ${d.texto} (${d.motivo})`));
  if (out.length === 1) out.push("  nada que guardar.");
  return out.join("\n");
}

export function formatPendiente(p: Pendiente): string {
  const que = p.tipo === "conjunta" ? `conjunta: ${p.texto}` : `skill ${p.skill?.nombre} [${p.skill?.ambito}]: ${p.skill?.descripcion}`;
  return `[${p.id}] ${que}  — ${p.agente}${p.proyecto ? ` · ${p.proyecto}` : ""}${p.privado ? " · privado" : ""}`;
}

async function cmdMemoria(a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  const sub = a.pos[1] ?? "estado";
  switch (sub) {
    case "estado": {
      const out = ["Brain — memorias (líneas / tope):"];
      for (const ag of AGENTE_IDS) {
        const f = memoriaAgente(ag, env);
        const fl = memoriaAgente(ag, env, true);
        out.push(`  ${ag.padEnd(12)} ${String(lineas(f)).padStart(3)}/${TOPE_LINEAS}  ${f}${existsSync(fl) ? `  (+ local ${lineas(fl)})` : ""}`);
      }
      const c = memoriaConjunta(env);
      out.push(`  ${"conjunta".padEnd(12)} ${String(lineas(c)).padStart(3)}/${TOPE_LINEAS}  ${c}${existsSync(memoriaConjunta(env, true)) ? `  (+ local ${lineas(memoriaConjunta(env, true))})` : ""}`);
      out.push(`Pendientes por aprobar: ${listarPendientes(env).length}`);
      console.log(out.join("\n"));
      return 0;
    }
    case "pendientes": {
      const ps = listarPendientes(env);
      console.log(ps.length ? ps.map(formatPendiente).join("\n") : "Nada pendiente.");
      for (const p of ps.filter((x) => x.tipo === "skill")) console.log(`\n--- skill ${p.skill?.nombre} (${p.id}) ---\n${p.skill?.cuerpo}\n`);
      return 0;
    }
    case "aprobar":
    case "rechazar": {
      const ids = (a.pos[2] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (!ids.length) throw new Error(`Uso: factory memoria ${sub} <id[,id]>`);
      for (const id of ids) {
        if (sub === "aprobar") console.log(`aprobado ${id}: ${(await aprobarPendiente(id, env)).detalle}`);
        else console.log(`rechazado ${(await rechazarPendiente(id, env)).id} (archivado)`);
      }
      return 0;
    }
    case "compactar": {
      const conjunta = a.flags.has("conjunta");
      const agente = conjunta ? (a.flags.get("agente") ? agenteArg(str(a, "agente")) : "claude") : agenteArg(str(a, "agente"));
      const file = conjunta ? memoriaConjunta(env) : memoriaAgente(agente, env);
      if (!existsSync(file)) throw new Error(`No existe ${file}.`);
      const veto = vetoHeadless(proyectoHome(env), agente, env);
      if (veto) throw new Error(veto);
      const prompt = [
        `Compacta este archivo de memoria del Brain ${deDueno(env)}. Solo lectura: no modifiques archivos, responde con el contenido nuevo.`,
        `Objetivo: ≤ ${Math.round(TOPE_LINEAS * 0.75)} líneas. Conserva la cabecera, las preferencias estables, las decisiones y los hechos duraderos; fusiona duplicados; quita lo caducado o derivable del repo.`,
        "Responde SOLO con el Markdown completo del archivo nuevo, sin comentarios.",
        "",
        readFileSync(file, "utf8"),
      ].join("\n");
      const nuevo = (await ejecutarHeadless(agente, prompt, env.HOME || homedir(), env)).replace(/^```(?:markdown|md)?\n|\n```$/g, "");
      const n = nuevo.trim().split("\n").length;
      if (n > TOPE_LINEAS || n < 3) throw new Error(`La compactación devolvió ${n} líneas: no se aplica.`);
      if (conjunta && !a.flags.has("aplicar")) {
        console.log(`${nuevo}\n\n(${n} líneas. La memoria conjunta necesita tu OK: repite con --aplicar.)`);
        return 0;
      }
      const copia = sustituirMemoria(file, nuevo, env);
      console.log(`Compactada ${file}: ${n} líneas. Copia anterior: ${copia}`);
      return 0;
    }
    default:
      throw new Error(`Subcomando de memoria desconocido: ${sub}.`);
  }
}

async function cmdSkills(proyecto: Proyecto, a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  const sub = a.pos[2] ?? "ver";
  const catalogo = leerCatalogo(env);
  const modos = leerModos(env);
  if (catalogo.length === 0 && sub !== "modo") throw new Error("No se encontró el catálogo de agent-skills (packs.conf).");
  const cargados = () => yaCargados(proyecto.ruta, leerEstadoSkills(env), modos);
  let p = proyecto;
  switch (sub) {
    case "ver":
      break;
    case "modo": {
      const nombre = a.pos[3];
      if (!nombre) {
        console.log(lineaModo(p, leerEstadoSkills(env), modos));
        console.log(`Modos: ${modos.map((m) => `${m.nombre} (${m.packs.join(", ") || "sin paquetes"})`).join(" · ") || "ninguno en packs.conf"}`);
        return 0;
      }
      if (nombre !== "ninguno" && !modos.some((m) => m.nombre === nombre)) {
        throw new Error(`No hay modo «${nombre}». Modos: ${modos.map((m) => m.nombre).join(", ") || "ninguno"} (o «ninguno»).`);
      }
      console.log(await aplicarModo(p.ruta, nombre, env));
      // Lo que el modo ya carga deja de estar «por decidir».
      const limpias = fusionarPropuestas(p.skills, [], cargados());
      if (limpias.propuestas.length !== p.skills.propuestas.length) guardarProyecto({ ...p, skills: limpias }, env);
      return 0;
    }
    case "detectar":
      p = { ...p, skills: fusionarPropuestas(p.skills, detectarSkills(p.ruta, catalogo), cargados()) };
      guardarProyecto(p, env);
      break;
    case "proponer": {
      const agente = a.flags.get("agente") ? agenteArg(str(a, "agente")) : (ordenAgentes(env).find((x) => agenteInstalado(x, env) && !vetoHeadless(p, x, env)) ?? null);
      if (!agente) throw new Error("No hay agente disponible para proponer skills.");
      const veto = vetoHeadless(p, agente, env, new Date(), a.flags.has("forzar"));
      if (veto) throw new Error(veto);
      console.error(`${AGENTES[agente].nombre} revisa el proyecto (solo lectura)…`);
      const texto = await ejecutarHeadless(agente, promptPropuesta(p, catalogo, cargados(), env), p.ruta, env);
      const nuevas = [...detectarSkills(p.ruta, catalogo), ...parsePropuestas(texto, catalogo)];
      p = { ...p, skills: fusionarPropuestas(p.skills, nuevas, cargados()) };
      guardarProyecto(p, env);
      break;
    }
    case "aprobar":
    case "rechazar": {
      const claves = (a.pos[3] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (claves.length === 0) throw new Error(`Uso: factory skills ${p.slug} ${sub} <pack1,pack2|nuevo:dueño/repo>`);
      p = { ...p, skills: sub === "aprobar" ? aprobar(p.skills, claves) : rechazar(p.skills, claves) };
      guardarProyecto(p, env);
      break;
    }
    case "aplicar": {
      const plan = planAplicar(p, leerEstadoSkills(env), catalogo, modos);
      const log = await aplicarSkills(p, plan, env);
      console.log(log.length ? log.join("\n") : "Nada que cambiar: el proyecto ya tiene lo aprobado.");
      if (plan.yaGlobales.length) console.log(`Ya activas para todos: ${plan.yaGlobales.join(", ")}.`);
      if (plan.yaEnModo.length) console.log(`Ya las trae el modo del proyecto: ${plan.yaEnModo.join(", ")}.`);
      if (plan.reposPendientes.length) console.log(`Repos aprobados sin integrar (añadirlos a packs.conf a mano): ${plan.reposPendientes.join(", ")}.`);
      return 0;
    }
    default:
      throw new Error(`Subcomando de skills desconocido: ${sub}.`);
  }
  const estadoSkills = leerEstadoSkills(env);
  console.log(formatSkills(p, catalogo.map((c) => c.nombre), estadoSkills.global));
  console.log(`  ${lineaModo(p, estadoSkills, modos)}`);
  return 0;
}

/** «Modo: proyectos (calidad, arquitectura)» o, sin modo, el sugerido por el stack y cómo aplicarlo. */
export function lineaModo(p: Proyecto, estado: EstadoSkills, modos: ModoTrabajo[]): string {
  if (modos.length === 0) return `Modo: ${estado.modos[p.ruta] ? `«${estado.modos[p.ruta]}», pero` : "—"} (agent-skills sin @modo en packs.conf)`;
  const actual = modoDe(p.ruta, estado, modos);
  if (actual) return `Modo: ${actual.nombre} (${actual.packs.join(", ") || "sin paquetes"})`;
  const huerfano = estado.modos[p.ruta];
  const sugerido = sugerirModo(p.ruta, modos);
  const pista = sugerido ? `sugerido: ${sugerido.modo}, ${sugerido.motivo} → factory skills ${p.slug} modo ${sugerido.modo}` : `factory skills ${p.slug} modo <${modos.map((m) => m.nombre).join("|")}>`;
  return `Modo: —${huerfano ? ` («${huerfano}» ya no existe en packs.conf)` : ""} (${pista})`;
}

export function formatSkills(p: Proyecto, catalogo: string[], globales: string[]): string {
  const out = [`Skills de ${p.nombre} (catálogo: ${catalogo.join(", ")}; globales: ${globales.join(", ") || "ninguna"})`];
  out.push(`  Aprobadas:  ${p.skills.aprobadas.join(", ") || "—"}`);
  out.push(`  Rechazadas: ${p.skills.rechazadas.join(", ") || "—"}`);
  if (p.skills.propuestas.length === 0) out.push("  Propuestas: — (factory skills <proyecto> detectar | proponer)");
  else {
    out.push("  Propuestas por decidir:");
    for (const s of p.skills.propuestas) out.push(`    ${claveDe(s).padEnd(28)} [${s.origen}] ${s.motivo}`);
    out.push(`  → factory skills ${p.slug} aprobar <a,b>  ·  rechazar <a,b>  ·  luego aplicar`);
  }
  return out.join("\n");
}

async function cmdPromptGemini(proyecto: Proyecto, tarea: string, agentePedido: AgenteId | null, forzar: boolean, env: NodeJS.ProcessEnv, contracts: string | null): Promise<string> {
  const candidatos = agentePedido ? [agentePedido] : redactores(proyecto, env);
  const agente = candidatos[0];
  if (!agente) throw new Error("No hay agente redactor disponible (Codex, Claude u OpenCode).");
  if (agente === "antigravity") throw new Error("El redactor no puede ser Antigravity: el prompt es para cuando Gemini no está disponible.");
  const veto = vetoHeadless(proyecto, agente, env, new Date(), forzar);
  if (veto) throw new Error(veto);
  console.error(`${AGENTES[agente].nombre} redacta el prompt para Gemini (solo lectura)…`);
  const texto = await ejecutarHeadless(agente, promptRedactor(proyecto, tarea, relevoVigente(proyecto), await contrato(proyecto, env, contracts), env), proyecto.ruta, env);
  const file = guardarPrompt(proyecto, tarea, extraerPrompt(texto), agente, env);
  return file;
}

function copiar(file: string): boolean {
  const r = spawnSync("wl-copy", [], { input: readFileSync(file), stdio: ["pipe", "ignore", "ignore"] });
  return r.status === 0;
}

/** Menú interactivo. */
async function menu(env: NodeJS.ProcessEnv, contracts: string | null): Promise<number> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const pedir = async (q: string) => (await rl.question(q)).trim();
  const elegir = async <T>(titulo: string, opciones: Array<[string, T]>): Promise<T | null> => {
    console.log(`\n${titulo}`);
    for (const [i, [label]] of opciones.entries()) console.log(`  ${i + 1}) ${label}`);
    const n = Number(await pedir("> "));
    return Number.isInteger(n) && n >= 1 && n <= opciones.length ? opciones[n - 1]![1] : null;
  };
  try {
    let elegido: Proyecto | null = null;
    while (!elegido) {
      const proyectos = listarProyectos(env);
      const config = leerConfigAgentes(env);
      const lider = AGENTES[orquestador(env)].nombre;
      type Inicio = Proyecto | "nuevo" | "agentes" | "pendientes" | "salir";
      const opciones: Array<[string, Inicio]> = [
        ...proyectos.map((p) => [`${p.nombre}${p.cliente ? " (cliente)" : ""}  —  ${p.ruta}`, p] as [string, Inicio]),
        ["Registrar proyecto nuevo", "nuevo"],
        [`Agentes: orquestador ${lider}${config.desactivados.length ? ` · desactivados: ${config.desactivados.join(", ")}` : ""}`, "agentes"],
        [`Pendientes por aprobar (${listarPendientes(env).length}): memoria conjunta y skills propias`, "pendientes"],
        ["Salir", "salir"],
      ];
      const sel = await elegir<Inicio>("Fábrica — proyectos", opciones);
      if (!sel || sel === "salir") return 0;
      if (sel === "agentes") {
        await menuAgentes(elegir, env);
        continue;
      }
      if (sel === "pendientes") {
        await revisarPendientes(pedir, env);
        continue;
      }
      if (sel === "nuevo") {
        const ruta = resolve((await pedir("Ruta del proyecto: ")).replace(/^~/, env.HOME ?? ""));
        const cliente = /^s/i.test(await pedir("¿Es de un cliente? (s/N): "));
        elegido = nuevoProyecto(ruta, { cliente });
        guardarProyecto(elegido, env);
      } else elegido = sel;
    }
    let proyecto: Proyecto = elegido;
    const cuota = await leerUsoAntigravity(env);
    const geminiDisponible = agenteInstalado("antigravity", env) && agenteActivo("antigravity", env);
    for (;;) {
      console.log(`\n${await estado(proyecto, env, cuota)}`);
      const recomendado = elegirAgente(cuota, env, vetadosPara(proyecto));
      const accion = await elegir("¿Qué hacemos?", [
        [`Entrar con ${recomendado ? recomendado.motivo : "el agente recomendado"} (chat nuevo con relevo)`, "auto"],
        ["Continuar el último chat de un agente", "continuar"],
        ["Elegir un chat de la lista", "chat"],
        ["Entrar con otro agente (chat nuevo)", "otro"],
        ...(geminiDisponible
          ? ([
              [`Gemini swarm: ${MODOS_GEMINI.swarm} (gasta mucho cupo)`, "swarm"],
              [`Gemini boost: ${MODOS_GEMINI.boost} (gasta mucho cupo)`, "boost"],
            ] as Array<[string, string]>)
          : []),
        ["Skills: detectar / proponer / aprobar / aplicar", "skills"],
        ["Prompt para Gemini con otro agente", "prompt"],
        ["Cierre de sesión: balance de memoria y skills (el mismo agente)", "cierre"],
        [`Pendientes por aprobar (${listarPendientes(env).length}): memoria conjunta y skills propias`, "pendientes"],
        ["Salir", "salir"],
      ] as Array<[string, string]>);
      if (!accion || accion === "salir") return 0;
      if (accion === "swarm" || accion === "boost") {
        rl.close();
        return entrar(proyecto, { agente: "antigravity", modo: "nuevo", modoGemini: accion }, env, cuota);
      }
      if (accion === "cierre") {
        const ag = await elegir("¿Con qué agente trabajaste?", AGENTE_IDS.filter((x) => agenteInstalado(x, env)).map((x) => [AGENTES[x].nombre, x] as [string, AgenteId]));
        if (!ag) continue;
        try {
          console.log(formatCierre(await cerrar(proyecto, ag, null, env)));
        } catch (error) {
          console.log(`No se pudo: ${error instanceof Error ? error.message : String(error)}`);
        }
        continue;
      }
      if (accion === "pendientes") {
        await revisarPendientes(pedir, env);
        continue;
      }
      if (accion === "auto") {
        rl.close();
        return entrar(proyecto, { modo: "nuevo" }, env, cuota);
      }
      if (accion === "continuar" || accion === "otro") {
        const ag = await elegir(
          "Agente",
          ordenAgentes(env)
            .filter((x) => agenteInstalado(x, env) && !vetadosPara(proyecto).includes(x))
            .map((x) => [AGENTES[x].nombre, x] as [string, AgenteId]),
        );
        if (!ag) continue;
        rl.close();
        return entrar(proyecto, { agente: ag, modo: accion === "continuar" ? "continuar" : "nuevo" }, env, cuota);
      }
      if (accion === "chat") {
        const chats = (await chatsDelProyecto(proyecto, env)).filter((x) => !vetadosPara(proyecto).includes(x.agente)).slice(0, 20);
        const c = await elegir("Chats", chats.map((x) => [`${fecha(x.actualizado)}  ${x.agente.padEnd(11)} ${x.titulo.slice(0, 58)}${MARCA[x.coincidencia]}`, x] as [string, Chat]));
        if (!c) continue;
        rl.close();
        return entrar(proyecto, { agente: c.agente, modo: "continuar", chat: c.id }, env, cuota);
      }
      if (accion === "skills") {
        const catalogo = leerCatalogo(env);
        const modos = leerModos(env);
        if (!modoDe(proyecto.ruta, leerEstadoSkills(env), modos)) {
          const sugerido = sugerirModo(proyecto.ruta, modos);
          if (sugerido && /^s/i.test(await pedir(`Sin modo de trabajo. ¿Aplicar «${sugerido.modo}» (${sugerido.motivo})? (s/N): `))) {
            try {
              console.log(await aplicarModo(proyecto.ruta, sugerido.modo, env));
            } catch (error) {
              console.log(`No se pudo: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
        const cargados = () => yaCargados(proyecto.ruta, leerEstadoSkills(env), modos);
        const nuevas = detectarSkills(proyecto.ruta, catalogo);
        proyecto = { ...proyecto, skills: fusionarPropuestas(proyecto.skills, nuevas, cargados()) };
        if (/^s/i.test(await pedir("¿Pedir además propuesta a un agente (lee el repo)? (s/N): "))) {
          const ag = ordenAgentes(env).find((x) => agenteInstalado(x, env) && !vetoHeadless(proyecto, x, env));
          if (ag) {
            console.log(`${AGENTES[ag].nombre} revisa el proyecto…`);
            try {
              const texto = await ejecutarHeadless(ag, promptPropuesta(proyecto, catalogo, cargados(), env), proyecto.ruta, env);
              proyecto = { ...proyecto, skills: fusionarPropuestas(proyecto.skills, parsePropuestas(texto, catalogo), cargados()) };
            } catch (error) {
              console.log(`No se pudo: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
        for (const s of [...proyecto.skills.propuestas]) {
          const r = await pedir(`${claveDe(s)} — ${s.motivo} [${s.origen}]  ¿(a)probar / (r)echazar / (d)espués? `);
          if (/^a/i.test(r)) proyecto = { ...proyecto, skills: aprobar(proyecto.skills, [claveDe(s)]) };
          else if (/^r/i.test(r)) proyecto = { ...proyecto, skills: rechazar(proyecto.skills, [claveDe(s)]) };
        }
        guardarProyecto(proyecto, env);
        const plan = planAplicar(proyecto, leerEstadoSkills(env), catalogo, modos);
        if ((plan.encender.length || plan.apagar.length) && /^s/i.test(await pedir(`Aplicar (encender: ${plan.encender.join(", ") || "—"}; apagar: ${plan.apagar.join(", ") || "—"})? (s/N): `))) {
          console.log((await aplicarSkills(proyecto, plan, env)).join("\n"));
        }
        continue;
      }
      if (accion === "prompt") {
        const tarea = await pedir("Tarea para Gemini: ");
        if (!tarea) continue;
        try {
          const file = await cmdPromptGemini(proyecto, tarea, null, false, env, contracts);
          console.log(`Prompt guardado: ${file}${copiar(file) ? " (copiado al portapapeles)" : ""}`);
        } catch (error) {
          console.log(`No se pudo: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  } finally {
    rl.close();
  }
}

/** Líneas de `factory doctor` sobre la entrada: registro, skills, cupo de Gemini y herramientas. */
export async function diagnosticoEntrada(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const out: string[] = [];
  let proyectos: Proyecto[] = [];
  try {
    proyectos = listarProyectos(env);
  } catch (error) {
    out.push(`registro      FALLA ${error instanceof Error ? error.message : String(error)}`);
  }
  const rotos = proyectos.filter((p) => !existsSync(p.ruta)).map((p) => p.slug);
  out.push(`proyectos     ${proyectos.length} registrados${rotos.length ? ` · ruta ya no existe: ${rotos.join(", ")}` : ""}`);
  const catalogo = leerCatalogo(env);
  const estadoSkills = leerEstadoSkills(env);
  const modos = leerModos(env);
  const sinModo = modos.length ? proyectos.filter((p) => !modoDe(p.ruta, estadoSkills, modos)).map((p) => `${p.slug}${estadoSkills.modos[p.ruta] ? ` («${estadoSkills.modos[p.ruta]}» ya no existe)` : ""}`) : [];
  out.push(`agent-skills  ${catalogo.length ? `catálogo: ${catalogo.map((c) => c.nombre).join(", ")} · globales: ${estadoSkills.global.join(", ") || "ninguna"} · modos: ${modos.map((m) => m.nombre).join(", ") || "ninguno"}${sinModo.length ? ` · sin modo: ${sinModo.join(", ")}` : ""}` : "FALLA: sin packs.conf"}`);
  out.push(`gemini        ${lineaCuota(await leerUsoAntigravity(env))}`);
  const orden = ordenAgentes(env).map((a) => `${a}${agenteInstalado(a, env) ? "" : " (no instalado)"}`);
  const apagados = leerConfigAgentes(env).desactivados;
  out.push(`entrada       orquestador: ${orquestador(env)} · orden: ${orden.join(" → ")}${apagados.length ? ` · desactivados: ${apagados.join(", ")}` : ""}`);
  for (const [bin, uso] of [["sqlite3", "chats de Antigravity"], ["wl-copy", "copiar prompts"]] as const) {
    if (!enPath(bin, env)) out.push(`aviso         falta ${bin} (${uso})`);
  }
  return out;
}

function modoGeminiArg(a: Args): ModoGemini | null {
  if (a.flags.has("swarm") && a.flags.has("boost")) throw new Error("Elige --swarm o --boost, no los dos.");
  return a.flags.has("swarm") ? "swarm" : a.flags.has("boost") ? "boost" : null;
}

/** Estado de los agentes: orquestador, activos, instalados y cupo de Gemini. */
export function formatAgentes(env: NodeJS.ProcessEnv, cuota: CuotaAntigravity[] | null = null): string {
  const config = leerConfigAgentes(env);
  const lider = orquestador(env);
  const filas = ordenAgentes(env, true).map((a) => {
    const marca = a === lider ? "★" : " ";
    const activo = config.desactivados.includes(a) ? "desactivado" : "activo";
    const extra = [agenteInstalado(a, env) ? "" : "no instalado", a === "antigravity" && cuota ? lineaCuota(cuota) : ""].filter(Boolean).join(" · ");
    return `  ${marca} ${a.padEnd(12)} ${AGENTES[a].nombre.padEnd(22)} ${activo.padEnd(12)} ${extra}`.trimEnd();
  });
  return [
    `Agentes de la fábrica (★ orquestador${config.orquestador ? "" : ", por defecto"}):`,
    ...filas,
    `Orden de entrada: ${ordenAgentes(env).join(" → ")}`,
    "El orquestador entra por defecto, reparte el trabajo (con subagentes, swarm o boost), hace el cierre y va primero en arquitectura en la cola.",
  ].join("\n");
}

async function cmdAgentes(a: Args, env: NodeJS.ProcessEnv): Promise<number> {
  const accion = a.pos[1];
  const ids = a.pos.slice(2).flatMap((x) => x.split(",")).map((x) => x.trim()).filter(Boolean).map(agenteArg);
  if (accion === "orquestador") {
    if (ids.length !== 1) throw new Error("Uso: factory agentes orquestador <claude|codex|opencode|antigravity>");
    fijarOrquestador(ids[0]!, env);
  } else if (accion === "desactivar" || accion === "activar") {
    if (!ids.length) throw new Error(`Uso: factory agentes ${accion} <agente> [<agente>…]`);
    if (accion === "desactivar") desactivarAgentes(ids, env);
    else activarAgentes(ids, env);
  } else if (accion) throw new Error("Uso: factory agentes [orquestador <a> | desactivar <a…> | activar <a…>]");
  console.log(formatAgentes(env, await leerUsoAntigravity(env)));
  return 0;
}

/** Recorre los pendientes uno a uno: aprobar, rechazar (se archiva) o dejar. */
async function revisarPendientes(pedir: (q: string) => Promise<string>, env: NodeJS.ProcessEnv): Promise<void> {
  const pendientes = listarPendientes(env);
  if (!pendientes.length) console.log("No hay pendientes.");
  for (const p of pendientes) {
    if (p.tipo === "skill") console.log(`\n--- skill ${p.skill?.nombre} ---\n${p.skill?.cuerpo}\n`);
    const r = await pedir(`${formatPendiente(p)}\n  ¿(a)probar / (r)echazar / (d)espués? `);
    try {
      if (/^a/i.test(r)) console.log(`  ✓ ${(await aprobarPendiente(p.id, env)).detalle}`);
      else if (/^r/i.test(r)) console.log(`  ✗ archivado ${(await rechazarPendiente(p.id, env)).id}`);
    } catch (error) {
      console.log(`  No se pudo: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Submenú de agentes: orquestador, activar, desactivar. */
async function menuAgentes(
  elegir: <T>(titulo: string, opciones: Array<[string, T]>) => Promise<T | null>,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  for (;;) {
    console.log(`\n${formatAgentes(env, await leerUsoAntigravity(env))}`);
    const config = leerConfigAgentes(env);
    const accion = await elegir("Agentes", [
      ["Cambiar el orquestador", "orquestador"],
      ["Desactivar un agente (sin suscripción, sin cupo…)", "desactivar"],
      ...(config.desactivados.length ? [["Activar un agente", "activar"] as [string, string]] : []),
      ["Volver", "volver"],
    ] as Array<[string, string]>);
    if (!accion || accion === "volver") return;
    const lider = orquestador(env);
    const candidatos =
      accion === "activar"
        ? config.desactivados
        : accion === "desactivar"
          ? AGENTE_IDS.filter((x) => x !== lider && !config.desactivados.includes(x))
          : AGENTE_IDS.filter((x) => x !== lider);
    const ag = await elegir("¿Cuál?", candidatos.map((x) => [AGENTES[x].nombre, x] as [string, AgenteId]));
    if (!ag) continue;
    try {
      if (accion === "orquestador") fijarOrquestador(ag, env);
      else if (accion === "desactivar") desactivarAgentes([ag], env);
      else activarAgentes([ag], env);
    } catch (error) {
      console.log(`No se pudo: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Opciones de `factory registrar` (y del alta desde el panel). */
export interface OpcionesRegistro {
  nombre?: string;
  slug?: string;
  /** Solo puede encender la marca: un proyecto de cliente no deja de serlo al re-registrarlo. */
  cliente?: boolean;
  /** Archivos de relevo extra, separados por comas (relativos al proyecto, absolutos o con `~/`). */
  relevo?: string;
  alias?: string;
  quitarAlias?: string;
}

/**
 * Registra o actualiza un proyecto (lo usan `factory registrar` y el panel):
 * relevo detectado, alias, proyecto de Antigravity y skills propuestas por el stack.
 */
export function registrarProyecto(
  ruta: string,
  opts: OpcionesRegistro,
  env: NodeJS.ProcessEnv = process.env,
): { proyecto: Proyecto; archivo: string; nuevo: boolean } {
  let p: Proyecto;
  let nuevo = false;
  try {
    const previo = cargarProyecto(ruta, env);
    // Se conservan las entradas manuales (--relevo) que sigan existiendo.
    const detectado = detectarRelevo(previo.ruta, previo.slug, env);
    const manuales = previo.relevo.filter((r) => isAbsolute(r) || !detectado.includes(r));
    p = {
      ...previo,
      relevo: [...new Set([...detectado, ...manuales])].filter((r) => existsSync(rutaRelevo(previo.ruta, r))),
      cliente: opts.cliente === true || previo.cliente,
      nombre: opts.nombre?.trim() || previo.nombre,
    };
  } catch {
    p = nuevoProyecto(ruta, { nombre: opts.nombre, slug: opts.slug, cliente: opts.cliente === true, env });
    nuevo = true;
    // Dos carpetas con el mismo nombre en rutas distintas: guardar pisaba el registro del otro.
    const choca = listarProyectos(env).find((x) => x.slug === p.slug && x.ruta !== p.ruta);
    if (choca) throw new Error(`Ya hay un proyecto «${choca.nombre}» con el identificador ${p.slug} (${choca.ruta}); usa otro (--slug).`);
  }
  if (opts.relevo) {
    const nuevos = opts.relevo.split(",").map((x) => x.trim().replace(/^~(?=[/\\])/, env.HOME ?? homedir())).filter(Boolean);
    const faltan = nuevos.filter((r) => !existsSync(rutaRelevo(p.ruta, r)));
    if (faltan.length) throw new Error(`No existe: ${faltan.join(", ")}.`);
    p = { ...p, relevo: [...new Set([...nuevos, ...p.relevo])] };
  }
  if (opts.quitarAlias) {
    const fuera = new Set(opts.quitarAlias.split(",").map((x) => x.trim()));
    p = { ...p, alias: p.alias.filter((x) => !fuera.has(x)) };
  }
  if (opts.alias) p = { ...p, alias: [...new Set([...p.alias, ...opts.alias.split(",").map((x) => x.trim()).filter(Boolean)])] };
  p = { ...p, antigravityProyecto: p.antigravityProyecto ?? proyectoAntigravity(p.ruta, env) };
  const catalogo = leerCatalogo(env);
  if (catalogo.length) p = { ...p, skills: fusionarPropuestas(p.skills, detectarSkills(p.ruta, catalogo), yaCargados(p.ruta, leerEstadoSkills(env), leerModos(env))) };
  return { proyecto: p, archivo: guardarProyecto(p, env), nuevo };
}

/**
 * Resuelve un comando de entrada; devuelve null si no lo es (lo atiende la CLI
 * de la cola). `contracts` es el directorio de contratos de la fábrica.
 */
export async function mainEntrada(argv: string[], contracts: string | null = null, env: NodeJS.ProcessEnv = process.env): Promise<number | null> {
  const a = parseEntrada(argv);
  const cmd = a.pos[0];
  if (!cmd || !(COMANDOS_ENTRADA as readonly string[]).includes(cmd)) return null;
  const json = a.flags.has("json");
  if (cmd === "fabrica") return menu(env, contracts);
  if (cmd === "memoria") return cmdMemoria(a, env);
  if (cmd === "agentes") return cmdAgentes(a, env);
  if (cmd === "dueno") {
    const nombre = a.pos.slice(1).join(" ").trim();
    if (nombre) {
      const file = guardarDueno(nombre, env);
      console.log(`Guardado en ${file}: ${nombreDueno({ ...env, FACTORY_OWNER: "" })}`);
      if (env.FACTORY_OWNER?.trim()) console.log(`En esta sesión manda FACTORY_OWNER=${nombreDueno(env)}.`);
    }
    else console.log(nombreDueno(env) ?? `Sin nombre: los prompts dicen «el dueño». Fíjalo con factory dueno <nombre> (${duenoFile(env) ?? "sin HOME"}).`);
    return 0;
  }
  if (cmd === "cerrar" && (!a.pos[1] || a.pos[1] === "home")) {
    if (!a.flags.get("agente")) throw new Error("Uso: factory cerrar [<proyecto>] --agente <claude|codex|opencode|antigravity> [--chat <id>]");
    console.log(formatCierre(await cerrar(null, agenteArg(str(a, "agente")), str(a, "chat") ?? null, env, a.flags.has("dry-run"), str(a, "modelo") ?? null)));
    return 0;
  }
  if (cmd === "proyectos") {
    const ps = listarProyectos(env);
    if (json) console.log(JSON.stringify(ps, null, 2));
    else console.log(ps.length ? ps.map((p) => `${p.slug.padEnd(22)} ${p.nombre.padEnd(24)} ${p.ruta}${p.cliente ? "  (cliente)" : ""}`).join("\n") : "Ninguno. Usa factory registrar <ruta>.");
    return 0;
  }
  if (cmd === "registrar") {
    const { proyecto: p, archivo: file } = registrarProyecto(
      resolve(a.pos[1] ?? "."),
      {
        nombre: str(a, "nombre"),
        slug: str(a, "slug"),
        cliente: a.flags.has("cliente"),
        relevo: str(a, "relevo"),
        alias: str(a, "alias"),
        quitarAlias: str(a, "quitar-alias"),
      },
      env,
    );
    console.log(`Registrado ${p.nombre} (${p.slug}) → ${file}`);
    console.log(`Alias (chats desde ~): ${p.alias.join(", ") || "ninguno"}  ·  Relevo: ${p.relevo.join(", ") || "ninguno"}  ·  Skills propuestas: ${p.skills.propuestas.map(claveDe).join(", ") || "ninguna"}`);
    return 0;
  }
  const clave = a.pos[1];
  if (!clave) throw new Error(`Uso: factory ${cmd} <proyecto>. Proyectos: factory proyectos.`);
  const proyecto = cargarProyecto(clave, env);
  if (!existsSync(proyecto.ruta)) throw new Error(`La ruta de ${proyecto.nombre} ya no existe: ${proyecto.ruta}. Vuelve a registrarlo.`);
  switch (cmd) {
    case "estado":
      console.log(await estado(proyecto, env, await leerUsoAntigravity(env)));
      return 0;
    case "acta": {
      // Relevo a mano: el último transcript del agente (si lo hay) en este proyecto.
      const agente = a.flags.get("agente") ? agenteArg(str(a, "agente")) : "claude";
      const acta = await armarActa(proyecto, { agente, mensaje: "relevo a mano", renueva: null, transcript: ultimoTranscript(agente, proyecto, env) }, env);
      console.log(acta.texto);
      if (acta.archivo) console.error(`\n(copia en ${acta.archivo})`);
      return 0;
    }
    case "chats": {
      const agentes = a.flags.get("agente") ? [agenteArg(str(a, "agente"))] : undefined;
      const chats = await chatsDelProyecto(proyecto, env, agentes, a.flags.has("cola"));
      if (json) console.log(JSON.stringify(chats, null, 2));
      else console.log(formatChats(chats, Number(str(a, "limite") ?? "30")));
      return 0;
    }
    case "entrar": {
      const modo: Modo = a.flags.has("continuar") || a.flags.has("chat") ? "continuar" : "nuevo";
      const agente = a.flags.get("agente") ? agenteArg(str(a, "agente")) : undefined;
      const cuota = agente && agente !== "antigravity" ? [] : await leerUsoAntigravity(env);
      return entrar(
        proyecto,
        { agente, modo, chat: str(a, "chat") ?? null, modelo: str(a, "modelo") ?? null, dryRun: a.flags.has("dry-run"), modoGemini: modoGeminiArg(a), sinCierre: a.flags.has("sin-cierre") },
        env,
        cuota,
      );
    }
    case "skills":
      return cmdSkills(proyecto, a, env);
    case "cerrar": {
      if (!a.flags.get("agente")) throw new Error("Falta --agente <claude|codex|opencode|antigravity>.");
      console.log(formatCierre(await cerrar(proyecto, agenteArg(str(a, "agente")), str(a, "chat") ?? null, env, a.flags.has("dry-run"), str(a, "modelo") ?? null)));
      return 0;
    }
    case "prompt-gemini": {
      const tarea = str(a, "tarea") ?? a.pos.slice(2).join(" ");
      if (!tarea) throw new Error("Falta --tarea <texto>.");
      const file = await cmdPromptGemini(proyecto, tarea, a.flags.get("agente") ? agenteArg(str(a, "agente")) : null, a.flags.has("forzar"), env, contracts);
      console.log(`Prompt guardado: ${file}${a.flags.has("copiar") && copiar(file) ? " (copiado al portapapeles)" : ""}`);
      return 0;
    }
  }
  return null;
}
