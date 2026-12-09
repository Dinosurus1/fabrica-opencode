/**
 * Cierre de sesión al estilo de Hermes: el mismo agente que trabajó (el
 * orquestador de esa sesión) reanuda su chat sin pantalla y hace balance:
 * qué merece guardarse en su memoria, qué debería saber todo agente, si lo
 * hecho merece una skill propia y qué se descarta. La fábrica aplica su
 * memoria (con tope y guarda de privacidad), deja la memoria conjunta y las
 * skills como pendientes para el dueño y anota el relevo en el Brain.
 *
 * Qué accede: el chat del agente (reanudado en solo lectura), el Brain y
 * `<FACTORY_HOME>/cierres/` (registro de cada cierre).
 */

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { runArgv, tail } from "../exec.js";
import { AGENTES, agenteInstalado, type AgenteId } from "./agentes.js";
import {
  agregarMemoria,
  esPrivado,
  guardarPendiente,
  memoriaAgente,
  memoriaConjunta,
  terminosPrivados,
  TOPE_LINEAS,
  type Pendiente,
  type ResultadoMemoria,
  type SkillPropia,
} from "./brain.js";
import { factoryHome, type Proyecto } from "./registro.js";
import { deDueno } from "./dueno.js";

export interface Cierre {
  memoria_propia: Array<{ texto: string; privado?: boolean }>;
  conjunta: Array<{ texto: string; motivo: string; privado?: boolean }>;
  skills: SkillPropia[];
  relevo: string | null;
  descartado: Array<{ texto: string; motivo: string }>;
}

const leer = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim() : "(vacía)");

export function promptCierre(opts: { agente: AgenteId; proyecto: Proyecto | null; memoriaPropia: string; conjunta: string; skillsExistentes: string[]; env?: NodeJS.ProcessEnv }): string {
  const donde = opts.proyecto ? `el proyecto «${opts.proyecto.nombre}»` : "esta conversación (fuera de proyectos)";
  return [
    `CIERRE DE SESIÓN (fábrica ${deDueno(opts.env)}). Eres ${AGENTES[opts.agente].nombre} y orquestaste el trabajo de ${donde}. No modifiques archivos: solo responde.`,
    "Haz balance de TODO lo que se hizo en esta conversación, incluido lo de tus subagentes, y decide qué merece la pena conservar.",
    "",
    "Criterios (sé estricto; ante la duda, descarta):",
    `- memoria_propia: preferencias estables ${deDueno(opts.env)}, decisiones que se repetirán, hechos duraderos del entorno. NUNCA logs, pasos ya hechos, estado del día ni lo que ya está en el repo, en git o en el relevo.`,
    "- conjunta: solo lo que TODOS los agentes deben saber (no solo tú). Cada entrada en una línea.",
    "- skills: solo si se siguió un procedimiento no trivial (≥ 5 pasos), reutilizable y que ninguna skill existente cubre. nombre en minúsculas-con-guiones; descripcion que diga cuándo usarla; cuerpo con pasos concretos y verificaciones; ambito \"global\" o \"proyecto\".",
    "- relevo: 3–6 líneas con qué se hizo, qué falta y el siguiente paso exacto (null si no se trabajó en un proyecto).",
    "- privado: true si la entrada nombra un cliente o un proyecto privado.",
    `- Cada memoria tiene un tope de ${TOPE_LINEAS} líneas: no repitas lo que ya está.`,
    "",
    "Tu memoria actual:",
    opts.memoriaPropia,
    "",
    "Memoria conjunta actual:",
    opts.conjunta,
    "",
    `Skills que ya existen: ${opts.skillsExistentes.join(", ") || "ninguna"}.`,
    "",
    'Responde SOLO con JSON: {"memoria_propia":[{"texto":"…","privado":false}],"conjunta":[{"texto":"…","motivo":"…","privado":false}],"skills":[{"nombre":"…","descripcion":"…","cuerpo":"…","ambito":"proyecto"}],"relevo":"…","descartado":[{"texto":"…","motivo":"…"}]}',
  ].join("\n");
}

/** Último bloque JSON con la forma del cierre; valida tipos y descarta lo malformado. */
export function parseCierre(texto: string): Cierre {
  const bloques = [...texto.matchAll(/\{[\s\S]*?"memoria_propia"[\s\S]*\}/g)].map((m) => m[0]);
  for (const bloque of bloques.reverse()) {
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(bloque) as Record<string, unknown>;
    } catch {
      continue;
    }
    const arr = (v: unknown) => (Array.isArray(v) ? (v as Array<Record<string, unknown>>) : []);
    const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    return {
      memoria_propia: arr(d.memoria_propia).map((e) => ({ texto: s(e.texto), privado: e.privado === true })).filter((e) => e.texto),
      conjunta: arr(d.conjunta).map((e) => ({ texto: s(e.texto), motivo: s(e.motivo), privado: e.privado === true })).filter((e) => e.texto),
      skills: arr(d.skills)
        .map((e) => ({ nombre: s(e.nombre), descripcion: s(e.descripcion), cuerpo: s(e.cuerpo), ambito: e.ambito === "global" ? ("global" as const) : ("proyecto" as const) }))
        .filter((e) => e.nombre && e.cuerpo),
      relevo: s(d.relevo) || null,
      descartado: arr(d.descartado).map((e) => ({ texto: s(e.texto), motivo: s(e.motivo) })).filter((e) => e.texto),
    };
  }
  throw new Error("El agente no devolvió un JSON de cierre válido.");
}

