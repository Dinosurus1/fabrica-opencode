/**
 * API de la fábrica para la consola: cola multi-runtime en vivo, servicio de la
 * cola (pausa, prioridad, permisos de integración), relevos entre agentes,
 * proyectos con su siguiente paso y aprobaciones del Brain.
 *
 * Reutiliza el código compilado de la fábrica (`plugins/factory/.cli-build`)
 * en lugar de duplicarlo. Base: FACTORY_DATABASE_URL o, si falta, la del
 * servicio de la cola (`~/.config/factory/servicio.env`); se rechaza
 * `opencode_memory` salvo FACTORY_ALLOW_PRODUCTION_DB=1. Nunca devuelve la
 * cadena de conexión. La autenticación y la protección CSRF las pone
 * `index.mjs` antes de llegar aquí.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TERMINALES = new Set(["integrated", "cancelled"]);

function sendJson(res, status, body, extra = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra });
  res.end(JSON.stringify(body));
}

function readJson(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        // Se deja de leer y se responde 413 cerrando la conexión (destruir el
        // socket antes impediría que la respuesta llegue).
        req.removeAllListeners("data");
        req.pause();
        reject(Object.assign(new Error("cuerpo demasiado grande"), { status: 413 }));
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

/** Errores del Brain que se pueden mostrar tal cual en el panel. */
const SEGUROS = /^(La memoria conjunta está llena|Ya existe otra skill|No hay pendiente|Id ambiguo|Nombre de skill no válido|La skill \S+ (necesita|no tiene))/;

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

