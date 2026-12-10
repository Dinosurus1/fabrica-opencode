/**
 * La fábrica y el Brain (Obsidian): memoria propia de cada agente, memoria
 * conjunta, pendientes que el dueño aprueba y skills propias creadas por los
 * agentes (al estilo de Hermes, pero con aprobación).
 *
 * Reglas (decididas por el dueño el 2026-12-08):
 * - Cada agente guarda solo en su memoria (`agents/<agente>/memory.md`), sin aprobación.
 * - La memoria conjunta (`shared/memory.md`) y las skills nuevas pasan por aprobación.
 * - Lo que nombre un proyecto de cliente o privado va a `*.local.md` (fuera de git).
 * - Tope de ~60 líneas por archivo de memoria; lo que no cabe no se escribe.
 * - Nunca se borra: lo rechazado o sustituido se archiva.
 *
 * Qué accede: el Brain (`FACTORY_BRAIN_DIR`), `<FACTORY_HOME>/pendientes`,
 * `~/backups/brain-memoria` y el repositorio local de agent-skills
 * (`repos/propias*`, `packs.conf`), más el comando `agent-skills`.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { runArgv, tail } from "../exec.js";
import { slugify } from "../paths.js";
import type { AgenteId } from "./agentes.js";
import { brainDir, factoryHome, listarProyectos, type Proyecto } from "./registro.js";
import { agentSkillsHome } from "./skills.js";
import { deDueno, dueno } from "./dueno.js";

/** Carpeta del Brain de cada agente. OpenCode trabaja con DeepSeek: usa la de `deepseek`. */
export const CARPETA_AGENTE: Record<AgenteId, string> = {
  claude: "claude",
  codex: "codex",
  antigravity: "antigravity",
  opencode: "deepseek",
};

export const TOPE_LINEAS = 60;

export function memoriaAgente(agente: AgenteId, env: NodeJS.ProcessEnv = process.env, local = false): string {
  return join(brainDir(env), "agents", CARPETA_AGENTE[agente], local ? "memory.local.md" : "memory.md");
}

export function memoriaConjunta(env: NodeJS.ProcessEnv = process.env, local = false): string {
  return join(brainDir(env), "shared", local ? "memory.local.md" : "memory.md");
}

export function perfil(env: NodeJS.ProcessEnv = process.env): string[] {
  return ["profile.md", "rules.md", "now.md"].map((f) => join(dirname(brainDir(env)), "01-me", f));
}

function cabecera(file: string, env: NodeJS.ProcessEnv): string {
  const local = file.endsWith(".local.md");
  if (file.startsWith(join(brainDir(env), "shared"))) {
    return local
      ? "# Memoria conjunta (local)\n\n> Fuera de git (*.local.md): hechos para todos los agentes que nombran proyectos privados o de clientes.\n\n"
      : `# Memoria conjunta — todos los agentes\n\n> Hechos duraderos que todo agente (Claude, Codex, Antigravity, OpenCode) debe saber. Solo se añade con aprobación ${deDueno(env)} (\`fabrica\` → pendientes). Máx. ~60 líneas. Nada de clientes: eso va en \`memory.local.md\`.\n\n`;
  }
  const agente = file.split("/").at(-2) ?? "agente";
  return local
    ? `# Memoria local — Agente ${agente}\n\n> Fuera de git (*.local.md): hechos duraderos que nombran proyectos privados o de clientes.\n\n`
    : `# Memoria — Agente ${agente}\n\n`;
}

/** Términos privados: nombre, slug y alias de proyectos cliente o con relevo en `local-only/`, y las carpetas de `local-only/`. */
export function terminosPrivados(env: NodeJS.ProcessEnv = process.env): string[] {
  const out = new Set<string>();
  const add = (raw: string) => {
    const s = slugify(raw);
    if (s.length >= 4) out.add(s);
  };
  for (const p of listarProyectos(env)) {
    if (!p.cliente && !p.relevo.some((r) => r.includes("/local-only/"))) continue;
    add(p.slug);
    add(p.nombre);
    p.alias.forEach(add);
  }
  const localOnly = join(brainDir(env), "projects", "local-only");
  if (existsSync(localOnly)) readdirSync(localOnly).forEach(add);
  return [...out];
}

