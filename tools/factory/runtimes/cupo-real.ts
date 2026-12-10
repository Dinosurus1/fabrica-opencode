/**
 * Cupo real de las cuentas de Codex y Claude Code, leído de lo que sus CLI
 * dejan en disco, para que la cola no lance un agente headless que gaste la
 * misma ventana que usa el dueño a mano.
 *
 * - Codex: cada sesión de `~/.codex/sessions/AAAA/MM/DD/*.jsonl` registra
 *   `rate_limits` (`primary` = 5 h, `secondary` = semanal, `used_percent` 0–100,
 *   `resets_at` en segundos Unix).
 * - Claude Code: la barra de estado recibe `rate_limits.five_hour` /
 *   `seven_day` (`used_percentage` 0–100, `resets_at` en segundos Unix);
 *   `scripts/statusline-cupo` la guarda en
 *   `~/.local/share/factory/cupo-claude.json`.
 *
 * El uso observado solo crece hasta que su ventana se renueva, así que es un
 * mínimo fiable hasta `resets_at`: sirve para **bloquear**, nunca para
 * desbloquear. Sin datos (o con ventanas ya renovadas) no cambia nada.
 *
 * Qué accede: lectura de esos archivos; nada de red ni credenciales.
 */

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RuntimeId, RuntimeState } from "./types.js";

export interface VentanaCupo {
  /** `5h` o `semanal`. */
  nombre: "5h" | "semanal";
  /** Porcentaje usado (0–100). */
  usado: number;
  renueva: Date;
}

/** Topes por defecto (% usado a partir del cual la cola no lanza ese runtime). */
export const TOPES_POR_DEFECTO: Record<"claude-code" | "codex", Record<VentanaCupo["nombre"], number>> = {
  // La ventana de Claude es la misma que usa el dueño: la cola deja la mitad.
  "claude-code": { "5h": 50, semanal: 80 },
  // Codex se usa hasta que se acabe; el margen evita empezar una tarea larga que muera a medias.
  codex: { "5h": 95, semanal: 98 },
};

export function topeDe(runtime: "claude-code" | "codex", ventana: VentanaCupo["nombre"], env: NodeJS.ProcessEnv): number {
  const clave = `FACTORY_CUPO_${runtime === "codex" ? "CODEX" : "CLAUDE"}_${ventana === "5h" ? "5H" : "SEMANAL"}`;
  const valor = Number(env[clave]);
  return env[clave]?.trim() && Number.isFinite(valor) && valor > 0 && valor <= 100 ? valor : TOPES_POR_DEFECTO[runtime][ventana];
}

function ventana(nombre: VentanaCupo["nombre"], usado: unknown, renueva: unknown): VentanaCupo | null {
  const pct = Number(usado);
  const segundos = Number(renueva);
  if (usado === null || usado === undefined || !Number.isFinite(pct) || !Number.isFinite(segundos) || segundos <= 0) return null;
  return { nombre, usado: pct, renueva: new Date(segundos * 1000) };
}

/** `rate_limits` de una línea de sesión de Codex. */
export function ventanasCodex(rateLimits: unknown): VentanaCupo[] {
  if (!rateLimits || typeof rateLimits !== "object") return [];
  const rl = rateLimits as Record<string, Record<string, unknown> | undefined>;
  const out: VentanaCupo[] = [];
  for (const [clave, nombre] of [["primary", "5h"], ["secondary", "semanal"]] as const) {
    const w = rl[clave];
    if (!w) continue;
    // `window_minutes` manda si está: 300 = 5 h, 10080 = semana.
    const minutos = Number(w.window_minutes);
    const real = Number.isFinite(minutos) && minutos > 0 ? (minutos <= 600 ? "5h" : "semanal") : nombre;
    const v = ventana(real, w.used_percent, w.resets_at);
    if (v) out.push(v);
  }
  return out;
}

/** `rate_limits` de la barra de estado de Claude Code. */
export function ventanasClaude(rateLimits: unknown): VentanaCupo[] {
  if (!rateLimits || typeof rateLimits !== "object") return [];
  const rl = rateLimits as Record<string, Record<string, unknown> | undefined>;
  return [ventana("5h", rl.five_hour?.used_percentage, rl.five_hour?.resets_at), ventana("semanal", rl.seven_day?.used_percentage, rl.seven_day?.resets_at)].filter(
    (v): v is VentanaCupo => v !== null,
  );
}

/** Última aparición de `"rate_limits":` en el final de un archivo de sesión de Codex. */
export function ultimoRateLimitsCodex(texto: string): unknown {
  const lineas = texto.split("\n");
  for (let i = lineas.length - 1; i >= 0; i--) {
    const linea = lineas[i]!;
    if (!linea.includes('"rate_limits"')) continue;
    try {
      const d = JSON.parse(linea) as { payload?: { rate_limits?: unknown; info?: { rate_limits?: unknown } }; rate_limits?: unknown };
      const rl = d.payload?.rate_limits ?? d.payload?.info?.rate_limits ?? d.rate_limits;
      if (rl) return rl;
    } catch {
      // Línea cortada por la lectura parcial: se prueba la anterior.
    }
  }
  return null;
}

