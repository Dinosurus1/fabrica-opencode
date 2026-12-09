/**
 * Horario semanal en America/Bogota: UTC-5 fijo, sin horario de verano (DST).
 * No depende de la zona horaria del proceso. Los intervalos son [inicio, fin).
 */

export interface PeakWindow {
  /** Día local: 0 = domingo, 6 = sábado. */
  day: number;
  /** Minutos desde medianoche; una franja que cruce de día se divide en dos. */
  startMinute: number;
  endMinute: number;
}

export const BOGOTA_TIME_ZONE = "America/Bogota";
const OFFSET_MS = -5 * 3_600_000;
const DAY_MS = 86_400_000;

export const DEFAULT_PEAK_WINDOWS: readonly PeakWindow[] = [
  { day: 0, startMinute: 20 * 60, endMinute: 23 * 60 },
  ...[1, 2, 3, 4].flatMap((day) => [
    { day, startMinute: 60, endMinute: 5 * 60 },
    { day, startMinute: 20 * 60, endMinute: 23 * 60 },
  ]),
  { day: 5, startMinute: 60, endMinute: 5 * 60 },
];

function localDate(now: Date, windows: readonly PeakWindow[]): Date {
  if (!Number.isFinite(now.getTime())) throw new Error("Fecha no válida para horario off-peak");
  for (const window of windows) {
    if (!Number.isInteger(window.day) || window.day < 0 || window.day > 6
      || !Number.isInteger(window.startMinute) || !Number.isInteger(window.endMinute)
      || window.startMinute < 0 || window.endMinute > 1440
      || window.startMinute >= window.endMinute) {
      throw new Error("Franja peak no válida: usa un día 0–6 y minutos 0 ≤ inicio < fin ≤ 1440");
    }
  }
  return new Date(now.getTime() + OFFSET_MS);
}

export function isPeak(now: Date, windows: readonly PeakWindow[] = DEFAULT_PEAK_WINDOWS): boolean {
  const local = localDate(now, windows);
  const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  return windows.some((window) => window.day === local.getUTCDay()
    && minute >= window.startMinute && minute < window.endMinute);
}

/** Primera fecha fuera de peak; si ya está fuera, devuelve una copia de now. */
export function nextOffPeak(now: Date, windows: readonly PeakWindow[] = DEFAULT_PEAK_WINDOWS): Date {
  const local = localDate(now, windows);
  if (!isPeak(now, windows)) return new Date(now);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - OFFSET_MS;
  const candidates: Date[] = [];
  // Incluye la semana siguiente: admite franjas contiguas y el cruce domingo/lunes.
  for (let offset = 0; offset <= 7; offset++) {
    const day = (local.getUTCDay() + offset) % 7;
    for (const window of windows) {
      if (window.day !== day) continue;
      const end = new Date(midnight + offset * DAY_MS + window.endMinute * 60_000);
      if (end.getTime() > now.getTime() && !isPeak(end, windows)) candidates.push(end);
    }
  }
  if (candidates.length === 0) throw new Error("La tabla peak no deja ninguna ventana off-peak semanal");
  return new Date(Math.min(...candidates.map((date) => date.getTime())));
}

/** Inicio de la próxima franja peak; sirve de límite temporal al ejecutar. */
export function nextPeak(now: Date, windows: readonly PeakWindow[] = DEFAULT_PEAK_WINDOWS): Date | null {
  const local = localDate(now, windows);
  if (isPeak(now, windows)) return new Date(now);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - OFFSET_MS;
  const starts: number[] = [];
  for (let offset = 0; offset <= 7; offset++) {
    for (const window of windows) {
      if (window.day !== (local.getUTCDay() + offset) % 7) continue;
      const start = midnight + offset * DAY_MS + window.startMinute * 60_000;
      if (start > now.getTime()) starts.push(start);
    }
  }
  return starts.length ? new Date(Math.min(...starts)) : null;
}
