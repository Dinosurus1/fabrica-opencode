/**
 * Los cuatro agentes con los que se entra a un proyecto: Claude Code, Codex,
 * OpenCode y Antigravity (Gemini). Construye los argv para abrirlos en modo
 * interactivo (nuevo chat, continuar o elegir) y para usarlos sin pantalla en
 * tareas de solo lectura (proponer skills, redactar un prompt para Gemini).
 *
 * Qué accede: PATH (para saber qué CLI hay), `~/.gemini/config/projects/*.json`
 * (proyectos de Antigravity, solo lectura) y, al ejecutar, el CLI elegido.
 */

import { accessSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { runArgv, tail } from "../exec.js";
import { isPeak, nextOffPeak } from "../runtimes/offpeak.js";
import type { RuntimeId } from "../runtimes/types.js";
import { deDueno, dueno } from "./dueno.js";
import type { Proyecto } from "./registro.js";

export type AgenteId = "claude" | "codex" | "opencode" | "antigravity";
export const AGENTE_IDS: readonly AgenteId[] = ["claude", "codex", "opencode", "antigravity"];

export const AGENTES: Record<AgenteId, { binario: string; nombre: string }> = {
  claude: { binario: "claude", nombre: "Claude Code" },
  codex: { binario: "codex", nombre: "Codex" },
  opencode: { binario: "opencode", nombre: "OpenCode" },
  antigravity: { binario: "agy", nombre: "Antigravity (Gemini)" },
};

export type Modo = "nuevo" | "continuar" | "elegir";

/** Runtime de la cola que corresponde a cada agente. */
export const RUNTIME_DE_AGENTE: Record<AgenteId, RuntimeId> = { claude: "claude-code", codex: "codex", opencode: "opencode", antigravity: "antigravity" };

/**
 * Orden de preferencia. Gemini (Antigravity) va primero: es la cuota mensual
 * más barata del dueño. Lo cambian, de más a menos fuerte:
 * `FACTORY_ENTRADA_ORDEN=codex,claude,...` (una sesión) y el orquestador de
 * `agentes.json` (persistente, `factory agentes orquestador <a>`).
 */
export const ORDEN_DEFECTO: readonly AgenteId[] = ["antigravity", "codex", "claude", "opencode"];

/**
 * Qué agentes usa la fábrica: quién orquesta (entra por defecto, reparte el
 * trabajo, hace el cierre y va primero en las tareas de arquitectura de la
 * cola) y quiénes están apagados (sin suscripción, sin cupo…). Vive en
 * `FACTORY_HOME/agentes.json`, fuera de git.
 */
export interface ConfigAgentes {
  orquestador: AgenteId | null;
  desactivados: AgenteId[];
}

/** Sin `FACTORY_HOME` ni `HOME` en el entorno (pruebas aisladas) no hay configuración. */
export function configAgentesFile(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.FACTORY_HOME) return join(env.FACTORY_HOME, "agentes.json");
  return env.HOME ? join(env.HOME, ".local/share/factory/agentes.json") : null;
}

export function leerConfigAgentes(env: NodeJS.ProcessEnv = process.env): ConfigAgentes {
  const file = configAgentesFile(env);
  if (!file || !existsSync(file)) return { orquestador: null, desactivados: [] };
  let raw: { orquestador?: unknown; desactivados?: unknown };
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as typeof raw;
  } catch (error) {
    throw new Error(`${file} no es JSON válido (${error instanceof Error ? error.message : String(error)}).`);
  }
  const orquestador = typeof raw.orquestador === "string" ? agenteArg(raw.orquestador) : null;
  const desactivados = Array.isArray(raw.desactivados) ? [...new Set(raw.desactivados.map((x) => agenteArg(String(x))))] : [];
  return { orquestador, desactivados: desactivados.filter((a) => a !== orquestador) };
}

export function guardarConfigAgentes(config: ConfigAgentes, env: NodeJS.ProcessEnv = process.env): string {
  const file = configAgentesFile(env);
  if (!file) throw new Error("Sin HOME ni FACTORY_HOME: no hay dónde guardar agentes.json.");
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ orquestador: config.orquestador, desactivados: config.desactivados }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return file;
}

/** Fija el orquestador; si estaba desactivado, lo activa. */
export function fijarOrquestador(agente: AgenteId, env: NodeJS.ProcessEnv = process.env): ConfigAgentes {
  const actual = leerConfigAgentes(env);
  const config = { orquestador: agente, desactivados: actual.desactivados.filter((a) => a !== agente) };
  guardarConfigAgentes(config, env);
  return config;
}

