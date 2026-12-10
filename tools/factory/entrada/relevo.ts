/**
 * Relevo automático entre orquestadores interactivos.
 *
 * `fabrica` abre un agente en la terminal y antes se quedaba esperando sin
 * mirar: si el agente se quedaba sin cupo a mitad de sesión, la sesión se
 * detenía horas hasta que el cupo se renovaba (09-12). Ahora vigila el
 * transcript del agente (Claude Code y Codex) o el cupo oficial (Antigravity)
 * y, al detectar el límite, cierra la sesión agotada, pregunta al dueño con qué
 * agente sigue y lo abre en la misma terminal, con un prompt de relevo.
 *
 * Qué accede: lee los transcripts locales de los agentes (`~/.claude/projects`,
 * `~/.codex/sessions`) solo desde el momento del lanzamiento, y `agy usage`.
 * Escribe un registro JSONL de relevos en `FACTORY_HOME/relevos.jsonl`.
 */

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { carpetaClaude } from "./chats.js";
import {
  AGENTES,
  agenteInstalado,
  geminiAgotado,
  geminiConCupo,
  leerUsoAntigravity,
  modeloRespaldoAntigravity,
  ordenAgentes,
  respaldoAntigravityAgotado,
  respaldoAntigravityDisponible,
  type AgenteId,
  type CuotaAntigravity,
} from "./agentes.js";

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
    // ~/.codex/sessions/AAAA/MM/DD/rollout-*.jsonl: cada día desde el lanzamiento (como mucho 7).
    const base = dirSesionesCodex(env);
    const hoy = new Date();
    const inicio = new Date(Math.max(desde.getTime(), hoy.getTime() - 7 * 86_400_000));
    const dias = new Set<string>();
    for (let d = new Date(inicio.getFullYear(), inicio.getMonth(), inicio.getDate()); d <= hoy; d.setDate(d.getDate() + 1)) {
      dias.add(join(base, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())));
    }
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
  /** Un carácter UTF-8 partido entre dos lecturas no se corrompe. */
  private readonly decoders = new Map<string, StringDecoder>();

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
    let desde = this.offsets.get(file) ?? 0;
    if (size < desde) {
      // Truncado o reescrito: se vuelve a leer desde el principio.
      desde = 0;
      this.resto.delete(file);
      this.decoders.delete(file);
    }
    if (size <= desde) return null;
    // Como mucho 4 MB por vuelta: un transcript enorme no bloquea la terminal.
    const largo = Math.min(size - desde, 4 * 1024 * 1024);
    const buffer = Buffer.alloc(largo);
    const fd = openSync(file, "r");
    let leidos = 0;
    try {
      leidos = readSync(fd, buffer, 0, largo, desde);
    } finally {
      closeSync(fd);
    }
    if (leidos <= 0) return null;
    this.offsets.set(file, desde + leidos);
    let decoder = this.decoders.get(file);
    if (!decoder) {
      decoder = new StringDecoder("utf8");
      this.decoders.set(file, decoder);
    }
    return decoder.write(buffer.subarray(0, leidos));
  }
}

