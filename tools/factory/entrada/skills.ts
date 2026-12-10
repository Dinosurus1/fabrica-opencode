/**
 * Skills por proyecto: detecta qué paquetes de agent-skills encajan con el
 * stack, recoge propuestas de un agente y guarda lo que el dueño aprueba o rechaza.
 * Solo se activa lo aprobado, y solo en ese proyecto (`agent-skills on <pack>
 * --project <ruta>`), para no cargar todas las skills en todas partes.
 *
 * Qué accede: lectura del proyecto (manifiestos, hasta 2 niveles), lectura de
 * `<AGENT_SKILLS_HOME>/packs.conf` y `state.json`, y el comando `agent-skills`.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runArgv, tail } from "../exec.js";
import type { DecisionSkills, PropuestaSkill, Proyecto } from "./registro.js";
import { deDueno } from "./dueno.js";

export interface Pack {
  nombre: string;
  descripcion: string;
}

export function agentSkillsHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_SKILLS_HOME || join(env.HOME || homedir(), ".local/share/agent-skills");
}

export function parseCatalogo(texto: string): Pack[] {
  const packs: Pack[] = [];
  for (const line of texto.split(/\r?\n/)) {
    const m = line.match(/^@pack\s+(\S+)\s*(.*)$/);
    if (m) packs.push({ nombre: m[1]!, descripcion: m[2]!.trim() });
  }
  return packs;
}

export function leerCatalogo(env: NodeJS.ProcessEnv = process.env): Pack[] {
  const file = join(agentSkillsHome(env), "packs.conf");
  return existsSync(file) ? parseCatalogo(readFileSync(file, "utf8")) : [];
}

export interface EstadoSkills {
  global: string[];
  projects: Record<string, string[]>;
  /** Modo de cada proyecto (`agent-skills modo <modo> --project`): la fuente de verdad es agent-skills. */
  modos: Record<string, string>;
}

export function leerEstadoSkills(env: NodeJS.ProcessEnv = process.env): EstadoSkills {
  const file = join(agentSkillsHome(env), "state.json");
  if (!existsSync(file)) return { global: [], projects: {}, modos: {} };
  const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<EstadoSkills>;
  return { global: raw.global ?? [], projects: raw.projects ?? {}, modos: raw.modos ?? {} };
}

/** Modo de trabajo: un grupo de paquetes con nombre (`@modo` en packs.conf). */
export interface ModoTrabajo {
  nombre: string;
  packs: string[];
  descripcion: string;
}

/** `@modo <nombre> <paquete,paquete,...|-> [descripción]`; `-` = sin paquetes. */
export function parseModos(texto: string): ModoTrabajo[] {
  const modos: ModoTrabajo[] = [];
  for (const line of texto.split(/\r?\n/)) {
    const m = line.trim().match(/^@modo\s+(\S+)\s+(\S+)\s*(.*)$/);
    if (!m) continue;
    const packs = m[2] === "-" ? [] : m[2]!.split(",").map((p) => p.trim()).filter(Boolean);
    modos.push({ nombre: m[1]!, packs, descripcion: m[3]!.trim() });
  }
  return modos;
}

export function leerModos(env: NodeJS.ProcessEnv = process.env): ModoTrabajo[] {
  const file = join(agentSkillsHome(env), "packs.conf");
  return existsSync(file) ? parseModos(readFileSync(file, "utf8")) : [];
}

/** Modo aplicado al proyecto, si lo hay y sigue existiendo en packs.conf. */
export function modoDe(ruta: string, estado: EstadoSkills, modos: ModoTrabajo[]): ModoTrabajo | null {
  const nombre = estado.modos[ruta];
  return (nombre && modos.find((m) => m.nombre === nombre)) || null;
}

/** Paquetes que el proyecto ya carga sin aprobarlos uno a uno: los globales y los de su modo. */
export function yaCargados(ruta: string, estado: EstadoSkills, modos: ModoTrabajo[]): string[] {
  return [...new Set([...estado.global, ...(modoDe(ruta, estado, modos)?.packs ?? [])])];
}

