/**
 * Registro de proyectos de la entrada de la fábrica.
 *
 * Cada proyecto es un JSON en `<FACTORY_HOME>/proyectos/<slug>.json`, fuera de
 * cualquier repositorio: así el nombre y la ruta de un proyecto cliente nunca
 * acaban en el git de la fábrica. `FACTORY_HOME` vale por defecto
 * `~/.local/share/factory`.
 *
 * Qué accede: solo ese directorio (lectura y escritura atómica) y, para
 * detectar el relevo, la existencia de archivos dentro del proyecto.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { slugify } from "../paths.js";

export interface PropuestaSkill {
  /** Paquete del catálogo de agent-skills, o `nuevo` si propone un repo aún no revisado. */
  pack: string;
  motivo: string;
  origen: "deteccion" | "agente";
  /** Repositorio `dueño/nombre` cuando `pack` es `nuevo`. */
  repo?: string;
}

export interface DecisionSkills {
  aprobadas: string[];
  rechazadas: string[];
  propuestas: PropuestaSkill[];
}

export interface Proyecto {
  slug: string;
  nombre: string;
  ruta: string;
  /** Archivos (relativos a `ruta`) que todo agente lee antes de empezar: el relevo. */
  relevo: string[];
  /** Proyecto de un cliente: nunca se manda a modelos gratuitos ni a DeepSeek. */
  cliente: boolean;
  skills: DecisionSkills;
  /** Frases que reconocen un chat del proyecto por su título (chats abiertos desde otra carpeta). */
  alias: string[];
  /** ID del proyecto de Antigravity cuya carpeta es `ruta`, si ya existe. */
  antigravityProyecto: string | null;
  creado: string;
  actualizado: string;
}

export function factoryHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.FACTORY_HOME || join(env.HOME || homedir(), ".local/share/factory");
}

export function registroDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(factoryHome(env), "proyectos");
}

/**
 * Carpeta de los chats que no son de ningún proyecto («General» en el panel):
 * `FACTORY_GENERAL_DIR` o `<FACTORY_HOME>/general`. Vacía a propósito: el agente
 * no arranca leyendo un repo ni el home entero.
 */
export function carpetaGeneral(env: NodeJS.ProcessEnv = process.env): string {
  return env.FACTORY_GENERAL_DIR || join(factoryHome(env), "general");
}

/** Mismo slug que usa el contrato (`projects/<slug>.json`): el nombre de la carpeta. */
export function slugDeRuta(ruta: string): string {
  return slugify(basename(resolve(ruta)));
}

/** Candidatos de relevo, en orden de prioridad. Solo se guardan los que existen. */
export const RELEVO_CANDIDATOS = [
  "TRASPASO.md",
  "docs/TRASPASO.md",
  "HANDOFF.md",
  "CONTINUACION.md",
  "docs/CONTINUACION.md",
  "NEXT.md",
  "AGENTS.md",
  "CLAUDE.md",
];

/** Carpeta de proyectos del Brain (Obsidian): `FACTORY_BRAIN_DIR` o la ruta de siempre. */
export function brainDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.FACTORY_BRAIN_DIR || join(env.HOME || homedir(), "Documents/Obsidian Vault/02-agent-brain");
}

/** `status.md` del proyecto en el Brain (`projects/<slug>` o `projects/local-only/<slug>`), si existe. */
export function relevoBrain(slug: string, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const sub of [slug, `local-only/${slug}`]) {
    const file = join(brainDir(env), "projects", sub, "status.md");
    if (existsSync(file)) return file;
  }
  return null;
}

/** Ruta absoluta de una entrada de relevo (relativa al proyecto o ya absoluta). */
export function rutaRelevo(proyectoRuta: string, rel: string): string {
  return isAbsolute(rel) ? rel : join(proyectoRuta, rel);
}

/**
 * Relevo en orden de lectura: archivos de traspaso del repo, `status.md` del
 * Brain, planes sueltos (`plan-*.md`) y al final las reglas del repo
 * (`AGENTS.md`, `CLAUDE.md`).
 */
export function detectarRelevo(ruta: string, slug: string | null = null, env: NodeJS.ProcessEnv = process.env): string[] {
  const reglas = new Set(["AGENTS.md", "CLAUDE.md"]);
  const existe = RELEVO_CANDIDATOS.filter((rel) => existsSync(join(ruta, rel)));
  const found = existe.filter((rel) => !reglas.has(rel));
  const brain = slug ? relevoBrain(slug, env) : null;
  if (brain) found.push(brain);
  try {
    for (const name of readdirSync(ruta).sort()) {
      if (/^plan[-_].*\.md$/i.test(name) && !found.includes(name)) found.push(name);
    }
  } catch {
    // Ruta ilegible: sin planes sueltos.
  }
  return [...found, ...existe.filter((rel) => reglas.has(rel))];
}

