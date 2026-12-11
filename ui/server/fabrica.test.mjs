// Pruebas de la API de la fábrica con store y módulos falsos (sin PostgreSQL).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { conBinarios, createFabricaApi, databaseUrl, entornoCola, envServicio, tareaPublica } from "./fabrica.mjs";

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
    carpetaGeneral: () => join(dir, "general"),
    factoryHome: () => join(dir, "estado"),
  },
  entrada: { siguientePaso: (texto) => (texto.includes("## Siguiente paso") ? "Probar la consola" : null) },
  brain: {
    listarPendientes: () => [{ id: "p-1", tipo: "conjunta", texto: "x".repeat(5000) }],
    aprobarPendiente: async (id) => {
      if (id === "p-falla") throw new Error("Ya existe otra skill propias/x: renómbrala o rechaza este pendiente.");
      if (id === "p-interno") throw new Error("Unexpected token } in JSON at position 3: \"token=abc\"");
      if (id === "p-publico") throw Object.assign(new Error("agent-skills on x falló: stderr con /ruta/interna"), { publico: "No se pudo activar el paquete x." });
      aprobados.push(id);
      return { id };
    },
    rechazarPendiente: (id) => ({ id }),
  },
  dueno: { nombreDueno: () => "Dueño" },
  acta: {
    ultimoTranscript: (agente) => (agente === "codex" ? "/t/codex.jsonl" : null),
    armarActa: async (p, limite, _env, deps) => ({ texto: `ACTA ${p.slug} ${limite.agente} ${limite.transcript} guardar=${deps.guardar}`, archivo: null, resumen: null }),
  },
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

test("entorno: sin FACTORY_DATABASE_URL usa la base del servicio de la cola", () => {
  const conf = join(dir, "xdg");
  const file = join(conf, "factory", "servicio.env");
  mkdirSync(join(conf, "factory"), { recursive: true });
  writeFileSync(file, "# comentario\nFACTORY_DATABASE_URL='postgres://u@h:1/factory_work'\nOTRA=x\n");
  assert.deepEqual(envServicio(file), { FACTORY_DATABASE_URL: "postgres://u@h:1/factory_work" });
  assert.equal(entornoCola({ XDG_CONFIG_HOME: conf }).FACTORY_DATABASE_URL, "postgres://u@h:1/factory_work");
  assert.equal(entornoCola({ XDG_CONFIG_HOME: conf, FACTORY_DATABASE_URL: "postgres://u@h:1/propia" }).FACTORY_DATABASE_URL, "postgres://u@h:1/propia");
  assert.deepEqual(envServicio(join(conf, "no-existe")), {});
});

test("conBinarios: el panel bajo systemd encuentra agent-skills y los CLI del usuario", () => {
  const home = "/h";
  const existe = (d) => ["/h/.local/bin", "/h/.opencode/bin"].includes(d);
  const env = conBinarios({ HOME: home, PATH: "/usr/local/bin:/usr/bin" }, existe, "linux");
  assert.equal(env.PATH, "/h/.local/bin:/h/.opencode/bin:/usr/local/bin:/usr/bin");
  const ya = { HOME: home, PATH: "/h/.local/bin:/h/.opencode/bin:/usr/bin" };
  assert.equal(conBinarios(ya, existe, "linux"), ya, "no duplica ni reordena lo que ya está");
  assert.equal(conBinarios({ HOME: home, PATH: "./bin:/usr/bin::" }, existe, "linux").PATH, "/h/.local/bin:/h/.opencode/bin:/usr/bin", "sin entradas relativas");
  // Windows: `Path` con `;`; tocarlo dejaba a la consola sin git (CI windows-latest).
  const win = { USERPROFILE: "C:\\Users\\ana", Path: "C:\\Windows;C:\\Program Files\\Git\\cmd" };
  assert.equal(conBinarios(win, () => true, "win32"), win, "en Windows no se toca");
});

test("Brain: un fallo al aprobar llega al panel con su motivo (409), no como 500", async () => {
  const r = await post("/api/fabrica/brain", { id: "p-falla", accion: "aprobar" });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /Ya existe otra skill/);
  const interno = await post("/api/fabrica/brain", { id: "p-interno", accion: "aprobar" });
  assert.equal(interno.status, 409);
  assert.doesNotMatch(interno.body.error, /token|JSON/, "un error desconocido no llega al navegador");
  const publico = await post("/api/fabrica/brain", { id: "p-publico", accion: "aprobar" });
  assert.equal(publico.body.error, "No se pudo activar el paquete x.");
});