/** Reanuda el chat `chat` sin pantalla y en solo lectura. Codex escribe la respuesta en `salida`. */
export function argvReanudar(agente: AgenteId, chat: string, prompt: string, salida: string, modelo: string | null = null): string[] {
  switch (agente) {
    case "claude":
      return ["claude", "-p", "--resume", chat, ...(modelo ? ["--model", modelo] : []), "--output-format", "text", "--permission-mode", "manual", "--allowedTools", "Read,Grep,Glob", "--", prompt];
    case "codex":
      return ["codex", "exec", "resume", chat, ...(modelo ? ["-m", modelo] : []), "-c", 'sandbox_mode="read-only"', "--skip-git-repo-check", "-o", salida, prompt];
    case "opencode":
      return ["opencode", "run", "--standalone", "--session", chat, ...(modelo ? ["-m", modelo] : []), "--agent", "plan", prompt];
    case "antigravity":
      return ["agy", "-p", prompt, "--conversation", chat, ...(modelo ? ["--model", modelo] : []), "--mode", "plan", "--output-format", "text"];
  }
}

export async function reanudarHeadless(
  agente: AgenteId,
  chat: string,
  prompt: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  modelo: string | null = null,
  timeoutMs = 15 * 60_000,
): Promise<string> {
  if (!agenteInstalado(agente, env)) throw new Error(`${AGENTES[agente].nombre} no está instalado.`);
  const dir = mkdtempSync(join(tmpdir(), "factory-cierre-"));
  const salida = join(dir, "respuesta.md");
  try {
    const r = await runArgv(argvReanudar(agente, chat, prompt, salida, modelo), cwd, timeoutMs, { env, stdin: "ignore" });
    if (r.exitCode !== 0) throw new Error(`${AGENTES[agente].nombre} falló al reanudar ${chat}: ${tail(r.stderr || r.error || r.stdout, 500)}`);
    const archivo = existsSync(salida) ? readFileSync(salida, "utf8") : "";
    return (archivo.trim() ? archivo : r.stdout).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface ResultadoCierre {
  memoria: ResultadoMemoria[];
  pendientes: Pendiente[];
  relevo: { archivo: string | null; texto: string } | null;
  descartado: Cierre["descartado"];
  errores: string[];
}

/** Archivo del Brain donde anotar el relevo: el `status.md` del Brain que figure en el relevo del proyecto. */
export function relevoBrainDe(proyecto: Proyecto | null): string | null {
  if (!proyecto) return null;
  return proyecto.relevo.find((r) => isAbsolute(r) && r.endsWith("/status.md") && existsSync(r)) ?? null;
}

/**
 * Aplica el balance: memoria propia directa (privado → `.local.md`), conjunta y
 * skills a pendientes, relevo al `status.md` del Brain si lo hay.
 */
export function aplicarCierre(
  cierre: Cierre,
  agente: AgenteId,
  proyecto: Proyecto | null,
  env: NodeJS.ProcessEnv = process.env,
  ahora = new Date(),
): ResultadoCierre {
  const terminos = terminosPrivados(env);
  const privada = (e: { texto: string; privado?: boolean }) => e.privado === true || esPrivado(e.texto, terminos) || proyecto?.cliente === true;
  const res: ResultadoCierre = { memoria: [], pendientes: [], relevo: null, descartado: cierre.descartado, errores: [] };
  const publicas = cierre.memoria_propia.filter((e) => !privada(e)).map((e) => e.texto);
  const privadas = cierre.memoria_propia.filter(privada).map((e) => e.texto);
  if (publicas.length) res.memoria.push(agregarMemoria(memoriaAgente(agente, env), publicas, env));
  if (privadas.length) res.memoria.push(agregarMemoria(memoriaAgente(agente, env, true), privadas, env));
  for (const c of cierre.conjunta) {
    res.pendientes.push(guardarPendiente({ tipo: "conjunta", agente, proyecto: proyecto?.slug ?? null, motivo: c.motivo, texto: c.texto, privado: privada(c) }, env, ahora));
  }
  for (const s of cierre.skills) {
    res.pendientes.push(guardarPendiente({ tipo: "skill", agente, proyecto: proyecto?.slug ?? null, motivo: s.descripcion, skill: s }, env, ahora));
  }
  if (cierre.relevo) {
    const archivo = relevoBrainDe(proyecto);
    if (archivo) {
      const sello = ahora.toLocaleString("sv-SE", { timeZone: "America/Bogota" }).slice(0, 16);
      appendFileSync(archivo, `\n## Cierre ${sello} (${agente})\n${cierre.relevo.trim()}\n`);
    }
    res.relevo = { archivo, texto: cierre.relevo };
  }
  const dir = join(factoryHome(env), "cierres");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${ahora.toISOString().replace(/[:.]/g, "-")}-${agente}.json`),
    `${JSON.stringify({ agente, proyecto: proyecto?.slug ?? null, cierre, pendientes: res.pendientes.map((p) => p.id) }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return res;
}

export function leerMemorias(agente: AgenteId, env: NodeJS.ProcessEnv = process.env): { propia: string; conjunta: string } {
  return { propia: leer(memoriaAgente(agente, env)), conjunta: leer(memoriaConjunta(env)) };
}
