/**
 * Acta del relevo: lo que el siguiente agente necesita para seguir sin
 * preguntar, armada sin IA con datos verificables (git, archivos de relevo,
 * cola y el final de la sesión que se quedó sin cupo).
 *
 * Opcional: FACTORY_ACTA_MODELO=ollama:<modelo> (p. ej. ollama:gpt-oss:20b)
 * pide a un modelo local un resumen corto del acta. El resumen va ENCIMA del
 * acta, nunca en su lugar: si el modelo falla, tarda o no está, el acta sale
 * igual. Nada sale de la máquina.
 */
import { execFile } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { redact } from "../exec.js";
import { AGENTES, type AgenteId } from "./agentes.js";
import { metaCodex } from "./chats.js";
import { factoryHome, type Proyecto, relevoVigente, rutaRelevo } from "./registro.js";
import { type LimiteDetectado, transcriptsRecientes } from "./relevo.js";

const run = promisify(execFile);

/** Tope del acta en el prompt: lo esencial, no la sesión entera. */
const TOPE_ACTA = 6_000;
const TOPE_MENSAJE = 1_200;

export interface MensajesSesion {
  /** Lo último que pidió el dueño (si el formato lo permite). */
  pedido: string | null;
  /** Últimos textos del agente, del más antiguo al más reciente. */
  agente: string[];
}

export interface DepsActa {
  /** Líneas de la cola del proyecto (tareas activas); [] si no hay cola o falla. */
  cola?: (proyecto: Proyecto, env: NodeJS.ProcessEnv) => Promise<string[]>;
  /** Llamada al modelo local; por defecto, el API HTTP de Ollama. */
  modelo?: (modelo: string, prompt: string, env: NodeJS.ProcessEnv) => Promise<string>;
  ahora?: Date;
  /** Guardar copia en disco (el panel solo la muestra). Por defecto, sí. */
  guardar?: boolean;
}

export interface Acta {
  texto: string;
  /** Copia en ~/.local/share/factory/actas/ (fuera del repo, solo el dueño). */
  archivo: string | null;
  /** Quién resumió: null = acta sin resumen. */
  resumen: string | null;
}

/** Recorta por el final: el siguiente paso suele estar al final del mensaje. */
function recortar(texto: string, tope: number): string {
  const t = texto.trim();
  return t.length <= tope ? t : `…${t.slice(t.length - tope)}`;
}