test("acta: se arma sin guardar copia; valida agente y proyecto", async () => {
  const ok = await get("/api/fabrica/acta?proyecto=demo&agente=codex");
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { texto: "ACTA demo codex /t/codex.jsonl guardar=false", conSesion: true });
  assert.equal((await get("/api/fabrica/acta?proyecto=demo")).body.conSesion, false, "Claude por defecto, sin sesión");
  assert.equal((await get("/api/fabrica/acta?proyecto=demo&agente=opencode")).status, 400);
  assert.equal((await get("/api/fabrica/acta?proyecto=otro")).status, 404);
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
  const grande = await fetch(`${base}/api/fabrica/pausa`, { method: "POST", body: "x".repeat(20_000) });
  assert.equal(grande.status, 413, "el 413 llega como respuesta, no como error de red");
  assert.match((await grande.json()).error, /demasiado grande/);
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

test("SSE: un solo LISTEN para varias pestañas, avisos entregados y LISTEN liberado al irse todos", async () => {
  let escuchas = 0;
  let cerradas = 0;
  let emitir = null;
  const listen = async (listener) => {
    escuchas += 1;
    emitir = listener;
    await new Promise((r) => setTimeout(r, 50)); // LISTEN lento: las dos pestañas llegan antes
    return async () => {
      cerradas += 1;
    };
  };
  const api = createFabricaApi({ repo: dir, env: {}, deps: { store, modules, listen } });
  const s = createServer((req, res) => void api.handle(req, res, new URL(req.url, "http://x")));
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${s.address().port}/api/fabrica/stream`;
  const a = new AbortController();
  const b = new AbortController();
  const [ra, rb] = await Promise.all([fetch(url, { signal: a.signal }), fetch(url, { signal: b.signal })]);
  assert.equal(ra.headers.get("content-type"), "text/event-stream; charset=utf-8");
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(escuchas, 1, "dos pestañas comparten un LISTEN");
  emitir({ table: "factory_rt_tasks", op: "UPDATE", project: P, task: null, status: "claimed" });
  const lector = ra.body.getReader();
  let texto = "";
  const limite = Date.now() + 2_000;
  while (!texto.includes("event: cola") && Date.now() < limite) {
    const { value, done } = await lector.read();
    if (done) break;
    texto += new TextDecoder().decode(value);
  }
  assert.match(texto, /event: cola\ndata: \{"table":"factory_rt_tasks","status":"claimed"/);
  a.abort();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(cerradas, 0, "queda una pestaña: el LISTEN sigue");
  b.abort();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(cerradas, 1, "sin pestañas se suelta el LISTEN");
  await api.close();
  s.close();
});

test("proyectos desde el panel: registra o crea solo dentro del home y fuera del estado de la fábrica", async () => {
  const { rutaProyectoPanel } = await import("./fabrica.mjs");
  const home = join(dir, "home");
  const estado = join(home, ".local", "share", "factory");
  mkdirSync(join(home, "Projects", "existente"), { recursive: true });
  mkdirSync(estado, { recursive: true });
  assert.equal(rutaProyectoPanel("~/Projects/x", home, estado), join(home, "Projects", "x"));
  // Un enlace dentro del home que apunta fuera no saca la carpeta (ni el git init) del home.
  const fuera = join(dir, "disco-externo");
  mkdirSync(fuera, { recursive: true });
  symlinkSync(fuera, join(home, "enlace"), "junction"); // junction: en Windows no exige administrador
  for (const mala of ["", "relativa/x", "/etc", home, "~", `${home}/../otro`, join(estado, "worktrees", "a"), "~/enlace/x", "~/enlace", 7]) {
    assert.throws(() => rutaProyectoPanel(mala, home, estado), (e) => e.status === 400, String(mala));
  }

  const registrados = [];
  const mods = {
    ...modules,
    registro: {
      ...modules.registro,
      factoryHome: () => estado,
      carpetaGeneral: () => join(estado, "general"),
    },
    entrada: {
      ...modules.entrada,
      registrarProyecto: (ruta, opts) => {
        if (ruta.endsWith("choca")) throw new Error("Ya hay un proyecto «Otro» con el identificador choca (/x); usa otro (--slug).");
        registrados.push({ ruta, opts });
        return { nuevo: true, archivo: "/r.json", proyecto: { slug: "s", nombre: opts.nombre ?? "n", ruta, cliente: opts.cliente } };
      },
    },
  };
  const api = createFabricaApi({ repo: dir, env: { HOME: home, PATH: process.env.PATH }, deps: { store, modules: mods } });
  const srv = createServer((req, res) => void api.handle(req, res, new URL(req.url, "http://x")));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}/api/fabrica/proyectos`;
  const enviar = async (body) => {
    const res = await fetch(url, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
    return { status: res.status, body: await res.json() };
  };
  try {
    const lista = await (await fetch(url)).json();
    assert.equal(lista.general, join(estado, "general"));
    assert.equal(lista.estado, estado);
    const carpetas = await fetch(url.replace("/proyectos", "/carpetas"), {
      method: "POST",
      body: JSON.stringify({ rutas: [join(home, "Projects", "existente"), join(home, "Projects", "movida"), join(home, "enlace"), "/etc", "relativa", 3] }),
      headers: { "content-type": "application/json" },
    });
    assert.deepEqual((await carpetas.json()).existen, [join(home, "Projects", "existente")], "solo existentes y dentro del home (también con los enlaces resueltos)");
    assert.ok(existsSync(lista.general), "la carpeta General se crea si falta");

    assert.equal((await enviar({ ruta: "~/Projects/no-existe" })).status, 400, "registrar exige carpeta existente");
    const ok = await enviar({ ruta: "~/Projects/existente", nombre: " Mi app ", cliente: true });
    assert.equal(ok.status, 200);
    assert.deepEqual(registrados.at(-1), { ruta: join(home, "Projects", "existente"), opts: { nombre: "Mi app", cliente: true } });

    const nuevo = await enviar({ ruta: "~/Projects/nuevo", crear: true });
    assert.equal(nuevo.status, 200);
    assert.ok(existsSync(join(home, "Projects", "nuevo", ".git")), "crear hace git init");
    assert.equal((await enviar({ ruta: "~/Projects/nuevo", crear: true })).status, 400, "no se crea encima de una carpeta");
    assert.equal((await enviar({ ruta: "~/Projects/sin-padre/x", crear: true })).status, 400);

    mkdirSync(join(home, "Projects", "choca"));
    const choque = await enviar({ ruta: "~/Projects/choca" });
    assert.equal(choque.status, 409);
    assert.match(choque.body.error, /Ya hay un proyecto/);
  } finally {
    srv.close();
  }
});
