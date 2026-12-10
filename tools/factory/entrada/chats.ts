/**
 * Chats de un proyecto en los cuatro agentes, ordenados del más reciente al
 * más viejo, para continuar donde se quedó cualquiera de ellos.
 *
 * Qué accede (solo lectura, nunca escribe):
 * - Claude Code: `~/.claude/projects/<ruta-con-guiones>/*.jsonl` (cola del archivo para el título).
 * - Codex: `~/.codex/sessions/**\/rollout-*.jsonl` (primeros 64 KB, por el `cwd`) e índice de títulos.
 * - OpenCode: `opencode session list --format json` ejecutado en la carpeta del proyecto.
 * - Antigravity: `~/.gemini/antigravity-cli/conversation_summaries.db` con `sqlite3 -readonly`.
 */

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runArgv } from "../exec.js";
import { slugify } from "../paths.js";
import { enPath, type AgenteId } from "./agentes.js";
import { factoryHome, type Proyecto } from "./registro.js";

export interface Chat {
  agente: AgenteId;
  id: string;
  titulo: string;
  actualizado: Date;
  /** Carpeta donde se abrió: para reanudarlo hay que volver a ella (Claude Code busca las sesiones por carpeta). */
  cwd: string;
  /**
   * `ruta`: se abrió en la carpeta del proyecto; `titulo`: se abrió desde el
   * home y su título nombra el proyecto; `cola`: ejecución de la cola de la
   * fábrica (worktree `<FACTORY_HOME>/worktrees/<slug>/…`).
   */
  coincidencia: "ruta" | "titulo" | "cola";
}

export interface Alcance {
  ruta: string;
  home: string;
  alias: string[];
  /** Prefijo de los worktrees de la cola para este proyecto; null = no incluirlos. */
  cola: string | null;
}

export function alcance(proyecto: Proyecto, env: NodeJS.ProcessEnv = process.env, incluirCola = false): Alcance {
  return {
    ruta: proyecto.ruta,
    home: home(env),
    alias: proyecto.alias,
    cola: incluirCola ? join(factoryHome(env), "worktrees", proyecto.slug) : null,
  };
}

/** Clasifica un chat por la carpeta donde se abrió y su título; null = no es del proyecto. */
export function clasificar(cwd: string, titulo: string, a: Alcance): Chat["coincidencia"] | null {
  if (cwd === a.ruta || cwd.startsWith(`${a.ruta}/`)) return "ruta";
  if (a.cola && (cwd === a.cola || cwd.startsWith(`${a.cola}/`))) return "cola";
  if (cwd === a.home && coincideTitulo(titulo, a.alias)) return "titulo";
  return null;
}

const home = (env: NodeJS.ProcessEnv) => (env.HOME || homedir()).replace(/\/$/, "");

/** Nombre de carpeta que usa Claude Code: todo lo que no es alfanumérico pasa a `-`. */
export function carpetaClaude(ruta: string): string {
  return ruta.replace(/[^a-zA-Z0-9]/g, "-");
}

function leerTrozo(file: string, desde: number, bytes: number): string {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, desde);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Título de un transcript de Claude: el último `ai-title` de la cola, o el primer mensaje. */
export function tituloClaude(cola: string, cabeza: string): string {
  const titulos = [...cola.matchAll(/"aiTitle":"((?:[^"\\]|\\.)*)"/g)];
  const ultimo = titulos.at(-1)?.[1];
  if (ultimo) return JSON.parse(`"${ultimo}"`) as string;
  for (const line of cabeza.split("\n")) {
    try {
      const d = JSON.parse(line) as { type?: string; message?: { content?: unknown } };
      if (d.type !== "user") continue;
      const c = d.message?.content;
      const text = typeof c === "string" ? c : Array.isArray(c) ? (c.find((x) => x?.type === "text")?.text as string | undefined) : undefined;
      if (text && !text.startsWith("<")) return text.replace(/\s+/g, " ").slice(0, 70);
    } catch {
      // Línea cortada al final del trozo.
    }
  }
  return "(sin título)";
}