const MANIFIESTOS = /(^|\/)(package\.json|pyproject\.toml|requirements\.txt|Cargo\.toml|go\.mod|CMakeLists\.txt|Makefile|pom\.xml|build\.gradle(\.kts)?|composer\.json|Gemfile|[^/]+\.csproj)$/;

/**
 * Modo sugerido a partir del stack (determinista, sin IA): motor de juego →
 * juegos; interfaz web → web; cualquier otro código → proyectos. Solo modos
 * que existen en packs.conf; `aprendizaje` no se adivina.
 */
export function sugerirModo(ruta: string, modos: ModoTrabajo[]): { modo: string; motivo: string } | null {
  const { deps, archivos } = escanear(ruta);
  const existe = (nombre: string) => modos.some((m) => m.nombre === nombre);
  const motor = MOTORES.find((d) => deps.has(d));
  const motorArchivo = archivos.find((f) => /(^|\/)project\.godot$|\.uproject$|ProjectSettings\/ProjectVersion\.txt$/.test(f));
  if ((motor || motorArchivo) && existe("juegos")) return { modo: "juegos", motivo: motor ? `usa ${motor}` : `tiene ${motorArchivo}` };
  const front = FRONTEND.find((d) => deps.has(d));
  if ((front || archivos.includes("index.html")) && existe("web")) return { modo: "web", motivo: front ? `interfaz web con ${front}` : "tiene index.html" };
  const manifiesto = archivos.find((f) => MANIFIESTOS.test(f));
  if (manifiesto && existe("proyectos")) return { modo: "proyectos", motivo: `código (${manifiesto})` };
  return null;
}

/** `agent-skills modo <modo|ninguno> --project <ruta>`; devuelve su salida. */
export async function aplicarModo(ruta: string, modo: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const result = await runArgv(["agent-skills", "modo", modo, "--project", ruta], ruta, 120_000, { env, stdin: "ignore" });
  if (result.exitCode !== 0) throw new Error(`agent-skills modo ${modo} falló: ${tail(result.stderr || result.error || result.stdout, 400)}`);
  return result.stdout.trim();
}

const IGNORAR = new Set(["node_modules", ".git", "dist", "build", ".venv", "venv", "target", "vendor", ".next", ".factory", "worktrees", "coverage", ".cache"]);

interface Senales {
  deps: Set<string>;
  archivos: string[];
}

/** Manifiestos y archivos llamativos hasta `profundidad` niveles (monorepos incluidos). */
export function escanear(ruta: string, profundidad = 2): Senales {
  const deps = new Set<string>();
  const archivos: string[] = [];
  const visitar = (dir: string, nivel: number, rel: string) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (nivel < profundidad && !IGNORAR.has(entry.name) && !entry.name.startsWith(".")) visitar(join(dir, entry.name), nivel + 1, relPath);
        continue;
      }
      archivos.push(relPath);
      if (entry.name === "package.json") {
        try {
          const pkg = JSON.parse(readFileSync(join(dir, entry.name), "utf8")) as Record<string, Record<string, string> | undefined>;
          for (const key of ["dependencies", "devDependencies", "peerDependencies"]) {
            for (const dep of Object.keys(pkg[key] ?? {})) deps.add(dep);
          }
        } catch {
          // package.json inválido: se ignora.
        }
      }
    }
  };
  visitar(ruta, 0, "");
  return { deps, archivos };
}

const FRONTEND = ["react", "next", "vue", "nuxt", "svelte", "@sveltejs/kit", "astro", "solid-js", "@angular/core", "preact"];
const MOTORES = ["three", "@react-three/fiber", "phaser", "pixi.js", "@babylonjs/core", "babylonjs", "kaboom", "excalibur"];

