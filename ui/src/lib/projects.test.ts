import { describe, expect, it } from "vitest";
import { buildProjectCatalog, findEntry, normalizePath, isTemporaryDirectory } from "./projects";
import type { Project } from "./types";

const oc = (id: string, canonical: string, active: number, vcs?: string): Project => ({ id, canonical, vcs, time: { active } });

describe("catálogo de proyectos del panel", () => {
  const opencode = [
    oc("a1", "/home/u/Projects/app", 10, "git"),
    oc("a2", "/home/u/Projects/app/", 30),
    oc("t1", "/tmp/claude-1000/s/123/scratchpad", 99),
    oc("t2", "/tmp", 98),
    oc("w1", "/home/u/.local/share/opencode/worktree/8a/plan-1", 97),
    oc("w2", "/home/u/.local/share/factory/worktrees/x/1-codex", 96),
    oc("h", "/home/u", 50),
    oc("cfg", "/home/u/.config/noctiluca", 5),
    oc("g", "/home/u/.local/share/factory/general", 40),
  ];
  const registrados = [
    { slug: "zeta", nombre: "Zeta", ruta: "/home/u/Projects/zeta", cliente: true, relevo: [], siguiente: null },
    { slug: "app", nombre: "App", ruta: "/home/u/Projects/app", cliente: false, relevo: [], siguiente: null },
  ];

  it("General primero, luego registrados por nombre; une los id duplicados de una ruta", () => {
    const { entradas } = buildProjectCatalog(opencode, registrados, "/home/u/.local/share/factory/general");
    expect(entradas.map((e) => e.nombre)).toEqual(["General (sin proyecto)", "App", "Zeta"]);
    const app = entradas[1]!;
    expect(app.ids).toEqual(["a2", "a1"]);
    expect(app.id).toBe("a2");
    expect(app.vcs).toBe("git");
    expect(entradas[0]!.id).toBe("g");
    expect(entradas[2]!).toMatchObject({ id: "", ids: [], cliente: true, registrado: true });
  });

  it("otros: sin temporales, sin worktrees, sin registrados ni General", () => {
    const { otros } = buildProjectCatalog(opencode, registrados, "/home/u/.local/share/factory/general");
    expect(otros.map((e) => e.key)).toEqual(["/home/u", "/home/u/.config/noctiluca"]);
  });

  it("sin la API de la fábrica ofrece las carpetas de OpenCode limpias", () => {
    const { entradas, otros } = buildProjectCatalog(opencode, null, null);
    expect(otros).toEqual([]);
    expect(entradas.map((e) => e.key)).toEqual(["/home/u", "/home/u/.local/share/factory/general", "/home/u/Projects/app", "/home/u/.config/noctiluca"]);
  });

  it("encuentra la entrada guardada por ruta o por un id antiguo", () => {
    const { entradas } = buildProjectCatalog(opencode, registrados, null);
    expect(findEntry(entradas, "/home/u/Projects/app/")?.nombre).toBe("App");
    expect(findEntry(entradas, "a1")?.nombre).toBe("App");
    expect(findEntry(entradas, "nada")).toBeUndefined();
  });

  it("temporales de Linux y Windows", () => {
    expect(isTemporaryDirectory("C:\\Users\\Ana\\AppData\\Local\\Temp\\x")).toBe(true);
    expect(isTemporaryDirectory("C:\\Users\\Ana\\proyectos\\web")).toBe(false);
    expect(isTemporaryDirectory("/home/u/Projects/tmpl")).toBe(false);
  });
});

describe("normalizePath", () => {
  it("quita la barra final salvo en la raíz, también en Windows", () => {
    expect(normalizePath("/home/ana/app/")).toBe("/home/ana/app");
    expect(normalizePath("/")).toBe("/");
    expect(normalizePath("C:\\Users\\ana\\app\\")).toBe("C:\\Users\\ana\\app");
    expect(normalizePath("C:\\")).toBe("C:\\");
    expect(normalizePath("C:/")).toBe("C:\\");
    expect(normalizePath("C:")).toBe("C:\\");
  });
});
