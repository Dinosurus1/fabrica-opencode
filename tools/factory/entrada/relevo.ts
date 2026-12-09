/**
 * Relevo automático entre orquestadores interactivos.
 *
 * `fabrica` abre un agente en la terminal y antes se quedaba esperando sin
 * mirar: si el agente se quedaba sin cupo a mitad de sesión, la sesión se
 * detenía horas hasta que el cupo se renovaba (09-12). Ahora vigila el
 * transcript del agente (Claude Code y Codex) o el cupo oficial (Antigravity)
 * y, al detectar el límite, cierra la sesión agotada y abre al siguiente agente
 * con cupo en la misma terminal, con un prompt de relevo.
 *
 * Qué accede: lee los transcripts locales de los agentes (`~/.claude/projects`,
 * `~/.codex/sessions`) solo desde el momento del lanzamiento, y `agy usage`.
 * Escribe un registro JSONL de relevos en `FACTORY_HOME/relevos.jsonl`.
 */

import { appendFileSync, existsSync, mkdirSync, openSync, readdirSync, readSync, closeSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { carpetaClaude } from "./chats.js";
import { AGENTES, geminiAgotado, leerUsoAntigravity, respaldoAntigravityDisponible, type AgenteId, type CuotaAntigravity } from "./agentes.js";

export interface LimiteDetectado {
  agente: AgenteId;
  /** Texto del agente, p. ej. «You've hit your 5-hour limit · resets 10:40pm». */
  mensaje: string;
  /** Cuándo se renueva, tal como lo dice el agente (sin interpretar). */
  renueva: string | null;
  /** Transcript donde se vio (para que el relevo lea el final de la sesión). */
  transcript: string | null;
}

/**
 * ¿Esta línea de transcript es un límite de uso? Solo cuenta lo que el propio
 * CLI registra como error de cupo: un texto que *menciona* límites (salida de
 * herramientas, código, la conversación) no dispara el relevo.
 */
export function limiteEnLinea(agente: AgenteId, linea: string): Omit<LimiteDetectado, "agente" | "transcript"> | null {
  if (!/limit/i.test(linea)) return null;
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(linea) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (agente === "claude") {
    // Mensaje sintético de error de la API: {"isApiErrorMessage":true,"apiError":"usage_limit_reached",…}
    if (d.type === "assistant" && d.isApiErrorMessage === true && (d.apiError === "usage_limit_reached" || d.error === "rate_limit")) {
      const content = (d.message as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content ?? [];
      const mensaje = content.map((c) => c.text ?? "").join(" ").trim() || "Límite de uso de Claude";
      return { mensaje, renueva: /resets\s+([^·(]+?)\s*(?:\(|·|$)/i.exec(mensaje)?.[1]?.trim() ?? null };
    }
    // Aviso del propio Claude Code: «Usage limit reached · set to continue automatically at 10:40pm».
    if (d.type === "system" && typeof d.content === "string" && /^Usage limit reached/i.test(d.content)) {
      return { mensaje: d.content, renueva: /automatically at\s+(.+)$/i.exec(d.content)?.[1]?.trim() ?? null };
    }
    return null;
  }
  if (agente === "codex") {
    // {"type":"event_msg","payload":{…,"error":{"message":"You’ve hit your usage limit… try again at 7:29 PM.","codex_error_info":"usage_limit_exceeded"}}}
    const payload = d.payload as { error?: { message?: string; codex_error_info?: string } | string } | undefined;
    const error = payload?.error;
    if (error && typeof error === "object" && error.codex_error_info === "usage_limit_exceeded") {
      const mensaje = error.message ?? "Límite de uso de Codex";
      return { mensaje, renueva: /try again (?:at|in)\s+(.+?)\.?$/i.exec(mensaje)?.[1]?.trim() ?? null };
    }
    return null;
  }
  return null;
}

/** Carpeta de transcripts de Claude Code para una ruta. */
export function dirTranscriptsClaude(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? homedir(), ".claude");
  return join(base, "projects", carpetaClaude(cwd));
}

export function dirSesionesCodex(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CODEX_HOME ?? join(env.HOME ?? homedir(), ".codex"), "sessions");
}

/** Transcripts candidatos: los JSONL modificados desde `desde`. */
export function transcriptsRecientes(agente: AgenteId, cwd: string, desde: Date, env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  const recientes = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const file = join(dir, name);
      try {
        if (statSync(file).mtimeMs >= desde.getTime() - 1_000) out.push(file);
      } catch {
        // Borrado entre el listado y el stat.
      }
    }
  };
  if (agente === "claude") recientes(dirTranscriptsClaude(cwd, env));
  if (agente === "codex") {
    // ~/.codex/sessions/AAAA/MM/DD/rollout-*.jsonl: el día del lanzamiento y el de hoy.
    const base = dirSesionesCodex(env);
    const dias = new Set([desde, new Date()].map((d) => join(base, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()))));
    for (const dir of dias) recientes(dir);
  }
  return out;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Lee lo que se añade a los transcripts desde el lanzamiento. Lo que ya había
 * en un archivo al empezar no se mira (un límite de ayer no dispara el relevo).
 */