/** Propuestas deterministas a partir del stack. Solo paquetes que existen en el catálogo. */
export function detectarSkills(ruta: string, catalogo: Pack[]): PropuestaSkill[] {
  const { deps, archivos } = escanear(ruta);
  const hay = (pack: string) => catalogo.some((p) => p.nombre === pack);
  const out: PropuestaSkill[] = [];
  const add = (pack: string, motivo: string) => {
    if (hay(pack) && !out.some((p) => p.pack === pack)) out.push({ pack, motivo, origen: "deteccion" });
  };
  const motor = MOTORES.find((d) => deps.has(d));
  const motorArchivo = archivos.find((f) => /(^|\/)project\.godot$|\.uproject$|ProjectSettings\/ProjectVersion\.txt$/.test(f));
  if (motor) add("gamedev", `usa ${motor} (motor de juego)`);
  else if (motorArchivo) add("gamedev", `tiene ${motorArchivo}`);
  if (deps.has("remotion") || [...deps].some((d) => d.startsWith("@remotion/"))) add("remotion", "usa Remotion");
  if (deps.has("react") || deps.has("next")) add("react", `usa ${deps.has("next") ? "Next.js" : "React"}`);
  const front = FRONTEND.find((d) => deps.has(d));
  if (front || archivos.includes("index.html")) add("design", front ? `interfaz web con ${front}` : "tiene index.html");
  const blend = archivos.find((f) => f.endsWith(".blend"));
  if (blend) add("blender", `tiene modelos de Blender (${blend})`);
  return out;
}

/**
 * Añade propuestas nuevas sin repetir decisiones ya tomadas ni duplicar.
 * `globales`: paquetes que el proyecto ya carga (globales y los de su modo), que no
 * hace falta proponer; las propuestas guardadas de esos paquetes también se quitan.
 */
export function fusionarPropuestas(decision: DecisionSkills, nuevas: PropuestaSkill[], globales: readonly string[] = []): DecisionSkills {
  const clave = claveDe;
  const decididas = new Set([...decision.aprobadas, ...decision.rechazadas, ...globales]);
  const propuestas = decision.propuestas.filter((p) => !globales.includes(clave(p)));
  for (const p of nuevas) {
    if (decididas.has(clave(p))) continue;
    const i = propuestas.findIndex((q) => clave(q) === clave(p));
    if (i >= 0) propuestas[i] = p;
    else propuestas.push(p);
  }
  return { ...decision, propuestas };
}

/** Clave de una propuesta: el pack, o `nuevo:<repo>` para un repo aún no revisado. */
export function claveDe(p: PropuestaSkill): string {
  return p.pack === "nuevo" ? `nuevo:${p.repo ?? ""}` : p.pack;
}

function decidir(decision: DecisionSkills, claves: string[], destino: "aprobadas" | "rechazadas"): DecisionSkills {
  const set = new Set(claves);
  return {
    aprobadas: destino === "aprobadas" ? [...new Set([...decision.aprobadas, ...claves])] : decision.aprobadas.filter((k) => !set.has(k)),
    rechazadas: destino === "rechazadas" ? [...new Set([...decision.rechazadas, ...claves])] : decision.rechazadas.filter((k) => !set.has(k)),
    propuestas: decision.propuestas.filter((p) => !set.has(claveDe(p))),
  };
}

export const aprobar = (d: DecisionSkills, claves: string[]) => decidir(d, claves, "aprobadas");
export const rechazar = (d: DecisionSkills, claves: string[]) => decidir(d, claves, "rechazadas");

export function promptPropuesta(proyecto: Proyecto, catalogo: Pack[], globales: string[], env: NodeJS.ProcessEnv = process.env): string {
  const lista = catalogo.map((p) => `- ${p.nombre}: ${p.descripcion}`).join("\n");
  const previas = proyecto.skills.propuestas.map(claveDe).join(", ") || "ninguna";
  return [
    `Eres el asesor de skills de la fábrica ${deDueno(env)}. Proyecto «${proyecto.nombre}», carpeta actual. Solo lectura: no modifiques nada.`,
    "Paquetes disponibles (agent-skills):",
    lista,
    `Activos para todos los proyectos: ${globales.join(", ") || "ninguno"}.`,
    `Ya aprobados aquí: ${proyecto.skills.aprobadas.join(", ") || "ninguno"}. Rechazados: ${proyecto.skills.rechazadas.join(", ") || "ninguno"} (no los propongas).`,
    `Ya propuestos: ${previas}.`,
    "Mira el stack real (manifiestos, carpetas, docs) y propone qué paquetes usará este proyecto y por qué, en una frase cada uno.",
    "Si falta algo importante que el catálogo no cubre, propone como máximo 2 repositorios públicos de skills que conozcas con certeza, con pack \"nuevo\" y repo \"dueño/nombre\".",
    'Responde SOLO con JSON: {"propuestas":[{"pack":"...","motivo":"...","repo":"..."}]}',
  ].join("\n");
}