function textoDeContenido(contenido: unknown, tipos: readonly string[]): string {
  if (typeof contenido === "string") return contenido;
  if (!Array.isArray(contenido)) return "";
  return contenido
    .filter((c): c is { type: string; text: string } => typeof c?.type === "string" && tipos.includes(c.type) && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}

/** ¿Es un pedido escrito por el dueño (no un resultado de herramienta ni un aviso del sistema)? */
function esPedido(texto: string): boolean {
  const t = texto.trim();
  // Fuera: avisos del sistema, interrupciones y las instrucciones que Codex inyecta como mensaje.
  // También el prompt de entrada que arma la propia fábrica (relevo, Brain, skills).
  // Los avisos usan etiquetas con guion o guion bajo (<system-reminder>, <local-command-stdout>,
  // <environment_context>); el HTML que pega el dueño (<div>, <button>) no, y sí cuenta como pedido.
  const aviso = /^<[a-z]+[-_][\w-]*[\s>/]/i.test(t);
  return t.length > 0 && !aviso && !/^\[Request interrupted/.test(t) && !/^# AGENTS\.md instructions/.test(t) && !/Entras al proyecto «[^»]*» \(/.test(t) && !/^This session is being continued from a previous conversation/.test(t);
}

/**
 * Lee solo el final del transcript (JSONL de Claude Code o de Codex) y saca el
 * último pedido del dueño y los últimos textos del agente.
 */
export function ultimosMensajes(transcript: string, max = 2, bytes = 2 * 1024 * 1024): MensajesSesion {
  const vacio: MensajesSesion = { pedido: null, agente: [] };
  let crudo: string;
  try {
    const tam = statSync(transcript).size;
    const desde = Math.max(0, tam - bytes);
    const buf = Buffer.alloc(tam - desde);
    const fd = openSync(transcript, "r");
    try {
      readSync(fd, buf, 0, buf.length, desde);
    } finally {
      closeSync(fd);
    }
    crudo = buf.toString("utf8");
    // La primera línea puede estar cortada a la mitad.
    if (desde > 0) crudo = crudo.slice(crudo.indexOf("\n") + 1);
  } catch {
    return vacio;
  }
  let pedido: string | null = null;
  const agente: string[] = [];
  for (const linea of crudo.split("\n")) {
    if (!linea.trim()) continue;
    let d: { type?: string; isMeta?: boolean; lastPrompt?: unknown; message?: { content?: unknown }; payload?: { type?: string; message?: unknown; role?: string; content?: unknown } };
    try {
      d = JSON.parse(linea);
    } catch {
      continue;
    }
    let texto = "";
    let delDueno = false;
    if (d.type === "assistant") texto = textoDeContenido(d.message?.content, ["text"]);
    // Claude Code repite el último pedido del dueño en líneas `last-prompt` (caen siempre al final).
    else if (d.type === "last-prompt" && typeof d.lastPrompt === "string") {
      texto = d.lastPrompt;
      delDueno = true;
    }
    else if (d.type === "user" && !d.isMeta) {
      texto = textoDeContenido(d.message?.content, ["text"]);
      delDueno = true;
    } else if (d.type === "response_item" && d.payload?.type === "message" && d.payload.role === "assistant") texto = textoDeContenido(d.payload.content, ["output_text"]);
    else if (d.type === "response_item" && d.payload?.type === "message" && d.payload.role === "user") {
      texto = textoDeContenido(d.payload.content, ["input_text"]);
      delDueno = true;
    } else if (d.type === "event_msg" && d.payload?.type === "agent_message" && typeof d.payload.message === "string") texto = d.payload.message;
    else if (d.type === "event_msg" && d.payload?.type === "user_message" && typeof d.payload.message === "string") {
      texto = d.payload.message;
      delDueno = true;
    }
    if (!texto.trim()) continue;
    if (delDueno) {
      if (esPedido(texto)) pedido = recortar(texto, TOPE_MENSAJE);
    } else if (agente.at(-1) !== texto) {
      agente.push(texto);
    }
  }
  return { pedido, agente: agente.slice(-max).map((t) => recortar(t, TOPE_MENSAJE)) };
}

function real(ruta: string): string {
  try {
    return realpathSync(ruta);
  } catch {
    return resolve(ruta);
  }
}

/** `cwd` es la carpeta del proyecto o una subcarpeta (symlinks y barra final incluidos). */
export function dentroDe(cwd: string, ruta: string): boolean {
  const a = real(cwd);
  const b = real(ruta);
  return a === b || a.startsWith(`${b}${sep}`);
}

/** Último transcript del agente abierto en la carpeta del proyecto (relevo a mano). */
export function ultimoTranscript(agente: AgenteId, proyecto: Proyecto, env: NodeJS.ProcessEnv = process.env, dias = 7): string | null {
  const candidatos = transcriptsRecientes(agente, proyecto.ruta, new Date(Date.now() - dias * 86_400_000), env)
    .flatMap((f) => {
      try {
        return [{ f, t: statSync(f).mtimeMs }];
      } catch {
        return []; // Borrado entre el listado y la lectura.
      }
    })
    .sort((a, b) => b.t - a.t)
    .map((x) => x.f);
  if (agente !== "codex") return candidatos[0] ?? null;
  // Codex guarda todas las sesiones juntas: solo las abiertas en este proyecto.
  for (const f of candidatos) {
    const buf = Buffer.alloc(64 * 1024);
    let leidos = 0;
    try {
      const fd = openSync(f, "r");
      try {
        leidos = readSync(fd, buf, 0, buf.length, 0);
      } finally {
        closeSync(fd);
      }
    } catch {
      continue; // Rotado o borrado entre el listado y la apertura.
    }
    const cwd = metaCodex(buf.subarray(0, leidos).toString("utf8"))?.cwd;
    if (cwd && dentroDe(cwd, proyecto.ruta)) return f;
  }
  return null;
}

async function git(ruta: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  try {
    const r = await run("git", ["-C", ruta, ...args], { env, timeout: 10_000, maxBuffer: 1024 * 1024 });
    return r.stdout.trimEnd();
  } catch {
    return "";
  }
}

export async function estadoGit(ruta: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  // Vale también un proyecto registrado en una subcarpeta del repo.
  if ((await git(ruta, ["rev-parse", "--is-inside-work-tree"], env)) !== "true") return [];
  // `-- .`: en un proyecto registrado en una subcarpeta, solo lo suyo (no el resto del repo).
  // core.quotePath=false: «docs/guía.md» tal cual, no "docs/gu\303\255a.md".
  const [rama, cambios, log] = await Promise.all([
    git(ruta, ["rev-parse", "--abbrev-ref", "HEAD"], env),
    git(ruta, ["-c", "core.quotePath=false", "status", "--short", "--untracked-files=normal", "--", "."], env),
    git(ruta, ["log", "--oneline", "-5", "--no-decorate", "--", "."], env),
  ]);
  const lineas = cambios ? cambios.split("\n") : [];
  return [
    `Rama: ${rama || "?"}`,
    lineas.length ? `Cambios sin commit (${lineas.length}):` : "Sin cambios sin commit.",
    ...lineas.slice(0, 15).map((l) => `  ${l}`),
    ...(lineas.length > 15 ? [`  … y ${lineas.length - 15} más`] : []),
    "Últimos commits:",
    ...(log ? log.split("\n").map((l) => `  ${l}`) : ["  (ninguno)"]),
  ];
}

function hace(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `hace ${min} min`;
  const h = Math.round(min / 60);
  return h < 48 ? `hace ${h} h` : `hace ${Math.round(h / 24)} días`;
}

/** Archivos de relevo con su antigüedad: uno viejo avisa de que el acta manda. */
export function frescuraRelevo(proyecto: Proyecto, ahora = new Date()): string[] {
  return relevoVigente(proyecto).map((rel) => {
    let edad: number;
    try {
      edad = ahora.getTime() - statSync(rutaRelevo(proyecto.ruta, rel)).mtimeMs;
    } catch {
      return `  ${rel}: no se pudo leer (¿borrado?)`;
    }
    const deEstado = !/(^|\/)(AGENTS|CLAUDE|GEMINI)\.md$/i.test(rel);
    return `  ${rel}: actualizado ${hace(edad)}${deEstado && edad > 6 * 3_600_000 ? " (puede estar desfasado: manda lo de esta acta)" : ""}`;
  });
}

/** Cola por defecto: `factory status --project` del mismo CLI (sin base de datos, nada). */
async function colaPorDefecto(proyecto: Proyecto, env: NodeJS.ProcessEnv): Promise<string[]> {
  // La CLI compilada junto a este módulo (no process.argv[1]: en el panel es el servidor de la consola).
  const cli = env.FACTORY_CLI_JS ?? fileURLToPath(new URL("../runtimes/cli.js", import.meta.url));
  if (!existsSync(cli) || !env.FACTORY_DATABASE_URL) return [];
  try {
    const r = await run(process.execPath, [cli, "status", "--project", proyecto.ruta], { env, timeout: 15_000, maxBuffer: 1024 * 1024 });
    const lineas = r.stdout.split("\n");
    const i = lineas.findIndex((l) => /^Tareas activas/.test(l));
    if (i < 0) return [];
    const out: string[] = [];
    for (const l of lineas.slice(i, i + 12)) {
      if (!l.trim()) break;
      out.push(l);
    }
    return out;
  } catch {
    return [];
  }
}

/** Resumen con Ollama (local). Lanza si no responde a tiempo. */
async function ollama(modelo: string, prompt: string, env: NodeJS.ProcessEnv): Promise<string> {
  const base = new URL(env.FACTORY_OLLAMA_URL ?? "http://127.0.0.1:11434");
  // El acta lleva pedidos y mensajes del dueño: nunca sale de la máquina.
  if (!["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)) throw new Error("FACTORY_OLLAMA_URL debe ser local (127.0.0.1, localhost o ::1).");
  const url = `${base.origin}/api/generate`;
  const segundos = Math.min(Number(env.FACTORY_ACTA_ESPERA_S) > 0 ? Number(env.FACTORY_ACTA_ESPERA_S) : 90, 600);
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: modelo, prompt, stream: false, think: "low", options: { temperature: 0.2, num_ctx: 8192 } }),
    signal: AbortSignal.timeout(segundos * 1000),
  });
  if (!r.ok) throw new Error(`Ollama respondió ${r.status}`);
  const d = (await r.json()) as { response?: string };
  return (d.response ?? "").trim();
}

