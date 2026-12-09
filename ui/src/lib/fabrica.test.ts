import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { haceTiempo, nombreProyecto, permisoVigente, segundos, useCambiosDeEstado, type Tarea } from "./fabrica";

const permiso = (p: Partial<Parameters<typeof permisoVigente>[0]> = {}) => ({
  enabled: true,
  until: null,
  max: null,
  count: 0,
  scope: null,
  grantedBy: null,
  grantedAt: null,
  ...p,
});

const tarea = (id: string, estado: Tarea["estado"]): Tarea => ({
  id,
  corto: id.slice(0, 8),
  titulo: id,
  estado,
  rol: "impl",
  dificultad: "easy",
  runtime: "codex",
  modelo: null,
  intentos: 1,
  reanuda: null,
  motivo: null,
  revisaDe: null,
  creada: "2026-12-01T00:00:00Z",
  actualizada: "2026-12-01T00:00:00Z",
});

describe("fabrica", () => {
  it("permisoVigente sigue la regla del servicio: activo, sin caducar y con cupo", () => {
    const ahora = Date.parse("2026-12-09T12:00:00Z");
    expect(permisoVigente(permiso(), ahora)).toBe(true);
    expect(permisoVigente(permiso({ enabled: false }), ahora)).toBe(false);
    expect(permisoVigente(permiso({ until: "2026-12-09T11:59:00Z" }), ahora)).toBe(false);
    expect(permisoVigente(permiso({ until: "2026-12-09T13:00:00Z" }), ahora)).toBe(true);
    expect(permisoVigente(permiso({ max: 2, count: 2 }), ahora)).toBe(false);
    expect(permisoVigente(permiso({ max: 2, count: 1 }), ahora)).toBe(true);
  });

  it("formatos: tiempo relativo, percentiles y nombre del proyecto", () => {
    const ahora = Date.parse("2026-12-09T12:00:00Z");
    expect(haceTiempo("2026-12-09T11:59:30Z", ahora)).toBe("hace 30 s");
    expect(haceTiempo("2026-12-09T09:00:00Z", ahora)).toBe("hace 3 h");
    expect(haceTiempo(null, ahora)).toBe("—");
    expect(segundos({ n: 0, p50: null, p90: null })).toBe("sin datos");
    expect(segundos({ n: 4, p50: 12, p90: 300 })).toBe("12 s · p90 5 min");
    const registrados = [{ slug: "x", nombre: "Mi proyecto", ruta: "/p/x", cliente: false, relevo: [], siguiente: null }];
    expect(nombreProyecto("/p/x", registrados)).toBe("Mi proyecto");
    expect(nombreProyecto("/p/otro/", registrados)).toBe("otro");
  });

  it("useCambiosDeEstado marca solo las tareas que cambiaron y se apaga a los 700 ms", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ tareas }) => useCambiosDeEstado(tareas), {
      initialProps: { tareas: [tarea("a", "queued"), tarea("b", "queued")] },
    });
    expect(result.current.size).toBe(0);
    rerender({ tareas: [tarea("a", "claimed"), tarea("b", "queued"), tarea("c", "queued")] });
    expect([...result.current]).toEqual(["a"]);
    // Una lectura sin cambios dentro de la ventana no deja el tinte fijo.
    rerender({ tareas: [tarea("a", "claimed"), tarea("b", "queued"), tarea("c", "queued")] });
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(result.current.size).toBe(0);
    vi.useRealTimers();
  });
});