/** Antigravity publica su cupo: sin Gemini (o sin el modelo de respaldo en uso) es límite. */
export function limiteAntigravity(cuota: CuotaAntigravity[], modelo: string | null): LimiteDetectado | null {
  if (cuota.length === 0) return null;
  // El grupo de cupo depende del modelo en uso: Claude/GPT (respaldo) o Gemini (también elegido a mano).
  if (modelo && /^(claude|gpt)/i.test(modelo)) {
    // Solo una ventana legible agotada cierra la sesión; una ilegible (NaN) no.
    if (!respaldoAntigravityAgotado(cuota)) return null;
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
 * Agentes a excluir al elegir el relevo: el que se agotó, también Antigravity
 * con Gemini agotado (su modelo de respaldo solo se ofrece como opción, ver
 * `opcionesRelevo`). Un proyecto cliente nunca va a OpenCode.
 */
export function excluirTrasLimite(limite: LimiteDetectado, cliente: boolean, previos: readonly AgenteId[] = []): AgenteId[] {
  const out = new Set<AgenteId>(previos);
  out.add(limite.agente);
  if (cliente) out.add("opencode");
  return [...out];
}

export interface OpcionRelevo {
  agente: AgenteId;
  /** Modelo a forzar (solo el respaldo de Antigravity); null = el del CLI. */
  modelo: string | null;
  etiqueta: string;
}

/**
 * A quién se puede pasar el testigo, en el orden de la fábrica (la primera es
 * la recomendada); el dueño elige. Tras agotarse Gemini no se vuelve a abrir
 * Antigravity por su cuenta (09-12: dejaba al dueño en la CLI de Antigravity).
 * Gemini solo se ofrece con cupo confirmado en todas sus ventanas (sin datos o
 * con una ventana ilegible no se supone que tenga). Si no, el modelo de
 * respaldo (cupo Claude/GPT de Antigravity) aparece al final, en cualquier
 * eslabón de la cadena, mientras no se haya agotado (`respaldoAgotado`) y el
 * cupo oficial lo confirme.
 */
export function opcionesRelevo(
  limite: LimiteDetectado,
  modelo: string | null,
  cuota: CuotaAntigravity[],
  excluir: readonly AgenteId[],
  env: NodeJS.ProcessEnv = process.env,
  respaldoAgotado = false,
): OpcionRelevo[] {
  const orden = ordenAgentes(env);
  const out: OpcionRelevo[] = [];
  let conGemini = false;
  for (const agente of orden) {
    if (excluir.includes(agente) || !agenteInstalado(agente, env)) continue;
    if (agente === "antigravity") {
      if (geminiConCupo(cuota)) {
        out.push({ agente, modelo: null, etiqueta: "Antigravity con Gemini" });
        conGemini = true;
      }
      continue;
    }
    out.push({ agente, modelo: null, etiqueta: AGENTES[agente].nombre });
  }
  const agotadoAhora = limite.agente === "antigravity" && modelo === modeloRespaldoAntigravity(env);
  const antigravity = orden.includes("antigravity") && agenteInstalado("antigravity", env);
  if (!conGemini && antigravity && !respaldoAgotado && !agotadoAhora && respaldoAntigravityDisponible(cuota)) {
    const respaldo = modeloRespaldoAntigravity(env);
    out.push({ agente: "antigravity", modelo: respaldo, etiqueta: `Antigravity con ${respaldo} (cupo aparte de Antigravity)` });
  }
  return out;
}

/**
 * Respuesta al menú del relevo: índice elegido (Enter = la recomendada),
 * `null` si cancela o `"invalida"` para volver a preguntar.
 */
export function respuestaRelevo(texto: string, total: number): number | null | "invalida" {
  const r = texto.trim();
  if (r === "") return 0;
  if (/^n/i.test(r)) return null;
  const n = Number(r);
  return Number.isInteger(n) && n >= 1 && n <= total ? n - 1 : "invalida";
}

/** Tope de relevos encadenados en una misma entrada (evita bucles si el cupo informa mal). */
export const MAX_RELEVOS = 4;

/** Descendientes de un proceso (Linux, /proc), para no dejar huérfanos al forzar la salida. */
export function descendientes(pid: number): number[] {
  const hijos = new Map<number, number[]>();
  let entradas: string[] = [];
  try {
    entradas = readdirSync("/proc").filter((d) => /^\d+$/.test(d));
  } catch {
    return [];
  }
  for (const d of entradas) {
    try {
      const stat = readFileSync(`/proc/${d}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const lista = hijos.get(ppid) ?? [];
      lista.push(Number(d));
      hijos.set(ppid, lista);
    } catch {
      // Terminó mientras se leía.
    }
  }
  const out: number[] = [];
  const pendientes = [pid];
  while (pendientes.length > 0) {
    for (const hijo of hijos.get(pendientes.pop()!) ?? []) {
      out.push(hijo);
      pendientes.push(hijo);
    }
  }
  return out;
}

/** Encabezado del primer mensaje del agente que releva. */
export function encabezadoRelevo(limite: LimiteDetectado, ahora = new Date(), acta: string | null = null): string {
  const hora = ahora.toLocaleTimeString("es-CO", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "America/Bogota" });
  return [
    `RELEVO AUTOMÁTICO: ${AGENTES[limite.agente].nombre} se quedó sin cupo a las ${hora}${limite.renueva ? ` (se renueva ${limite.renueva})` : ""}. Tú continúas como orquestador: no esperes a que vuelva.`,
    ...(acta ? [`Debajo va el acta del relevo (git, cola y lo último de su sesión; copia en \`${acta}\`). Contrástala con el relevo del repo: lo más reciente manda.`] : []),
    limite.transcript
      ? `Su sesión quedó en \`${limite.transcript}\` (JSONL): si el relevo y el acta no traen el siguiente paso exacto, lee solo el final de ese archivo para reconstruirlo; no repitas trabajo hecho.`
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