export function promptResumen(acta: string): string {
  return [
    "Eres el secretario de una fábrica de software. Abajo está el acta de un relevo entre agentes de programación:",
    "un agente se quedó sin cupo y otro sigue su trabajo. Escribe en español, como mucho 6 viñetas cortas:",
    "qué se estaba haciendo, qué quedó a medias y el siguiente paso exacto. Usa solo datos del acta;",
    "si el siguiente paso no está claro, dilo. No inventes comandos, archivos ni resultados.",
    "",
    acta,
  ].join("\n");
}

export async function armarActa(proyecto: Proyecto, limite: LimiteDetectado, env: NodeJS.ProcessEnv = process.env, deps: DepsActa = {}): Promise<Acta> {
  const ahora = deps.ahora ?? new Date();
  const [gitL, cola] = await Promise.all([estadoGit(proyecto.ruta, env), (deps.cola ?? colaPorDefecto)(proyecto, env).catch(() => [])]);
  const sesion = limite.transcript ? ultimosMensajes(limite.transcript) : { pedido: null, agente: [] };
  const relevo = frescuraRelevo(proyecto, ahora);
  const cabecera = `ACTA DEL RELEVO (automática, sin IA) · ${proyecto.nombre} · ${AGENTES[limite.agente].nombre}: ${recortar(limite.mensaje, 160)}`;
  const contexto = [
    ...gitL,
    ...(relevo.length ? ["Archivos de relevo:", ...relevo] : []),
    ...(cola.length ? ["Cola de la fábrica:", ...cola.map((l) => `  ${l.trim()}`)] : []),
  ];
  const deSesion = [
    ...(sesion.pedido ? ["Lo último que pidió el dueño:", sesion.pedido] : []),
    ...(sesion.agente.length ? [`Lo último que dijo ${AGENTES[limite.agente].nombre}:`, ...sesion.agente.map((t, i) => `[${i + 1}] ${t}`)] : []),
  ];
  const partes = [cabecera, ...contexto, ...deSesion];
  let texto = redact(partes.join("\n"));
  if (texto.length > TOPE_ACTA) {
    // Se recorta el contexto (git, relevo, cola), que el agente puede volver a mirar;
    // el pedido del dueño y lo último del agente, que no están en otro sitio, no.
    const nota = "… (contexto recortado: `git status` y `factory status` lo amplían)";
    const fijo = redact([cabecera, nota, ...deSesion].join("\n")).length + 1;
    const libre = Math.max(0, TOPE_ACTA - fijo);
    const ctx = redact(contexto.join("\n")).slice(0, libre).replace(/\n[^\n]*$/, "");
    texto = redact([cabecera, ...(ctx ? [ctx] : []), nota, ...deSesion].join("\n"));
  }

  let resumen: string | null = null;
  const conf = env.FACTORY_ACTA_MODELO?.trim();
  if (conf?.startsWith("ollama:")) {
    const modelo = conf.slice("ollama:".length);
    try {
      const r = redact((await (deps.modelo ?? ollama)(modelo, promptResumen(texto), env)).trim());
      if (r) {
        resumen = modelo;
        texto = `RESUMEN DEL ACTA (${modelo}, local; si choca con el acta, manda el acta):\n${recortar(r, 1_500)}\n\n${texto}`;
      }
    } catch {
      // Sin modelo local, el acta sale tal cual.
    }
  }

  let archivo: string | null = null;
  if (deps.guardar !== false) try {
    const dir = join(factoryHome(env), "actas");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const sello = ahora.toISOString().replace(/[:.]/g, "-");
    archivo = join(dir, `${proyecto.slug}-${sello}.md`);
    writeFileSync(archivo, `${redact(partes.join("\n"))}\n`, { mode: 0o600, flag: "wx" });
  } catch {
    archivo = null;
  }
  return { texto, archivo, resumen };
}