export class LectorTranscripts {
  private readonly offsets = new Map<string, number>();
  private readonly resto = new Map<string, string>();

  constructor(
    private readonly agente: AgenteId,
    private readonly cwd: string,
    private readonly desde: Date,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    // Archivos que ya existían: se empieza por el final.
    for (const file of transcriptsRecientes(agente, cwd, new Date(0), env)) {
      try {
        this.offsets.set(file, statSync(file).size);
      } catch {
        // Ignorado.
      }
    }
  }

  revisar(): LimiteDetectado | null {
    for (const file of transcriptsRecientes(this.agente, this.cwd, this.desde, this.env)) {
      const nuevo = this.leerNuevo(file);
      if (!nuevo) continue;
      const lineas = `${this.resto.get(file) ?? ""}${nuevo}`.split("\n");
      this.resto.set(file, lineas.pop() ?? "");
      for (const linea of lineas) {
        const limite = limiteEnLinea(this.agente, linea);
        if (limite) return { agente: this.agente, ...limite, transcript: file };
      }
    }
    return null;
  }

  private leerNuevo(file: string): string | null {
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return null;
    }
    const desde = this.offsets.get(file) ?? 0;
    if (size <= desde) return null;
    // Como mucho 4 MB por vuelta: un transcript enorme no bloquea la terminal.
    const largo = Math.min(size - desde, 4 * 1024 * 1024);
    const buffer = Buffer.alloc(largo);
    const fd = openSync(file, "r");
    try {
      readSync(fd, buffer, 0, largo, desde);
    } finally {
      closeSync(fd);
    }
    this.offsets.set(file, desde + largo);
    return buffer.toString("utf8");
  }
}

/** Antigravity publica su cupo: sin Gemini (o sin el modelo de respaldo en uso) es límite. */
export function limiteAntigravity(cuota: CuotaAntigravity[], modelo: string | null): LimiteDetectado | null {
  if (cuota.length === 0) return null;
  if (modelo) {
    if (respaldoAntigravityDisponible(cuota)) return null;
    return { agente: "antigravity", mensaje: `Antigravity sin cupo para ${modelo}`, renueva: null, transcript: null };
  }
  const agotado = geminiAgotado(cuota);
  if (!agotado) return null;
  return { agente: "antigravity", mensaje: `Gemini sin cupo (${agotado.ventana})`, renueva: agotado.renueva || null, transcript: null };
}

export interface Vigilancia {
  /** Para la vigilancia (al salir el agente por su cuenta). */
  parar(): void;
}

/**
 * Vigila el agente lanzado y llama a `alLimite` una sola vez. Claude y Codex:
 * transcript cada `cadaMs`; Antigravity: `agy usage` cada `cadaCupoMs`.
 */