/** Extrae y valida las propuestas del texto de un agente. */
export function parsePropuestas(texto: string, catalogo: Pack[]): PropuestaSkill[] {
  const bloques = [...texto.matchAll(/\{[\s\S]*?"propuestas"[\s\S]*\}/g)].map((m) => m[0]);
  for (const bloque of bloques.reverse()) {
    try {
      const data = JSON.parse(bloque) as { propuestas?: Array<{ pack?: unknown; motivo?: unknown; repo?: unknown }> };
      if (!Array.isArray(data.propuestas)) continue;
      const out: PropuestaSkill[] = [];
      for (const p of data.propuestas) {
        const pack = typeof p.pack === "string" ? p.pack.trim() : "";
        const motivo = typeof p.motivo === "string" ? p.motivo.trim().slice(0, 300) : "";
        const repo = typeof p.repo === "string" ? p.repo.trim() : "";
        if (pack === "nuevo" && /^[\w.-]+\/[\w.-]+$/.test(repo)) out.push({ pack, motivo, origen: "agente", repo });
        else if (catalogo.some((c) => c.nombre === pack)) out.push({ pack, motivo, origen: "agente" });
      }
      return out;
    } catch {
      // Bloque que no es JSON válido: se prueba el anterior.
    }
  }
  throw new Error("El agente no devolvió un JSON de propuestas válido.");
}

export interface PlanAplicar {
  encender: string[];
  apagar: string[];
  yaGlobales: string[];
  /** Aprobados que ya trae el modo del proyecto: no se encienden aparte. */
  yaEnModo: string[];
  reposPendientes: string[];
}

/** Qué hay que encender y apagar en el proyecto para que coincida con lo aprobado. */
export function planAplicar(proyecto: Proyecto, estado: EstadoSkills, catalogo: Pack[], modos: ModoTrabajo[] = []): PlanAplicar {
  const activos = estado.projects[proyecto.ruta] ?? [];
  const aprobados = proyecto.skills.aprobadas.filter((k) => !k.startsWith("nuevo:"));
  const delModo = modoDe(proyecto.ruta, estado, modos)?.packs ?? [];
  return {
    encender: aprobados.filter((p) => catalogo.some((c) => c.nombre === p) && !estado.global.includes(p) && !delModo.includes(p) && !activos.includes(p)),
    apagar: activos.filter((p) => !aprobados.includes(p)),
    yaGlobales: aprobados.filter((p) => estado.global.includes(p)),
    yaEnModo: aprobados.filter((p) => delModo.includes(p) && !estado.global.includes(p)),
    reposPendientes: proyecto.skills.aprobadas.filter((k) => k.startsWith("nuevo:")).map((k) => k.slice(6)),
  };
}

export async function aplicarSkills(proyecto: Proyecto, plan: PlanAplicar, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const log: string[] = [];
  for (const [accion, packs] of [["on", plan.encender], ["off", plan.apagar]] as const) {
    for (const pack of packs) {
      const result = await runArgv(["agent-skills", accion, pack, "--project", proyecto.ruta], proyecto.ruta, 120_000, { env, stdin: "ignore" });
      if (result.exitCode !== 0) throw new Error(`agent-skills ${accion} ${pack} falló: ${tail(result.stderr || result.error || result.stdout, 400)}`);
      log.push(`${accion === "on" ? "encendido" : "apagado"} ${pack}`);
    }
  }
  return log;
}