/** `dentro` está en `base` o debajo (sin salir con `..`); sirve igual con rutas de Windows. */
function dentroDe(base, dentro) {
  const rel = relative(base, dentro);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Ruta con los enlaces simbólicos resueltos en el tramo que ya existe (el resto, tal cual). */
function rutaReal(ruta) {
  let base = ruta;
  const resto = [];
  while (!existsSync(base)) {
    const padre = dirname(base);
    if (padre === base) return ruta;
    resto.unshift(basename(base));
    base = padre;
  }
  try {
    return join(realpathSync(base), ...resto);
  } catch {
    return ruta;
  }
}

/** Dentro del home (no el home mismo), también con los enlaces resueltos. */
function dentroDelHome(ruta, home) {
  const real = rutaReal(ruta);
  const homeReal = rutaReal(resolve(home));
  return [[ruta, resolve(home)], [real, homeReal]].every(([r, h]) => dentroDe(h, r) && r !== h);
}

/** Es directorio (sin lanzar si desaparece, es un enlace roto o no hay permiso). */
function esCarpeta(ruta) {
  try {
    return statSync(ruta).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Ruta de un proyecto pedida desde el panel: absoluta o con `~`, dentro del home
 * del dueño (no el home entero) y fuera de la carpeta de estado de la fábrica
 * (worktrees, chats generales). El panel puede estar expuesto al celular: no se
 * registra ni se crea nada fuera de ahí.
 * @param {unknown} valor
 * @param {string} home
 * @param {string} estado carpeta de estado de la fábrica (FACTORY_HOME)
 */
export function rutaProyectoPanel(valor, home, estado) {
  if (typeof valor !== "string" || !valor.trim() || valor.length > 1024) throw badRequest("Falta la carpeta del proyecto.");
  const texto = valor.trim().replace(/^~(?=$|[/\\])/, home);
  if (!isAbsolute(texto)) throw badRequest("La carpeta debe ser una ruta completa (o empezar por ~/).");
  const ruta = resolve(texto);
  // Se comprueba la ruta escrita y la real: un enlace dentro del home no saca la carpeta (ni el git init) fuera de él.
  if (!dentroDelHome(ruta, home)) throw badRequest("La carpeta debe estar dentro de tu carpeta personal (y no ser ella misma).");
  if (dentroDe(estado, ruta) || dentroDe(rutaReal(resolve(estado)), rutaReal(ruta))) {
    throw badRequest("Esa carpeta es de la fábrica (worktrees o chats generales), no un proyecto.");
  }
  return ruta;
}

function gitInit(ruta, env) {
  return new Promise((done, fail) =>
    execFile("git", ["init", "-q"], { cwd: ruta, env, timeout: 30_000 }, (error) => (error ? fail(error) : done())),
  );
}

/**
 * El servicio de systemd arranca la consola con `PATH=/usr/local/bin:/usr/bin`:
 * sin esto, aprobar una skill (`agent-skills`) o lanzar un agente desde el
 * panel falla con ENOENT (09-12). Añade los directorios de binarios del
 * usuario que existan y falten, sin quitar nada.
 * @param {NodeJS.ProcessEnv} env
 * @param {(dir: string) => boolean} [existe]
 */
export function conBinarios(env, existe = existsSync, plataforma = process.platform) {
  // Solo Linux/macOS (systemd, launchd). En Windows la variable es `Path`, separada por `;`:
  // reescribir un `PATH` con `:` dejaba a la consola sin `git` ni los CLI (CI windows-latest, 11-12).
  if (plataforma === "win32") return env;
  const home = env.HOME || homedir();
  // Solo rutas absolutas: una entrada relativa (`./bin`) resolvería binarios del proyecto.
  const actual = (env.PATH ?? "").split(":").filter((dir) => dir.startsWith("/"));
  const extra = [
    posix.join(home, ".local", "bin"),
    dirname(process.execPath),
    posix.join(home, ".opencode", "bin"),
    posix.join(home, ".cargo", "bin"),
    posix.join(home, ".local", "share", "mise", "shims"),
  ].filter((dir, i, all) => all.indexOf(dir) === i && !actual.includes(dir) && existe(dir));
  const path = [...extra, ...actual].join(":");
  return path === env.PATH ? env : { ...env, PATH: path };
}

/**
 * Variables del archivo de entorno del servicio (formato systemd: CLAVE=valor,
 * con el valor opcionalmente entre comillas simples o dobles). Solo devuelve
 * las que la consola necesita.
 */
export function envServicio(file) {
  const out = {};
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(FACTORY_DATABASE_URL|FACTORY_ALLOW_PRODUCTION_DB)=(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (value.length >= 2 && (value[0] === "'" || value[0] === '"') && value.endsWith(value[0])) value = value.slice(1, -1);
    out[m[1]] = value;
  }
  return out;
}

/** Entorno de la consola completado con el del servicio de la cola (el propio manda). */
export function entornoCola(env) {
  if (env.FACTORY_DATABASE_URL) return env;
  const file = join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "factory", "servicio.env");
  return { ...envServicio(file), ...env };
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
async function loadModules(repo, env = process.env) {
  const build = join(repo, "plugins", "factory", ".cli-build", "tools", "factory");
  // Lanzador en Node (no el envoltorio de bash): compila igual en Linux, macOS y Windows.
  const launcher = join(repo, "scripts", "factory.mjs");
  // Asíncrono: la primera petición espera a la compilación sin bloquear al resto del servidor.
  if (existsSync(launcher)) {
    await new Promise((done) => execFile(process.execPath, [launcher, "help"], { timeout: 180_000, env }, () => done()));
  }
  const load = (rel) => import(pathToFileURL(join(build, rel)).href);
  const [store, serviceCli, registro, brain, relevo, entrada, dueno, acta] = await Promise.all([
    load("runtimes/store.js"),
    load("runtimes/service-cli.js"),
    load("entrada/registro.js"),
    load("entrada/brain.js"),
    load("entrada/relevo.js"),
    load("entrada/cli.js"),
    load("entrada/dueno.js"),
    load("entrada/acta.js"),
  ]);
  return { store, serviceCli, registro, brain, relevo, entrada, dueno, acta };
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
export function createFabricaApi({ repo, env: envBase = process.env, deps = null }) {
  const env = conBinarios(envBase);
  let ready = null;
  let pool = null;
  const sse = new Set();
  let escucha = null; // Promise<() => Promise<void>> del LISTEN compartido
  let rafaga = null;
  let heartbeat = null;

  async function context() {
    if (deps) return deps;
    ready ??= (async () => {
      const modules = await loadModules(repo, env);
      const url = databaseUrl(entornoCola(env));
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

  /** Un solo LISTEN compartido por todos los clientes SSE (la promesa en vuelo evita duplicarlo). */
  function startStream(ctx) {
    if (escucha || !ctx.listen) return escucha;
    escucha = ctx
      .listen((notice) => {
        // Varias filas en ráfaga → un solo aviso por cliente cada 300 ms.
        if (rafaga) return;
        rafaga = setTimeout(() => {
          rafaga = null;
          const data = `event: cola\ndata: ${JSON.stringify({ table: notice.table, status: notice.status, project: notice.project })}\n\n`;
          for (const res of sse) res.write(data);
        }, 300);
      })
      .catch((error) => {
        escucha = null;
        throw error;
      });
    heartbeat ??= setInterval(() => {
      for (const res of sse) res.write(": latido\n\n");
    }, 25_000);
    return escucha;
  }

  async function stopStreamIfIdle() {
    if (sse.size > 0 || !escucha) return;
    const actual = escucha;
    escucha = null;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
    if (rafaga) clearTimeout(rafaga);
    rafaga = null;
    const off = await actual.catch(() => null);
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
      // Carpeta de los chats sin proyecto («General»): propia de la fábrica, se crea si falta.
      const general = registro.carpetaGeneral(env);
      try {
        mkdirSync(general, { recursive: true });
      } catch {
        // Sin permiso para crearla: la lista de proyectos sigue funcionando; el chat General fallará al abrirse.
      }
      // `estado`: carpeta de la fábrica (worktrees, revisiones…); lo de dentro nunca es un proyecto.
      return { proyectos, general, estado: registro.factoryHome(env) };
    },
    "POST /api/fabrica/carpetas": async (_ctx, req) => {
      // Qué carpetas de la lista de OpenCode siguen existiendo (las movidas o borradas
      // no se ofrecen para registrar). Solo responde por rutas dentro del home.
      const body = await readJson(req, 64 * 1024);
      if (!Array.isArray(body.rutas) || body.rutas.length > 500) throw badRequest("«rutas» debe ser una lista (máx. 500).");
      const home = env.HOME || homedir();
      const existen = body.rutas.filter(
        (ruta) => typeof ruta === "string" && isAbsolute(ruta) && dentroDelHome(resolve(ruta), home) && esCarpeta(ruta),
      );
      return { existen };
    },
    "POST /api/fabrica/proyectos": async (ctx, req) => {
      // Registrar una carpeta existente o crear un proyecto nuevo (carpeta + git init).
      const body = await readJson(req);
      const { registro, entrada } = ctx.modules;
      const home = env.HOME || homedir();
      const ruta = rutaProyectoPanel(body.ruta, home, registro.factoryHome(env));
      const nombre = typeof body.nombre === "string" ? body.nombre.trim().slice(0, 120) : "";
      if (body.crear === true) {
        if (existsSync(ruta)) throw badRequest("Esa carpeta ya existe: desmarca «Crear carpeta nueva» para registrarla.");
        if (!existsSync(dirname(ruta))) throw badRequest(`No existe la carpeta donde se crearía: ${dirname(ruta)}.`);
        mkdirSync(ruta);
        try {
          await gitInit(ruta, env);
        } catch (error) {
          const motivo = error instanceof Error ? error.message.split("\n")[0] : String(error);
          throw Object.assign(new Error(`La carpeta quedó creada pero falló git init (${motivo}). Desmarca «Crear carpeta nueva» para registrarla.`), { status: 500 });
        }
      } else if (!esCarpeta(ruta)) {
        throw badRequest("No existe esa carpeta. Marca «Crear carpeta nueva» si es un proyecto nuevo.");
      }
      let registrado;
      try {
        registrado = entrada.registrarProyecto(ruta, { nombre: nombre || undefined, cliente: body.cliente === true }, env);
      } catch (error) {
        const mensaje = error instanceof Error ? error.message : String(error);
        // La carpeta recién creada se queda (nunca se borra nada): el reintento es «registrar» con otro nombre.
        const creada = body.crear === true ? " La carpeta ya quedó creada: desmarca «Crear carpeta nueva» y regístrala con otro nombre." : "";
        if (/^Ya hay un proyecto/.test(mensaje)) throw Object.assign(new Error(mensaje.split("\n")[0] + creada), { status: 409 });
        throw error;
      }
      const p = registrado.proyecto;
      return { ok: true, nuevo: registrado.nuevo, proyecto: { slug: p.slug, nombre: p.nombre, ruta: p.ruta, cliente: p.cliente === true } };
    },
    "GET /api/fabrica/acta": async (ctx, _req, url) => {
      // Acta de relevo a mano (git, relevo, cola y final de la última sesión del agente). Solo se muestra: no se guarda copia.
      const { registro, acta } = ctx.modules;
      const slug = url.searchParams.get("proyecto") ?? "";
      const agente = url.searchParams.get("agente") ?? "claude";
      if (!["claude", "codex"].includes(agente)) throw badRequest("Agente no válido: claude o codex.");
      const proyecto = registro.listarProyectos(env).find((p) => p.slug === slug);
      if (!proyecto) throw Object.assign(new Error("Proyecto no registrado."), { status: 404 });
      const transcript = acta.ultimoTranscript(agente, proyecto, env);
      const r = await acta.armarActa(proyecto, { agente, mensaje: "relevo a mano", renueva: null, transcript }, env, { guardar: false });
      return { texto: r.texto, conSesion: transcript !== null };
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
      if (body.accion === "aprobar") {
        try {
          return { ok: true, resultado: await ctx.modules.brain.aprobarPendiente(body.id, env) };
        } catch (error) {
          // Fallos del dominio: el dueño ve el motivo (409), pero solo textos conocidos;
          // salidas de comandos o JSON roto quedan en el journal, no en el navegador.
          const mensaje = error instanceof Error ? error.message : String(error);
          const publico = typeof error?.publico === "string" ? error.publico : SEGUROS.test(mensaje) ? mensaje.split("\n")[0].slice(0, 240) : null;
          if (!publico) console.error("[factory-console] aprobar", body.id, mensaje);
          throw Object.assign(new Error(publico ?? "No se pudo aprobar. Revisa el detalle con «factory memoria aprobar» en la terminal."), { status: 409 });
        }
      }
      if (body.accion === "rechazar") return { ok: true, resultado: await ctx.modules.brain.rechazarPendiente(body.id, env) };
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
          // `res` (no `req`): en Node 16+ `req` emite «close» al terminar de leer la petición.
          res.on("close", () => {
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
        if (!res.headersSent) {
          sendJson(res, status, { error: status === 500 ? "internal_error" : error.message }, status === 413 ? { connection: "close" } : {});
        } else {
          res.end(); // p. ej. el LISTEN del SSE falló: el navegador reintenta solo
        }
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
