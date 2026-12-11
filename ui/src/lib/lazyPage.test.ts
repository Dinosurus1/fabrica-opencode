import { describe, expect, it, vi } from "vitest";
import { isChunkLoadError, reloadForNewBuild } from "./lazyPage";

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

describe("isChunkLoadError", () => {
  it("reconoce los fallos de un trozo de otra compilación", () => {
    expect(
      isChunkLoadError(
        new TypeError(
          "'text/html' is not a valid JavaScript MIME type for module script 'http://127.0.0.1:4173/assets/Models-Bjb7IyWJ.js'.",
        ),
      ),
    ).toBe(true);
    expect(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: /assets/Memory-x.js"))).toBe(true);
    expect(isChunkLoadError(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isChunkLoadError(new Error("error loading dynamically imported module"))).toBe(true);
  });

  it("no confunde otros errores de render", () => {
    expect(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'map')"))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });
});

describe("reloadForNewBuild", () => {
  it("recarga una vez y no entra en bucle si vuelve a fallar enseguida", () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    expect(reloadForNewBuild(storage, reload, 1_000_000)).toBe(true);
    expect(reloadForNewBuild(storage, reload, 1_010_000)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("vuelve a recargar pasada la ventana (otra compilación más tarde)", () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    reloadForNewBuild(storage, reload, 1_000_000);
    expect(reloadForNewBuild(storage, reload, 1_000_000 + 60_000)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("sin sessionStorage no recarga sola", () => {
    const reload = vi.fn();
    expect(reloadForNewBuild(null, reload)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});