export function desactivarAgentes(ids: readonly AgenteId[], env: NodeJS.ProcessEnv = process.env): ConfigAgentes {
  const actual = leerConfigAgentes(env);
  const orquestador = actual.orquestador ?? ORDEN_DEFECTO[0]!;
  if (ids.includes(orquestador)) {
    throw new Error(`${AGENTES[orquestador].nombre} es el orquestador: elige otro antes (factory agentes orquestador <a>).`);
  }
  const desactivados = [...new Set([...actual.desactivados, ...ids])];
  const config = { orquestador: actual.orquestador, desactivados };
  guardarConfigAgentes(config, env);
  return config;
}

export function activarAgentes(ids: readonly AgenteId[], env: NodeJS.ProcessEnv = process.env): ConfigAgentes {
  const actual = leerConfigAgentes(env);
  const config = { orquestador: actual.orquestador, desactivados: actual.desactivados.filter((a) => !ids.includes(a)) };
  guardarConfigAgentes(config, env);
  return config;
}

export function agenteActivo(id: AgenteId, env: NodeJS.ProcessEnv = process.env): boolean {
  return !leerConfigAgentes(env).desactivados.includes(id);
}

/** El orquestador efectivo: el fijado o, si no hay, el primero del orden. */
export function orquestador(env: NodeJS.ProcessEnv = process.env): AgenteId {
  return leerConfigAgentes(env).orquestador ?? ordenAgentes(env, true)[0]!;
}

/** Orden de entrada; sin `incluirDesactivados`, solo los agentes activos. */
export function ordenAgentes(env: NodeJS.ProcessEnv = process.env, incluirDesactivados = false): AgenteId[] {
  const raw = env.FACTORY_ENTRADA_ORDEN?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
  const pedidos = raw.map((s) => agenteArg(s));
  const config = leerConfigAgentes(env);
  const orden = [...new Set([...pedidos, ...(config.orquestador ? [config.orquestador] : []), ...ORDEN_DEFECTO])];
  return incluirDesactivados ? orden : orden.filter((a) => !config.desactivados.includes(a));
}

/** Modos multiagente propios de Gemini en Antigravity. */
export type ModoGemini = "swarm" | "boost";
export const MODOS_GEMINI: Record<ModoGemini, string> = {
  swarm: "trabajo largo pero no complejo: varios agentes en paralelo",
  boost: "tarea compleja pero no tan larga: orquestador multiagente",
};

/** Antepone `/swarm` o `/boost` al primer mensaje (solo Antigravity). */
export function conModoGemini(inicial: string, modo: ModoGemini | null | undefined, agente: AgenteId): string {
  if (!modo) return inicial;
  if (agente !== "antigravity") throw new Error(`/${modo} solo existe en Antigravity (Gemini).`);
  return `/${modo} ${inicial}`;
}

/** Modelo de Antigravity cuando Gemini se agota: la cuota aparte de Claude/GPT. */
export function modeloRespaldoAntigravity(env: NodeJS.ProcessEnv = process.env): string {
  return env.FACTORY_ENTRADA_AGY_RESPALDO || "claude-opus-5-5-high";
}

export interface Eleccion {
  agente: AgenteId;
  /** Modelo a forzar (`--model` en agy); null = el que tenga configurado el CLI. */
  modelo: string | null;
  motivo: string;
}

export function agenteArg(value: string | undefined): AgenteId {
  const id = (value ?? "").toLowerCase().replace(/^claude-code$/, "claude").replace(/^(agy|gemini)$/, "antigravity");
  if (!(AGENTE_IDS as readonly string[]).includes(id)) {
    throw new Error(`Agente no válido: ${value ?? "(vacío)"}. Usa claude, codex, opencode o antigravity.`);
  }
  return id as AgenteId;
}

