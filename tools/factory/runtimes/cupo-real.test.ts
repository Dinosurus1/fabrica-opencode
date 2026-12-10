import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initialState } from "./quota.js";
import { leerCupoClaude, leerCupoCodex, stateFromCupoReal, topeDe, ultimoRateLimitsCodex, ventanasClaude, ventanasCodex } from "./cupo-real.js";

const NOW = new Date("2026-12-10T15:00:00Z");
const seg = (d: Date) => Math.floor(d.getTime() / 1000);
const enHoras = (h: number) => new Date(NOW.getTime() + h * 3_600_000);

test("ventanasCodex: primary = 5 h y secondary = semanal según window_minutes", () => {
  const v = ventanasCodex({
    primary: { used_percent: 80, window_minutes: 300, resets_at: seg(enHoras(2)) },
    secondary: { used_percent: 97, window_minutes: 10080, resets_at: seg(enHoras(100)) },
  });
  assert.deepEqual(v.map((x) => [x.nombre, x.usado]), [["5h", 80], ["semanal", 97]]);
  assert.deepEqual(ventanasCodex(null), []);
  assert.deepEqual(ventanasCodex({ primary: { used_percent: null, resets_at: 1 } }), []);
});

test("ventanasClaude: five_hour y seven_day de la barra de estado", () => {
  const v = ventanasClaude({ five_hour: { used_percentage: 23.5, resets_at: seg(enHoras(1)) }, seven_day: { used_percentage: 41.2, resets_at: seg(enHoras(50)) } });
  assert.deepEqual(v.map((x) => [x.nombre, x.usado]), [["5h", 23.5], ["semanal", 41.2]]);
});

test("ultimoRateLimitsCodex: toma la última línea válida y salta una cortada", () => {
  const linea = (pct: number) => JSON.stringify({ type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: pct, window_minutes: 300, resets_at: 1 } } } });
  const texto = [linea(10), linea(20), '{"payload":{"rate_limits":{"primary":'].join("\n");
  assert.deepEqual(ultimoRateLimitsCodex(texto), { primary: { used_percent: 20, window_minutes: 300, resets_at: 1 } });
});

test("stateFromCupoReal: bloquea solo con ventanas vigentes por encima del tope", () => {
  const base = initialState("claude-code", "", NOW);
  assert.equal(topeDe("claude-code", "5h", {}), 50);
  assert.equal(topeDe("claude-code", "5h", { FACTORY_CUPO_CLAUDE_5H: "70" }), 70);
  assert.equal(topeDe("claude-code", "5h", { FACTORY_CUPO_CLAUDE_5H: "abc" }), 50);
  // Por debajo del tope: no toca nada.
  assert.equal(stateFromCupoReal(base, "claude-code", [{ nombre: "5h", usado: 30, renueva: enHoras(2) }], NOW, {}), null);
  // Ventana ya renovada: su uso no cuenta.
  assert.equal(stateFromCupoReal(base, "claude-code", [{ nombre: "5h", usado: 90, renueva: enHoras(-1) }], NOW, {}), null);
  const s = stateFromCupoReal(base, "claude-code", [{ nombre: "5h", usado: 60, renueva: enHoras(2) }], NOW, {});
  assert.equal(s?.status, "cooling_down");
  assert.equal(s?.resumeAt?.getTime(), enHoras(2).getTime());
  assert.equal(s?.source, "observed");
  // Desactivado a mano: manda el dueño.
  assert.equal(stateFromCupoReal({ ...base, status: "disabled" }, "claude-code", [{ nombre: "5h", usado: 99, renueva: enHoras(2) }], NOW, {}), null);
});

test("leerCupoCodex y leerCupoClaude leen los archivos del HOME", () => {
  const home = mkdtempSync(join(tmpdir(), "cupo-real-"));
  try {
    const dia = join(home, ".codex/sessions/2026/12/09");
    mkdirSync(dia, { recursive: true });
    const vieja = join(dia, "rollout-a.jsonl");
    const nueva = join(dia, "rollout-b.jsonl");
    const rl = (pct: number) => JSON.stringify({ payload: { rate_limits: { secondary: { used_percent: pct, window_minutes: 10080, resets_at: 2_000_000_000 } } } });
    writeFileSync(vieja, `${rl(50)}\n`);
    writeFileSync(nueva, `{"type":"session_meta"}\n${rl(97)}\n`);
    const haceUnDia = new Date(Date.now() - 86_400_000);
    utimesSync(vieja, haceUnDia, haceUnDia);
    assert.deepEqual(leerCupoCodex({ HOME: home }).map((v) => v.usado), [97]);
    // Sesiones más nuevas sin respuesta (sin rate_limits), en otros días: no tapan la lectura vigente.
    for (const d of ["2026/12/10", "2026/12/11"]) {
      mkdirSync(join(home, ".codex/sessions", d), { recursive: true });
      writeFileSync(join(home, ".codex/sessions", d, "rollout-vacia.jsonl"), '{"type":"session_meta"}\n');
    }
    assert.deepEqual(leerCupoCodex({ HOME: home }).map((v) => v.usado), [97]);
    // Más viejas que la ventana semanal: no cuentan.
    const haceDiezDias = new Date(Date.now() - 10 * 86_400_000);
    utimesSync(nueva, haceDiezDias, haceDiezDias);
    assert.deepEqual(leerCupoCodex({ HOME: home }).map((v) => v.usado), [50]);
    assert.deepEqual(leerCupoClaude({ HOME: home }), []);
    mkdirSync(join(home, ".local/share/factory"), { recursive: true });
    writeFileSync(join(home, ".local/share/factory/cupo-claude.json"), JSON.stringify({ at: 1, rate_limits: { five_hour: { used_percentage: 55, resets_at: 2_000_000_000 } } }));
    assert.deepEqual(leerCupoClaude({ HOME: home }).map((v) => [v.nombre, v.usado]), [["5h", 55]]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("leerCupoCodex: si la última lectura no trae la semanal, la busca en sesiones anteriores", () => {
  const home = mkdtempSync(join(tmpdir(), "cupo-real-"));
  try {
    const dia = join(home, ".codex/sessions/2026/12/09");
    mkdirSync(dia, { recursive: true });
    const futuro = Math.floor(Date.now() / 1000) + 86_400;
    const linea = (rl: unknown) => JSON.stringify({ payload: { rate_limits: rl } });
    const vieja = join(dia, "rollout-a.jsonl");
    const nueva = join(dia, "rollout-b.jsonl");
    writeFileSync(vieja, `${linea({ primary: { used_percent: 5, window_minutes: 300, resets_at: futuro }, secondary: { used_percent: 97, window_minutes: 10080, resets_at: futuro + 86_400 } })}\n`);
    writeFileSync(nueva, `${linea({ primary: { used_percent: 30, window_minutes: 300, resets_at: futuro } })}\n`);
    const antes = new Date(Date.now() - 3_600_000);
    utimesSync(vieja, antes, antes);
    // 5 h de la más nueva; la semanal, de la anterior.
    assert.deepEqual(leerCupoCodex({ HOME: home }).map((v) => [v.nombre, v.usado]), [["5h", 30], ["semanal", 97]]);
    // Una semanal ya renovada no cuenta.
    writeFileSync(vieja, `${linea({ secondary: { used_percent: 97, window_minutes: 10080, resets_at: 1_000 } })}\n`);
    utimesSync(vieja, antes, antes);
    assert.deepEqual(leerCupoCodex({ HOME: home }).map((v) => [v.nombre, v.usado]), [["5h", 30]]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