function chatsClaudeEn(dir: string, cwd: string, a: Alcance): Chat[] {
  if (!existsSync(dir)) return [];
  const out: Chat[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    const file = join(dir, name);
    const { size, mtime } = statSync(file);
    if (size === 0) continue;
    const titulo = tituloClaude(leerTrozo(file, Math.max(0, size - 96 * 1024), 96 * 1024), leerTrozo(file, 0, 48 * 1024));
    const tipo = clasificar(cwd, titulo, a);
    if (tipo) out.push({ agente: "claude", id: name.slice(0, -6), titulo, actualizado: mtime, cwd, coincidencia: tipo });
  }
  return out;
}

export function chatsClaude(a: Alcance): Chat[] {
  const base = join(a.home, ".claude/projects");
  const out = [...chatsClaudeEn(join(base, carpetaClaude(a.ruta)), a.ruta, a)];
  if (a.ruta !== a.home) out.push(...chatsClaudeEn(join(base, carpetaClaude(a.home)), a.home, a));
  if (a.cola && existsSync(base)) {
    const prefijo = `${carpetaClaude(a.cola)}-`;
    for (const dir of readdirSync(base)) if (dir.startsWith(prefijo)) out.push(...chatsClaudeEn(join(base, dir), a.cola, a));
  }
  return out;
}

function archivosRollout(dir: string, desde: Date): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  const corte = `${desde.getUTCFullYear()}${String(desde.getUTCMonth() + 1).padStart(2, "0")}`;
  for (const y of readdirSync(dir)) {
    for (const m of existsSync(join(dir, y)) ? readdirSync(join(dir, y)) : []) {
      if (`${y}${m}` < corte) continue;
      for (const d of readdirSync(join(dir, y, m))) {
        for (const f of readdirSync(join(dir, y, m, d))) if (f.startsWith("rollout-") && f.endsWith(".jsonl")) out.push(join(dir, y, m, d, f));
      }
    }
  }
  return out;
}

/** `id` y `cwd` de la cabecera `session_meta` de un rollout de Codex. */
export function metaCodex(cabeza: string): { id: string; cwd: string } | null {
  const linea = cabeza.split("\n")[0] ?? "";
  const id = linea.match(/"payload":\{[\s\S]*?"id":"([^"]+)"/)?.[1];
  const cwd = linea.match(/"cwd":"((?:[^"\\]|\\.)*)"/)?.[1];
  return id && cwd ? { id, cwd: JSON.parse(`"${cwd}"`) as string } : null;
}

export function chatsCodex(a: Alcance, desde = new Date(Date.now() - 180 * 86_400_000)): Chat[] {
  const base = join(a.home, ".codex");
  const titulos = new Map<string, string>();
  const indice = join(base, "session_index.jsonl");
  if (existsSync(indice)) {
    for (const line of readFileSync(indice, "utf8").split("\n")) {
      try {
        const d = JSON.parse(line) as { id?: string; thread_name?: string };
        if (d.id && d.thread_name) titulos.set(d.id, d.thread_name);
      } catch {
        // Línea vacía o cortada.
      }
    }
  }
  const out: Chat[] = [];
  for (const file of archivosRollout(join(base, "sessions"), desde)) {
    const meta = metaCodex(leerTrozo(file, 0, 64 * 1024));
    if (!meta) continue;
    const titulo = titulos.get(meta.id) ?? "(sin título)";
    const tipo = clasificar(meta.cwd, titulo, a);
    if (tipo) out.push({ agente: "codex", id: meta.id, titulo, actualizado: statSync(file).mtime, cwd: meta.cwd, coincidencia: tipo });
  }
  return out;
}

/** OpenCode agrupa las sesiones por repositorio git; se piden en la carpeta del proyecto. */
export async function chatsOpencode(a: Alcance, env: NodeJS.ProcessEnv = process.env): Promise<Chat[]> {
  if (!enPath("opencode", env)) return [];
  const result = await runArgv(["opencode", "session", "list", "--format", "json", "-n", "300"], a.ruta, 30_000, { env, stdin: "ignore" });
  if (result.exitCode !== 0) return [];
  try {
    const rows = JSON.parse(result.stdout) as Array<{ id: string; title?: string; updated?: number; directory?: string }>;
    const out: Chat[] = [];
    for (const r of rows) {
      const titulo = r.title || "(sin título)";
      const tipo = clasificar(r.directory ?? "", titulo, a);
      if (tipo) out.push({ agente: "opencode", id: r.id, titulo, actualizado: new Date(r.updated ?? 0), cwd: r.directory ?? a.ruta, coincidencia: tipo });
    }
    return out;
  } catch {
    return [];
  }
}