const GENERICAS = new Set(["juego", "game", "proyecto", "project", "app", "web", "tienda", "personal", "remix", "the", "del", "de", "la", "el", "los", "las"]);

/** Alias por defecto: el nombre sin palabras genéricas (p. ej. «Juego Rio Verde» → «rio verde»). */
export function aliasPorDefecto(nombre: string): string[] {
  const words = slugify(nombre).split("-").filter((w) => w && !GENERICAS.has(w));
  const frase = words.join(" ");
  return frase.replace(/\s/g, "").length >= 4 ? [frase] : [];
}

function vacio(): DecisionSkills {
  return { aprobadas: [], rechazadas: [], propuestas: [] };
}

export function nuevoProyecto(
  ruta: string,
  opts: { nombre?: string; slug?: string; cliente?: boolean; ahora?: Date; env?: NodeJS.ProcessEnv } = {},
): Proyecto {
  const abs = resolve(ruta);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`${abs} no es una carpeta.`);
  const now = (opts.ahora ?? new Date()).toISOString();
  const nombre = opts.nombre?.trim() || basename(abs);
  const slug = opts.slug ? slugify(opts.slug) : slugDeRuta(abs);
  return {
    slug,
    nombre,
    alias: aliasPorDefecto(nombre),
    ruta: abs,
    relevo: detectarRelevo(abs, slug, opts.env),
    cliente: opts.cliente === true,
    skills: vacio(),
    antigravityProyecto: null,
    creado: now,
    actualizado: now,
  };
}

function normalizar(raw: Partial<Proyecto>, archivo: string): Proyecto {
  if (!raw.slug || !raw.ruta) throw new Error(`${archivo}: faltan slug o ruta.`);
  const skills = raw.skills ?? vacio();
  return {
    slug: raw.slug,
    nombre: raw.nombre || raw.slug,
    ruta: raw.ruta,
    relevo: Array.isArray(raw.relevo) ? raw.relevo.map(String) : [],
    cliente: raw.cliente === true,
    alias: Array.isArray(raw.alias) ? raw.alias.map(String).filter(Boolean) : aliasPorDefecto(raw.nombre || raw.slug),
    skills: {
      aprobadas: Array.isArray(skills.aprobadas) ? skills.aprobadas.map(String) : [],
      rechazadas: Array.isArray(skills.rechazadas) ? skills.rechazadas.map(String) : [],
      propuestas: Array.isArray(skills.propuestas) ? skills.propuestas : [],
    },
    antigravityProyecto: raw.antigravityProyecto ?? null,
    creado: raw.creado ?? new Date(0).toISOString(),
    actualizado: raw.actualizado ?? new Date(0).toISOString(),
  };
}

export function listarProyectos(env: NodeJS.ProcessEnv = process.env): Proyecto[] {
  const dir = registroDir(env);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => normalizar(JSON.parse(readFileSync(join(dir, name), "utf8")) as Partial<Proyecto>, name))
    .sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
}

function unico<T>(xs: T[]): T | undefined {
  return xs.length === 1 ? xs[0] : undefined;
}

/** Busca por slug, por nombre (sin tildes ni mayúsculas), por ruta o por un trozo que solo encaje en uno. */
export function cargarProyecto(clave: string, env: NodeJS.ProcessEnv = process.env): Proyecto {
  const proyectos = listarProyectos(env);
  const ruta = isAbsolute(clave) || clave.startsWith(".") || clave.startsWith("~") ? resolve(clave.replace(/^~/, env.HOME || homedir())) : null;
  const slug = slugify(clave);
  const hit =
    proyectos.find((p) => p.slug === clave) ??
    (ruta ? proyectos.find((p) => p.ruta === ruta) : undefined) ??
    proyectos.find((p) => slugify(p.nombre) === slug || p.slug === slug) ??
    unico(proyectos.filter((p) => p.slug.includes(slug) || slugify(p.nombre).includes(slug)));
  if (!hit) {
    const nombres = proyectos.map((p) => p.slug).join(", ") || "ninguno";
    throw new Error(`No hay proyecto «${clave}» registrado (registrados: ${nombres}). Usa factory registrar <ruta>.`);
  }
  return hit;
}

/** Escritura atómica (temporal + rename) para no dejar un JSON a medias. */
export function guardarProyecto(proyecto: Proyecto, env: NodeJS.ProcessEnv = process.env, ahora = new Date()): string {
  const dir = registroDir(env);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${proyecto.slug}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  const data: Proyecto = { ...proyecto, actualizado: ahora.toISOString() };
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return file;
}

/** Relevo que existe hoy (el registro puede tener archivos ya borrados). */
export function relevoVigente(proyecto: Proyecto): string[] {
  return proyecto.relevo.filter((rel) => existsSync(rutaRelevo(proyecto.ruta, rel)));
}
