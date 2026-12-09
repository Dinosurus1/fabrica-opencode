// Pruebas de la API de la fábrica con store y módulos falsos (sin PostgreSQL).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createFabricaApi, databaseUrl, tareaPublica } from "./fabrica.mjs";

const dir = mkdtempSync(join(tmpdir(), "fabrica-api-"));
const relevos = join(dir, "relevos.jsonl");
const P = "/proyectos/demo";

function tarea(id, status, extra = {}) {
  return {
    id,
    title: `Tarea ${id.slice(0, 4)}`,
    status,
    role: "impl_hard",
    difficulty: "hard",
    assignedRuntime: "codex",
    assignedModel: "gpt",
    attempts: 1,
    resumeAt: null,
    parkedReason: null,
    reviewOf: null,
    worktreePath: "/secreto/worktree",
    branch: "factory/x",
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-02T00:00:00Z"),
    ...extra,
  };
}

const estado = { paused: false, reason: null, proyectos: new Map([[P, { projectPath: P, paused: false, priority: 100, integrate: { enabled: false } }]]) };
const tareas = [
  tarea("11111111-1111-4111-8111-111111111111", "queued"),
  tarea("22222222-2222-4222-8222-222222222222", "integrated"),
];
const store = {
  async listQueueProjects() {
    return [...estado.proyectos.values()];
  },
  async updateQueueProject(path, patch) {
    const p = estado.proyectos.get(path);
    Object.assign(p, patch, patch.integrate ? { integrate: { ...p.integrate, ...patch.integrate } } : {});
    return p;
  },
  async setQueuePaused(paused, reason) {
    estado.paused = paused;
    estado.reason = reason;
  },
  async listTasks() {
    return tareas;
  },
  async listEvents(id) {
    return [{ kind: "claimed", runtime: "codex", createdAt: new Date(), detail: { id } }];
  },
};
const aprobados = [];
const modules = {
  serviceCli: { serviceReport: async () => ({ service: { alive: true }, paused: { paused: estado.paused }, projects: [] }) },
  relevo: { registroRelevos: () => relevos },
  registro: {
    listarProyectos: () => [{ slug: "demo", nombre: "Demo", ruta: dir, cliente: true, relevo: ["TRASPASO.md"] }],
    relevoVigente: (p) => p.relevo,
    rutaRelevo: (ruta, rel) => join(ruta, rel),
  },
  entrada: { siguientePaso: (texto) => (texto.includes("## Siguiente paso") ? "Probar la consola" : null) },
  brain: {
    listarPendientes: () => [{ id: "p-1", tipo: "conjunta", texto: "x".repeat(5000) }],
    aprobarPendiente: async (id) => (aprobados.push(id), { id }),
    rechazarPendiente: (id) => ({ id }),
  },
  dueno: { nombreDueno: () => "Dueño" },
};