export function vigilarLimite(
  opts: {
    agente: AgenteId;
    cwd: string;
    modelo: string | null;
    desde?: Date;
    env?: NodeJS.ProcessEnv;
    cadaMs?: number;
    cadaCupoMs?: number;
    leerCupo?: () => Promise<CuotaAntigravity[]>;
  },
  alLimite: (limite: LimiteDetectado) => void,
): Vigilancia {
  const env = opts.env ?? process.env;
  let parado = false;
  const disparar = (limite: LimiteDetectado | null) => {
    if (!limite || parado) return;
    parado = true;
    clearInterval(timer);
    alLimite(limite);
  };
  let timer: NodeJS.Timeout;
  if (opts.agente === "antigravity") {
    const leer = opts.leerCupo ?? (() => leerUsoAntigravity(env));
    let leyendo = false;
    timer = setInterval(() => {
      if (leyendo) return;
      leyendo = true;
      leer()
        .then((cuota) => disparar(limiteAntigravity(cuota, opts.modelo)))
        .catch(() => undefined)
        .finally(() => {
          leyendo = false;
        });
    }, opts.cadaCupoMs ?? 120_000);
  } else if (opts.agente === "claude" || opts.agente === "codex") {
    const lector = new LectorTranscripts(opts.agente, opts.cwd, opts.desde ?? new Date(), env);
    timer = setInterval(() => {
      try {
        disparar(lector.revisar());
      } catch {
        // Un transcript ilegible no detiene la sesión.
      }
    }, opts.cadaMs ?? 5_000);
  } else {
    // OpenCode (DeepSeek por consumo o modelos gratuitos): sin cupo que vigilar.
    timer = setInterval(() => undefined, 3_600_000);
  }
  timer.unref?.();
  return {
    parar() {
      parado = true;
      clearInterval(timer);
    },
  };
}

/**
 * Agentes a excluir al elegir el relevo. Antigravity con Gemini agotado aún
 * puede seguir con su modelo de respaldo (elegirAgente lo decide); si el
 * agotado era el respaldo, se excluye. Un proyecto cliente nunca va a OpenCode.
 */
export function excluirTrasLimite(limite: LimiteDetectado, modelo: string | null, cliente: boolean, previos: readonly AgenteId[] = []): AgenteId[] {
  const out = new Set<AgenteId>(previos);
  if (limite.agente !== "antigravity" || modelo) out.add(limite.agente);
  if (cliente) out.add("opencode");
  return [...out];
}

/** Encabezado del primer mensaje del agente que releva. */
export function encabezadoRelevo(limite: LimiteDetectado, ahora = new Date()): string {
  const hora = ahora.toLocaleTimeString("es-CO", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "America/Bogota" });
  return [
    `RELEVO AUTOMÁTICO: ${AGENTES[limite.agente].nombre} se quedó sin cupo a las ${hora}${limite.renueva ? ` (se renueva ${limite.renueva})` : ""}. Tú continúas como orquestador: no esperes a que vuelva.`,
    limite.transcript
      ? `Su sesión quedó en \`${limite.transcript}\` (JSONL): si el relevo no trae el siguiente paso exacto, lee solo el final de ese archivo para reconstruirlo; no repitas trabajo hecho.`
      : "Si el relevo no trae el siguiente paso exacto, reconstrúyelo con git status/log y los worktrees recientes; no repitas trabajo hecho.",
    "Empieza por el siguiente paso pendiente en lugar de preguntar qué hacemos, salvo que falte una decisión del dueño.",
    "",
  ].join("\n");
}

export function registroRelevos(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.FACTORY_HOME ?? join(env.HOME ?? homedir(), ".local", "share", "factory");
  return join(home, "relevos.jsonl");
}

/** Deja constancia del relevo (lo lee la consola; sin contenido de la sesión). */
export function anotarRelevo(entrada: { proyecto: string; de: LimiteDetectado; a: AgenteId | null; modelo: string | null }, env: NodeJS.ProcessEnv = process.env): void {
  const file = registroRelevos(env);
  try {
    mkdirSync(join(file, ".."), { recursive: true });
    appendFileSync(
      file,
      `${JSON.stringify({ at: new Date().toISOString(), proyecto: entrada.proyecto, de: entrada.de.agente, mensaje: entrada.de.mensaje, renueva: entrada.de.renueva, a: entrada.a, modelo: entrada.modelo })}\n`,
      { mode: 0o600 },
    );
  } catch {
    // El registro es informativo.
  }
}