/** El título contiene alguno de los alias como palabras seguidas (sin tildes ni mayúsculas). */
export function coincideTitulo(titulo: string, alias: string[]): boolean {
  const t = `-${slugify(titulo)}-`;
  return alias.some((a) => {
    const s = slugify(a);
    return s.length >= 4 && t.includes(`-${s}-`);
  });
}

export async function chatsAntigravity(proyecto: Proyecto, a: Alcance, env: NodeJS.ProcessEnv = process.env): Promise<Chat[]> {
  const db = join(a.home, ".gemini/antigravity-cli/conversation_summaries.db");
  if (!existsSync(db) || !enPath("sqlite3", env)) return [];
  const sql =
    "SELECT conversation_id, replace(title, char(9), ' '), last_modified_time, workspace_uris, project_id FROM conversation_summaries WHERE killed = 0 ORDER BY last_modified_time DESC LIMIT 500";
  const result = await runArgv(["sqlite3", "-readonly", "-separator", "\t", `file:${db}?mode=ro`, sql], proyecto.ruta, 30_000, { env, stdin: "ignore" });
  if (result.exitCode !== 0) return [];
  const out: Chat[] = [];
  for (const line of result.stdout.split("\n")) {
    const [id, titulo = "", fecha = "", workspaces = "[]", projectId = ""] = line.split("\t");
    if (!id) continue;
    let cwd = "";
    try {
      const uris = JSON.parse(workspaces) as string[];
      const paths = uris.filter((u) => u.startsWith("file://")).map((u) => decodeURIComponent(new URL(u).pathname).replace(/\/$/, "") || "/");
      cwd = paths.find((p) => clasificar(p, titulo, a) === "ruta") ?? paths[0] ?? "";
    } catch {
      // Columna con formato inesperado.
    }
    const tipo = proyecto.antigravityProyecto !== null && projectId === proyecto.antigravityProyecto ? "ruta" : clasificar(cwd, titulo, a);
    if (!tipo) continue;
    out.push({
      agente: "antigravity",
      id,
      titulo: titulo || "(sin título)",
      actualizado: new Date(fecha.replace(" ", "T").replace(/(\.\d{3})\d+/, "$1").replace(/\+00:00$/, "Z")),
      cwd: cwd || a.ruta,
      coincidencia: tipo,
    });
  }
  return out;
}

export async function chatsDelProyecto(
  proyecto: Proyecto,
  env: NodeJS.ProcessEnv = process.env,
  agentes?: readonly AgenteId[],
  incluirCola = false,
): Promise<Chat[]> {
  // Un proyecto cliente nunca va a OpenCode: ni se listan ni se ejecuta `opencode session list` en él.
  const quiere = (a: AgenteId) => (!agentes || agentes.includes(a)) && !(proyecto.cliente && a === "opencode");
  const al = alcance(proyecto, env, incluirCola);
  const partes = await Promise.all([
    quiere("antigravity") ? chatsAntigravity(proyecto, al, env) : [],
    quiere("claude") ? chatsClaude(al) : [],
    quiere("codex") ? chatsCodex(al) : [],
    quiere("opencode") ? chatsOpencode(al, env) : [],
  ]);
  return partes.flat().sort((a, b) => b.actualizado.getTime() - a.actualizado.getTime());
}

/**
 * Último chat de un agente para «continuar»: primero los abiertos en la
 * carpeta del proyecto; si no hay, el más reciente reconocido por título.
 */
export function ultimoChat(chats: Chat[], agente: AgenteId): Chat | null {
  return chats.find((c) => c.agente === agente && c.coincidencia === "ruta") ?? chats.find((c) => c.agente === agente && c.coincidencia === "titulo") ?? null;
}