let server;
let base;
before(async () => {
  writeFileSync(relevos, `${JSON.stringify({ de: "claude", a: "codex" })}\nno-json\n${JSON.stringify({ de: "codex", a: "antigravity" })}\n`);
  writeFileSync(join(dir, "TRASPASO.md"), "# Traspaso\n\n## Siguiente paso\n- Probar la consola\n");
  const api = createFabricaApi({ repo: dir, env: {}, deps: { store, modules, metrics: async () => ({ dias: 7 }) } });
  server = createServer((req, res) => {
    void api.handle(req, res, new URL(req.url, "http://x")).then((own) => {
      if (!own) res.writeHead(418).end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const get = async (path) => {
  const res = await fetch(base + path);
  return { status: res.status, body: await res.json() };
};
const post = async (path, body) => {
  const res = await fetch(base + path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  return { status: res.status, body: await res.json() };
};

test("databaseUrl: rechaza producción salvo permiso y nunca inventa una", () => {
  assert.equal(databaseUrl({}), null);
  assert.equal(databaseUrl({ FACTORY_DATABASE_URL: "postgres://u@h:1/opencode_memory" }), null);
  assert.ok(databaseUrl({ FACTORY_DATABASE_URL: "postgres://u@h:1/opencode_memory", FACTORY_ALLOW_PRODUCTION_DB: "1" }));
  assert.ok(databaseUrl({ FACTORY_DATABASE_URL: "postgres://u@h:1/factory_work" }));
});

test("tareaPublica: sin rutas de worktree ni ramas", () => {
  const t = tareaPublica(tareas[0]);
  assert.equal(t.corto, "11111111");
  assert.equal(JSON.stringify(t).includes("/secreto"), false);
});

test("lectura: estado, tareas (abiertas + cerradas recientes), relevos, proyectos y Brain", async () => {
  assert.equal((await get("/api/fabrica/estado")).body.metricas.dias, 7);
  const { body } = await get("/api/fabrica/tareas");
  assert.equal(body.proyectos[0].abiertas.length, 1);
  assert.equal(body.proyectos[0].recientes[0].estado, "integrated");
  const rel = (await get("/api/fabrica/relevos")).body.relevos;
  assert.deepEqual(rel.map((r) => r.de), ["codex", "claude"], "la más reciente primero; líneas rotas se ignoran");
  const proy = (await get("/api/fabrica/proyectos")).body.proyectos[0];
  assert.equal(proy.siguiente, "Probar la consola");
  assert.equal(proy.cliente, true);
  assert.equal((await get("/api/fabrica/brain")).body.pendientes[0].texto.length, 4000);
  assert.equal((await get("/api/fabrica/eventos?tarea=11111111-1111-4111-8111-111111111111")).body.eventos[0].tipo, "claimed");
});

test("validación: tarea, proyecto desconocido, prioridad, horas y acción del Brain", async () => {
  assert.equal((await get("/api/fabrica/eventos?tarea=../../x")).status, 400);
  assert.equal((await post("/api/fabrica/pausa", { pausado: "si" })).status, 400);
  assert.equal((await post("/api/fabrica/pausa", { pausado: true, proyecto: "/otro" })).status, 400);
  assert.equal((await post("/api/fabrica/prioridad", { proyecto: P, prioridad: 2.5 })).status, 400);
  assert.equal((await post("/api/fabrica/integrar", { proyecto: P, activo: true, horas: -1 })).status, 400);
  assert.equal((await post("/api/fabrica/brain", { id: "../x", accion: "aprobar" })).status, 400);
  assert.equal((await post("/api/fabrica/brain", { id: "p-1", accion: "borrar" })).status, 400);
  assert.equal((await get("/api/fabrica/no-existe")).status, 404);
  const grande = await fetch(`${base}/api/fabrica/pausa`, { method: "POST", body: "x".repeat(20_000) }).catch(() => ({ status: 413 }));
  assert.equal(grande.status, 413);
});

test("escritura: pausa global y por proyecto, prioridad, permiso de integración y Brain", async () => {
  assert.equal((await post("/api/fabrica/pausa", { pausado: true, motivo: "revisión" })).status, 200);
  assert.deepEqual([estado.paused, estado.reason], [true, "revisión"]);
  await post("/api/fabrica/pausa", { pausado: false, motivo: "ignorado" });
  assert.deepEqual([estado.paused, estado.reason], [false, null]);
  await post("/api/fabrica/pausa", { pausado: true, proyecto: P });
  assert.equal(estado.proyectos.get(P).paused, true);
  await post("/api/fabrica/prioridad", { proyecto: P, prioridad: 10 });
  assert.equal(estado.proyectos.get(P).priority, 10);
  const antes = Date.now();
  await post("/api/fabrica/integrar", { proyecto: P, activo: true, horas: 2, max: 3 });
  const permiso = estado.proyectos.get(P).integrate;
  assert.equal(permiso.enabled, true);
  assert.equal(permiso.max, 3);
  assert.equal(permiso.grantedBy, "Dueño (consola)");
  assert.ok(Math.abs(new Date(permiso.until).getTime() - (antes + 2 * 3_600_000)) < 5_000);
  await post("/api/fabrica/integrar", { proyecto: P, activo: false });
  assert.equal(estado.proyectos.get(P).integrate.enabled, false);
  assert.equal((await post("/api/fabrica/brain", { id: "p-1", accion: "aprobar" })).status, 200);
  assert.deepEqual(aprobados, ["p-1"]);
});

test("sin base configurada: 503 con instrucciones, no un fallo genérico", async () => {
  const api = createFabricaApi({ repo: dir, env: {}, deps: { store: null, modules } });
  const s = createServer((req, res) => void api.handle(req, res, new URL(req.url, "http://x")));
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const res = await fetch(`http://127.0.0.1:${s.address().port}/api/fabrica/tareas`);
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /FACTORY_DATABASE_URL/);
  s.close();
});