export function enPath(binario: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PATH ?? "").split(":").filter(Boolean).some((dir) => {
    try {
      accessSync(join(dir, binario), fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

export function agenteInstalado(id: AgenteId, env: NodeJS.ProcessEnv = process.env): boolean {
  return enPath(AGENTES[id].binario, env);
}

/** Modelo de OpenCode para el trabajo barato de la entrada (DeepSeek por API). */
export function modeloOpencode(env: NodeJS.ProcessEnv = process.env): string {
  return env.FACTORY_ENTRADA_OPENCODE_MODEL || "deepseek/deepseek-flash";
}

/** Proyecto de Antigravity cuya carpeta es la del proyecto (lo crea `agy --new-project`). */
export function proyectoAntigravity(ruta: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const dir = join(env.HOME || homedir(), ".gemini/config/projects");
  if (!existsSync(dir)) return null;
  const uri = pathToFileURL(ruta).href.replace(/\/$/, "");
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    try {
      const data = JSON.parse(readFileSync(join(dir, name), "utf8")) as {
        id?: string;
        projectResources?: { resources?: Array<{ folderUri?: string }> };
      };
      const folders = data.projectResources?.resources?.map((r) => (r.folderUri ?? "").replace(/\/$/, "")) ?? [];
      if (data.id && folders.includes(uri)) return data.id;
    } catch {
      // JSON ajeno o a medias: se ignora.
    }
  }
  return null;
}

export interface CuotaAntigravity {
  grupo: string;
  ventana: string;
  restante: number;
  renueva: string;
}

/**
 * Interpreta `agy usage` (columnas separadas por tabulador). Una ventana
 * `disabled` no aplica y se omite; un valor que no es porcentaje (p. ej. `N/A`)
 * queda como `NaN`: cupo desconocido, que no cuenta ni como agotado ni como
 * disponible.
 */
export function parseUsoAntigravity(texto: string): CuotaAntigravity[] {
  const out: CuotaAntigravity[] = [];
  for (const line of texto.split(/\r?\n/)) {
    const cols = line.split("\t").map((c) => c.trim());
    if (cols.length < 4 || !cols[0] || !cols[1] || /^disabled$/i.test(cols[2]!)) continue;
    const pct = cols[2]!.match(/^(\d+(?:\.\d+)?)%$/);
    out.push({ grupo: cols[0], ventana: cols[1], restante: pct ? Number(pct[1]) : Number.NaN, renueva: cols[3]! });
  }
  return out;
}

/** Gemini sin cupo en alguna ventana (semanal o de 5 h): toca el plan B del prompt. */
export function geminiAgotado(cuota: CuotaAntigravity[], umbral = 1): CuotaAntigravity | null {
  return cuota.find((c) => /gemini/i.test(c.grupo) && c.restante < umbral) ?? null;
}

/** Gemini con cupo confirmado en todas sus ventanas (una ventana ilegible no confirma). */
export function geminiConCupo(cuota: CuotaAntigravity[], umbral = 1): boolean {
  const gemini = cuota.filter((c) => /gemini/i.test(c.grupo));
  return gemini.length > 0 && gemini.every((c) => c.restante >= umbral);
}

/**
 * Respaldo de Antigravity agotado: alguna ventana legible del grupo Claude/GPT
 * por debajo del umbral. Una ventana ilegible no cierra una sesión en marcha.
 */
export function respaldoAntigravityAgotado(cuota: CuotaAntigravity[], umbral = 1): boolean {
  return cuota.some((c) => /claude|gpt/i.test(c.grupo) && Number.isFinite(c.restante) && c.restante < umbral);
}

/** Grupo «Claude and GPT models» de Antigravity con cupo en todas sus ventanas. */
export function respaldoAntigravityDisponible(cuota: CuotaAntigravity[], umbral = 1): boolean {
  const otros = cuota.filter((c) => /claude|gpt/i.test(c.grupo));
  return otros.length > 0 && otros.every((c) => c.restante >= umbral);
}

/**
 * Elige agente siguiendo el orden: el primero instalado y con cupo. Si Gemini
 * está agotado pero Antigravity aún tiene cupo de Claude/GPT, se queda en
 * Antigravity con ese modelo; si no, pasa al siguiente agente.
 * `excluir` deja fuera agentes vetados (p. ej. OpenCode en un proyecto cliente).
 */
export function elegirAgente(
  cuota: CuotaAntigravity[],
  env: NodeJS.ProcessEnv = process.env,
  excluir: readonly AgenteId[] = [],
): Eleccion | null {
  for (const agente of ordenAgentes(env)) {
    if (excluir.includes(agente) || !agenteInstalado(agente, env)) continue;
    if (agente !== "antigravity") {
      const papel = leerConfigAgentes(env).orquestador === agente ? "orquestador" : "siguiente en el orden";
      return { agente, modelo: null, motivo: `${AGENTES[agente].nombre} (${papel})` };
    }
    // Gemini solo con cupo confirmado: sin datos o con una ventana ilegible no se adivina.
    if (geminiConCupo(cuota)) return { agente, modelo: null, motivo: "Gemini en Antigravity (principal)" };
    if (respaldoAntigravityDisponible(cuota)) {
      const agotado = geminiAgotado(cuota);
      const porque = agotado ? `Gemini sin cupo (${agotado.ventana}, renueva ${agotado.renueva})` : "Gemini sin cupo confirmado";
      return { agente, modelo: modeloRespaldoAntigravity(env), motivo: `${porque}; Antigravity con ${modeloRespaldoAntigravity(env)}` };
    }
  }
  return null;
}

export async function leerUsoAntigravity(env: NodeJS.ProcessEnv = process.env): Promise<CuotaAntigravity[]> {
  if (!enPath("agy", env)) return [];
  const result = await runArgv(["agy", "usage"], process.cwd(), 30_000, { env, stdin: "ignore" });
  return result.exitCode === 0 ? parseUsoAntigravity(result.stdout) : [];
}

/** Primer mensaje de un chat nuevo: lee el relevo, respeta las skills y deja relevo al cerrar. */
export interface ContextoBrain {
  /** `01-me/profile.md`, `rules.md`, `now.md`. */
  perfil: string[];
  /** Memoria propia del agente en el Brain. */
  memoria: string;
  /** Memoria conjunta (todos los agentes). */
  conjunta: string;
}

/** `skillsGlobales`: paquetes ya cargados sin aprobarlos aquí (globales y, si el proyecto tiene modo, los del modo). */
export function contextoInicial(proyecto: Proyecto, relevo: string[], skillsGlobales: string[], brain: ContextoBrain | null = null, env: NodeJS.ProcessEnv = process.env): string {
  const leer = relevo.length > 0 ? relevo.map((r) => `\`${r}\``).join(", ") : "el README y la estructura del repo (no hay archivo de relevo todavía)";
  const destino = relevo.find((r) => /traspaso|handoff|continuacion|next|plan/i.test(r)) ?? "TRASPASO.md";
  const aprobadas = proyecto.skills.aprobadas.length > 0 ? proyecto.skills.aprobadas.join(", ") : "ninguna específica";
  return [
    `Entras al proyecto «${proyecto.nombre}» (${proyecto.ruta}) desde la fábrica ${deDueno(env)}.`,
    `1. Lee primero ${leer}: es el relevo entre agentes (qué se hizo y el siguiente paso).`,
    `2. Skills del proyecto: ${aprobadas}; ya cargadas (globales y del modo): ${skillsGlobales.join(", ") || "ninguna"}. No instales otras: si crees que falta alguna, proponla y ${dueno(env)} decide.`,
    `3. Antes de cerrar, o si te vas a quedar sin cuota, actualiza \`${destino}\` con qué hiciste, qué falta y el siguiente paso exacto.`,
    ...(brain
      ? [
          `4. Brain ${deDueno(env)}: lee ${brain.perfil.map((f) => `\`${f}\``).join(", ")}, tu memoria \`${brain.memoria}\` y la memoria conjunta \`${brain.conjunta}\`.`,
          `   En tu memoria guarda solo lo duradero (nunca logs). La memoria conjunta y las skills nuevas no las escribas: al cerrar, la fábrica te pedirá el balance y ${dueno(env)} aprueba.`,
        ]
      : []),
    "Cuando hayas leído el relevo, resume el estado en 5 líneas como máximo y pregunta qué hacemos.",
  ].join("\n");
}

export interface Lanzamiento {
  agente: AgenteId;
  argv: string[];
  cwd: string;
}

export function lanzamiento(
  proyecto: Proyecto,
  agente: AgenteId,
  modo: Modo,
  prompt: string,
  opts: { antigravityProyecto?: string | null; chat?: string | null; modelo?: string | null; cwd?: string | null } = {},
): Lanzamiento {
  const cwd = opts.cwd || proyecto.ruta;
  const chat = opts.chat ?? null;
  const modelo = opts.modelo ? ["--model", opts.modelo] : [];
  switch (agente) {
    case "claude":
      if (chat) return { agente, cwd, argv: ["claude", "--resume", chat] };
      return { agente, cwd, argv: modo === "nuevo" ? ["claude", prompt] : modo === "continuar" ? ["claude", "--continue"] : ["claude", "--resume"] };
    case "codex":
      if (chat) return { agente, cwd, argv: ["codex", "resume", chat] };
      return {
        agente,
        cwd,
        argv: modo === "nuevo" ? ["codex", "-C", cwd, prompt] : modo === "continuar" ? ["codex", "resume", "--last"] : ["codex", "resume"],
      };
    case "opencode":
      if (chat) return { agente, cwd, argv: ["opencode", cwd, "--session", chat] };
      // OpenCode toma la carpeta como argumento: chat nuevo siempre en el proyecto.
      return {
        agente,
        cwd,
        argv: modo === "nuevo" ? ["opencode", cwd, "--prompt", prompt] : modo === "continuar" ? ["opencode", cwd, "--continue"] : ["opencode", cwd],
      };
    case "antigravity": {
      // Se abre en la carpeta del proyecto: Antigravity guarda esa carpeta como
      // workspace del chat y así `factory chats` lo encuentra. `--new-project`
      // no se usa porque crearía un proyecto nuevo en cada entrada.
      const proj = opts.antigravityProyecto ? ["--project", opts.antigravityProyecto] : [];
      if (chat) return { agente, cwd, argv: ["agy", ...modelo, "--conversation", chat] };
      return {
        agente,
        cwd,
        argv:
          modo === "nuevo"
            ? ["agy", ...proj, ...modelo, "-i", prompt]
            : modo === "continuar"
              ? ["agy", ...proj, ...modelo, "--continue"]
              : ["agy", ...proj, ...modelo],
      };
    }
  }
}

/**
 * Reglas de privacidad y horario para el trabajo sin pantalla: un proyecto
 * cliente no va a OpenCode (DeepSeek o modelos gratuitos) y DeepSeek solo en
 * horas valle. `forzar` las salta a petición explícita del dueño.
 */
export function vetoHeadless(proyecto: Proyecto, agente: AgenteId, env: NodeJS.ProcessEnv, ahora = new Date(), forzar = false): string | null {
  if (forzar || agente !== "opencode") return null;
  if (proyecto.cliente) {
    return `«${proyecto.nombre}» es de un cliente: no se envía a OpenCode/DeepSeek. Usa --agente codex o claude (o --forzar).`;
  }
  if (/deepseek/i.test(modeloOpencode(env)) && isPeak(ahora)) {
    return `DeepSeek está en hora punta; vuelve a horas valle (${nextOffPeak(ahora).toLocaleString("es-CO", { timeZone: "America/Bogota" })}) o usa otro agente (o --forzar).`;
  }
  return null;
}

/** argv de solo lectura para cada agente. Codex escribe su respuesta en `salida`. */
export function argvHeadless(agente: AgenteId, prompt: string, cwd: string, salida: string, env: NodeJS.ProcessEnv, modelo: string | null = null): string[] {
  switch (agente) {
    case "claude":
      // Modo manual + solo herramientas de lectura: cualquier otra acción se deniega sin preguntar.
      return ["claude", "-p", "--output-format", "text", "--permission-mode", "manual", "--allowedTools", "Read,Grep,Glob", "--", prompt];
    case "codex":
      return ["codex", "exec", "-C", cwd, "-s", "read-only", "--skip-git-repo-check", "-o", salida, prompt];
    case "opencode":
      // `opencode run` trabaja en su cwd; `--standalone` evita depender del servicio de fondo.
      return ["opencode", "run", "--standalone", "--agent", "plan", "-m", modeloOpencode(env), prompt];
    case "antigravity":
      return ["agy", "-p", prompt, "--mode", "plan", "--output-format", "text", ...(modelo ? ["--model", modelo] : [])];
  }
}

/** Ejecuta un agente sin pantalla y devuelve su respuesta en texto. */
export async function ejecutarHeadless(
  agente: AgenteId,
  prompt: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: { modelo?: string | null; timeoutMs?: number } = {},
): Promise<string> {
  if (!agenteInstalado(agente, env)) throw new Error(`${AGENTES[agente].nombre} no está instalado (falta ${AGENTES[agente].binario} en el PATH).`);
  const dir = mkdtempSync(join(tmpdir(), "factory-entrada-"));
  const salida = join(dir, "respuesta.md");
  try {
    const argv = argvHeadless(agente, prompt, cwd, salida, env, opts.modelo ?? null);
    const result = await runArgv(argv, cwd, opts.timeoutMs ?? 15 * 60_000, { env, stdin: "ignore" });
    if (result.exitCode !== 0) {
      throw new Error(`${AGENTES[agente].nombre} falló (${result.timedOut ? "tiempo agotado" : `salida ${result.exitCode}`}): ${tail(result.stderr || result.error || result.stdout, 500)}`);
    }
    const fromFile = existsSync(salida) ? readFileSync(salida, "utf8") : "";
    return (fromFile.trim() ? fromFile : result.stdout).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