function colaDeArchivo(file: string, bytes = 256 * 1024): string {
  const size = statSync(file).size;
  const fd = openSync(file, "r");
  try {
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Sesiones de Codex de los últimos `dias` (la ventana semanal dura 7), de la más
 * reciente a la más vieja. Una sesión sin respuesta no trae `rate_limits`: por
 * eso se recorren todas las del periodo hasta dar con una lectura.
 */
function sesionesCodex(raiz: string, now: Date, dias = 8): string[] {
  const desde = now.getTime() - dias * 86_400_000;
  const archivos: { file: string; mtime: number }[] = [];
  const visitar = (dir: string, nivel: number) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const ruta = join(dir, e.name);
      if (e.isDirectory()) {
        if (nivel < 3) visitar(ruta, nivel + 1);
        continue;
      }
      if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
      try {
        const mtime = statSync(ruta).mtimeMs;
        if (mtime >= desde) archivos.push({ file: ruta, mtime });
      } catch {
        // Archivo rotado entre readdir y stat.
      }
    }
  };
  visitar(raiz, 0);
  return archivos.sort((a, b) => b.mtime - a.mtime).map((a) => a.file);
}

export function leerCupoCodex(env: NodeJS.ProcessEnv = process.env, now = new Date(), extra = 10): VentanaCupo[] {
  const raiz = join(env.CODEX_HOME || join(env.HOME || homedir(), ".codex"), "sessions");
  if (!existsSync(raiz)) return [];
  // Por ventana, la lectura vigente más reciente: si la última sesión no trae la
  // semanal (o la de 5 h), se busca en las anteriores, como mucho `extra` más.
  const porVentana = new Map<VentanaCupo["nombre"], VentanaCupo>();
  let quedan = Number.POSITIVE_INFINITY;
  for (const file of sesionesCodex(raiz, now)) {
    if (quedan-- <= 0) break;
    try {
      const rl = ultimoRateLimitsCodex(colaDeArchivo(file));
      if (!rl) continue;
      if (quedan === Number.POSITIVE_INFINITY) quedan = extra;
      for (const v of ventanasCodex(rl)) if (!porVentana.has(v.nombre) && v.renueva > now) porVentana.set(v.nombre, v);
    } catch {
      // Sesión ilegible: se prueba la siguiente.
    }
    if (porVentana.size === 2) break;
  }
  return (["5h", "semanal"] as const).flatMap((n) => porVentana.get(n) ?? []);
}

/**
 * Archivo que escribe `scripts/statusline-cupo` (barra de estado de Claude Code) y
 * lee la cola. `FACTORY_CUPO_CLAUDE_FILE` tiene que valer lo mismo en los dos
 * entornos (el de Claude Code y `servicio.env`), o en ninguno: si no, el cupo de
 * Claude nunca bloquea.
 */
export function archivoCupoClaude(env: NodeJS.ProcessEnv = process.env): string {
  return env.FACTORY_CUPO_CLAUDE_FILE || join(env.HOME || homedir(), ".local/share/factory/cupo-claude.json");
}

export function leerCupoClaude(env: NodeJS.ProcessEnv = process.env): VentanaCupo[] {
  const file = archivoCupoClaude(env);
  if (!existsSync(file)) return [];
  try {
    const d = JSON.parse(readFileSync(file, "utf8")) as { rate_limits?: unknown };
    return ventanasClaude(d.rate_limits);
  } catch {
    return [];
  }
}

export function leerCupoReal(runtime: RuntimeId, env: NodeJS.ProcessEnv = process.env): VentanaCupo[] {
  if (runtime === "codex") return leerCupoCodex(env);
  if (runtime === "claude-code") return leerCupoClaude(env);
  return [];
}

/**
 * Estado nuevo si alguna ventana vigente pasa su tope: `cooling_down` hasta la
 * renovación más tardía de las que lo pasan. `null` = no hay motivo para tocar
 * el estado (sin datos, ventanas renovadas o por debajo del tope, o
 * desactivado a mano).
 */
export function stateFromCupoReal(
  current: RuntimeState,
  runtime: "claude-code" | "codex",
  ventanas: VentanaCupo[],
  now: Date,
  env: NodeJS.ProcessEnv = process.env,
): RuntimeState | null {
  if (current.status === "disabled") return null;
  const vigentes = ventanas.filter((v) => v.renueva.getTime() > now.getTime());
  const pasadas = vigentes.filter((v) => v.usado >= topeDe(runtime, v.nombre, env));
  if (pasadas.length === 0) return null;
  const resumeAt = new Date(Math.max(...pasadas.map((v) => v.renueva.getTime())));
  if (current.status === "cooling_down" && current.resumeAt && current.resumeAt.getTime() >= resumeAt.getTime()) return null;
  const note = `cupo real: ${vigentes.map((v) => `${v.nombre} ${Math.round(v.usado)}% (tope ${topeDe(runtime, v.nombre, env)}%)`).join(" · ")}`;
  return { ...current, status: "cooling_down", resumeAt, source: "observed", note, updatedAt: now };
}