export function esPrivado(texto: string, terminos: readonly string[]): boolean {
  const t = `-${slugify(texto)}-`;
  return terminos.some((term) => t.includes(`-${term}-`));
}

export interface ResultadoMemoria {
  archivo: string;
  agregadas: string[];
  repetidas: string[];
  sinEspacio: string[];
}

function normalizarEntrada(texto: string): string {
  const una = texto.replace(/\s+/g, " ").trim().replace(/^[-*]\s+/, "");
  return una.length > 400 ? `${una.slice(0, 399)}…` : una;
}

/**
 * Añade viñetas al final de un archivo de memoria sin pasar del tope.
 * Escritura atómica; crea el archivo con su cabecera si no existe.
 */
export function agregarMemoria(file: string, entradas: string[], env: NodeJS.ProcessEnv = process.env, tope = TOPE_LINEAS): ResultadoMemoria {
  const res: ResultadoMemoria = { archivo: file, agregadas: [], repetidas: [], sinEspacio: [] };
  const existe = existsSync(file);
  // Archivo nuevo: la cabecera conserva su línea en blanco final.
  const lineas = existe ? readFileSync(file, "utf8").replace(/\n+$/, "").split("\n") : cabecera(file, env).split("\n").slice(0, -1);
  const vistas = new Set(lineas.map((l) => slugify(l.replace(/^[-*]\s+/, ""))));
  for (const raw of entradas) {
    const e = normalizarEntrada(raw);
    if (!e) continue;
    if (vistas.has(slugify(e))) {
      res.repetidas.push(e);
      continue;
    }
    if (lineas.length + 1 > tope) {
      res.sinEspacio.push(e);
      continue;
    }
    lineas.push(`- ${e}`);
    vistas.add(slugify(e));
    res.agregadas.push(e);
  }
  if (res.agregadas.length > 0 || !existe) {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${lineas.join("\n")}\n`);
    renameSync(tmp, file);
  }
  return res;
}

/** Sustituye un archivo de memoria guardando antes una copia en `~/backups/brain-memoria/`. */
export function sustituirMemoria(file: string, contenido: string, env: NodeJS.ProcessEnv = process.env, ahora = new Date()): string | null {
  let copia: string | null = null;
  if (existsSync(file)) {
    const dir = join(env.HOME || homedir(), "backups", "brain-memoria");
    mkdirSync(dir, { recursive: true });
    copia = join(dir, `${file.split("/").slice(-2).join("-").replace(/\.md$/, "")}-${ahora.toISOString().replace(/[:.]/g, "-")}.md`);
    writeFileSync(copia, readFileSync(file));
  }
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, contenido.endsWith("\n") ? contenido : `${contenido}\n`);
  renameSync(tmp, file);
  return copia;
}

export function lineas(file: string): number {
  return existsSync(file) ? readFileSync(file, "utf8").replace(/\n+$/, "").split("\n").length : 0;
}

// --- pendientes por aprobar -------------------------------------------------

export interface SkillPropia {
  nombre: string;
  descripcion: string;
  cuerpo: string;
  /** `global`: para todos los proyectos; `proyecto`: solo el proyecto de origen. */
  ambito: "global" | "proyecto";
}

export interface Pendiente {
  id: string;
  tipo: "conjunta" | "skill";
  agente: AgenteId;
  proyecto: string | null;
  motivo: string;
  creado: string;
  texto?: string;
  privado?: boolean;
  skill?: SkillPropia;
}

export function pendientesDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(factoryHome(env), "pendientes");
}

export function guardarPendiente(p: Omit<Pendiente, "id" | "creado">, env: NodeJS.ProcessEnv = process.env, ahora = new Date()): Pendiente {
  const full: Pendiente = { ...p, id: randomUUID().slice(0, 8), creado: ahora.toISOString() };
  const dir = pendientesDir(env);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${full.id}.json`), `${JSON.stringify(full, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return full;
}

export function listarPendientes(env: NodeJS.ProcessEnv = process.env): Pendiente[] {
  const dir = pendientesDir(env);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Pendiente)
    .sort((a, b) => a.creado.localeCompare(b.creado));
}

function cargarPendiente(id: string, env: NodeJS.ProcessEnv): Pendiente {
  const hit = listarPendientes(env).filter((p) => p.id.startsWith(id));
  if (hit.length !== 1) throw new Error(hit.length ? `Id ambiguo: ${id}.` : `No hay pendiente ${id}.`);
  return hit[0]!;
}

/** Id ya decidido (archivado): un reenvío tras perder la respuesta no es un error. */
function yaDecidido(id: string, decision: "aprobado" | "rechazado", env: NodeJS.ProcessEnv): string | null {
  const dir = join(pendientesDir(env), "_archivo", decision);
  if (!/^[\w.-]{1,120}$/.test(id) || !existsSync(dir)) return null;
  const hit = readdirSync(dir).filter((f) => f.endsWith(".json") && f.startsWith(id));
  return hit.length === 1 ? hit[0]!.replace(/\.json$/, "") : null;
}

/** Error con un texto apto para el panel (sin salidas de comandos ni rutas internas). */
export function errorPublico(mensaje: string, publico: string): Error {
  return Object.assign(new Error(mensaje), { publico });
}

/** Mueve el pendiente a `_archivo/<decision>/` (nunca se borra). */
function archivar(p: Pendiente, decision: "aprobado" | "rechazado", env: NodeJS.ProcessEnv): void {
  const dir = join(pendientesDir(env), "_archivo", decision);
  mkdirSync(dir, { recursive: true });
  renameSync(join(pendientesDir(env), `${p.id}.json`), join(dir, `${p.id}.json`));
}

/** Marca de que la aprobación de este pendiente creó la carpeta de la skill. */
function marcaSkill(id: string, env: NodeJS.ProcessEnv): string {
  return join(pendientesDir(env), "_archivo", "skills-creadas", id);
}

export async function rechazarPendiente(id: string, env: NodeJS.ProcessEnv = process.env): Promise<Pendiente> {
  const p = cargarPendiente(id, env);
  // Una aprobación fallida de ESTE pendiente pudo dejar su skill en el paquete:
  // se retira (a `_archivo/`, nunca se borra) y se sincroniza para quitar las
  // copias instaladas. La skill de otro pendiente con el mismo nombre no se toca.
  const marca = marcaSkill(p.id, env);
  if (p.tipo === "skill" && p.skill && existsSync(marca)) {
    const dir = readFileSync(marca, "utf8").trim();
    if (dir && existsSync(dir)) {
      const destino = join(agentSkillsHome(env), "_archivo", `${basename(dirname(dir))}-${basename(dir)}-${p.id}`);
      mkdirSync(dirname(destino), { recursive: true });
      renameSync(dir, destino);
      await runArgv(["agent-skills", "sync"], process.cwd(), 120_000, { env, stdin: "ignore" }).catch(() => null);
    }
  }
  archivar(p, "rechazado", env);
  return p;
}

export function validarSkill(s: SkillPropia): void {
  if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(s.nombre)) throw new Error(`Nombre de skill no válido: «${s.nombre}» (minúsculas, números y guiones).`);
  if (s.descripcion.trim().length < 20) throw new Error(`La skill ${s.nombre} necesita una descripción que diga cuándo usarla.`);
  if (s.cuerpo.trim().length < 80) throw new Error(`La skill ${s.nombre} no tiene instrucciones suficientes.`);
}

export function packDeSkill(s: SkillPropia, proyecto: string | null): string {
  return s.ambito === "proyecto" && proyecto ? `propias-${proyecto}` : "propias";
}

export function contenidoSkill(s: SkillPropia, agente: AgenteId, proyecto: string | null, ahora = new Date(), env: NodeJS.ProcessEnv = process.env): string {
  const descripcion = s.descripcion.replace(/\s+/g, " ").trim().replace(/"/g, "'");
  return [
    "---",
    `name: ${s.nombre}`,
    `description: "${descripcion}"`,
    "metadata:",
    // JSON es un escalar YAML válido: el nombre del dueño puede llevar comillas.
    `  origen: ${JSON.stringify(`creada por ${agente}${proyecto ? ` en ${proyecto}` : ""} el ${ahora.toISOString().slice(0, 10)}; aprobada por ${dueno(env)}`)}`,
    "---",
    "",
    s.cuerpo.trim(),
    "",
  ].join("\n");
}

/** Escribe completo o nada: un fallo a mitad no deja un SKILL.md truncado. */
function escribirAtomico(archivo: string, contenido: string): void {
  const tmp = `${archivo}.tmp-${process.pid}`;
  writeFileSync(tmp, contenido, { flag: "w" });
  renameSync(tmp, archivo);
}

/** SKILL.md sin la línea de origen (lleva la fecha de aprobación). */
function sinOrigen(texto: string): string {
  return texto.replace(/^ {2}origen: .*$/m, "").trim();
}

/** Añade el paquete a packs.conf si falta. */
export function asegurarPack(pack: string, descripcion: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const conf = join(agentSkillsHome(env), "packs.conf");
  const texto = existsSync(conf) ? readFileSync(conf, "utf8") : "";
  if (new RegExp(`^@pack\\s+${pack.replace(/[-]/g, "\\-")}\\s`, "m").test(texto)) return false;
  const bloque = `\n@pack ${pack.padEnd(8)} ${descripcion}\n${pack.padEnd(8)} auto    ${pack}/*\n`;
  writeFileSync(conf, `${texto.replace(/\n*$/, "\n")}${bloque}`);
  return true;
}

export interface Aprobacion {
  pendiente: Pendiente;
  detalle: string;
}

/**
 * Aplica un pendiente aprobado. Conjunta: a `shared/memory.md` (o `.local.md`
 * si es privado). Skill: `repos/<pack>/<nombre>/SKILL.md` + paquete en
 * packs.conf + `agent-skills on` (global o solo en el proyecto de origen).
 */
export async function aprobarPendiente(id: string, env: NodeJS.ProcessEnv = process.env, ahora = new Date()): Promise<Aprobacion> {
  const hecho = listarPendientes(env).some((x) => x.id.startsWith(id)) ? null : yaDecidido(id, "aprobado", env);
  if (hecho) return { pendiente: JSON.parse(readFileSync(join(pendientesDir(env), "_archivo", "aprobado", `${hecho}.json`), "utf8")) as Pendiente, detalle: "ya estaba aprobado" };
  const p = cargarPendiente(id, env);
  // Dos aprobaciones a la vez (doble clic, panel y CLI) no ejecutan la activación en paralelo.
  const candado = join(pendientesDir(env), `${p.id}.lock`);
  const archivoCandados = join(pendientesDir(env), "_archivo", "candados");
  mkdirSync(archivoCandados, { recursive: true });
  // Un candado de más de 10 min es de un proceso caído (la activación tarda como mucho 2 min).
  if (existsSync(candado) && Date.now() - statSync(candado).mtimeMs > 10 * 60_000) renameSync(candado, join(archivoCandados, `${p.id}.caducado-${Date.now()}`));
  try {
    writeFileSync(candado, String(process.pid), { flag: "wx" });
  } catch {
    throw errorPublico(`Aprobación de ${p.id} ya en curso (${candado}).`, "Esta aprobación ya está en curso; espera unos segundos.");
  }
  try {
    // Otro proceso pudo decidirlo entre la lectura y el candado.
    if (!existsSync(join(pendientesDir(env), `${p.id}.json`))) {
      if (yaDecidido(p.id, "aprobado", env)) return { pendiente: p, detalle: "ya estaba aprobado" };
      throw errorPublico(`El pendiente ${p.id} ya se decidió.`, "Ese pendiente ya se decidió desde otra ventana.");
    }
    return await aplicarAprobacion(p, env, ahora);
  } finally {
    renameSync(candado, join(archivoCandados, `${p.id}.${Date.now()}`));
  }
}

async function aplicarAprobacion(p: Pendiente, env: NodeJS.ProcessEnv, ahora: Date): Promise<Aprobacion> {
  let detalle: string;
  if (p.tipo === "conjunta") {
    const privado = p.privado === true || esPrivado(p.texto ?? "", terminosPrivados(env));
    const res = agregarMemoria(memoriaConjunta(env, privado), [p.texto ?? ""], env);
    if (res.sinEspacio.length) throw new Error(`La memoria conjunta está llena (${TOPE_LINEAS} líneas): compáctala antes (factory memoria compactar --conjunta).`);
    detalle = res.agregadas.length ? `añadido a ${res.archivo}` : `ya estaba en ${res.archivo}`;
  } else {
    const s = p.skill;
    if (!s) throw new Error(`El pendiente ${p.id} no trae la skill.`);
    validarSkill(s);
    const proyecto: Proyecto | null = p.proyecto ? (listarProyectos(env).find((x) => x.slug === p.proyecto) ?? null) : null;
    const pack = packDeSkill(s, proyecto?.slug ?? null);
    const dir = join(agentSkillsHome(env), "repos", pack, s.nombre);
    const contenido = contenidoSkill(s, p.agente, p.proyecto, ahora, env);
    if (existsSync(dir)) {
      // Una aprobación anterior pudo crear la skill y fallar al activarla
      // (09-12: agent-skills fuera del PATH de la consola): si es la misma, solo
      // se reintenta la activación. Otra skill con ese nombre no se pisa.
      const archivo = join(dir, "SKILL.md");
      if (!existsSync(archivo)) escribirAtomico(archivo, contenido);
      else if (sinOrigen(readFileSync(archivo, "utf8")) !== sinOrigen(contenido)) throw new Error(`Ya existe otra skill ${pack}/${s.nombre}: renómbrala o rechaza este pendiente.`);
    } else {
      const marca = marcaSkill(p.id, env);
      mkdirSync(dirname(marca), { recursive: true });
      writeFileSync(marca, dir);
      mkdirSync(dir, { recursive: true });
      escribirAtomico(join(dir, "SKILL.md"), contenido);
    }
    asegurarPack(pack, pack === "propias" ? `Skills creadas por los agentes y aprobadas por ${dueno(env)} (todos los proyectos).` : `Skills propias del proyecto ${proyecto?.slug ?? p.proyecto}.`, env);
    const argv = ["agent-skills", "on", pack, ...(pack !== "propias" && proyecto ? ["--project", proyecto.ruta] : [])];
    const r = await runArgv(argv, proyecto?.ruta ?? process.cwd(), 120_000, { env, stdin: "ignore" });
    if (r.exitCode !== 0) {
      throw errorPublico(
        `Skill creada en ${dir}, pero ${argv.join(" ")} falló: ${tail(r.stderr || r.error || r.stdout, 300)}`,
        `La skill ${s.nombre} quedó creada, pero no se pudo activar el paquete ${pack}. Reintenta; si sigue, prueba «factory memoria aprobar ${p.id.slice(0, 8)}» en la terminal.`,
      );
    }
    detalle = `skill ${s.nombre} en ${dir}; paquete ${pack} activo ${pack === "propias" ? "para todos" : `en ${proyecto?.nombre}`}`;
  }
  archivar(p, "aprobado", env);
  return { pendiente: p, detalle };
}
