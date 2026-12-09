/**
 * API de la fábrica para la consola: cola multi-runtime en vivo, servicio de la
 * cola (pausa, prioridad, permisos de integración), relevos entre agentes,
 * proyectos con su siguiente paso y aprobaciones del Brain.
 *
 * Reutiliza el código compilado de la fábrica (`plugins/factory/.cli-build`)
 * en lugar de duplicarlo. Base: FACTORY_DATABASE_URL (la de la cola; se rechaza
 * `opencode_memory` salvo FACTORY_ALLOW_PRODUCTION_DB=1). Nunca devuelve la
 * cadena de conexión. La autenticación y la protección CSRF las pone
 * `index.mjs` antes de llegar aquí.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TERMINALES = new Set(["integrated", "cancelled"]);

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function readJson(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("cuerpo demasiado grande"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(Object.assign(new Error("JSON no válido"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

/** Rechaza la base de producción salvo permiso explícito (como la CLI). */
export function databaseUrl(env) {
  const url = env.FACTORY_DATABASE_URL;
  if (!url) return null;
  let name = "";
  try {
    name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  } catch {
    return null;
  }
  if (name === "opencode_memory" && env.FACTORY_ALLOW_PRODUCTION_DB !== "1") return null;
  return url;
}

/** Módulos compilados de la fábrica; compila con el lanzador si faltan o están viejos. */
async function loadModules(repo) {
  const build = join(repo, "plugins", "factory", ".cli-build", "tools", "factory");
  const launcher = join(repo, "scripts", "factory");
  if (existsSync(launcher)) spawnSync(launcher, ["help"], { stdio: "ignore", timeout: 180_000 });
  const load = (rel) => import(pathToFileURL(join(build, rel)).href);
  const [store, serviceCli, registro, brain, relevo, entrada, dueno] = await Promise.all([
    load("runtimes/store.js"),
    load("runtimes/service-cli.js"),
    load("entrada/registro.js"),
    load("entrada/brain.js"),
    load("entrada/relevo.js"),
    load("entrada/cli.js"),
    load("entrada/dueno.js"),
  ]);
  return { store, serviceCli, registro, brain, relevo, entrada, dueno };
}

/** Lo que el cliente necesita de una tarea (sin rutas de worktree ni ramas). */
export function tareaPublica(t) {
  return {
    id: t.id,
    corto: t.id.slice(0, 8),
    titulo: t.title,
    estado: t.status,
    rol: t.role,
    dificultad: t.difficulty,
    runtime: t.assignedRuntime,
    modelo: t.assignedModel,
    intentos: t.attempts,
    reanuda: t.resumeAt,
    motivo: t.parkedReason,
    revisaDe: t.reviewOf,
    creada: t.createdAt,
    actualizada: t.updatedAt,
  };
}

function ultimasLineas(file, max) {
  if (!existsSync(file)) return [];
  const size = statSync(file).size;
  const text = readFileSync(file, "utf8").slice(size > 512 * 1024 ? -512 * 1024 : 0);
  return text.split("\n").filter(Boolean).slice(-max);
}

/**
 * @param {{ repo: string, env?: NodeJS.ProcessEnv, deps?: object }} options
 *   `deps` (pruebas): { store, modules, metrics? } para no tocar PostgreSQL.
 */
