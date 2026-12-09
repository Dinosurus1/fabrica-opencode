/**
 * Detección de señales de límite en la salida de un runtime.
 *
 * Reconoce 429, «rate limit», «usage limit», ventanas de 5 h/semana y spend
 * limits, y extrae la hora de reinicio si el mensaje la trae. Si no la trae,
 * el llamador estima (`source=estimated`). Los formatos de los CLIs pueden
 * cambiar: el parser es tolerante y los fixtures documentan lo que se probó.
 *
 * No accede a disco, red ni procesos.
 */

export type LimitKind = "rate_limit" | "usage_window" | "weekly" | "spend_limit" | "free_limit";

export interface LimitSignal {
  kind: LimitKind;
  message: string;
  /** Hora de reinicio leída del mensaje; null si no venía. */
  resumeAt: Date | null;
}

const LIMIT_PATTERNS: Array<[RegExp, LimitKind]> = [
  // Observado 2026-11-17 con opencode/glm-5.3-flash-free: 429 provider.free-limit,
  // «Free usage limit reached…». Duró ~1 min y solo afectó a ese modelo.
  [/free[\s_-]*usage[\s_-]*limit|FreeUsageLimitError|provider\.free-limit/i, "free_limit"],
  [/spend(ing)?[\s_-]*limit/i, "spend_limit"],
  [/weekly[\s_-]*limit|limit for (the|this) week/i, "weekly"],
  [/usage[\s_-]*limit|(5|five)[\s-]*hour[\s_-]*(session[\s_-]*)?limit|you'?ve (hit|reached) your( usage)? limit|limit reached/i, "usage_window"],
  [/\b429\b|rate[\s_-]*limit|too many requests|insufficient[_\s-]*quota|quota (exceeded|exhausted)|capacity exceeded/i, "rate_limit"],
];

const LINE_MAX = 400;

function firstMatchingLine(text: string, pattern: RegExp): string {
  const line = text.split(/\r?\n/).find((item) => pattern.test(item)) ?? text;
  return line.trim().slice(0, LINE_MAX);
}

/** Próxima ocurrencia (>= now) de una hora local hh:mm. */
function nextLocalTime(now: Date, hours: number, minutes: number): Date {
  const candidate = new Date(now);
  candidate.setHours(hours, minutes, 0, 0);
  if (candidate.getTime() <= now.getTime()) candidate.setDate(candidate.getDate() + 1);
  return candidate;
}

function parseClock(raw: string, now: Date): Date | null {
  const match = /^(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?$/i.exec(raw.trim());
  if (!match) return null;
  let hours = Number(match[1]);
  const minutes = match[2] ? Number(match[2]) : 0;
  const meridian = match[3]?.replace(/\./g, "").toLowerCase();
  if (meridian === "pm" && hours < 12) hours += 12;
  if (meridian === "am" && hours === 12) hours = 0;
  if (!meridian && !match[2]) return null; // «3» a secas es ambiguo
  if (hours > 23 || minutes > 59) return null;
  return nextLocalTime(now, hours, minutes);
}

function parseDuration(raw: string): number | null {
  let total = 0;
  let found = false;
  const unit = /(\d+(?:\.\d+)?)\s*(d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)\b/gi;
  for (const match of raw.matchAll(unit)) {
    found = true;
    const value = Number(match[1]);
    const u = match[2]!.toLowerCase();
    if (u.startsWith("d")) total += value * 86_400_000;
    else if (u.startsWith("h")) total += value * 3_600_000;
    else if (u.startsWith("m")) total += value * 60_000;
    else total += value * 1_000;
  }
  return found ? total : null;
}

/** Extrae la hora de reinicio de un mensaje de límite, si existe. */
export function parseResumeAt(text: string, now: Date): Date | null {
  // «Claude AI usage limit reached|1763402400» (epoch en segundos o ms).
  const epoch = /limit[^|\n]*\|\s*(\d{10,13})\b/i.exec(text);
  if (epoch) {
    const n = Number(epoch[1]);
    return new Date(epoch[1]!.length === 13 ? n : n * 1000);
  }
  // Orden: hora explícita del aviso, duración relativa, retry-after y por último
  // ISO pegado a la palabra de reinicio. Un ISO lejano (p. ej.
  // `credential_expires_at` en el JSON de `claude -p`) no cuenta: el 17-11 se
  // tomó por error como hora de reinicio.
  const clock = /(?:resets?|try again|available again)(?:\s+at)?\s+(\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?)?)/i.exec(text);
  if (clock) {
    const date = parseClock(clock[1]!, now);
    if (date) return date;
  }
  const relative = /(?:try again|resets?|available again|retry)\s+in\s+([0-9][^.\n]*)/i.exec(text);
  if (relative) {
    const ms = parseDuration(relative[1]!);
    if (ms !== null && ms > 0) return new Date(now.getTime() + ms);
  }
  const retryAfter = /retry[-_ ]after["':\s]+(\d+)/i.exec(text);
  if (retryAfter) return new Date(now.getTime() + Number(retryAfter[1]) * 1000);
  const iso = /(?:resets?|retry|again|until|resume)(?:\s+(?:at|on))?[\s:"=]{0,4}(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)/i.exec(text);
  if (iso) {
    const date = new Date(iso[1]!);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return null;
}

/**
 * Devuelve la señal de límite o null. Un exit code distinto de cero sin texto
 * de límite es un fallo normal, no un límite.
 */
export function detectLimitSignal(output: string, exitCode: number | null, now: Date): LimitSignal | null {
  const text = output ?? "";
  for (const [pattern, kind] of LIMIT_PATTERNS) {
    if (pattern.test(text)) {
      return { kind, message: firstMatchingLine(text, pattern), resumeAt: parseResumeAt(text, now) };
    }
  }
  void exitCode;
  return null;
}
