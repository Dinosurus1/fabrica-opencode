/**
 * Plan B de Gemini: cuando Antigravity no se puede usar (sin cupo, sin CLI o
 * falla), otro agente (Codex, Claude u OpenCode) lee el proyecto y redacta un
 * prompt autocontenido para que Gemini haga la tarea (en Antigravity cuando
 * vuelva el cupo, o pegándolo en la app de Gemini).
 *
 * Qué accede: lectura del proyecto (vía el agente redactor, en solo lectura) y
 * escritura en `<FACTORY_HOME>/prompts/<slug>/`, fuera de cualquier repositorio.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { slugify } from "../paths.js";
import type { ProjectConfig } from "../runtimes/orchestrator.js";
import { agenteInstalado, ordenAgentes, vetoHeadless, type AgenteId } from "./agentes.js";
import { factoryHome, type Proyecto } from "./registro.js";
import { deDueno } from "./dueno.js";

export function promptsDir(slug: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(factoryHome(env), "prompts", slug);
}

/** Redactores posibles, en el orden de preferencia y sin Antigravity ni los vetados. */
export function redactores(proyecto: Proyecto, env: NodeJS.ProcessEnv = process.env, ahora = new Date()): AgenteId[] {
  return ordenAgentes(env).filter((a) => a !== "antigravity" && agenteInstalado(a, env) && !vetoHeadless(proyecto, a, env, ahora));
}

export function promptRedactor(proyecto: Proyecto, tarea: string, relevo: string[], config: ProjectConfig | null, env: NodeJS.ProcessEnv = process.env): string {
  const noTocar = config?.noTocar?.length ? config.noTocar.join(", ") : "nada declarado";
  const gates = config?.gates?.length ? config.gates.map((g) => `${g.name}: \`${g.command}\``).join("; ") : "ninguna declarada: deduce las del repo (typecheck, test, build)";
  return [
    `Eres el redactor de prompts de la fábrica ${deDueno(env)}. Proyecto «${proyecto.nombre}», carpeta actual. SOLO LECTURA: no modifiques ni crees archivos.`,
    `Tarea que hará Gemini 4 Neon (Antigravity), no tú: ${tarea}`,
    `Lee primero el relevo (${relevo.join(", ") || "no hay archivo de relevo: mira README y estructura"}) y el código que toque la tarea.`,
    "Escribe un prompt AUTOCONTENIDO para Gemini, en español, con estas secciones:",
    "1. Contexto: qué es el proyecto, stack, estado actual (del relevo) y rutas clave.",
    "2. Objetivo y alcance: qué hacer y qué NO hacer. Archivos/carpetas concretos a tocar.",
    `3. Prohibido tocar: ${noTocar}. Sin secretos, sin push, sin deploy, sin borrar (mover a _archivo/).`,
    `4. Criterios de aceptación verificables y comandos de verificación (${gates}).`,
    "5. Cierre: actualizar el archivo de relevo (qué hizo, qué falta, siguiente paso exacto) y resumir los cambios.",
    "Sé concreto: nombres de funciones, archivos y líneas cuando ayuden. Nada de relleno.",
    "Responde ÚNICAMENTE con el prompt en Markdown, empezando por la línea «# Prompt para Gemini».",
  ].join("\n");
}

/** Recorta lo que el agente diga antes del prompt. */
export function extraerPrompt(texto: string): string {
  const i = texto.indexOf("# Prompt para Gemini");
  const cuerpo = (i >= 0 ? texto.slice(i) : texto).trim();
  if (cuerpo.length < 200) throw new Error("El agente no devolvió un prompt utilizable (respuesta demasiado corta).");
  return `${cuerpo}\n`;
}

export function guardarPrompt(proyecto: Proyecto, tarea: string, texto: string, redactor: AgenteId, env: NodeJS.ProcessEnv = process.env, ahora = new Date()): string {
  const dir = promptsDir(proyecto.slug, env);
  mkdirSync(dir, { recursive: true });
  const sello = ahora.toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  const file = join(dir, `PROMPT-GEMINI-${sello}-${slugify(tarea).slice(0, 40)}.md`);
  const cabecera = `<!-- Proyecto: ${proyecto.nombre} · Redactado por: ${redactor} · ${ahora.toISOString()} -->\n`;
  writeFileSync(file, cabecera + texto, { mode: 0o600, flag: "wx" });
  return file;
}