export function createFabricaApi({ repo, env = process.env, deps = null }) {
  let ready = null;
  let pool = null;
  const sse = new Set();
  let unlisten = null;
  let heartbeat = null;

  async function context() {
    if (deps) return deps;
    ready ??= (async () => {
      const modules = await loadModules(repo);
      const url = databaseUrl(env);
      if (!url) return { modules, store: null, metrics: null };
      const require = createRequire(join(repo, "plugins", "factory", "package.json"));
      const pg = require("pg");
      pool = new pg.Pool({ connectionString: url, max: 4, application_name: "factory-console" });
      pool.on("error", () => undefined);
      const store = modules.store.createPgRtStore(pool);
      return {
        modules,
        store,
        metrics: (days) => modules.serviceCli.queueMetrics(pool, days),
        listen: (listener) =>
          modules.serviceCli.subscribePg(() => new pg.Client({ connectionString: url, application_name: "factory-console-listen" }), listener),
      };
    })().catch((error) => {
      ready = null;
      throw error;
    });
    return ready;
  }

  function requireStore(ctx) {
    if (!ctx.store) throw Object.assign(new Error("Define FACTORY_DATABASE_URL (la base de la cola) en el entorno de la consola."), { status: 503 });
    return ctx.store;
  }

  async function knownProject(store, project) {
    if (typeof project !== "string" || !project) throw badRequest("Falta el proyecto.");
    const projects = await store.listQueueProjects();
    if (!projects.some((p) => p.projectPath === project)) throw badRequest("Ese proyecto no está en la cola.");
    return project;
  }

  async function startStream(ctx) {
    if (unlisten || !ctx.listen) return;
    let pending = null;
    unlisten = await ctx.listen((notice) => {
      // Varias filas en ráfaga → un solo aviso por cliente cada 300 ms.
      if (pending) return;
      pending = setTimeout(() => {
        pending = null;
        const data = `event: cola\ndata: ${JSON.stringify({ table: notice.table, status: notice.status, project: notice.project })}\n\n`;
        for (const res of sse) res.write(data);
      }, 300);
    });
    heartbeat = setInterval(() => {
      for (const res of sse) res.write(": latido\n\n");
    }, 25_000);
  }

  async function stopStreamIfIdle() {
    if (sse.size > 0) return;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
    const off = unlisten;
    unlisten = null;
    await off?.().catch?.(() => undefined);
  }

  const routes = {
    "GET /api/fabrica/estado": async (ctx, _req, url) => {
      const store = requireStore(ctx);
      const days = Math.min(90, Math.max(1, Number.parseInt(url.searchParams.get("dias") ?? "7", 10) || 7));
      const report = await ctx.modules.serviceCli.serviceReport(store);
      return { ...report, metricas: ctx.metrics ? await ctx.metrics(days) : null };
    },
    "GET /api/fabrica/tareas": async (ctx) => {
      const store = requireStore(ctx);
      const out = [];
      for (const project of await store.listQueueProjects()) {
        const tasks = await store.listTasks(project.projectPath);
        const abiertas = tasks.filter((t) => !TERMINALES.has(t.status));
        const cerradas = tasks
          .filter((t) => TERMINALES.has(t.status))
          .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
          .slice(0, 5);
        out.push({ proyecto: project.projectPath, abiertas: abiertas.map(tareaPublica), recientes: cerradas.map(tareaPublica) });
      }
      return { proyectos: out };
    },
    "GET /api/fabrica/eventos": async (ctx, _req, url) => {
      const store = requireStore(ctx);
      const id = url.searchParams.get("tarea") ?? "";
      if (!UUID.test(id)) throw badRequest("Identificador de tarea no válido.");
      const events = await store.listEvents(id);
      return {
        eventos: events.slice(-40).map((e) => ({
          tipo: e.kind,
          runtime: e.runtime,
          en: e.createdAt ?? null,
          detalle: JSON.stringify(e.detail ?? {}).slice(0, 800),
        })),
      };
    },
    "POST /api/fabrica/pausa": async (ctx, req) => {
      const store = requireStore(ctx);
      const body = await readJson(req);
      if (typeof body.pausado !== "boolean") throw badRequest("Falta «pausado» (true o false).");
      const motivo = body.pausado && typeof body.motivo === "string" ? body.motivo.slice(0, 200) : null;
      if (body.proyecto) {
        const project = await knownProject(store, body.proyecto);
        await store.updateQueueProject(project, { paused: body.pausado, pausedReason: motivo });
      } else {
        await store.setQueuePaused(body.pausado, motivo);
      }
      return { ok: true };
    },
    "POST /api/fabrica/prioridad": async (ctx, req) => {
      const store = requireStore(ctx);
      const body = await readJson(req);
      const project = await knownProject(store, body.proyecto);
      const priority = body.prioridad;
      if (!Number.isInteger(priority) || priority < 0 || priority > 1000) throw badRequest("La prioridad va de 0 a 1000 (menor va antes).");
      await store.updateQueueProject(project, { priority });
      return { ok: true };
    },
    "POST /api/fabrica/integrar": async (ctx, req) => {
      const store = requireStore(ctx);
      const body = await readJson(req);
      const project = await knownProject(store, body.proyecto);
      if (typeof body.activo !== "boolean") throw badRequest("Falta «activo» (true o false).");
      if (!body.activo) {
        await store.updateQueueProject(project, { integrate: { enabled: false } });
        return { ok: true };
      }
      const horas = body.horas === null ? null : Number(body.horas ?? 24);
      if (horas !== null && (!Number.isFinite(horas) || horas <= 0 || horas > 24 * 30)) throw badRequest("Horas entre 0 y 720, o null sin caducidad.");
      const max = body.max == null ? null : Number(body.max);
      if (max !== null && (!Number.isInteger(max) || max <= 0)) throw badRequest("«max» debe ser un entero > 0.");
      await store.updateQueueProject(project, {
        integrate: {
          enabled: true,
          until: horas === null ? null : new Date(Date.now() + horas * 3_600_000),
          max,
          scope: typeof body.alcance === "string" ? body.alcance.slice(0, 200) : null,
          grantedBy: `${ctx.modules.dueno.nombreDueno(env) ?? "dueño"} (consola)`,
          grantedAt: new Date(),
          resetCount: true,
        },
      });
      return { ok: true };
    },
    "GET /api/fabrica/relevos": async (ctx) => {
      const file = ctx.modules.relevo.registroRelevos(env);
      const relevos = ultimasLineas(file, 30)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .reverse();
      return { relevos };
    },
    "GET /api/fabrica/proyectos": async (ctx) => {
      const { registro, entrada } = ctx.modules;
      const proyectos = registro.listarProyectos(env).map((p) => {
        const relevo = registro.relevoVigente(p);
        let siguiente = null;
        for (const rel of relevo) {
          try {
            const file = registro.rutaRelevo(p.ruta, rel);
            if (statSync(file).size > 2 * 1024 * 1024) continue;
            siguiente = entrada.siguientePaso(readFileSync(file, "utf8"));
            if (siguiente) break;
          } catch {
            // Relevo ilegible: se omite.
          }
        }
        return { slug: p.slug, nombre: p.nombre, ruta: p.ruta, cliente: p.cliente === true, relevo, siguiente };
      });
      return { proyectos };
    },
    "GET /api/fabrica/brain": async (ctx) => {
      const pendientes = ctx.modules.brain.listarPendientes(env).map((p) => ({
        ...p,
        texto: typeof p.texto === "string" ? p.texto.slice(0, 4000) : p.texto,
      }));
      return { pendientes };
    },
    "POST /api/fabrica/brain": async (ctx, req) => {
      const body = await readJson(req);
      if (typeof body.id !== "string" || !/^[\w.-]{1,120}$/.test(body.id)) throw badRequest("Identificador no válido.");
      if (body.accion === "aprobar") return { ok: true, resultado: await ctx.modules.brain.aprobarPendiente(body.id, env) };
      if (body.accion === "rechazar") return { ok: true, resultado: ctx.modules.brain.rechazarPendiente(body.id, env) };
      throw badRequest("«accion» debe ser aprobar o rechazar.");
    },
  };

  return {
    /** Atiende `/api/fabrica/*`; devuelve false si la ruta no es suya. */
    async handle(req, res, url) {
      if (!url.pathname.startsWith("/api/fabrica/")) return false;
      try {
        const ctx = await context();
        if (url.pathname === "/api/fabrica/stream" && req.method === "GET") {
          requireStore(ctx);
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-store",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          });
          res.write("retry: 5000\n\n");
          sse.add(res);
          req.on("close", () => {
            sse.delete(res);
            void stopStreamIfIdle();
          });
          await startStream(ctx);
          return true;
        }
        const route = routes[`${req.method} ${url.pathname}`];
        if (!route) {
          sendJson(res, 404, { error: "not_found" });
          return true;
        }
        sendJson(res, 200, await route(ctx, req, url));
      } catch (error) {
        const status = typeof error?.status === "number" ? error.status : 500;
        if (!res.headersSent) sendJson(res, status, { error: status === 500 ? "internal_error" : error.message });
        if (status === 500) console.error("[factory-console] /api/fabrica:", error instanceof Error ? error.message : error);
      }
      return true;
    },
    async close() {
      for (const res of sse) res.end();
      sse.clear();
      await stopStreamIfIdle();
      await pool?.end().catch(() => undefined);
    },
  };
}
