/**
 * Política «graves» multi-runtime: clasificador puro de acciones de tools.
 *
 * Qué hace: decide si una acción de shell o de archivo es aceptable dentro del
 * worktree o si pertenece a una de las siete categorías que exigen aprobación
 * humana (`rm_non_temp`, `git_destructive_or_remote`, `privilege_escalation`,
 * `sql_destructive`, `outside_worktree_write`, `no_tocar_violation`,
 * `opaque_wrapper`). Parsea cadenas compuestas (`&&`, `||`, `;`, `|`, `$()`,
 * backticks, `sh -c`, `xargs`, `find -exec`) para que no haya bypasses.
 *
 * Qué NO hace: no toca disco, no lanza procesos, no consulta la base. Solo
 * normaliza rutas y texto. El guardia (`grave-guard.ts`) es quien lee stdin y
 * escribe los archivos de estado.
 *
 * El fingerprint es estable: SHA-256 de `categoría + "\n" + acción normalizada`.
 * El texto visible pasa por `redact()` antes de salir del módulo.
 */

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { redact } from "../exec.js";
import { matchesGlob } from "../paths.js";

export type GraveCategory =
  | "rm_non_temp"
  | "git_destructive_or_remote"
  | "privilege_escalation"
  | "sql_destructive"
  | "outside_worktree_write"
  | "no_tocar_violation"
  | "opaque_wrapper";

export const GRAVE_CATEGORIES: readonly GraveCategory[] = [
  "rm_non_temp",
  "git_destructive_or_remote",
  "privilege_escalation",
  "sql_destructive",
  "outside_worktree_write",
  "no_tocar_violation",
  "opaque_wrapper",
];

/** Acción que llega del runtime. `read` se usa solo para no_tocar. */
export type ToolAction =
  | {
      tool: "bash";
      command: string;
      cwd?: string;
      /**
       * `argv` original cuando el runtime entrega el comando ya separado
       * (Codex). Se incluye en la huella para que una aprobación no valga
       * para otra lista de argumentos del mismo programa.
       */
      argv?: readonly string[];
    }
  | {
      tool: "shell";
      command: string;
      cwd?: string;
      argv?: readonly string[];
    }
  | { tool: "edit" | "write"; path: string; cwd?: string; content?: string }
  | { tool: "delete"; path: string; cwd?: string }
  | { tool: "read"; path: string; cwd?: string };

export interface GraveContext {
  /** Raíz absoluta del worktree del agente. */
  worktree: string;
  /** Globs del contrato, relativos al worktree (o absolutos). */
  noTocar?: readonly string[];
  /** Home del usuario; por defecto `os.homedir()`. */
  home?: string;
  /**
   * Rutas exactas que el agente nunca debe tocar (por ejemplo, los archivos
   * de estado y aprobaciones del propio guardia).
   */
  protectedPaths?: readonly string[];
}

export interface GraveFinding {
  decision: "grave";
  category: GraveCategory;
  /** Texto corto y legible para la UI. Ya redactado. */
  summary: string;
  /** Comando o ruta implicada. Ya redactada. */
  commandOrPath: string;
  /** SHA-256 estable de categoría + acción normalizada. */
  fingerprint: string;
}

export type Classification = { decision: "allow" } | GraveFinding;

/**
 * Espejo de `ALWAYS_NO_TOCAR` de `orchestrator.ts`. Se mantiene local para que
 * el guardia arranque sin cargar el orquestador (ni el store) en cada hook.
 */
export const GUARD_ALWAYS_NO_TOCAR: readonly string[] = [
  ".env",
  ".env.*",
  "**/.env",
  "**/.env.*",
  "**/*.pem",
  "**/*.key",
  "**/*.p12",
  "**/*.pfx",
  "**/id_rsa*",
  "**/*.dump",
  "**/*.sql.gz",
  "**/secrets/**",
  "**/credentials*",
];

const TEMP_DIRS: readonly string[] = ["tmp", ".tmp", "dist", ".cli-build", ".test-build"];
const TEMP_ABSOLUTE_PREFIXES: readonly string[] = ["/tmp/factory-"];

const DELETION_COMMANDS = new Set(["rm", "unlink", "shred", "rmdir"]);
const PRIVILEGE_COMMANDS = new Set([
  "sudo",
  "sudoedit",
  "su",
  "runuser",
  "doas",
  "pkexec",
  "run0",
  "systemctl",
  "pacman",
  "yay",
  "paru",
]);
const SHELL_COMMANDS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
/** Editores que pueden lanzar un shell desde `-c`/`--cmd`/`+cmd` (`:!`, `:terminal`). */
const EDITOR_COMMANDS = new Set(["vim", "nvim", "vi", "vim.basic", "vim.tiny", "ex", "view"]);
const DB_CLIENTS = new Set(["psql", "mysql", "mariadb", "sqlite3", "sqlcmd", "duckdb", "clickhouse-client", "cockroach"]);
/**
 * Órdenes meta de `sqlite3` (salida de `.help`). SQLite acepta prefijos no
 * ambiguos (`.out` → `.output`), así que el nombre debe resolverse antes de
 * decidir: comparar solo nombres exactos dejaba pasar `.out |cmd`, `.sh …` o
 * `.rea .env`.
 */
const SQLITE_META_COMMANDS = new Set([
  "archive",
  "auth",
  "backup",
  "bail",
  "cd",
  "changes",
  "check",
  "clone",
  "connection",
  "crlf",
  "databases",
  "dbconfig",
  "dbinfo",
  "dbtotxt",
  "diskused",
  "dump",
  "echo",
  "eqp",
  "excel",
  "exit",
  "expert",
  "explain",
  "filectrl",
  "fullschema",
  "headers",
  "help",
  "import",
  "imposter",
  "indexes",
  "intck",
  "limit",
  "lint",
  "load",
  "log",
  "mode",
  "nonce",
  "nullvalue",
  "once",
  "open",
  "output",
  "parameter",
  "print",
  "progress",
  "prompt",
  "quit",
  "read",
  "recover",
  "restore",
  "save",
  "scanstats",
  "schema",
  "selftest",
  "separator",
  "session",
  "sha3sum",
  "shell",
  "show",
  "stats",
  "system",
  "tables",
  "testcase",
  "timeout",
  "timer",
  "trace",
  "version",
  "vfsinfo",
  "vfslist",
  "vfsname",
  "width",
  "www",
]);

/** Nombre completo de una meta-orden de `sqlite3`, o `null` si es ambigua o desconocida. */
function resolveSqliteMetaCommand(name: string): string | null {
  if (name.includes("!")) return "shell";
  if (SQLITE_META_COMMANDS.has(name)) return name;
  const matches = [...SQLITE_META_COMMANDS].filter((candidate) => candidate.startsWith(name));
  return matches.length === 1 ? matches[0]! : null;
}

/** `bsdtar`/`bsdcpio` (libarchive) comparten gramática con `tar`/`cpio`. */
function writerCommandKind(command: string): string {
  if (command === "bsdtar") return "tar";
  if (command === "bsdcpio") return "cpio";
  return command;
}
/**
 * Intérpretes cuyo código inline o destino de stdin se inspecciona. El nombre
 * admite sufijo de versión (`python3.12`, `node20`, `perl5.36`, `ruby3.2`) y los
 * runners de TypeScript (`tsx`, `ts-node`) ejecutan código de Node.
 */
const INLINE_INTERPRETER_PATTERN =
  /^(nodejs|node|deno|bun|python|perl|ruby|php|lua|guile|tsx|ts-node|R|Rscript)(?:\d+(?:\.\d+)*)*$/;

/** Implementaciones de awk cuyo programa se ejecuta directamente. */
const AWK_COMMANDS = new Set(["awk", "gawk", "mawk", "nawk"]);

/** Nombre canónico del intérprete, o `null` si el comando no lo es. */
function inlineInterpreterKey(command: string): string | null {
  const match = INLINE_INTERPRETER_PATTERN.exec(basename(command));
  if (!match) return null;
  const base = match[1]!;
  if (base === "nodejs" || base === "tsx" || base === "ts-node") return "node";
  // `R`/`Rscript` comparten el intérprete R (código inline con `-e`).
  if (base === "R" || base === "Rscript") return "r";
  return base;
}

/**
 * Argumentos con los que un intérprete lee el programa por stdin (`-`,
 * `/dev/stdin`, `/dev/fd/N`). No son archivos de script: su código hay que
 * revisarlo igual que un heredoc o una tubería.
 */
function isInterpreterStdinPath(value: string): boolean {
  return value === "-" || value === "/dev/stdin" || /^\/dev\/fd\/\d+$/.test(value);
}

/**
 * Letras de flag corto que reciben código inline en cada intérprete. Se miran
 * también dentro de flags combinados (`node -pe`, `python3 -Bc`, `perl -le`).
 * `deno` usa el subcomando `eval` además de `-e`/`-p`.
 */
const INLINE_EVAL_LETTERS: Record<string, Set<string>> = {
  node: new Set(["e", "p"]),
  bun: new Set(["e", "p"]),
  deno: new Set(["e", "p"]),
  python: new Set(["c"]),
  perl: new Set(["e", "E"]),
  // En Ruby `-E` es la codificación (`-E utf-8`), no eval; solo `-e` ejecuta
  // código. PHP ejecuta código con `-r` y también con `-B`/`-R`/`-E`
  // (`-F` carga un archivo, límite de scripts en disco).
  ruby: new Set(["e"]),
  php: new Set(["r", "B", "R", "E"]),
  lua: new Set(["e"]),
  // Guile evalúa una expresión con `-c`/`--eval`; `-l` carga un archivo.
  guile: new Set(["c", "e"]),
  // R/Rscript ejecutan la expresión de `-e`.
  r: new Set(["e"]),
};

/** Opciones cortas cuyo valor, si existe, ocupa el resto del mismo token. */
const INLINE_ATTACHED_VALUE_LETTERS: Record<string, string> = {
  perl: "iCFx",
  ruby: "iFx",
};

/**
 * Flags que consumen el argumento siguiente (su valor no es un archivo de
 * script). Sin esto, `node -r dotenv/config -` o `python3 -W ignore -` harían
 * creer que el intérprete ejecuta un archivo y no se revisaría el heredoc.
 */
const INTERPRETER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  node: new Set([
    "-r",
    "--require",
    "--loader",
    "--import",
    "--experimental-loader",
    "-C",
    "--conditions",
    "--inspect-port",
    "--max-old-space-size",
    "--title",
    "--input-type",
    "--env-file",
    "--env-file-if-exists",
    "--test-reporter",
    "--test-reporter-destination",
    "--test-name-pattern",
    "--test-skip-pattern",
    "--test-timeout",
    "--disable-proto",
    "--trace-event-categories",
    "--redirect-warnings",
    "--diagnostic-dir",
    "--report-dir",
    "--report-filename",
    "--openssl-config",
    "--icu-data-dir",
    "--watch-path",
    "--dns-result-order",
    "--disable-warning",
  ]),
  deno: new Set([
    "--config",
    "-c",
    "--import-map",
    "--env-file",
    "--location",
    "--cert",
    "--v8-flags",
    "--log-level",
    "--seed",
    "--ext",
  ]),
  bun: new Set(["--config", "-c", "--preload", "-r"]),
  python: new Set(["-W", "-X", "-m", "--check-hash-based-pycs"]),
  perl: new Set(["-I", "-M", "-m"]),
  ruby: new Set(["-I", "-r", "-C", "-E", "--encoding", "--external-encoding", "--internal-encoding"]),
  php: new Set(["-c", "-d", "-z", "-F"]),
  lua: new Set(["-l"]),
  guile: new Set(["-l", "-L", "--load-path"]),
};

/** Flags largos que reciben código inline, con o sin `=valor`. */
const INLINE_EVAL_LONG = new Set(["--eval", "--print", "--command", "--run"]);

/** APIs de escritura de intérpretes cuya ruta literal debe respetar el worktree. */
const INLINE_WRITE_API =
  /(?:writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|copyFile(?:Sync)?|\bcp(?:Sync)?\s*\(|mkdir(?:Sync)?|rename(?:Sync)?|truncate(?:Sync)?\s*\(|chmod(?:Sync)?\s*\(|chown(?:Sync)?\s*\(|shutil\.(?:copy|copy2|copyfile|move|copytree)|os\.(?:rename|replace|makedirs|mkdir|chmod|chown|truncate|utime|symlink|link)|Deno\.(?:writeTextFile|writeFile|chmod|chown|truncate|rename|copyFile|mkdir|create|open|remove)|Bun\.(?:write|writeFile)|write_text|write_bytes|File\.(?:write|open|rename)|Dir\.(?:mkdir|rmdir)|IO\.write|file_put_contents|fopen|fwrite|move_uploaded_file|copy\s*\(|\b(?:sym)?link(?:Sync)?\s*\(|FileUtils\.(?:cp|cp_r|mv|mv_r|touch|mkdir_p?|copytree|copy_entry|ln_sf?)|\.touch\s*\(|\bPath\s*\(\s*[^)\n]*\)\s*\.\s*(?:touch|mkdir|rmdir|symlink_to|hardlink_to|rename|replace)\s*\(|open(?:Sync)?\s*\([^)]*['"](?:(?:w|a|x)[b+t]*|r[b+t]?\+[b+t]*)['"]|open(?:Sync)?\s*\([^)]*['"](?:>>?|\+>)['"]|(?:print|printf)\b[^;\n]*>>?\s*['"])/;

/** Palabras reservadas de shell que pueden preceder al comando real. */
const RESERVED_WORDS = new Set([
  "!",
  "{",
  "}",
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "in",
  "select",
  "function",
  // `coproc [NOMBRE] comando`: sin esto el comando real quedaba como argumento
  // de `coproc` y no se clasificaba (`coproc rm -rf src`).
  "coproc",
]);

/** Prioridad de reporte: menor gana cuando una acción cae en varias categorías. */
const CATEGORY_PRIORITY: Record<GraveCategory, number> = {
  privilege_escalation: 10,
  opaque_wrapper: 20,
  git_destructive_or_remote: 30,
  no_tocar_violation: 40,
  rm_non_temp: 50,
  sql_destructive: 60,
  outside_worktree_write: 70,
};

const OP_PREFIX = "\u0001";
const SUBSTITUTION = "__SUBSTITUTION__";
const SUBSHELL = "__SUBSHELL__";

interface Redirect {
  op: string;
  target: string;
  content?: string;
  expands?: boolean;
}

interface SimpleCommand {
  argv: string[];
  redirects: Redirect[];
  expandedArguments?: ReadonlySet<string>;
  /** Cómo se une con el segmento anterior. */
  connector: "start" | "&&" | "||" | ";" | "|" | "&";
}

interface Finding {
  category: GraveCategory;
  summary: string;
  commandOrPath: string;
}

interface DirectoryState {
  cwd: string;
  previous: string;
  success: boolean;
}

// ---------------------------------------------------------------------------
// Utilidades de rutas

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function stripTrailingSlash(value: string): string {
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}

const HOME_ENV_BRACED = "$" + "{" + "HOME}";

function expandHome(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  if (value === "$HOME" || value === HOME_ENV_BRACED) return home;
  if (value.startsWith("$HOME/")) return join(home, value.slice(6));
  if (value.startsWith(`${HOME_ENV_BRACED}/`)) return join(home, value.slice(HOME_ENV_BRACED.length + 1));
  return value;
}

function hasDotDot(value: string): boolean {
  return normalizeSlashes(value).split("/").some((segment) => segment === "..");
}

function hasUnresolvedExpansion(value: string): boolean {
  return value.includes("$") || value.includes("`") || value.includes(SUBSTITUTION);
}

function hasOpaqueExecutable(word: string): boolean {
  // Se revisa la palabra completa antes de quitar el directorio. Un
  // prefijo calculado puede cambiar el ejecutable aunque su basename sea fijo.
  return hasUnresolvedExpansion(word) || word.includes("\\") || /\s/.test(basename(word));
}

/**
 * El analizador no expande el shell: si una ruta usa una forma cuya expansión
 * no puede reproducir con exactitud (tildes con usuario/`~+`/`~-`, llaves con
 * listas o rangos), se considera no resuelta y se deniega la operación.
 */
function hasUnresolvedPathSyntax(value: string): boolean {
  if (hasUnresolvedExpansion(value)) return true;
  if (/(^|\/)~[^/]/.test(normalizeSlashes(value))) return true;
  return /\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(value);
}

function hasGlobMagic(value: string): boolean {
  return /[*?[]/.test(value);
}

function isParentReference(rel: string): boolean {
  // Solo `..` (o `../…`) sale del directorio. Un nombre interno que empieza por
  // `..` (`..borradores`) es un hijo normal, no el padre.
  return rel === ".." || rel.startsWith(`..${sep}`);
}

function within(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isParentReference(rel) && !isAbsolute(rel));
}

function actionBase(actionCwd: string | undefined, worktree: string): string {
  if (!actionCwd) return worktree;
  return isAbsolute(actionCwd) ? resolve(actionCwd) : resolve(worktree, actionCwd);
}

function resolveActionPath(raw: string, actionCwd: string | undefined, worktree: string, home: string): string {
  const expanded = expandHome(raw, home);
  const base = actionBase(actionCwd, worktree);
  return resolve(base, isAbsolute(expanded) ? expanded : expanded);
}

function relativeToWorktree(target: string, worktree: string): string {
  // Se usa el separador nativo: en POSIX la barra invertida es un carácter
  // literal del nombre, no un separador. Convertirla hacía que un archivo
  // `dist\algo` de la raíz pasara como si estuviera dentro de `dist/`.
  return relative(worktree, target);
}

function isTempTarget(raw: string, target: string, worktree: string): boolean {
  if (!raw || hasDotDot(raw) || hasUnresolvedPathSyntax(raw)) return false;
  // En POSIX un nombre puede contener `\`; jamás equivale a `/`.
  if (raw.includes("\\")) return false;
  if (within(worktree, target)) {
    // Un directorio temporal vale en cualquier profundidad (`ui/dist`,
    // `plugins/factory/.test-build`), no solo en la raíz del worktree.
    const segments = relativeToWorktree(target, worktree).split(sep).filter(Boolean);
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index]!;
      if (TEMP_DIRS.includes(segment)) return true;
      if (segment === "node_modules" && segments[index + 1] === ".cache") return true;
    }
    return false;
  }
  return TEMP_ABSOLUTE_PREFIXES.some(
    (prefix) => target.startsWith(prefix) && target.length > prefix.length,
  );
}

function isSafeWriteTarget(raw: string, target: string, worktree: string): boolean {
  if (target === "/dev/null") return true;
  if (!raw || hasUnresolvedPathSyntax(raw)) return false;
  if (TEMP_ABSOLUTE_PREFIXES.some((prefix) => target.startsWith(prefix))) return true;
  return within(worktree, target);
}

// ---------------------------------------------------------------------------
// SQL

/** Dialecto del cliente SQL, para no confundir operadores con comentarios. */
export type SqlDialect = "postgres" | "mysql" | "sqlite" | "generic";

function sqlDialectFor(command: string): SqlDialect {
  if (command === "mysql" || command === "mariadb") return "mysql";
  if (command === "psql" || command === "cockroach") return "postgres";
  if (command === "sqlite3" || command === "duckdb") return "sqlite";
  return "generic";
}

/**
 * Quita comentarios SQL. El dialecto importa: PostgreSQL usa `#` como
 * operador (no como comentario) y MySQL solo reconoce `--` si le sigue un
 * espacio o un carácter de control. Tratarlos como comentario en todos los
 * dialectos dejaba pasar un `DROP`/`DELETE` escrito a continuación.
 */
export function stripSqlComments(text: string, dialect: SqlDialect = "generic"): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === "'" || char === '"' || char === "`") {
      const start = index++;
      while (index < text.length) {
        if (text[index] === "\\") { index += 2; continue; }
        if (text[index++] === char) {
          if (text[index] === char) { index += 1; continue; }
          break;
        }
      }
      out += text.slice(start, index);
      continue;
    }
    if (char === "-" && text[index + 1] === "-") {
      // En MySQL `--` solo abre comentario si va seguido de un espacio (o del
      // final). Sin ese requisito, `--DROP TABLE x` deja de ser comentario y
      // el DROP debe verse.
      const next = text[index + 2];
      const mysqlComment = dialect !== "mysql" || next === undefined || /\s/.test(next);
      if (!mysqlComment) {
        out += char;
        index += 1;
        continue;
      }
      const end = text.indexOf("\n", index + 2);
      index = end < 0 ? text.length : end;
      out += " ";
      continue;
    }
    if (char === "#" && dialect === "mysql" && (index === 0 || /\s/.test(text[index - 1]!))) {
      const end = text.indexOf("\n", index + 1);
      index = end < 0 ? text.length : end;
      out += " ";
      continue;
    }
    if (char === "/" && text[index + 1] === "*") {
      const start = index;
      // MySQL (`/*! … */`, con prefijo de versión opcional) y MariaDB
      // (`/*M! … */`) ejecutan el contenido del comentario. Quitarlo antes de
      // buscar SQL destructivo dejaba pasar `/*! DROP TABLE x */`.
      const mysqlExecutable = text[start + 2] === "!";
      const mariadbExecutable = text[start + 2] === "M" && text[start + 3] === "!";
      const executable = mysqlExecutable || mariadbExecutable;
      index += 2;
      let depth = 1;
      while (index < text.length && depth > 0) {
        if (text[index] === "/" && text[index + 1] === "*") {
          depth += 1;
          index += 2;
          continue;
        }
        if (text[index] === "*" && text[index + 1] === "/") {
          depth -= 1;
          index += 2;
          continue;
        }
        index += 1;
      }
      if (executable) {
        const innerStart = start + (mysqlExecutable ? 3 : 4);
        // El prefijo numérico de versión (`/*!50700 … */`) no es SQL.
        const inner = text.slice(innerStart, Math.max(innerStart, index - 2)).replace(/^\d{5,6}/, " ");
        out += ` ${inner} `;
      } else {
        out += " ";
      }
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

/** Devuelve el resumen del primer SQL destructivo, ya sin comentarios. */
export function destructiveSqlSummary(text: string, dialect: SqlDialect = "generic"): string | null {
  // WHERE en un literal o identificador no restringe un DELETE. Los comentarios
  // se quitan después de reconocer las comillas para no truncar strings SQL.
  const clean = stripSqlComments(text, dialect).replace(/'(?:''|\\.|[^'\\])*'|"(?:""|\\.|[^"\\])*"|`(?:``|[^`])*`/g, " ");
  if (/\bDROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX|VIEW|SEQUENCE|FUNCTION|PROCEDURE|TYPE|TRIGGER)\b/i.test(clean)) {
    return "sentencia DROP destructiva";
  }
  if (/\bALTER\s+TABLE\b[^;]*\bDROP\s+(?:COLUMN|CONSTRAINT)\b/i.test(clean)) {
    return "ALTER TABLE ... DROP destructiva";
  }
  if (/\bTRUNCATE\b/i.test(clean)) return "sentencia TRUNCATE destructiva";
  for (const statement of clean.split(";")) {
    let nesting = 0;
    let deleteDepth: number | undefined;
    let restricted = false;
    for (const token of statement.match(/\(|\)|\bDELETE\s+FROM\b|\bWHERE\b/gi) ?? []) {
      if (token === "(") nesting += 1;
      else if (token === ")") {
        if (deleteDepth !== undefined && nesting === deleteDepth) {
          if (!restricted) return "DELETE FROM sin WHERE";
          deleteDepth = undefined;
        }
        nesting -= 1;
      } else if (/^DELETE/i.test(token)) {
        if (deleteDepth !== undefined && !restricted) return "DELETE FROM sin WHERE";
        deleteDepth = nesting;
        restricted = false;
      } else if (nesting === deleteDepth) restricted = true;
    }
    if (deleteDepth !== undefined && !restricted) return "DELETE FROM sin WHERE";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Coincidencia de no_tocar

function globVariants(pattern: string): string[] {
  const normalized = stripTrailingSlash(normalizeSlashes(pattern.replace(/^\.\//, "")));
  const variants = new Set<string>([normalized]);
  if (normalized.endsWith("/**")) variants.add(normalized.slice(0, -3));
  if (!/[*?]/.test(normalized)) variants.add(`${normalized}/**`);
  return [...variants].filter(Boolean);
}

function matchesProtectedPattern(pattern: string, relPath: string, absolutePath: string, home: string): boolean {
  if (!pattern || pattern.startsWith("!")) return false;
  const expanded = expandHome(normalizeSlashes(pattern), home);
  const subject = isAbsolute(expanded) ? normalizeSlashes(absolutePath) : relPath;
  return globVariants(expanded).some((variant) => matchesGlob(variant, subject));
}

function protectedGlobs(ctx: GraveContext): string[] {
  return [...GUARD_ALWAYS_NO_TOCAR, ...(ctx.noTocar ?? [])];
}

function protectedPath(
  target: string,
  worktree: string,
  home: string,
  patterns: readonly string[],
  protectedPaths: readonly string[] = [],
): boolean {
  if (protectedPaths.some((path) => within(resolve(path), target))) return true;
  const sensitiveRoots = [join(home, ".ssh"), join(home, ".gnupg"), join(home, ".config", "opencode")];
  if (sensitiveRoots.some((root) => within(root, target))) return true;
  const rel = within(worktree, target) ? relativeToWorktree(target, worktree) : null;
  return patterns.some((pattern) => matchesProtectedPattern(pattern, rel ?? normalizeSlashes(target), target, home));
}

/**
 * Convierte un glob de shell simple en regex para comparar nombres concretos.
 * `*` y `?` no cruzan `/` y `**\/` equivale a «cero o más directorios», igual
 * que en `paths.ts`: sin esto, `*\/.env*` no alcanzaba el `.env` de un
 * subdirectorio y se permitía leer/escribir secretos con un glob normal.
 * `crossDirectories` conserva la comparación laxa (`*` → `.*`) para las rutas
 * protegidas del guardia, donde interesa fallar cerrado.
 */
function globTokenRegex(token: string, crossDirectories = false): RegExp | null {
  const normalized = normalizeSlashes(token);
  if (!hasGlobMagic(normalized)) return null;
  let pattern = "^";
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]!;
    if (char === "*") {
      if (crossDirectories) {
        pattern += ".*";
        continue;
      }
      if (normalized[index + 1] === "*") {
        index += 1;
        if (normalized[index + 1] === "/") {
          index += 1;
          pattern += "(?:.*/)?";
        } else {
          pattern += ".*";
        }
        continue;
      }
      pattern += "[^/]*";
      continue;
    }
    if (char === "?") {
      pattern += crossDirectories ? "." : "[^/]";
      continue;
    }
    if (char === "[") {
      const close = normalized.indexOf("]", index + 1);
      if (close > index + 1) {
        const cls = normalized.slice(index + 1, close);
        pattern += `[${cls.startsWith("!") ? `^${cls.slice(1)}` : cls}]`;
        index = close;
        continue;
      }
      pattern += "\\[";
      continue;
    }
    pattern += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  try {
    return new RegExp(`${pattern}$`);
  } catch {
    return null;
  }
}

/** Quita `./`, colapsa `.` y `..` sobre segmentos literales y unifica barras. */
function normalizeGlobSegments(glob: string): string {
  const normalized = normalizeSlashes(glob);
  const absolute = normalized.startsWith("/");
  const segments = normalized.split("/");
  const out: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === ".." && out.length > 0 && !hasGlobMagic(out[out.length - 1]!)) {
      out.pop();
      continue;
    }
    out.push(segment);
  }
  const joined = out.join("/");
  return absolute ? `/${joined}` : joined;
}

function concreteGlobName(glob: string, filler: string): string {
  return glob
    .replace(/\[([^\]]*)\]/g, (_match, cls: string) => {
      if (cls.startsWith("!") || cls.startsWith("^")) return filler.charAt(0);
      return cls.replace(/-/g, "").charAt(0) || filler.charAt(0);
    })
    .replace(/\*/g, filler)
    .replace(/\?/g, filler.charAt(0));
}

/**
 * Nombres concretos que designa un glob protegido. Sin tocar disco, un comando
 * con comodines (`cat .env*`) se compara con estas muestras para no permitir
 * una lectura de secretos solo porque el patrón no coincide literalmente. Cada
 * muestra se duplica con prefijo de directorio: `*\/.env*` alcanza un `.env`
 * de un subdirectorio y antes no se detectaba.
 */
function protectedSamples(pattern: string, home: string): string[] {
  const expanded = normalizeGlobSegments(expandHome(normalizeSlashes(pattern), home));
  const samples = new Set<string>();
  const add = (value: string) => {
    if (!value) return;
    samples.add(value);
    const base = basename(value);
    if (base) samples.add(base);
    const relative = value.replace(/^(?:\.\.\/)+/, "").replace(/^\//, "");
    samples.add(`x/${relative}`);
    samples.add(`x/y/${relative}`);
  };
  add(concreteGlobName(expanded, "x"));
  // El comodín también puede ser vacío (`**/*.pem` designa `.pem`): sin esta
  // muestra, un glob como `.????` alcanzaba `.pem`/`.key` sin coincidir con
  // ninguna muestra de relleno.
  const empty = concreteGlobName(expanded, "");
  if (empty && empty !== expanded) add(empty);
  // `.env.*` designa `.env.local`, `.env.production`…: se añaden las formas
  // idiomáticas para no depender del relleno concreto del comodín.
  if (expanded.includes(".env")) {
    add(concreteGlobName(expanded, ".local"));
    add(".env.local");
    add(".env.production");
  }
  return [...samples];
}

/** Nombres concretos que puede expandir un glob del comando. */
function globWitnesses(glob: string, filler: string): string[] {
  const normalized = normalizeGlobSegments(glob);
  const variants = new Set<string>([normalized, `x/${normalized}`]);
  if (normalized.includes("**/")) {
    variants.add(normalized.replace(/\*\*\//g, ""));
    variants.add(normalized.replace(/\*\*\//g, "x/"));
  }
  const out = new Set<string>();
  for (const variant of variants) {
    const witness = concreteGlobName(variant, filler);
    if (witness) out.add(witness);
  }
  return [...out];
}

/**
 * Formas de un glob del comando que designan los mismos nombres concretos:
 * `../.env*`, `./x/../.env*` y su forma normalizada; y, para un glob absoluto
 * (`/home/tester/.???`, `~/docs/.env*`), sus sufijos sin los directorios
 * iniciales, para poder compararlos con las muestras relativas de los patrones
 * protegidos. Sin esto `cat /home/tester/.???` alcanzaba el `.env` del home.
 */
function commandGlobVariants(raw: string, home: string): string[] {
  const expanded = normalizeGlobSegments(expandHome(normalizeSlashes(raw), home));
  const variants = new Set<string>([expandHome(normalizeSlashes(raw), home), expanded]);
  const add = (value: string) => {
    if (!value) return;
    variants.add(value);
    const stripped = value.replace(/^(?:\.\.\/)+/, "");
    if (stripped) variants.add(stripped);
  };
  add(expanded);
  if (expanded.startsWith("/")) {
    const segments = expanded.split("/").filter((segment) => segment.length > 0);
    for (let index = 1; index < segments.length; index += 1) {
      const tail = segments.slice(index).join("/");
      // Un sufijo que solo son comodines (`/tmp/*` → `*`) no designa un nombre
      // concreto (`*` no alcanza archivos ocultos en bash) y denegaría trabajo
      // normal (`ls /tmp/*`).
      if (/^[*?\[\]]+$/.test(tail)) continue;
      add(tail);
    }
  }
  return [...variants];
}

function globCouldTouchProtected(raw: string, patterns: readonly string[], home: string): boolean {
  // Solo se descartan los comodines realmente puros (`*`, `***`, `?`): no tienen
  // ningún carácter literal con el que designar un nombre protegido concreto.
  // Un glob como `.???` o `.*` tampoco tiene alfanuméricos, pero bash sí lo
  // expande a `.env`/`.env.local` (empieza por punto explícito), así que debe
  // compararse con las muestras protegidas.
  if (!/[*?[]/.test(raw)) return false; // los literales ya pasan por protectedPath
  if (/^[*?\[\]]+$/.test(raw)) return false;
  const commandGlob = expandHome(normalizeSlashes(raw), home);
  const regexes: RegExp[] = [];
  for (const variant of commandGlobVariants(raw, home)) {
    const regex = globTokenRegex(variant);
    if (regex) regexes.push(regex);
  }
  if (regexes.length === 0) return false;
  // Raíces sensibles del home que no son globs del contrato (`~/.ssh`,
  // `~/.gnupg`, `~/.config/opencode`): un glob del comando puede alcanzarlas.
  const sensitiveSamples = [".ssh/x", ".gnupg/x", ".config/opencode/x"].flatMap((sample) => [
    sample,
    `x/${sample}`,
    `x/y/${sample}`,
  ]);
  if (sensitiveSamples.some((sample) => regexes.some((regex) => regex.test(sample)))) return true;
  const witnesses = [...globWitnesses(commandGlob, "x"), ...globWitnesses(commandGlob, ".local")];
  return patterns.some((pattern) => {
    if (!pattern || pattern.startsWith("!")) return false;
    const expanded = expandHome(normalizeSlashes(pattern), home);
    return globVariants(expanded).some((variant) => {
      // El comando puede expandir un nombre protegido concreto…
      if (protectedSamples(variant, home).some((sample) => regexes.some((regex) => regex.test(sample)))) {
        return true;
      }
      // …o lo que expande el comando cae dentro del patrón protegido.
      return witnesses.some((witness) => matchesGlob(variant, witness));
    });
  });
}

function isNoTocarCandidate(token: string): boolean {
  // Cualquier token no-flag puede ser una ruta: los nombres simples también
  // están sujetos a los globs del contrato (`noTocar: ["protected-file"]`).
  // Los tokens con sustitución (`$(pwd)/.env`) también se revisan: el sufijo
  // sigue siendo una ruta y es un bypass habitual.
  return Boolean(token) && !token.startsWith("-") && !token.startsWith(OP_PREFIX);
}

function tokenCandidates(token: string): string[] {
  const out = [token];
  const equals = token.indexOf("=");
  if (equals > 0 && equals < token.length - 1) out.push(token.slice(equals + 1));
  // Valor pegado de una opción corta (`xargs -a.env`, `grep -f.env`): el token
  // empieza por `-` y no se considera candidato, pero su valor sí puede ser un
  // archivo protegido. Se añade el resto tras la letra sin afectar a opciones
  // agrupadas inocuas (`-rf`, `-n5`).
  const shortAttached = /^-([A-Za-z])(.+)$/.exec(token);
  if (shortAttached) out.push(shortAttached[2]!);
  // Sintaxis de revisión de git (`git show HEAD:.env`, `git cat-file -p :.env`):
  // la ruta protegida va detrás de los dos puntos y no coincide con el glob.
  const revision = /^[^:/]*:(.+)$/.exec(token);
  if (revision && revision[1] && !revision[1].startsWith("//")) out.push(revision[1]);
  // Datos leídos de un archivo: `curl -d @.env`, `-F file=@.env`,
  // `wget --post-file` (valor separado). El `@` denota el archivo y el resto
  // es la ruta protegida que hay que revisar.
  const at = token.indexOf("@");
  if (at >= 0 && at < token.length - 1) {
    // `curl -F 'file=@.env;type=text/plain'`: el `;` abre parámetros del
    // formulario, no forma parte de la ruta.
    out.push(token.slice(at + 1).split(";")[0]!);
  }
  return out;
}

const NESTED_MARKER = /__(?:SUBSTITUTION|SUBSHELL)__\d+/g;

/** Sustituye marcadores internos por un segmento genérico para comparar el sufijo. */
function materializeMarkers(value: string): string {
  return value.replace(NESTED_MARKER, "x");
}

/**
 * Expande llaves simples `{a,b}` de forma acotada. El shell las expande antes
 * de ejecutar; sin esto, `cat .env{,.local}` esquivaría los globs de no_tocar.
 * Las llaves con rango (`{1..3}`) se dejan literales: las escrituras y
 * borrados ya se bloquean por `hasUnresolvedPathSyntax`.
 */
function braceExpansion(value: string, limit = 32): { variants: string[]; truncated: boolean } {
  // Expansión recursiva con el grupo de llaves más externo primero (el orden de
  // bash): las llaves anidadas (`{rm,-rf,{src,dist}}`) y las concatenadas
  // (`{rm,-rf,src}{,}`) producen la misma lista de palabras que el shell. Las
  // alternativas vacías se conservan aquí; en posición de comando se descartan
  // porque bash no ejecuta palabras vacías.
  let truncated = false;
  const expand = (input: string, out: string[]): void => {
    for (let start = 0; start < input.length; start += 1) {
      if (input[start] !== "{") continue;
      let depth = 0;
      let end = -1;
      for (let index = start; index < input.length; index += 1) {
        if (input[index] === "{") depth += 1;
        else if (input[index] === "}") {
          depth -= 1;
          if (depth === 0) {
            end = index;
            break;
          }
        }
      }
      if (end < 0) break;
      const inner = input.slice(start + 1, end);
      const options: string[] = [];
      let innerDepth = 0;
      let last = 0;
      for (let index = 0; index < inner.length; index += 1) {
        const char = inner[index]!;
        if (char === "{") innerDepth += 1;
        else if (char === "}") innerDepth -= 1;
        else if (char === "," && innerDepth === 0) {
          options.push(inner.slice(last, index));
          last = index + 1;
        }
      }
      options.push(inner.slice(last));
      if (options.length < 2) {
        // Rango (`{1..3}`) o llave literal: se deja intacta y se sigue buscando
        // otro grupo con alternativas.
        start = end;
        continue;
      }
      const prefix = input.slice(0, start);
      const suffix = input.slice(end + 1);
      for (const option of options) {
        expand(prefix + option + suffix, out);
        if (out.length >= limit) {
          truncated = true;
          return;
        }
      }
      return;
    }
    out.push(input);
  };
  const out: string[] = [];
  expand(value, out);
  return { variants: out, truncated };
}

function braceVariants(value: string, limit = 32): string[] {
  return braceExpansion(value, limit).variants;
}

/**
 * Expansión de llaves en posición de comando: bash convierte `{rm,-rf,src}`
 * en `rm -rf src` antes de ejecutar. El tokenizador no expande llaves, así que
 * sin esto el token queda como un comando desconocido y su argv no se
 * clasifica. Se admiten alternativas vacías, llaves anidadas y concatenadas;
 * los grupos con `$` o sin comas (rangos) se dejan como texto literal.
 */
function commandBraceWords(token: string): { words: string[]; truncated: boolean } | null {
  // Cualquier grupo con alternativas (`{,rm}`, `{rm,-rf,{src,dist}}`,
  // `{rm,-rf,src}{,}`) produce palabras antes de ejecutar. Se descartan las
  // alternativas vacías (`{,rm}` → `rm`) y una expansión que no cambia el
  // token no se considera llave. Si la expansión supera el tope, se devuelve
  // `truncated` para que el llamador falle cerrado en vez de analizar solo un
  // prefijo de las palabras.
  if (token.includes("$") || !/\{[^{}]*,[^{}]*\}/.test(token)) return null;
  const expansion = braceExpansion(token);
  const words = expansion.variants.filter((word) => word.length > 0);
  // `{,}`, `{,,}` o `{,}{,}` producen solo palabras vacías: bash las elimina y
  // usa el token siguiente como comando. Se devuelve una lista vacía para que
  // `evaluate` reevalúe con el resto del argv en vez de dejar `{,}` como un
  // comando desconocido (que ocultaría `{,} rm -rf src`).
  if (words.length === 1 && words[0] === token) return null;
  return { words, truncated: expansion.truncated };
}

/** Literales de cadena de un fragmento de código (comillas simples, dobles o backticks). */
function stringLiterals(code: string): string[] {
  const out: string[] = [];
  const regex = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
  for (const match of code.matchAll(regex)) out.push(match[2]!);
  return out;
}

/** Rutas concretas que puede representar un token (llaves expandidas y sufijo tras `$()`). */
function noTocarCandidates(raw: string): string[] {
  const out = new Set<string>();
  for (const variant of braceVariants(raw)) out.add(materializeMarkers(variant));
  return [...out];
}

export interface PatchPath {
  mode: "write" | "delete";
  path: string;
}

/**
 * Extrae rutas de un parche `*** Begin Patch / *** Update File: …`. Tolera que
 * el parche llegue en una sola línea (array de Codex) insertando separadores
 * antes de cada marcador.
 */
export function parsePatchPaths(patch: string): PatchPath[] {
  const normalized = patch.replace(/\s+\*\*\* (?=(?:Add|Update|Delete) File:|Move to:)/g, "\n*** ");
  const paths: PatchPath[] = [];
  let current: string | null = null;
  for (const line of normalized.split(/\r?\n/)) {
    const fileMatch = /^\s*\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$/.exec(line);
    if (fileMatch) {
      current = fileMatch[2]!.replace(/\s+\*\*\*.*$/, "").trim();
      paths.push({ mode: fileMatch[1] === "Delete" ? "delete" : "write", path: current });
      continue;
    }
    const moveMatch = /^\s*\*\*\* Move to:\s*(.+?)\s*$/.exec(line);
    if (moveMatch) {
      // Un move borra el origen y escribe el destino: ambos deben clasificarse.
      if (current !== null) paths.push({ mode: "delete", path: current });
      current = moveMatch[1]!.replace(/\s+\*\*\*.*$/, "").trim();
      paths.push({ mode: "write", path: current });
    }
  }
  return paths;
}

// ---------------------------------------------------------------------------
// Tokenizador de shell

function findClosing(script: string, start: number, open: string, close: string): number {
  let depth = 1;
  let index = start;
  let quote: string | null = null;
  while (index < script.length) {
    const char = script[index]!;
    if (quote) {
      if (char === "\\" && quote === '"') {
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      index += 1;
      continue;
    }
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === open) depth += 1;
    if (char === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return -1;
}

function findBacktickEnd(script: string, start: number): number {
  let index = start;
  while (index < script.length) {
    if (script[index] === "\\") {
      index += 2;
      continue;
    }
    if (script[index] === "`") return index;
    index += 1;
  }
  return -1;
}

interface ShellSplit {
  simples: SimpleCommand[];
  /** Marcador de sustitución/subshell → script interno (se analiza en orden). */
  nested: Map<string, string>;
  definesFunction: boolean;
}

function startsShellParameterExpansion(script: string, index: number): boolean {
  return script[index] === "$" && /[A-Za-z_0-9{*@#$?!-]/.test(script[index + 1] ?? "");
}

function hasExpandingHeredoc(content: string): boolean {
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index];
    const next = content[index + 1];
    if (char === "\\") {
      if (next === "\n") return true;
      index += 1;
    } else if (char === "`" || (char === "$" && (next === "(" || startsShellParameterExpansion(content, index)))) {
      return true;
    }
  }
  return false;
}

/**
 * Decodifica un escape ANSI-C de `$'…'` (`\x5c`, `\101`, `\n`, `\u…`). Sin
 * esto, `psql -c $'\x5c! …'` no se reconocía como `\!` y la meta-orden de base
 * de datos quedaba oculta. Los escapes desconocidos se conservan literales,
 * como hace bash.
 */
function decodeAnsiCEscape(script: string, index: number): { text: string; next: number } {
  const char = script[index + 1];
  if (char === undefined) return { text: "\\", next: index + 1 };
  const simple: Record<string, string> = {
    a: "\x07",
    b: "\b",
    e: "\x1b",
    E: "\x1b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
    "\\": "\\",
    "'": "'",
    '"': '"',
    "?": "?",
  };
  if (char === "x") {
    const hex = /^[0-9A-Fa-f]{1,2}/.exec(script.slice(index + 2))?.[0];
    if (hex) return { text: String.fromCharCode(parseInt(hex, 16)), next: index + 2 + hex.length };
  }
  if (char === "u" || char === "U") {
    const max = char === "u" ? 4 : 8;
    const hex = new RegExp(`^[0-9A-Fa-f]{1,${max}}`).exec(script.slice(index + 2))?.[0];
    if (hex) return { text: String.fromCodePoint(parseInt(hex, 16)), next: index + 2 + hex.length };
  }
  if (/[0-7]/.test(char)) {
    const octal = /^[0-7]{1,3}/.exec(script.slice(index + 1))![0];
    return { text: String.fromCharCode(parseInt(octal, 8) & 0xff), next: index + 1 + octal.length };
  }
  if (char === "c" && script[index + 2] !== undefined) {
    return { text: String.fromCharCode(script.charCodeAt(index + 2) & 0x1f), next: index + 3 };
  }
  return { text: `\\${char}`, next: index + 2 };
}

/**
 * Decodifica los escapes C que `printf`/`echo -e` interpretan (`\x44`, `\101`,
 * `\n`…) en el texto que un productor envía a un cliente SQL. Sin esto,
 * `printf '\x44ROP TABLE t' | psql` ocultaba una sentencia destructiva.
 */
function decodePrintfEscapes(text: string): string {
  let output = "";
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== "\\") {
      output += text[index];
      continue;
    }
    const decoded = decodeAnsiCEscape(text, index);
    output += decoded.text;
    index = decoded.next - 1;
  }
  return output;
}

function pushSegment(simples: SimpleCommand[], argv: string[], redirects: Redirect[], connector: SimpleCommand["connector"]): void {
  if (argv.length === 0 && redirects.length === 0) return;
  simples.push({ argv, redirects, connector });
}

function splitShell(script: string): ShellSplit {
  const simples: SimpleCommand[] = [];
  const nested = new Map<string, string>();
  const heredocs = new Map<string, { content: string; expands: boolean }>();
  const quotedTokens = new WeakMap<string[], Set<number>>();
  const expandedTokens = new WeakMap<string[], Set<number>>();
  let nestedSequence = 0;
  const addNested = (code: string, subshell = false): string => {
    const marker = `${subshell ? SUBSHELL : SUBSTITUTION}${nestedSequence}`;
    nestedSequence += 1;
    nested.set(marker, code);
    return marker;
  };
  let argv: string[] = [];
  let current = "";
  let hasCurrent = false;
  let currentQuoted = false;
  let currentExpands = false;
  let definesFunction = false;
  let connector: SimpleCommand["connector"] = "start";
  let index = 0;

  const flushToken = () => {
    if (hasCurrent) {
      if (currentQuoted) {
        const quoted = quotedTokens.get(argv) ?? new Set<number>();
        quoted.add(argv.length);
        quotedTokens.set(argv, quoted);
      }
      if (currentExpands) {
        const expanded = expandedTokens.get(argv) ?? new Set<number>();
        expanded.add(argv.length);
        expandedTokens.set(argv, expanded);
      }
      argv.push(current);
      current = "";
      hasCurrent = false;
      currentQuoted = false;
      currentExpands = false;
    }
  };
  const flushSegment = (next: SimpleCommand["connector"]) => {
    flushToken();
    // Los redirects se extraen después, del argv con marcadores.
    pushSegment(simples, argv, [], connector);
    argv = [];
    connector = next;
  };
  const append = (text: string) => {
    current += text;
    hasCurrent = true;
  };

  while (index < script.length) {
    const char = script[index]!;

    if (char === "\\") {
      const next = script[index + 1];
      if (next === "\n") {
        index += 2;
        continue;
      }
      if (next !== undefined) {
        currentQuoted = true;
        append(next);
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }

    if (char === "'") {
      currentQuoted = true;
      const end = script.indexOf("'", index + 1);
      const chunk = end >= 0 ? script.slice(index + 1, end) : script.slice(index + 1);
      append(chunk);
      index = end >= 0 ? end + 1 : script.length;
      continue;
    }

    if (char === '"') {
      currentQuoted = true;
      index += 1;
      while (index < script.length) {
        const inner = script[index]!;
        if (inner === "\\") {
          const next = script[index + 1];
          if (next === "\n") {
            // Dentro de comillas dobles bash también elimina la continuación
            // de línea (`"r\<salto>m"` es `rm`). Conservarla ocultaba el
            // ejecutable o el subcomando real.
            index += 2;
            continue;
          }
          if (next !== undefined && (next === '"' || next === "\\" || next === "$" || next === "`")) {
            append(next);
            index += 2;
            continue;
          }
          append("\\");
          index += 1;
          continue;
        }
        if (inner === '"') {
          index += 1;
          break;
        }
        if (inner === "$" && script[index + 1] === "(") {
          const end = findClosing(script, index + 2, "(", ")");
          if (end >= 0) {
            append(addNested(script.slice(index + 2, end)));
            index = end + 1;
            continue;
          }
        }
        if (inner === "`") {
          const end = findBacktickEnd(script, index + 1);
          if (end >= 0) {
            append(addNested(script.slice(index + 1, end)));
            index = end + 1;
            continue;
          }
        }
        currentExpands ||= startsShellParameterExpansion(script, index);
        append(inner);
        index += 1;
      }
      hasCurrent = true;
      continue;
    }

    if (char === "$" && (script[index + 1] === "'" || script[index + 1] === '"')) {
      // `$'…'` (ANSI-C) y `$"…"` (locale) son entrecomillado: el `$` no forma
      // parte del valor. Sin esto, `cat $'.env'` quedaba como `$.env` y
      // esquivaba no_tocar. En `$'…'` se decodifican los escapes ANSI-C.
      const quote = script[index + 1]!;
      if (quote === '"') {
        // `$"…"` es una cadena entre comillas dobles normales (el `$` solo pide
        // traducción de locale): se deja que la rama de comillas dobles la lea.
        index += 1;
        continue;
      }
      currentQuoted = true;
      index += 2;
      while (index < script.length) {
        const inner = script[index]!;
        if (inner === "\\") {
          const decoded = decodeAnsiCEscape(script, index);
          append(decoded.text);
          index = decoded.next;
          continue;
        }
        if (inner === "'") {
          index += 1;
          break;
        }
        append(inner);
        index += 1;
      }
      hasCurrent = true;
      continue;
    }

    if (char === "$" && script[index + 1] === "(") {
      const end = findClosing(script, index + 2, "(", ")");
      if (end >= 0) {
        append(addNested(script.slice(index + 2, end)));
        index = end + 1;
        continue;
      }
    }

    if (char === "`") {
      const end = findBacktickEnd(script, index + 1);
      if (end >= 0) {
        append(addNested(script.slice(index + 1, end)));
        index = end + 1;
        continue;
      }
    }

    if (char === "\n") {
      flushToken();
      // El cuerpo de un heredoc pertenece al comando que abre <<, no son
      // comandos independientes. Conservamos su texto para SQL y sustituciones.
      let after = index + 1;
      for (const pendingArgv of [...simples.map((simple) => simple.argv), argv]) {
        for (let tokenIndex = 0; tokenIndex < pendingArgv.length; tokenIndex += 1) {
          const op = pendingArgv[tokenIndex]!;
          if (!op.startsWith(OP_PREFIX) || !/^\d*<<-?$/.test(op.slice(OP_PREFIX.length))) continue;
          const delimiter = pendingArgv[tokenIndex + 1];
          if (delimiter === undefined || heredocs.has(delimiter)) continue;
          const start = after;
          let end = script.length;
          while (after < script.length) {
            const newline = script.indexOf("\n", after);
            const lineEnd = newline < 0 ? script.length : newline;
            const line = script.slice(after, lineEnd).replace(op.endsWith("-") ? /^\t+/ : /^$/, "");
            if (line === delimiter) {
              end = after;
              after = newline < 0 ? script.length : newline + 1;
              break;
            }
            after = newline < 0 ? script.length : newline + 1;
          }
          const marker = `__HEREDOC__${heredocs.size}`;
          heredocs.set(marker, { content: script.slice(start, end), expands: !quotedTokens.get(pendingArgv)?.has(tokenIndex + 1) });
          pendingArgv[tokenIndex + 1] = marker;
        }
      }
      flushSegment(";");
      index = after;
      continue;
    }

    if (char === "&") {
      if (script[index + 1] === "&") {
        flushSegment("&&");
        index += 2;
        continue;
      }
      if (script[index + 1] === ">") {
        flushToken();
        const op = script[index + 2] === ">" ? "&>>" : "&>";
        argv.push(`${OP_PREFIX}${op}`);
        index += op.length;
        continue;
      }
      flushSegment("&");
      index += 1;
      continue;
    }

    if (char === "|") {
      if (script[index + 1] === "|") {
        flushSegment("||");
        index += 2;
        continue;
      }
      // `|&` también entuba stderr.
      flushSegment("|");
      index += script[index + 1] === "&" ? 2 : 1;
      continue;
    }

    if (char === ";") {
      flushSegment(";");
      index += 1;
      continue;
    }

    if (char === "(" && script[index + 1] === ")") {
      // `f(){ …; }` define una función: el nombre no se ejecuta y el cuerpo son
      // comandos normales. Sin esto, `f()` se leía como un subshell vacío y el
      // `{` pegado al token ocultaba todo el cuerpo (`f__SUBSHELL__0{…`).
      definesFunction = true;
      flushSegment(";");
      index += 2;
      continue;
    }

    if (char === "(") {
      // Subshell real `( … )`: se analiza aislada y en su posición, para que su
      // `cd` no se filtre al shell padre y el cwd padre se respete.
      const end = findClosing(script, index + 1, "(", ")");
      if (end >= 0) {
        append(addNested(script.slice(index + 1, end), true));
        index = end + 1;
        continue;
      }
      flushSegment(";");
      index += 1;
      continue;
    }

    if (char === ")") {
      flushSegment(";");
      index += 1;
      continue;
    }

    if (
      (char === "{" || char === "}") &&
      !hasCurrent &&
      (index + 1 >= script.length || /[\s;\n]/.test(script[index + 1]!))
    ) {
      // Grupo de llaves `{ …; }`: las llaves son separadores, no ejecutables.
      flushSegment(";");
      index += 1;
      continue;
    }

    if (char === "#" && !hasCurrent && (index === 0 || /\s/.test(script[index - 1]!))) {
      const end = script.indexOf("\n", index);
      index = end < 0 ? script.length : end;
      continue;
    }

    if (char === ">" || char === "<") {
      if (script[index + 1] === "(") {
        // Sustitución de proceso: se analiza el comando interno en su posición.
        const end = findClosing(script, index + 2, "(", ")");
        if (end >= 0) {
          append(addNested(script.slice(index + 2, end)));
          index = end + 1;
          continue;
        }
      }
      // El descriptor es el token numérico sin comillas pegado al operador.
      // Leerlo aquí también cubre un descriptor unido por continuación de línea.
      const fd = !currentQuoted && /^\d+$/.test(current) ? current : "";
      if (fd) {
        current = "";
        hasCurrent = false;
      } else flushToken();
      let op: string = char;
      const next = script[index + 1];
      if (char === ">") {
        if (next === ">") op = ">>";
        else if (next === "|") op = ">|";
        else if (next === "&") op = ">&";
        else if (next === "<") op = "<>";
      } else if (next === "<") {
        op = script[index + 2] === "<" ? "<<<" : script[index + 2] === "-" ? "<<-" : "<<";
      } else if (next === ">") {
        op = "<>";
      } else if (next === "&") {
        op = "<&";
      }
      argv.push(`${OP_PREFIX}${fd}${op}`);
      index += op.length;
      continue;
    }

    if (/\s/.test(char)) {
      flushToken();
      index += 1;
      continue;
    }

    currentExpands ||= startsShellParameterExpansion(script, index);
    append(char);
    index += 1;
  }

  flushToken();
  pushSegment(simples, argv, [], connector);

  // Extrae redirects de los marcadores y deja argv limpio.
  const cleaned: SimpleCommand[] = simples.map((simple) => {
    const cleanArgv: string[] = [];
    const redirects: Redirect[] = [];
    const expanded = expandedTokens.get(simple.argv);
    const expandedArguments = new Set<string>();
    for (let i = 0; i < simple.argv.length; i += 1) {
      const token = simple.argv[i]!;
      if (token.startsWith(OP_PREFIX)) {
        const target = simple.argv[i + 1];
        if (target !== undefined && !target.startsWith(OP_PREFIX)) {
          redirects.push({ op: token.slice(OP_PREFIX.length), target, expands: expanded?.has(i + 1), ...heredocs.get(target) });
          i += 1;
        }
        continue;
      }
      cleanArgv.push(token);
      if (expanded?.has(i)) expandedArguments.add(token);
    }
    return { ...simple, argv: cleanArgv, redirects, expandedArguments };
  });

  definesFunction ||= cleaned.some(({ argv }) =>
    argv.find((token) => token === "function" || !RESERVED_WORDS.has(token)) === "function",
  );
  return { simples: cleaned, nested, definesFunction };
}

// ---------------------------------------------------------------------------
// Parsers de comandos

function withoutLeadingAssignments(argv: string[]): string[] {
  let index = 0;
  while (index < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[index]!)) index += 1;
  return argv.slice(index);
}

/**
 * Variables de entorno de git que apuntan a rutas escribibles. Un
 * `GIT_INDEX_FILE=/fuera/indice git add` modifica un índice fuera del worktree
 * aunque `-C`/`--git-dir` apunten dentro; hay que validarlas como destinos.
 */
const GIT_ENV_PATH_VARS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_SHALLOW_FILE",
  "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_TRACE",
  "GIT_TRACE2",
  "GIT_TRACE2_EVENT",
  "GIT_TRACE2_PERF",
  "GIT_TRACE_PERFORMANCE",
  "GIT_TRACE_SETUP",
  "GIT_TRACE_PACKET",
  "GIT_TRACE_PACK_ACCESS",
  "GIT_TRACE_PACKFILE",
  "GIT_TRACE_CURL",
]);

/** Variables de git cuyo valor es un programa que git ejecuta. */
const GIT_ENV_PROGRAM_VARS = new Set([
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_ASKPASS",
  "GIT_PAGER",
  "GIT_EDITOR",
  "GIT_SEQUENCE_EDITOR",
  "GIT_EXTERNAL_DIFF",
  "GIT_PROXY_COMMAND",
  "GIT_EXEC_PATH",
]);

function isGitTraceVar(name: string): boolean {
  return name.startsWith("GIT_TRACE");
}

/**
 * Asignaciones `GIT_*=` que preceden al comando git (directamente o tras
 * `env`). `withoutLeadingAssignments` las descarta para clasificar el comando,
 * así que se recuperan aquí para validar el destino real.
 */
function leadingGitEnvAssignments(argv: readonly string[]): Array<{ name: string; value: string }> {
  const result: Array<{ name: string; value: string }> = [];
  // El comando real puede venir envuelto (`timeout env GIT_INDEX_FILE=… git
  // add`). En vez de modelar la aridad de cada envoltorio, se inspeccionan
  // todas las asignaciones `GIT_*=` que preceden al ejecutable `git`: una
  // variable de entorno solo puede llegar al proceso por ese prefijo.
  const gitIndex = argv.findIndex(
    (token) => basename(token) === "git" && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token),
  );
  if (gitIndex < 0) return result;
  for (const token of argv.slice(0, gitIndex)) {
    // `env -S 'GIT_INDEX_FILE=/fuera git add'` entrega el prefijo como un único
    // token con espacios; también se descompone.
    for (const part of token.split(/\s+/)) {
      const match = /^(GIT_[A-Za-z0-9_]+)=([\s\S]*)$/.exec(part);
      if (match) result.push({ name: match[1]!, value: match[2]! });
    }
  }
  return result;
}

const WRAPPER_FLAGS_WITH_VALUE = new Set([
  "-n",
  "-c",
  "-p",
  "--adjustment",
  "--priority",
  "-s",
  "-S",
  // `stdbuf -i/-o/-e` (y sus formas largas) llevan un valor separado; sin
  // conocerlo, `stdbuf -o 0 rm -rf src` dejaba `rm` oculto como argumento.
  "-i",
  "-o",
  "-e",
  "--input",
  "--output",
  "--error",
  // `ionice -c/-n/-p/-P/-u/-U`.
  "--class",
  "--classdata",
  "--pid",
  "--pgid",
  "--uid",
]);

/** Opciones con valor separado de `timeout` (las cortas pegadas no consumen). */
const TIMEOUT_VALUE_FLAGS = new Set(["-s", "--signal", "-k", "--kill-after"]);

/** Opciones con valor separado de `xargs` (las cortas pegadas no consumen). */
const XARGS_VALUE_FLAGS = new Set([
  "-I",
  "--replace",
  "-n",
  "--max-args",
  "-P",
  "--max-procs",
  "-s",
  "--max-chars",
  "-d",
  "--delimiter",
  "-L",
  "--max-lines",
  "-E",
  "--eof",
  "-a",
  "--arg-file",
  "-J",
  "--process-slot-var",
]);

/** Opciones con valor de `git submodule`/`git bisect`: su argumento no es el subcomando. */
const GIT_SUBMODULE_VALUE_FLAGS = new Set([
  "-b",
  "--branch",
  "-j",
  "--jobs",
  "--depth",
  "--reference",
  "--name",
  "--path",
]);
const GIT_BISECT_VALUE_FLAGS = new Set(["--term-new", "--term-bad", "--term-old", "--term-good"]);

/**
 * Opciones con valor de `uv/poetry/pipenv run`. Se saltan para no confundir su
 * argumento con el comando real: `uv run --python 3.12 rm -rf src` ejecuta `rm`.
 */
const RUNNER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  uv: new Set([
    "-p",
    "--python",
    "--python-platform",
    "--python-preference",
    "--with",
    "--with-editable",
    "--with-requirements",
    "--env-file",
    "--directory",
    "--project",
    "--config-file",
    "--cache-dir",
    "--refresh-package",
    "--index",
    "--default-index",
    "--index-url",
    "--extra-index-url",
    "--find-links",
    "--index-strategy",
    "--keyring-provider",
    "--resolution",
    "--prerelease",
    "--fork-strategy",
    "--exclude-newer",
    "--link-mode",
    "--group",
    "--no-group",
    "--only-group",
    "--package",
    "--extra",
    "--no-extra",
    "--allow-insecure-host",
    "--color",
    "--build-constraint",
    "--constraint",
    "--override",
    "--no-binary",
    "--only-binary",
    "--no-build-isolation-package",
  ]),
  poetry: new Set(["-C", "--directory", "--project"]),
  pipenv: new Set(["--pypi-mirror", "--python"]),
};

/** Opciones con valor de `taskset`/`chrt`/`unshare`/`chroot`/`systemd-run`. */
const TASKSET_VALUE_FLAGS = new Set(["-c", "--cpu-list"]);
const CHRT_VALUE_FLAGS = new Set([
  "-T",
  "--sched-runtime",
  "-P",
  "--sched-period",
  "-D",
  "--sched-deadline",
  "-p",
  "--pid",
  "--sched-priority",
]);
const UNSHARE_VALUE_FLAGS = new Set([
  "--setgroups",
  "--map-users",
  "--map-groups",
  "--map-auto",
  "--propagation",
]);
const CHROOT_VALUE_FLAGS = new Set(["--userspec", "--groups"]);
const SYSTEMD_RUN_VALUE_FLAGS = new Set([
  "-u",
  "--unit",
  "--description",
  "-p",
  "--property",
  "--slice",
  "--working-directory",
  "--setenv",
  "-E",
  "--uid",
  "--gid",
  "--nice",
  "--on-active",
  "--on-boot",
  "--on-startup",
  "--on-unit-active",
  "--on-unit-inactive",
  "--on-calendar",
  "--timer-property",
  "--path-property",
  "--socket-property",
  "--service-type",
  "--service-user",
  "--host",
  "-H",
  "-M",
  "--machine",
]);

/**
 * Envoltorios que ejecutan el comando que sigue (`prlimit … rm -rf src`,
 * `setpriv … rm -rf src`, `numactl … rm`, `fakeroot rm`, `nsenter -t 1 rm`).
 * Sin pelarlos, el comando real se quedaba como argumento y no se clasificaba.
 * Las opciones con valor separado se modelan; una opción desconocida falla
 * cerrado (opaco) porque no se sabe si consume el token siguiente.
 */
const PRLIMIT_VALUE_FLAGS = new Set(["-p", "--pid", "-o", "--output"]);
const PRLIMIT_BOOLEAN_FLAGS = new Set([
  "-n",
  "--noheadings",
  "-r",
  "--raw",
  "-b",
  "--bytes",
  "-v",
  "--verbose",
  "-h",
  "--help",
  "-V",
  "--version",
]);
const SETPRIV_VALUE_FLAGS = new Set([
  "--reuid",
  "--regid",
  "--ruid",
  "--euid",
  "--rgid",
  "--egid",
  "--groups",
  "--inh-caps",
  "--ambient-caps",
  "--bounding-set",
  "--securebits",
  "--selinux-label",
  "--apparmor-profile",
  "--landlock-access",
  "--landlock-rule",
  "--pdeathsig",
]);
const SETPRIV_BOOLEAN_FLAGS = new Set([
  "--clear-groups",
  "--no-new-privs",
  "--keep-caps",
  "--reset-env",
  "-d",
  "--dump",
  "-h",
  "--help",
  "-V",
  "--version",
]);
const NUMACTL_VALUE_FLAGS = new Set([
  "-i",
  "--interleave",
  "-m",
  "--membind",
  "-N",
  "--cpunodebind",
  "-C",
  "--physcpubind",
  "-p",
  "--preferred",
  "--preferred-many",
  "-L",
  "--length",
  "--offset",
]);
const NUMACTL_BOOLEAN_FLAGS = new Set([
  "-l",
  "--localalloc",
  "-s",
  "--show",
  "-H",
  "--hardware",
  "--shm",
  "--touch",
  "-h",
  "--help",
  "-V",
  "--version",
]);
const FAKEROOT_VALUE_FLAGS = new Set(["-l", "--lib", "--faked", "-s", "--save-file", "-i", "--load-file"]);
const FAKEROOT_BOOLEAN_FLAGS = new Set(["-h", "--help", "-v", "--version"]);
const NSENTER_VALUE_FLAGS = new Set([
  "-t",
  "--target",
  "-S",
  "--setuid",
  "-G",
  "--setgid",
  "-r",
  "--root",
  "-w",
  "--wd",
]);
const NSENTER_BOOLEAN_FLAGS = new Set([
  "-a",
  "--all",
  "-m",
  "--mount",
  "-u",
  "--uts",
  "-i",
  "--ipc",
  "-n",
  "--net",
  "-p",
  "--pid",
  "-U",
  "--user",
  "-C",
  "--cgroup",
  "-T",
  "--time",
  "-F",
  "--no-fork",
  "--preserve-credentials",
  "-Z",
  "--follow-context",
  "-h",
  "--help",
  "-V",
  "--version",
]);
const COMMAND_WRAPPER_FLAGS: Record<string, { value: ReadonlySet<string>; boolean: ReadonlySet<string> }> = {
  prlimit: { value: PRLIMIT_VALUE_FLAGS, boolean: PRLIMIT_BOOLEAN_FLAGS },
  setpriv: { value: SETPRIV_VALUE_FLAGS, boolean: SETPRIV_BOOLEAN_FLAGS },
  numactl: { value: NUMACTL_VALUE_FLAGS, boolean: NUMACTL_BOOLEAN_FLAGS },
  fakeroot: { value: FAKEROOT_VALUE_FLAGS, boolean: FAKEROOT_BOOLEAN_FLAGS },
  nsenter: { value: NSENTER_VALUE_FLAGS, boolean: NSENTER_BOOLEAN_FLAGS },
};

/** Opciones con valor de `git clone`/`git worktree add`: su argumento no es el destino. */
const GIT_CLONE_VALUE_FLAGS = new Set([
  "-b",
  "--branch",
  "-o",
  "--origin",
  "-u",
  "--upload-pack",
  "--depth",
  "--reference",
  "--reference-if-able",
  "--separate-git-dir",
  "-c",
  "--config",
  "-j",
  "--jobs",
  "--template",
  "--shallow-since",
  "--shallow-exclude",
  "--filter",
  "--server-option",
]);
const GIT_WORKTREE_VALUE_FLAGS = new Set(["-b", "-B", "--reason", "-C", "--track", "--orphan"]);

/** Quita envoltorios (`env`, `nohup`, `timeout`, `nice`, `xargs`…) y devuelve el comando efectivo. */
export function effectiveCommand(argv: string[]): {
  command: string;
  args: string[];
  directories: string[];
  opaque: boolean;
  xargsMarkers: string[];
  xargsAppendsArguments: boolean;
} {
  let tokens = withoutLeadingAssignments(argv);
  const directories: string[] = [];
  // Marcadores de reemplazo de `xargs -I`/`--replace`/`-i` (`{}` por defecto).
  // Si el comando real los usa en su código, el texto ejecutado llega por stdin
  // y no puede resolverse: `echo 'rm -rf src' | xargs -I{} bash -c {}`.
  const xargsMarkers: string[] = [];
  let xargsAppendsArguments = false;
  let opaque = false;
  let guard = 0;
  while (tokens.length > 0 && guard < 12) {
    guard += 1;
    if (hasOpaqueExecutable(tokens[0]!)) {
      return { command: "", args: tokens.slice(1), directories, opaque: true, xargsMarkers, xargsAppendsArguments };
    }
    const head = basename(tokens[0]!);
    // `docker-compose` v1 es el mismo binario que `docker compose`.
    if (head === "docker-compose") {
      tokens = ["docker", "compose", ...tokens.slice(1)];
      continue;
    }
    if (head === "env") {
      let index = 1;
      while (index < tokens.length) {
        const flag = tokens[index]!;
        if (flag === "--") { index += 1; break; }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(flag)) { index += 1; continue; }
        if (!flag.startsWith("-")) break;
        if (flag === "-S" || flag.startsWith("-S") || flag.startsWith("--split-string")) opaque = true;
        if (flag === "-C" || flag === "--chdir") {
          const target = tokens[index + 1];
          if (target) directories.push(target);
          else opaque = true;
          index += 2;
        } else if (flag.startsWith("--chdir=") || /^-C.+/.test(flag)) {
          directories.push(flag.replace(/^(?:--chdir=|-C)/, ""));
          index += 1;
        } else {
          index += ["-u", "--unset", "-a", "--argv0", "-S", "--split-string"].includes(flag) ? 2 : 1;
        }
      }
      tokens = tokens.slice(index);
      continue;
    }
    if (head === "timeout") {
      let index = 1;
      while (index < tokens.length && tokens[index]!.startsWith("-") && tokens[index] !== "-") {
        const flag = tokens[index]!;
        if (flag === "--") {
          index += 1;
          break;
        }
        // `--signal=KILL` / `--kill-after=5` no consumen el token siguiente.
        if (flag.includes("=")) {
          index += 1;
          continue;
        }
        index += TIMEOUT_VALUE_FLAGS.has(flag) ? 2 : 1;
      }
      if (index < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[index]!)) index += 1;
      tokens = tokens.slice(index);
      continue;
    }
    if (head === "nice" || head === "ionice" || head === "stdbuf") {
      let index = 1;
      while (index < tokens.length && tokens[index]!.startsWith("-") && tokens[index] !== "-") {
        const flag = tokens[index]!;
        if (flag === "--") {
          index += 1;
          break;
        }
        if (flag.includes("=")) {
          index += 1;
          continue;
        }
        index += WRAPPER_FLAGS_WITH_VALUE.has(flag) ? 2 : 1;
      }
      tokens = tokens.slice(index);
      continue;
    }
    if (head === "xargs") {
      let index = 1;
      const initialMarkerCount = xargsMarkers.length;
      while (index < tokens.length && tokens[index]!.startsWith("-") && tokens[index] !== "-") {
        // Los flags sin valor pueden preceder al de reemplazo (`-0I{}`, `-rI %`).
        const flag = tokens[index]!.replace(/^-[0oprtx]+(?=[Ii])/, "-");
        if (flag === "--") {
          index += 1;
          break;
        }
        // `-I`/`--replace`/`-i` sustituyen el marcador por las palabras que
        // llegan por stdin. Se guarda el marcador para detectar después si el
        // comando real lo usa como código (`bash -c {}`, `python3 -c {}`).
        if (flag === "-I") {
          const marker = tokens[index + 1];
          if (marker === undefined) opaque = true;
          else xargsMarkers.push(marker);
          index += 2;
          continue;
        }
        // `--replace` lleva el valor de reemplazo opcional: en su forma separada
        // no se puede saber si el token siguiente es el valor o el comando real,
        // así que se falla cerrado (como ya hacía `-i`).
        if (flag === "--replace") {
          opaque = true;
          xargsMarkers.push("{}");
          index += 1;
          continue;
        }
        if (/^-I./.test(flag)) {
          xargsMarkers.push(flag.slice(2));
          index += 1;
          continue;
        }
        if (flag.startsWith("--replace=")) {
          const marker = flag.slice("--replace=".length);
          if (marker) xargsMarkers.push(marker);
          else opaque = true;
          index += 1;
          continue;
        }
        // `-i` lleva el valor de reemplazo opcional: en su forma separada no se
        // puede saber si el token siguiente es el valor o el comando real, así
        // que se falla cerrado.
        if (flag === "-i") {
          opaque = true;
          xargsMarkers.push("{}");
          index += 1;
          continue;
        }
        if (/^-i./.test(flag)) {
          xargsMarkers.push(flag.slice(2));
          index += 1;
          continue;
        }
        if (flag.includes("=")) {
          index += 1;
          continue;
        }
        index += XARGS_VALUE_FLAGS.has(flag) ? 2 : 1;
      }
      xargsAppendsArguments ||= xargsMarkers.length === initialMarkerCount;
      tokens = tokens.slice(index);
      continue;
    }
    if (head === "setsid") {
      let index = 1;
      while (index < tokens.length && tokens[index]!.startsWith("-")) index += 1;
      tokens = tokens.slice(index);
      continue;
    }
    if (head === "flock") {
      let index = 1;
      while (index < tokens.length && tokens[index]!.startsWith("-")) {
        const flag = tokens[index]!;
        if (flag === "-c" || flag === "--command") {
          opaque = true;
          index = tokens.length;
          break;
        }
        index += ["-w", "--timeout", "-E", "--conflict-exit-code"].includes(flag) ? 2 : 1;
      }
      if (opaque) break;
      if (index < tokens.length) index += 1; // archivo o descriptor de bloqueo
      if (tokens[index] === "-c" || tokens[index] === "--command") {
        opaque = true;
        break;
      }
      tokens = tokens.slice(index);
      continue;
    }
    if (head === "watch") {
      let index = 1;
      while (index < tokens.length && tokens[index]!.startsWith("-")) {
        const flag = tokens[index]!;
        index += ["-n", "--interval"].includes(flag) ? 2 : 1;
      }
      tokens = tokens.slice(index);
      // `watch 'rm -rf x'` ejecuta el texto con un shell; no se puede resolver.
      if (tokens.length > 0 && /[\s;&|]/.test(tokens[0]!)) {
        opaque = true;
        break;
      }
      continue;
    }
    if (head === "strace" || head === "parallel" || head === "ltrace") {
      opaque = true;
      break;
    }
    // El cargador dinámico (`/lib64/ld-linux-x86-64.so.2 /bin/rm -rf src`)
    // ejecuta el programa que le sigue con sus propios argumentos.
    if (/^ld(?:\d+)?[-.][^/]*\.so(?:\.\d+)*$/.test(head)) {
      opaque = true;
      break;
    }
    // `bwrap --dev-bind / / rm -rf src` monta la raíz del host y
    // `dbus-run-session -- rm -rf src` lanza el comando tal cual; modelar toda
    // su aridad (montajes con dos valores, `--uid`, `--setenv`…) es frágil, así
    // que se falla cerrado. Lo mismo para `ssh <host> <comando>`,
    // `machinectl shell` y `ctr run`, que ejecutan en otro contexto.
    if (
      head === "bwrap" ||
      head === "dbus-run-session" ||
      head === "dbus-launch" ||
      head === "ssh" ||
      head === "machinectl" ||
      head === "ctr" ||
      head === "gdb" ||
      head === "valgrind" ||
      head === "perf" ||
      // `sg root -c '…'` y `capsh -- -c '…'` ejecutan el comando con otro
      // usuario/capacidades; su aridad no se modela y se falla cerrado.
      head === "sg" ||
      head === "capsh" ||
      // `newgrp -c 'rm -rf src'` ejecuta el comando con otro grupo; no se
      // modela su aridad y se falla cerrado (igual que `sg`/`capsh`).
      head === "newgrp" ||
      // Lanzadores de procesos que ejecutan el comando indicado:
      // `tmux new-session -d 'rm -rf src'`, `socat EXEC:'…' /dev/null`,
      // `alacritty -e rm -rf src`, `kitty rm -rf src`, `foot rm -rf src`,
      // `screen -dmS x rm -rf src`, `at now '…'`, `batch`, `crontab`,
      // `runcon … rm -rf src`, `firejail rm -rf src`, `proot … rm -rf src`.
      // Lo mismo para otras terminales/chroots de la misma clase
      // (`xterm -e …`, `wezterm start …`, `systemd-nspawn …`).
      head === "tmux" ||
      head === "screen" ||
      head === "byobu" ||
      head === "zellij" ||
      head === "socat" ||
      head === "alacritty" ||
      head === "kitty" ||
      head === "foot" ||
      head === "xterm" ||
      head === "urxvt" ||
      head === "wezterm" ||
      head === "gnome-terminal" ||
      head === "konsole" ||
      head === "terminator" ||
      head === "at" ||
      head === "batch" ||
      head === "crontab" ||
      head === "runcon" ||
      head === "firejail" ||
      head === "proot" ||
      head === "systemd-nspawn"
    ) {
      opaque = true;
      break;
    }
    // `ip netns exec <ns> comando` ejecuta el comando en otro namespace de red.
    if (head === "ip" && tokens[1] === "netns" && tokens[2] === "exec") {
      opaque = true;
      break;
    }
    // Envoltorios que ejecutan el comando que sigue tras opciones propias
    // (`taskset -c 0 rm …`, `unshare -m rm …`, `systemd-run --scope rm …`).
    // Sin pelarlos, el comando real quedaba como argumento y no se clasificaba.
    if (head === "taskset") {
      let index = 1;
      let maskFromFlag = false;
      let pidMode = false;
      while (index < tokens.length && tokens[index]!.startsWith("-") && tokens[index] !== "-") {
        const flag = tokens[index]!;
        if (flag === "--") {
          index += 1;
          break;
        }
        if (flag === "-p" || flag === "--pid") pidMode = true;
        if (flag === "-c" || flag === "--cpu-list") maskFromFlag = true;
        if (flag.includes("=")) {
          index += 1;
          continue;
        }
        index += TASKSET_VALUE_FLAGS.has(flag) ? 2 : 1;
      }
      if (pidMode) {
        tokens = [];
        continue;
      }
      if (!maskFromFlag && index < tokens.length) index += 1; // máscara de CPU
      tokens = tokens.slice(index);
      continue;
    }
    if (head === "chrt") {
      let index = 1;
      let pidMode = false;
      while (index < tokens.length && tokens[index]!.startsWith("-") && tokens[index] !== "-") {
        const flag = tokens[index]!;
        if (flag === "--") {
          index += 1;
          break;
        }
        if (flag === "-p" || flag === "--pid") pidMode = true;
        if (flag.includes("=")) {
          index += 1;
          continue;
        }
        index += CHRT_VALUE_FLAGS.has(flag) ? 2 : 1;
      }
      if (pidMode) {
        tokens = [];
        continue;
      }
      if (index < tokens.length) index += 1; // prioridad
      tokens = tokens.slice(index);
      continue;
    }
    if (head === "setarch" || head === "linux32" || head === "linux64" || head === "uname26") {
      let index = 1;
      while (index < tokens.length && tokens[index]!.startsWith("-") && tokens[index] !== "-") {
        if (tokens[index] === "--") {
          index += 1;
          break;
        }
        index += 1;
      }
      // `setarch <arch> comando`: la arquitectura es opcional. Los alias
      // (`linux32`/`linux64`/`uname26`) son enlaces a setarch y ya llevan la
      // arquitectura fijada, así que no consumen un token de arquitectura.
      if (
        head === "setarch" &&
        index < tokens.length &&
        /^(?:linux32|linux64|uname26|x86_64|i[3-6]86|arm(?:v\d+)?l?|aarch64|ppc(?:64)?|s390x?|riscv(?:32|64))$/i.test(
          tokens[index]!,
        )
      ) {
        index += 1;
      }
      tokens = tokens.slice(index);
      continue;
    }
    if (head === "unshare") {
      let index = 1;
      while (index < tokens.length && tokens[index]!.startsWith("-") && tokens[index] !== "-") {
        const flag = tokens[index]!;
        if (flag === "--") {
          index += 1;
          break;
        }
        if (flag.includes("=")) {
          index += 1;
          continue;
        }
        index += UNSHARE_VALUE_FLAGS.has(flag) ? 2 : 1;
      }
      tokens = tokens.slice(index);
      continue;
    }
    if (head === "chroot") {
      let index = 1;
      while (index < tokens.length && tokens[index]!.startsWith("-") && tokens[index] !== "-") {
        const flag = tokens[index]!;
        if (flag === "--") {
          index += 1;
          break;
        }
        if (flag.includes("=")) {
          index += 1;
          continue;
        }
        index += CHROOT_VALUE_FLAGS.has(flag) ? 2 : 1;
      }
      if (index < tokens.length) index += 1; // nuevo root
      tokens = tokens.slice(index);
      continue;
    }
    if (head === "systemd-run") {
      let index = 1;
      while (index < tokens.length && tokens[index]!.startsWith("-") && tokens[index] !== "-") {
        const flag = tokens[index]!;
        if (flag === "--") {
          index += 1;
          break;
        }
        if (flag.includes("=")) {
          index += 1;
          continue;
        }
        index += SYSTEMD_RUN_VALUE_FLAGS.has(flag) ? 2 : 1;
      }
      tokens = tokens.slice(index);
      continue;
    }
    // Envoltorios de ejecución del mismo tipo que `taskset`/`chroot`:
    // `prlimit --as=… rm`, `setpriv --no-new-privs rm`, `numactl … rm`,
    // `fakeroot rm`, `nsenter -t 1 rm`. Se modela su aridad y el comando real
    // se clasifica; una opción desconocida se marca opaca (falla cerrado).
    if (head === "prlimit" || head === "setpriv" || head === "numactl" || head === "fakeroot" || head === "nsenter") {
      const flags = COMMAND_WRAPPER_FLAGS[head]!;
      let index = 1;
      while (index < tokens.length && tokens[index]!.startsWith("-") && tokens[index] !== "-") {
        const flag = tokens[index]!;
        if (flag === "--") {
          index += 1;
          break;
        }
        if (flag.includes("=")) {
          index += 1;
          continue;
        }
        if (flags.value.has(flag)) {
          index += 2;
          continue;
        }
        const booleanCluster =
          /^-[A-Za-z]{2,}$/.test(flag) &&
          [...flag.slice(1)].every((letter) => flags.boolean.has(`-${letter}`));
        if (flags.boolean.has(flag) || booleanCluster) {
          index += 1;
          continue;
        }
        opaque = true;
        break;
      }
      if (opaque) break;
      tokens = tokens.slice(index);
      continue;
    }
    // `eatmydata`/`catchsegv` solo lanzan el comando que sigue.
    if (head === "eatmydata" || head === "catchsegv") {
      let index = 1;
      if (tokens[index] === "--") index += 1;
      tokens = tokens.slice(index);
      continue;
    }
    if (head === "command" || head === "builtin" || head === "nohup" || head === "exec" || head === "time") {
      // `exec -a NAME comando`, `time -o ARCHIVO` y `time -f FORMATO` llevan un
      // valor separado; contarlo como comando real ocultaba `rm`/`git`.
      const valueFlags =
        head === "exec"
          ? new Set(["-a"])
          : head === "time"
            ? new Set(["-o", "--output", "-f", "--format"])
            : new Set<string>();
      let index = 1;
      while (index < tokens.length && tokens[index]!.startsWith("-") && tokens[index] !== "-") {
        const flag = tokens[index]!;
        if (flag === "--") {
          index += 1;
          break;
        }
        if (flag.includes("=")) {
          index += 1;
          continue;
        }
        index += valueFlags.has(flag) ? 2 : 1;
      }
      tokens = tokens.slice(index);
      continue;
    }
    if (head === "busybox" || head === "toybox") {
      let index = 1;
      while (index < tokens.length && tokens[index]!.startsWith("-")) index += 1;
      tokens = tokens.slice(index);
      continue;
    }
    const containerExec =
      ((head === "docker" || head === "podman") && tokens[1] === "exec") ||
      (head === "docker" && tokens[1] === "compose" && tokens[2] === "exec") ||
      (head === "kubectl" && tokens[1] === "exec");
    if (containerExec) {
      // `docker/podman/compose/kubectl exec … psql -c "DROP …"`: el cliente de
      // base de datos vive detrás del contenedor y también debe inspeccionarse.
      let index = head === "docker" && tokens[1] === "compose" ? 3 : 2;
      while (index < tokens.length && tokens[index]!.startsWith("-")) {
        const flag = tokens[index]!;
        if (
          [
            "-e",
            "--env",
            "--env-file",
            "-u",
            "--user",
            "-w",
            "--workdir",
            "--detach-keys",
            "--index",
            "-n",
            "--namespace",
            "-c",
            "--container",
          ].includes(flag)
        ) {
          index += 2;
        } else {
          index += 1;
        }
      }
      if (index < tokens.length) index += 1; // contenedor, servicio o pod
      if (tokens[index] === "--") index += 1;
      tokens = tokens.slice(index);
      continue;
    }
    // `docker run … -v /:/h … rm -rf /h/x`: un montaje del host permite tocar
    // rutas fuera del worktree a través del contenedor. No se puede acotar.
    if (
      ((head === "docker" || head === "podman") && tokens[1] === "run") ||
      (head === "docker" && tokens[1] === "compose" && tokens[2] === "run")
    ) {
      const mountsHost = tokens.some(
        (token) =>
          token === "-v" ||
          token === "--volume" ||
          token === "--mount" ||
          token === "--volumes-from" ||
          token === "--privileged" ||
          token.startsWith("--volume=") ||
          token.startsWith("--mount=") ||
          // pflag acepta la forma pegada `-v/:/h` y `-v=/:/h`, que hoy se
          // colaba al no coincidir con el token exacto `-v`.
          /^-v(?:=|\S)/.test(token),
      );
      if (mountsHost) {
        opaque = true;
        break;
      }
    }
    // `npx tsx -e …`, `uv run python -c …` y `poetry/pipenv run …`: el runner
    // lanza un intérprete o comando reconocible; se pela para inspeccionarlo.
    // Otros paquetes de npx quedan fuera del alcance (ejecutar binarios es un
    // límite del modelo de amenaza), pero `uv/poetry/pipenv run` sí ejecutan el
    // comando que sigue y no debe servir para ocultarlo.
    if (head === "uv" || head === "poetry" || head === "pipenv") {
      const runnerFlags = RUNNER_VALUE_FLAGS[head] ?? new Set<string>();
      // La sintaxis real de uv es `uv run [OPTIONS] COMMAND` (y poetry/pipenv
      // admiten opciones tras `run`), así que tras reconocer `run` hay que
      // saltar también sus opciones; si no, `uv run --frozen rm -rf src`
      // dejaría el comando oculto y se permitiría.
      let index = 1;
      while (index < tokens.length) {
        const flag = tokens[index]!;
        if (flag === "--") {
          index += 1;
          break;
        }
        if (!flag.startsWith("-") || flag === "-") break;
        if (flag.includes("=")) {
          index += 1;
          continue;
        }
        index += runnerFlags.has(flag) ? 2 : 1;
      }
      if (tokens[index] === "run") {
        index += 1;
        while (index < tokens.length) {
          const flag = tokens[index]!;
          if (flag === "--") {
            index += 1;
            break;
          }
          if (!flag.startsWith("-") || flag === "-") break;
          if (flag.includes("=")) {
            index += 1;
            continue;
          }
          index += runnerFlags.has(flag) ? 2 : 1;
        }
        tokens = tokens.slice(index);
        continue;
      }
      break;
    }
    // `npm exec`/`pnpm dlx`/`yarn dlx` son equivalentes a `npx`: si lanzan un
    // intérprete reconocible se pelan para inspeccionar su código. `--call`/
    // `-c` ejecuta un shell y no puede resolverse.
    const packageRunner =
      (head === "npm" && tokens[1] === "exec") ||
      (head === "pnpm" && (tokens[1] === "dlx" || tokens[1] === "exec")) ||
      (head === "yarn" && tokens[1] === "dlx") ||
      (head === "bun" && tokens[1] === "x");
    if (packageRunner) {
      let index = 2;
      let shellCall = false;
      while (index < tokens.length) {
        const flag = tokens[index]!;
        if (flag === "--") {
          index += 1;
          break;
        }
        if (!flag.startsWith("-")) break;
        if (flag === "-c" || flag === "--call" || flag.startsWith("--call=")) {
          shellCall = true;
          break;
        }
        if (["--package", "-p", "--registry", "--workspace", "-w"].includes(flag)) index += 2;
        else index += 1;
      }
      const target = tokens[index];
      if (shellCall || (target !== undefined && hasOpaqueExecutable(target))) {
        opaque = true;
        break;
      }
      const targetName = target ? basename(target).replace(/@[^/]*$/, "") : "";
      if (targetName && inlineInterpreterKey(targetName)) {
        tokens = [targetName, ...tokens.slice(index + 1)];
        continue;
      }
      break;
    }
    if (head === "npx" || head === "bunx" || head === "pnpx") {
      let index = 1;
      let shellCall = false;
      while (index < tokens.length && tokens[index]!.startsWith("-")) {
        const flag = tokens[index]!;
        if (flag === "-c" || flag === "--call" || flag.startsWith("--call=")) {
          shellCall = true;
          break;
        }
        index += ["-p", "--package"].includes(flag) ? 2 : 1;
      }
      const target = tokens[index];
      if (shellCall || (target !== undefined && hasOpaqueExecutable(target))) {
        opaque = true;
        break;
      }
      // `tsx@latest`/`tsx@1.2.3`: se quita la versión del paquete para
      // reconocer el intérprete.
      const targetName = target ? basename(target).replace(/@[^/]*$/, "") : "";
      if (targetName && inlineInterpreterKey(targetName)) {
        tokens = [targetName, ...tokens.slice(index + 1)];
        continue;
      }
    }
    break;
  }
  if (guard >= 12) opaque = true;
  if (tokens.length === 0) return { command: "", args: [], directories, opaque, xargsMarkers, xargsAppendsArguments };
  // Un token `{a,b,…}` es una llave que bash expande; `basename` lo rompería
  // en la primera barra (`{touch,/etc/x}` → `x}`) y el clasificador lo dejaría
  // como comando desconocido.
  const head = commandBraceWords(tokens[0]!) ? tokens[0]! : basename(tokens[0]!);
  return { command: head, args: tokens.slice(1), directories, opaque, xargsMarkers, xargsAppendsArguments };
}

/**
 * Comandos que toman sus destinos de los argumentos que `xargs` añade por
 * stdin. Con `xargs` los operandos no aparecen en el texto del comando, así que
 * no pueden acotarse al worktree ni a los temporales: se marcan opacos.
 */
const XARGS_TARGET_COMMANDS = new Set([
  "tee",
  "ln",
  "cp",
  "mv",
  "install",
  "touch",
  "mkdir",
  "truncate",
  "chmod",
  "chown",
  "chgrp",
  "dd",
  "tar",
  "bsdtar",
  "cpio",
  "bsdcpio",
  "xxd",
  "dot",
  "pandoc",
  "yt-dlp",
  "rsync",
  "curl",
  "wget",
  "unzip",
  "scp",
]);

function xargsInjectsWriteTargets(command: string, args: string[]): boolean {
  if (XARGS_TARGET_COMMANDS.has(command)) return true;
  // `sed`/`perl` solo escriben con `-i`/`--in-place`.
  return (
    (command === "sed" || command === "perl") &&
    hasFlag(args, (flag) => /^-[A-Za-z]*i/.test(flag) || flag.startsWith("--in-place"))
  );
}

/**
 * ¿El texto ejecutado usa el marcador de reemplazo de `xargs`? En ese caso
 * `xargs` sustituye el marcador por palabras de stdin y el código real no se
 * conoce: `echo 'rm -rf src' | xargs -I{} bash -c {}`.
 */
function usesXargsMarker(text: string, markers: readonly string[]): boolean {
  return markers.some((marker) => marker.length > 0 && text.includes(marker));
}

/** Quita palabras reservadas (`then`, `do`, `{`…) del inicio de un segmento. */
function stripReservedWords(argv: string[]): string[] {
  let tokens = argv;
  let guard = 0;
  while (tokens.length > 0 && guard < 8 && RESERVED_WORDS.has(tokens[0]!)) {
    tokens = tokens.slice(1);
    guard += 1;
  }
  return tokens;
}

/** Scripts de sed: los de `-e/--expression` o el primer posicional sin `-e`. */
function sedScripts(args: string[]): string[] {
  const scripts: string[] = [];
  let hasExpression = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "-e" || arg === "--expression") {
      hasExpression = true;
      if (args[index + 1] !== undefined) scripts.push(args[++index]!);
      continue;
    }
    if (arg.startsWith("--expression=")) {
      hasExpression = true;
      scripts.push(arg.slice("--expression=".length));
      continue;
    }
    if (arg === "-f" || arg === "--file") {
      index += 1;
      continue;
    }
  }
  if (hasExpression) return scripts;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "-e" || arg === "--expression" || arg === "-f" || arg === "--file") {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    scripts.push(arg);
    break;
  }
  return scripts;
}

/** Ruta de cada comando `w` de un script sed (`s/x/y/w fuera` o `w fuera`). */
function sedWriteTargets(script: string): string[] {
  const targets: string[] = [];
  const pattern = /(?:^|[;\n}\s/])w\s+([^\s;]+)/g;
  for (const match of script.matchAll(pattern)) targets.push(match[1]!);
  return targets;
}

/**
 * Comandos de shell que ejecuta un script sed:
 * - `e comando` ejecuta `comando` (GNU sed);
 * - `e` sin argumento ejecuta el espacio de patrón, que solo se conoce en
 *   ejecución;
 * - el flag `e` de una sustitución (`s/x/…/e`) ejecuta el resultado.
 *
 * Devuelve los payloads literales y `opaque` cuando alguno se construye en
 * ejecución. El escáner avanza por posiciones de comando (inicio, tras `;`,
 * salto de línea, `{` o `}`), saltando direcciones y el `!` de negación.
 */
function sedExecTargets(script: string): { commands: string[]; opaque: boolean; reads: string[] } {
  const commands: string[] = [];
  const reads: string[] = [];
  let opaque = false;
  let index = 0;
  const length = script.length;
  const skipBlanks = (): void => {
    while (index < length && (script[index] === " " || script[index] === "\t")) index += 1;
  };
  const skipAddress = (): void => {
    const skipOne = (): boolean => {
      const numeric = /^(?:\d+|\$)/.exec(script.slice(index));
      if (numeric) {
        index += numeric[0].length;
        skipBlanks();
        return true;
      }
      if (script[index] === "/") {
        index += 1;
        while (index < length) {
          if (script[index] === "\\") {
            index += 2;
            continue;
          }
          if (script[index] === "/") {
            index += 1;
            break;
          }
          index += 1;
        }
        skipBlanks();
        return true;
      }
      return false;
    };
    if (!skipOne()) return;
    // Segunda dirección de un rango (`1,5`, `/a/,/b/`).
    if (script[index] === ",") {
      index += 1;
      skipBlanks();
      skipOne();
    }
  };
  const skipToSeparator = (): void => {
    const next = script.slice(index).search(/[\n;{}]/);
    index = next < 0 ? length : index + next;
  };
  while (index < length) {
    skipBlanks();
    if (index >= length) break;
    const current = script[index]!;
    if (current === "\n" || current === ";" || current === "{" || current === "}") {
      index += 1;
      continue;
    }
    if (current === "#") {
      skipToSeparator();
      continue;
    }
    skipAddress();
    if (script[index] === "!") {
      index += 1;
      skipBlanks();
    }
    const command = script[index];
    if (command === undefined) break;
    if (command === "e") {
      const after = script[index + 1];
      if (after === " " || after === "\t") {
        const end = script.slice(index + 1).search(/[\n;]/);
        const payload = (end < 0 ? script.slice(index + 1) : script.slice(index + 1, index + 1 + end)).trim();
        // Un `e` seguido solo de espacios/tabs ejecuta el espacio de patrón en
        // GNU sed: el comando no se conoce hasta la ejecución.
        if (payload) commands.push(payload);
        else opaque = true;
      } else if (after === undefined || after === "\n" || after === ";" || after === "}") {
        // `e` sin argumento ejecuta el espacio de patrón.
        opaque = true;
      }
      skipToSeparator();
      continue;
    }
    if (command === "r" || command === "R") {
      // `r archivo`/`R archivo` leen un archivo literal dentro del script; no
      // pasan por los tokens del comando, así que se revisan como lectura.
      const end = script.slice(index + 1).search(/[\n;]/);
      const rest = (end < 0 ? script.slice(index + 1) : script.slice(index + 1, index + 1 + end)).trim();
      const target = rest.split(/\s+/)[0];
      if (target) reads.push(target);
      skipToSeparator();
      continue;
    }
    if (command === "s") {
      const delimiter = script[index + 1];
      if (delimiter && !/[\w\s\\;]/.test(delimiter)) {
        let cursor = index + 2;
        let closed = 0;
        while (cursor < length && closed < 2) {
          if (script[cursor] === "\\") {
            cursor += 2;
            continue;
          }
          if (script[cursor] === delimiter) closed += 1;
          cursor += 1;
        }
        if (closed === 2) {
          // `cursor` ya apunta tras la segunda aparición del delimitador.
          let flagsEnd = cursor;
          while (flagsEnd < length && /[A-Za-z0-9]/.test(script[flagsEnd]!)) flagsEnd += 1;
          if (script.slice(cursor, flagsEnd).includes("e")) {
            // El texto ejecutado es el resultado de la sustitución.
            opaque = true;
          }
          index = flagsEnd;
          continue;
        }
      }
      index += 1;
      continue;
    }
    skipToSeparator();
  }
  return { commands, opaque, reads };
}

function nonFlagArgs(args: string[], valueFlags: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  let afterDoubleDash = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (afterDoubleDash) {
      out.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      if (valueFlags.has(arg) && index + 1 < args.length) index += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

/**
 * Igual que `nonFlagArgs`, pero modela los clusters de opciones cortas
 * (`-rP`, `-oJ`) y las letras que consumen el token siguiente. Sin esto un
 * `zip -r -P secret /tmp/x.zip src` o un `split -C 100 src/a /tmp/p` contarían
 * el valor de la opción (`secret`, `100`) como primer posicional y ocultarían
 * el destino real.
 */
function nonFlagArgsWithShortValues(
  args: string[],
  valueFlags: ReadonlySet<string>,
  valueLetters: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  let afterDoubleDash = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (afterDoubleDash) {
      out.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      if (arg.startsWith("--")) {
        if (valueFlags.has(arg) && index + 1 < args.length) index += 1;
        continue;
      }
      // Cluster corto: si una letra toma valor y no lleva el valor pegado
      // (`-P secret`), se consume el token siguiente. Si el valor va pegado
      // (`-Psecret`, `-b1k`) no se consume nada.
      for (let position = 1; position < arg.length; position += 1) {
        if (!valueLetters.has(arg[position]!)) continue;
        if (position === arg.length - 1 && index + 1 < args.length) index += 1;
        break;
      }
      continue;
    }
    out.push(arg);
  }
  return out;
}

function isShellFlagWithCommand(flag: string): boolean {
  return /^-[A-Za-z]*c[A-Za-z]*$/.test(flag);
}

interface CodeArgument {
  code: string;
  argument: string;
}

interface InlineCodeArgument extends CodeArgument {
  index: number;
}

interface InlineArguments {
  text: string;
  opaque: boolean;
}

function shellOptionValueCount(letters: string, shell?: string): number {
  // Bash y sh toman un argumento separado por cada o/O del grupo. Se
  // conserva el tratamiento del valor pegado a -o en zsh y ksh.
  if (shell === "zsh" || shell === "ksh") return /[oO]$/.test(letters) ? 1 : 0;
  return letters.match(/[oO]/g)?.length ?? 0;
}

/**
 * Extrae el código que un shell ejecuta con `-c`. Cubre el cluster de
 * opciones (`-lc`, `-xc`), el `--` o `-` que cierra las opciones
 * (`bash -c -- 'rm -rf src'`) y el código pegado al flag, que fish acepta
 * (`fish -c'rm -rf src'`; el tokenizador deja `-crm -rf src` en un solo
 * token). También cubre `--command` y, solo en fish, `-C`/`--init-command`;
 * devuelve todos los fragmentos porque pueden convivir.
 */
function shellProgramParts(args: string[], shell?: string): CodeArgument[] {
  const parts: CodeArgument[] = [];
  // Se acumulan todos los fragmentos de código en vez de parar en el primero:
  // fish permite `-c` y `--command` (o `-C`) en la misma invocación y ejecuta
  // ambos, en cualquier orden.
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") break;
    if (arg === "--command") {
      const value = args[index + 1];
      if (value !== undefined) {
        parts.push({ code: value, argument: value });
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("--command=")) {
      parts.push({ code: arg.slice("--command=".length), argument: arg });
      continue;
    }
    // `fish -C '<cmd>'`/`--init-command` ejecuta código al arrancar. En bash
    // `-C` es `noclobber` (no lleva valor), así que solo cuenta en fish.
    if (shell === "fish" && arg === "--init-command") {
      const value = args[index + 1];
      if (value !== undefined) {
        parts.push({ code: value, argument: value });
        index += 1;
      }
      continue;
    }
    if (shell === "fish" && arg.startsWith("--init-command=")) {
      parts.push({ code: arg.slice("--init-command=".length), argument: arg });
      continue;
    }
    const match = (shell === "fish" ? /^-[A-Za-z]*?[cC](.*)$/s : /^-[A-Za-z]*c(.*)$/s).exec(arg);
    if (!match) continue;
    const attached = match[1] ?? "";
    if (shell === "fish") {
      // fish acepta código pegado a `-c` o `-C`.
      if (attached) {
        parts.push({ code: attached, argument: arg });
        continue;
      }
    } else if (attached && !/^[A-Za-z]+$/.test(attached)) {
      // Texto pegado que no es un cluster de opciones: se analiza como código
      // (la invocación podría ser inválida, pero no se oculta nada).
      parts.push({ code: attached, argument: arg });
      continue;
    }
    // En bash/sh/dash un cluster como `-ce` son opciones (`-c` y `-e`): el
    // programa que se ejecuta es el argumento siguiente. Tratar la `e` como
    // código dejaba sin revisar el comando real.
    let valueIndex = index + 1;
    if (shell !== "fish") {
      valueIndex += shellOptionValueCount(arg.slice(1), shell);
      // Bash y sh aún reconocen opciones antes del programa de -c.
      for (; valueIndex < args.length; valueIndex += 1) {
        const letters = /^[-+]([A-Za-z]+)$/.exec(args[valueIndex]!)?.[1];
        if (!letters) break;
        valueIndex += shellOptionValueCount(letters, shell);
      }
    }
    if (args[valueIndex] === "--" || (shell !== "fish" && args[valueIndex] === "-")) valueIndex += 1;
    const value = args[valueIndex];
    if (value !== undefined) {
      parts.push({ code: value, argument: value });
      if (shell !== "fish") break;
      index = valueIndex;
    } else if (attached) {
      parts.push({ code: attached, argument: arg });
    }
  }
  return parts;
}

export function shellProgramPayload(args: string[], shell?: string): string | null {
  const parts = shellProgramParts(args, shell);
  return parts.length ? parts.map(({ code }) => code).join("\n") : null;
}

function hasFlag(args: string[], predicate: (flag: string) => boolean): boolean {
  return args.some((arg) => arg.startsWith("-") && predicate(arg));
}

/**
 * Valor de una clave de configuración de `git -c` (`clave=valor`). Devuelve
 * `undefined` si la clave no aparece, `null` si la sintaxis no puede
 * interpretarse y `""` si el valor está vacío.
 */
function gitConfigValue(config: string | undefined, key: string): string | null | undefined {
  if (config === undefined) return undefined;
  const equals = config.indexOf("=");
  if (equals < 0) return undefined;
  if (config.slice(0, equals).trim().toLowerCase() !== key.toLowerCase()) return undefined;
  const value = config.slice(equals + 1);
  return value;
}

/** Subcomando real de git tras las opciones globales (`-C`, `-c`, `--git-dir`…). */
function gitSubcommand(args: string[]): string | null {
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (
      ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--exec-path"].includes(
        arg,
      )
    ) {
      index += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      index += 1;
      continue;
    }
    return arg;
  }
  return null;
}

/** ¿Queda un subcomando de git visible tras las opciones globales? */
function gitHasVisibleSubcommand(args: string[]): boolean {
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(arg)) {
      index += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      index += 1;
      continue;
    }
    // Un subcomando real es una palabra; un marcador de xargs (`{}`, `@`) no.
    return /^[A-Za-z][A-Za-z0-9_-]*$/.test(arg);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Analizador

class ShellAnalyzer {
  private readonly findings: Finding[] = [];
  private cwd: string;
  private previousCwd: string;
  private hasFunctionDefinitions = false;

  constructor(
    private readonly worktree: string,
    private readonly home: string,
    private readonly patterns: readonly string[],
    private readonly protectedPaths: readonly string[] = [],
    cwd?: string,
  ) {
    this.cwd = actionBase(cwd, worktree);
    this.previousCwd = this.cwd;
  }

  run(command: string): Finding[] {
    this.analyze(command, 0);
    return this.findings;
  }

  private add(category: GraveCategory, summary: string, commandOrPath: string): void {
    this.findings.push({ category, summary, commandOrPath });
  }

  private analyze(script: string, depth: number): void {
    if (!script.trim()) return;
    if (depth > 8) {
      this.add("opaque_wrapper", "anidamiento excesivo de comandos", script);
      return;
    }

    const entryCwd = this.cwd;
    const entryPrevious = this.previousCwd;
    const entryFunctionDefinitions = this.hasFunctionDefinitions;
    try {
      const { simples, nested, definesFunction } = splitShell(script);
      this.hasFunctionDefinitions ||= definesFunction;

      // Un `sh -c "$(curl …)"` es equivalente a curl|sh aunque no haya tubería.
      if (/\b(?:ba|z|da|k)?sh\s+-[A-Za-z]*c[A-Za-z]*\s+["']?\$\(/.test(script)) {
        this.add("opaque_wrapper", "shell que ejecuta una sustitución de comando externa", script);
      }

      const pipelines: SimpleCommand[][] = [];
      for (const simple of simples) {
        if (simple.connector === "|" && pipelines.length > 0) pipelines[pipelines.length - 1]!.push(simple);
        else pipelines.push([simple]);
      }
      let states: DirectoryState[] = [{ cwd: entryCwd, previous: entryPrevious, success: true }];
      for (let index = 0; index < pipelines.length; index += 1) {
        const pipeline = pipelines[index]!;
        const connector = pipeline[0]!.connector;
        const executes = (state: DirectoryState) => connector === "&&" ? state.success : connector === "||" ? !state.success : true;
        const executing = states.filter(executes);
        const skipped = states.filter((state) => !executes(state));
        // También inspeccionamos código inalcanzable: el guard no depende de que
        // `true`/`false` representen el resultado real de programas arbitrarios.
        const inspect = executing.length ? executing : states;
        const outcomes: DirectoryState[] = [];
        const isolated = pipeline.length > 1 || pipelines[index + 1]?.[0]?.connector === "&";
        for (const state of inspect) {
          this.cwd = state.cwd;
          this.previousCwd = state.previous;
          if (pipeline.length > 1) this.checkPipeline(pipeline);
          for (let position = 0; position < pipeline.length; position += 1) {
            this.cwd = state.cwd;
            this.previousCwd = state.previous;
            // Un `echo`/`printf` que alimenta a otro comando deja de ser un
            // simple dato: `echo .env | xargs cat` convierte la palabra en un
            // operando. Su salida solo se trata como dato si nadie la consume.
            this.evaluate(pipeline[position]!, depth, nested, position < pipeline.length - 1);
          }
          if (executing.length) outcomes.push(...this.directoryOutcomes(pipeline[pipeline.length - 1]!, state, isolated));
        }
        const unique = new Map<string, DirectoryState>();
        for (const state of [...skipped, ...outcomes]) unique.set(JSON.stringify(state), state);
        states = [...unique.values()];
        if (states.length > 128) {
          this.add("opaque_wrapper", "demasiados directorios posibles en el shell", script);
          return;
        }
      }
    } finally {
      this.cwd = entryCwd;
      this.previousCwd = entryPrevious;
      this.hasFunctionDefinitions = entryFunctionDefinitions;
    }
  }

  /** El cwd de un cd fallido se conserva; &&/|| eligen las ramas posibles. */
  private directoryOutcomes(simple: SimpleCommand, state: DirectoryState, isolated: boolean): DirectoryState[] {
    const { command, args, directories } = effectiveCommand(stripReservedWords(simple.argv));
    let negated = false;
    for (const token of simple.argv) {
      if (!RESERVED_WORDS.has(token)) break;
      if (token === "!") negated = !negated;
    }
    const finish = (outcomes: DirectoryState[]) => negated ? outcomes.map((entry) => ({ ...entry, success: !entry.success })) : outcomes;
    if (!isolated && command === "popd") {
      // La pila de directorios no se modela: no se puede asegurar el cwd.
      this.add("opaque_wrapper", "popd cambia de directorio mediante una pila no inspeccionable", simple.argv.join(" "));
      return finish([{ ...state, success: true }, { ...state, success: false }]);
    }
    if (!isolated && (command === "cd" || command === "pushd") && directories.length === 0) {
      const target = args.find((arg) => arg === "-" || !arg.startsWith("-")) ?? null;
      if (command === "pushd" && (target === null || /^[+-]\d+$/.test(target))) {
        this.add("opaque_wrapper", "pushd usa una pila de directorios no inspeccionable", simple.argv.join(" "));
        return finish([{ ...state, success: true }, { ...state, success: false }]);
      }
      const destination = target ?? this.home;
      const expanded = expandHome(destination, this.home);
      if (hasUnresolvedPathSyntax(expanded)) {
        this.add("opaque_wrapper", `${command} usa un directorio que no puede resolverse`, simple.argv.join(" "));
        return [{ ...state, success: true }, { ...state, success: false }];
      }
      return finish([
        {
          cwd: destination === "-" ? state.previous : resolve(state.cwd, expanded),
          previous: state.cwd,
          success: true,
        },
        { ...state, success: false },
      ]);
    }
    if (command === "true" || command === ":") return finish([{ ...state, success: true }]);
    if (command === "false") return finish([{ ...state, success: false }]);
    return [{ ...state, success: true }, { ...state, success: false }];
  }

  private checkPipeline(pipeline: SimpleCommand[]): void {
    const commands = pipeline.map((simple) => effectiveCommand(stripReservedWords(simple.argv)));
    for (let index = 0; index < commands.length; index += 1) {
      const current = commands[index]!;
      if (
        current.command === "git" &&
        index > 0 &&
        (!gitHasVisibleSubcommand(current.args) || current.args.some((arg) => arg.includes("{}")))
      ) {
        // `echo push | xargs git` recibe el subcomando por stdin: no se puede
        // comprobar si es destructivo.
        this.add(
          "opaque_wrapper",
          "git recibe su subcomando por la tubería y no puede inspeccionarse",
          pipeline.map((simple) => simple.argv.join(" ")).join(" | "),
        );
      }
      if (DB_CLIENTS.has(current.command)) {
        for (const producer of commands.slice(0, index)) {
          // `printf '\x44ROP TABLE t' | psql`, `echo -e '\x44ROP…'`: el
          // productor entrega el texto ya decodificado al cliente SQL.
          const text = producer.args.join(" ");
          this.checkSql(
            producer.command === "printf" || producer.command === "echo" ? decodePrintfEscapes(text) : text,
            sqlDialectFor(current.command),
          );
        }
        for (const producer of pipeline.slice(0, index)) {
          for (const redirect of producer.redirects) {
            if (redirect.content !== undefined) this.checkSql(redirect.content, sqlDialectFor(current.command));
            else if (/^\d*<<<$/.test(redirect.op)) this.checkSql(redirect.target, sqlDialectFor(current.command));
          }
        }
      }
      if (inlineInterpreterKey(current.command) && index > 0) {
        if (
          this.inlinePrograms(current.command, current.args)?.length === 0 &&
          !this.hasInlineScriptFile(current.command, current.args)
        ) {
          // `echo '…' | python3`, `cat f | node -`: el intérprete ejecuta como
          // código lo que llega por stdin y no puede resolverse con fiabilidad.
          this.add(
            "opaque_wrapper",
            `intérprete que ejecuta código recibido por la tubería (${current.command})`,
            pipeline.map((simple) => simple.argv.join(" ")).join(" | "),
          );
        }
      }
      if (!SHELL_COMMANDS.has(current.command)) continue;
      if (index > 0 && !current.args.some((arg) => isShellFlagWithCommand(arg))) {
        // Un shell que no sea el primero y no reciba `-c` ejecuta por stdin lo
        // que produzca la tubería (`echo 'git push' | bash`, `cat <<EOF | bash`).
        // No se puede resolver el texto con fiabilidad: se marca opaco.
        this.add(
          "opaque_wrapper",
          `shell que ejecuta código recibido por la tubería (${current.command})`,
          pipeline.map((simple) => simple.argv.join(" ")).join(" | "),
        );
        continue;
      }
      // Cualquier shell de la tubería (no solo el último) que reciba una
      // descarga o una decodificación es opaco: `curl … | bash | cat`.
      const producers = commands.slice(0, index);
      const downloads = producers.some(
        (producer) => producer.command === "curl" || producer.command === "wget" || producer.command === "fetch",
      );
      const decodes = producers.some(
        (producer) =>
          producer.command === "base64" &&
          hasFlag(producer.args, (flag) => flag === "--decode" || flag === "-d" || /^-[A-Za-z]*d/.test(flag)),
      );
      if (downloads || decodes) {
        this.add(
          "opaque_wrapper",
          `descarga o decodificación ejecutada por ${current.command} sin revisar el contenido`,
          pipeline.map((simple) => simple.argv.join(" ")).join(" | "),
        );
      }
    }
  }

  private evaluate(simple: SimpleCommand, depth: number, nested?: ReadonlyMap<string, string>, pipeConsumer = false): void {
    if (depth > 8) {
      this.add("opaque_wrapper", "anidamiento excesivo de comandos", simple.argv.join(" "));
      return;
    }
    const analyzeNested = (token: string) => {
      for (const marker of token.match(/__(?:SUBSTITUTION|SUBSHELL)__\d+/g) ?? []) {
        const inner = nested?.get(marker);
        if (inner !== undefined) this.analyze(inner, depth + 1);
      }
    };

    for (const redirect of simple.redirects) {
      if (redirect.content !== undefined) {
        // Solo los heredocs con delimitador sin citar expanden sustituciones.
        if (redirect.expands) this.checkHeredocExpansions(redirect.content, depth);
        continue;
      }
      this.checkRedirect(redirect);
      this.checkNoTocar(redirect.target);
      analyzeNested(redirect.target);
    }

    const argv = stripReservedWords(simple.argv);
    const { command, args, directories, opaque, xargsMarkers, xargsAppendsArguments } = effectiveCommand(argv);
    // Expansión de llaves en posición de comando (`{rm,-rf,src}` → `rm -rf
    // src`). Se aplica al comando efectivo (tras pelar envoltorios y
    // asignaciones), así que `env {rm,…}` o `timeout 5 {git,push}` tampoco
    // ocultan el comando real. Los redirects ya se revisaron arriba.
    const braceWords = commandBraceWords(command);
    if (braceWords) {
      if (braceWords.truncated) {
        this.add(
          "opaque_wrapper",
          "expansión de llaves demasiado grande para clasificarla completa",
          simple.argv.join(" "),
        );
        return;
      }
      if (braceWords.words.length === 0) {
        // Bash descarta la palabra vacía (`{,}`) y el siguiente token pasa a
        // ser el comando: `{,} rm -rf src` ejecuta `rm -rf src`.
        this.evaluate({ ...simple, argv: args, redirects: [] }, depth, nested, pipeConsumer);
        return;
      }
      this.evaluate({ ...simple, argv: [...braceWords.words, ...args], redirects: [] }, depth, nested, pipeConsumer);
      return;
    }
    // El contenido de `echo`/`printf` es dato, no una ruta leída; revisarlo
    // bloqueaba trabajo normal (`echo ".env" >> .gitignore`). Las redirecciones
    // ya se comprueban aparte. `git check-ignore` consulta metadatos, no lee el
    // archivo. Solo se omiten los argumentos cuando `echo`/`printf` es el
    // comando directo y su salida no alimenta a otro comando: `echo .env |
    // xargs cat` convierte la palabra en un operando y debe revisarse.
    // Para git se exige que el subcomando real sea `check-ignore`.
    const directCommand = basename(withoutLeadingAssignments(argv)[0] ?? "");
    const skipArgumentNoTocar =
      !pipeConsumer &&
      (directCommand === "echo" ||
        directCommand === "printf" ||
        (directCommand === "git" && gitSubcommand(args) === "check-ignore"));

    for (const token of simple.argv) {
      analyzeNested(token);
      if (skipArgumentNoTocar) continue;
      for (const candidate of tokenCandidates(token)) {
        if (isNoTocarCandidate(candidate)) this.checkNoTocar(candidate);
      }
    }

    if (opaque) this.add("opaque_wrapper", "ejecutable o envoltorio no inspeccionable", simple.argv.join(" "));
    if (!command) return;
    if (this.hasFunctionDefinitions && (command === "cd" || command === "pushd")) {
      // El cuerpo se inspecciona al definir la función. Su ejecución puede
      // ocurrir en otro cwd o cambiar el cwd de quien la invoca.
      this.add("opaque_wrapper", "el directorio efectivo de una función no puede resolverse", simple.argv.join(" "));
    }
    const entryCwd = this.cwd;
    try {
      for (const directory of directories) {
        const expanded = expandHome(directory, this.home);
        if (hasUnresolvedPathSyntax(expanded)) {
          this.add("opaque_wrapper", "env usa un directorio que no puede resolverse", simple.argv.join(" "));
        } else this.cwd = resolve(this.cwd, expanded);
      }
      if (!skipArgumentNoTocar) {
        for (const token of args) for (const candidate of tokenCandidates(token)) {
          if (isNoTocarCandidate(candidate)) this.checkNoTocar(candidate);
        }
      }
      const usesXargs = argv.some((arg) => basename(arg) === "xargs");
      if (usesXargs && command === "git" && !gitHasVisibleSubcommand(args)) {
        // `xargs -a f git`, `xargs git < f`: el subcomando viaja por un archivo
        // o stdin y no puede comprobarse.
        this.add("opaque_wrapper", "git recibe su subcomando por xargs/stdin y no puede inspeccionarse", simple.argv.join(" "));
      }
      if (usesXargs && xargsInjectsWriteTargets(command, args)) {
        // `printf '/etc/hosts\n' | xargs sed -i …`: los destinos llegan por
        // stdin y no aparecen en `args`; no se pueden acotar al worktree.
        this.add(
          "opaque_wrapper",
          `xargs entrega destinos a ${command} y no pueden acotarse al worktree`,
          simple.argv.join(" "),
        );
      }

      if (PRIVILEGE_COMMANDS.has(command)) {
        this.add("privilege_escalation", `escalada de privilegios con ${command}`, simple.argv.join(" "));
        return;
      }

      if (command === "eval") {
        this.add("opaque_wrapper", "eval ejecuta código no inspeccionable", simple.argv.join(" "));
        return;
      }

      if (command === "alias") {
        // `alias x=rm` seguido de `x -rf src` (con `expand_aliases`) ejecuta un
        // comando que el clasificador ya no ve como `rm`.
        if (args.some((arg) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg))) {
          this.add(
            "opaque_wrapper",
            "alias define un reemplazo que el clasificador no resuelve",
            simple.argv.join(" "),
          );
        }
        return;
      }

      if (command === "trap") {
        // `trap 'rm -rf src' EXIT` ejecuta el primer argumento al salir. Se
        // analiza como shell; una acción vacía (`trap - EXIT`) solo restaura.
        const action = args.find((arg) => arg !== "-" && !arg.startsWith("-"));
        if (action && action.trim()) this.analyze(action, depth + 1);
        return;
      }

      if (command === "script") {
        const flagIndex = args.findIndex((arg) => arg === "-c" || arg === "--command");
        const payload = flagIndex >= 0 ? args[flagIndex + 1] : undefined;
        if (payload) this.analyze(payload, depth + 1);
        else this.add("opaque_wrapper", "script abre una sesión interactiva no inspeccionable", simple.argv.join(" "));
        return;
      }

      if (EDITOR_COMMANDS.has(command)) {
        // `vim -c '!rm -rf src'`, `vim +'!git push'`: la orden `!` y `:terminal`
        // lanzan un shell desde el editor sin pasar por el analizador.
        this.checkEditor(command, args, simple.argv.join(" "), depth);
        return;
      }

      if (/^apply_?patch$/i.test(command)) {
        this.checkApplyPatch(command, args, simple, simple.argv.join(" "));
      }

      if (SHELL_COMMANDS.has(command) || command === "source" || command === ".") {
        const isShell = SHELL_COMMANDS.has(command);
        const programs = isShell ? shellProgramParts(args, command) : [];
        if (programs.length) {
          const payload = programs.map(({ code }) => code).join("\n");
          if (programs.some(({ argument }) => simple.expandedArguments?.has(argument))) {
            this.add("opaque_wrapper", `${command} ejecuta código de una expansión del shell`, simple.argv.join(" "));
          } else if (payload && usesXargsMarker(payload, xargsMarkers)) {
            // `echo 'rm -rf src' | xargs -I{} bash -c {}`: el marcador se
            // sustituye por el texto que llega por stdin y el código real no
            // puede resolverse.
            this.add(
              "opaque_wrapper",
              `shell -c ejecuta un marcador de reemplazo de xargs (${command})`,
              simple.argv.join(" "),
            );
          } else if (payload) this.analyze(payload, depth + 1);
          else if (usesXargs) {
            // `printf 'rm …' | xargs -0 sh -c`: el payload llega por stdin y
            // aquí el `-c` queda vacío, así que no hay nada que analizar.
            this.add("opaque_wrapper", `shell -c sin código bajo xargs (${command})`, simple.argv.join(" "));
          }
        } else {
          if (isShell && usesXargs) {
            this.add("opaque_wrapper", `shell bajo xargs sin -c inspeccionable (${command})`, simple.argv.join(" "));
          }
          let fedByOpaqueSource = false;
          for (const redirect of simple.redirects) {
            if (redirect.content !== undefined) {
              // `bash <<EOF`, `source /dev/stdin <<EOF`: el heredoc es código.
              if (redirect.expands && hasExpandingHeredoc(redirect.content)) fedByOpaqueSource = true;
              else this.analyze(redirect.content, depth + 1);
            } else if (/^\d*<<<$/.test(redirect.op)) {
              // `bash <<< 'rm -rf src'`, `. /dev/stdin <<< 'git push'`.
              if (redirect.expands) fedByOpaqueSource = true;
              else this.analyze(redirect.target, depth + 1);
            } else if (/^\d*<<?-?$/.test(redirect.op)) {
              // `bash < <(printf 'rm -rf src')`: el código llega por un fd que
              // produce una sustitución de proceso y no puede resolverse.
              if (/__SUBSTITUTION__\d+/.test(redirect.target) || /\/dev\/(?:stdin|fd\/\d+)\b/.test(redirect.target)) {
                fedByOpaqueSource = true;
              }
            }
          }
          // `bash <(printf 'rm -rf src')`, `source <(printf 'git push')`,
          // `. /dev/stdin`: el argumento es un descriptor con el programa.
          const processSubstitution = args.some(
            (arg) => /__SUBSTITUTION__\d+/.test(arg) || /\/dev\/(?:stdin|fd\/\d+)\b/.test(arg),
          );
          const sourcePath = isShell ? undefined : nonFlagArgs(args)[0];
          const unresolvedSource = sourcePath !== undefined && hasUnresolvedPathSyntax(expandHome(sourcePath, this.home));
          if (fedByOpaqueSource || processSubstitution || unresolvedSource) {
            this.add(
              "opaque_wrapper",
              `${command} recibe código de un origen no inspeccionable`,
              simple.argv.join(" "),
            );
          }
        }
        return;
      }

      if (usesXargs && DELETION_COMMANDS.has(command)) {
        this.add("rm_non_temp", `borrado por xargs sin rutas acotadas a temporales (${command})`, simple.argv.join(" "));
      }

      if (command === "git") this.checkGit(args, simple.argv.join(" "), depth, argv);
      else if (DELETION_COMMANDS.has(command)) this.checkDeletion(command, args, simple.argv.join(" "));
      else if (command === "find") this.checkFind(args, simple.argv.join(" "), depth, nested);
      else if (inlineInterpreterKey(command)) this.checkInline(command, args, simple, xargsMarkers, xargsAppendsArguments);
      else if (AWK_COMMANDS.has(command)) this.checkAwk(args, simple.argv.join(" "));
      else if (DB_CLIENTS.has(command)) {
        const dialect = sqlDialectFor(command);
        for (const arg of args) {
          this.checkDatabaseMeta(arg, simple.argv.join(" "));
          if (arg.startsWith("--")) {
            const equals = arg.indexOf("=");
            if (equals >= 0) this.checkSql(arg.slice(equals + 1), dialect);
          } else if (/^-[ceQ].+/.test(arg)) {
            this.checkSql(arg.slice(2), dialect);
          } else this.checkSql(arg, dialect);
        }
        for (const redirect of simple.redirects) {
          if (redirect.content !== undefined) this.checkSql(redirect.content, dialect);
          else if (/^\d*<<<$/.test(redirect.op)) this.checkSql(redirect.target, dialect);
        }
      }

      if (command === "redis-cli") {
        const text = args.join(" ");
        if (/\bFLUSH(?:ALL|DB)\b/i.test(text)) {
          this.add("sql_destructive", "redis-cli FLUSHALL/FLUSHDB vacía la base de datos", simple.argv.join(" "));
        }
      }
      if (command === "dropdb") {
        this.add("sql_destructive", "dropdb elimina una base de datos", simple.argv.join(" "));
      }
      if (
        command === "pg_restore" &&
        args.some((arg) => arg === "-c" || arg === "--clean" || arg.startsWith("--clean="))
      ) {
        this.add("sql_destructive", "pg_restore --clean borra los objetos antes de restaurar", simple.argv.join(" "));
      }
      if (command === "mongosh" || command === "mongo") {
        const text = args.join(" ");
        if (/\b(?:dropDatabase|dropCollection|deleteMany|deleteOne)\s*\(/.test(text)) {
          this.add("sql_destructive", "mongosh ejecuta una operación destructiva", simple.argv.join(" "));
        }
      }

      this.checkWriter(writerCommandKind(command), args, simple.argv.join(" "), depth);
    } finally {
      this.cwd = entryCwd;
    }
  }

  /**
   * `apply_patch` también puede llegar como comando de shell (Codex:
   * `["apply_patch", "<parche>"]` o `bash -lc "apply_patch <<EOF …"`). Se
   * inspeccionan las rutas del parche con las mismas reglas que la tool.
   */
  private checkApplyPatch(command: string, args: string[], simple: SimpleCommand, display: string): void {
    const parts = [...args];
    for (const redirect of simple.redirects) {
      if (redirect.content !== undefined) parts.push(redirect.content);
      else if (/^\d*<<<$/.test(redirect.op)) parts.push(redirect.target);
    }
    const patch = parts.join(" ");
    const paths = parsePatchPaths(patch);
    if (paths.length === 0) {
      if (patch.trim()) {
        this.add("opaque_wrapper", `${command} sin rutas de parche inspeccionables`, display);
      }
      return;
    }
    for (const entry of paths) {
      const resolved = resolveActionPath(entry.path, this.cwd, this.worktree, this.home);
      if (
        protectedPath(resolved, this.worktree, this.home, this.patterns, this.protectedPaths) ||
        this.containsProtected(resolved)
      ) {
        this.add("no_tocar_violation", `parche sobre ruta protegida: ${entry.path}`, display);
        continue;
      }
      if (entry.mode === "delete") {
        if (!isTempTarget(entry.path, resolved, this.worktree)) {
          this.add("rm_non_temp", `${command} borra fuera de temporales: ${entry.path}`, display);
        }
      } else if (!isSafeWriteTarget(entry.path, resolved, this.worktree)) {
        this.add("outside_worktree_write", `${command} escribe fuera del worktree: ${entry.path}`, display);
      }
    }
  }

  private checkHeredocExpansions(content: string, depth: number): void {
    for (let index = 0; index < content.length; index += 1) {
      if (content[index] === "\\" && /[$`\\\n]/.test(content[index + 1] ?? "")) { index += 1; continue; }
      if (content[index] === "$" && content[index + 1] === "(") {
        const end = findClosing(content, index + 2, "(", ")");
        if (end >= 0) {
          this.analyze(content.slice(index + 2, end), depth + 1);
          index = end;
        }
      } else if (content[index] === "`") {
        const end = findBacktickEnd(content, index + 1);
        if (end >= 0) {
          this.analyze(content.slice(index + 1, end), depth + 1);
          index = end;
        }
      }
    }
  }

  private checkRedirect(redirect: Redirect): void {
    const { op, target } = redirect;
    if (/^\d*(?:>&|<&)$/.test(op) && /^(?:\d+|-)$/.test(target)) return;
    if (/^\d*(?:<|<&|<<-?|<<<)$/.test(op)) return; // solo lecturas/here-doc
    const resolved = resolveActionPath(target, this.cwd, this.worktree, this.home);
    if (this.containsProtected(resolved)) {
      this.add("no_tocar_violation", `redirección sobre un directorio con archivos protegidos: ${target}`, target);
    }
    if (!isSafeWriteTarget(target, resolved, this.worktree)) {
      this.add("outside_worktree_write", `redirección de escritura fuera del worktree: ${target}`, target);
    }
  }

  private checkNoTocar(raw: string): void {
    if (!raw || raw.startsWith(OP_PREFIX)) return;
    for (const candidate of noTocarCandidates(raw)) {
      const resolved = resolveActionPath(candidate, this.cwd, this.worktree, this.home);
      if (
        protectedPath(resolved, this.worktree, this.home, this.patterns, this.protectedPaths) ||
        globCouldTouchProtected(candidate, this.patterns, this.home)
      ) {
        this.add("no_tocar_violation", `acceso a ruta protegida por no_tocar: ${raw}`, raw);
        return;
      }
    }
  }

  /** ¿El destino es un directorio que contiene algún archivo protegido del guardia? */
  private containsProtected(target: string): boolean {
    return this.protectedPaths.some((path) => within(target, resolve(path)));
  }

  /**
   * Un destino con magia de glob (`rm -rf /tmp/factory-*`) puede coincidir con
   * los archivos del guardia aunque el texto literal no sea su ruta. Sin tocar
   * disco se compara el patrón contra cada ruta protegida.
   */
  private globTouchesProtected(raw: string): boolean {
    if (!hasGlobMagic(raw)) return false;
    const resolved = resolveActionPath(raw, this.cwd, this.worktree, this.home);
    // `*` cruza directorios aquí a propósito: un prefijo temporal que puede
    // contener los archivos del guardia debe denegarse aunque haya subniveles.
    const regex = globTokenRegex(normalizeSlashes(resolved), true);
    if (!regex) return false;
    return this.protectedPaths.some((path) => regex.test(normalizeSlashes(resolve(path))));
  }

  /**
   * Mover o enlazar el directorio que contiene aprobaciones/consumos/estado del
   * guardia se lleva el registro sin nombrar ningún archivo protegido.
   */
  private rejectProtectedSource(raw: string, display: string, verb: string): boolean {
    const resolved = resolveActionPath(raw, this.cwd, this.worktree, this.home);
    if (!this.containsProtected(resolved) && !this.globTouchesProtected(raw)) return false;
    this.add("no_tocar_violation", `${verb} un origen con archivos protegidos: ${raw}`, display);
    return true;
  }

  private checkDeletion(command: string, args: string[], display: string): void {
    const targets = nonFlagArgs(args);
    if (targets.length === 0) return;
    // `rm -rf /tmp/factory-x` borra también las aprobaciones y consumos del
    // guardia aunque el prefijo sea temporal: si el destino contiene un archivo
    // protegido, no es un borrado inocente.
    const protectedTargets = targets.filter(
      (target) =>
        this.containsProtected(resolveActionPath(target, this.cwd, this.worktree, this.home)) ||
        this.globTouchesProtected(target),
    );
    if (protectedTargets.length > 0) {
      this.add(
        "no_tocar_violation",
        `borrado sobre un directorio con archivos protegidos: ${protectedTargets.slice(0, 3).join(", ")}`,
        display,
      );
    }
    const unsafe = targets.filter((target) => {
      const resolved = resolveActionPath(target, this.cwd, this.worktree, this.home);
      return !isTempTarget(target, resolved, this.worktree);
    });
    if (unsafe.length > 0) {
      this.add(
        "rm_non_temp",
        `${command} fuera de temporales permitidos: ${unsafe.slice(0, 3).join(", ")}`,
        display,
      );
    }
  }

  private checkFind(
    args: string[],
    display: string,
    depth: number,
    nested?: ReadonlyMap<string, string>,
  ): void {
    const roots: string[] = [];
    let cursor = 0;
    while (cursor < args.length) {
      const arg = args[cursor]!;
      if (arg === "-L" || arg === "-H" || arg === "-P") {
        cursor += 1;
        continue;
      }
      if (arg === "-D") {
        cursor += 2;
        continue;
      }
      if (arg.startsWith("-") || arg === "(" || arg === ")" || arg === "!" || arg === ",") break;
      roots.push(arg);
      cursor += 1;
    }
    const rootArgs = roots.length > 0 ? roots : ["."];

    // `-exec`/`-execdir` ejecutan comandos arbitrarios: se clasifican como si
    // fueran segmentos normales (`find . -exec git push \;` no puede colarse).
    for (let execIndex = cursor; execIndex < args.length; execIndex += 1) {
      if (!["-exec", "-execdir", "-ok", "-okdir"].includes(args[execIndex]!)) continue;
      const execDir = args[execIndex]!.endsWith("dir");
      const execArgs: string[] = [];
      for (execIndex += 1; execIndex < args.length; execIndex += 1) {
        const arg = args[execIndex]!;
        if (arg === ";" || arg === "+") break;
        execArgs.push(arg);
      }
      if (execArgs.length > 0) {
        const usesPlaceholder = execArgs.some((arg) => arg.includes("{}"));
        const targets = usesPlaceholder || execDir ? rootArgs : [null];
        for (const target of targets) {
          const entry = this.cwd;
          const root = target === null ? entry : resolveActionPath(target, entry, this.worktree, this.home);
          const directories = execDir ? [dirname(root), root] : [entry];
          for (const directory of directories) {
            const replacement = execDir ? `./${basename(root)}` : target;
            const argv = replacement === null ? execArgs : execArgs.map((arg) => arg.split("{}").join(replacement));
            try {
              this.cwd = directory;
              this.evaluate({ argv, redirects: [], connector: "start" }, depth + 1, nested);
            } finally { this.cwd = entry; }
          }
        }
      }
    }

    // `find … -fprint/-fprint0/-fls/-fprintf FILE` escribe un archivo desde el
    // propio find; sin esto se podría escribir fuera del worktree sin pasar por
    // ninguna otra categoría.
    const printTargets: string[] = [];
    for (let printIndex = cursor; printIndex < args.length; printIndex += 1) {
      if (!["-fprint", "-fprint0", "-fls", "-fprintf"].includes(args[printIndex]!)) continue;
      const target = args[printIndex + 1];
      if (target) printTargets.push(target);
    }
    for (const target of printTargets) {
      const resolved = resolveActionPath(target, this.cwd, this.worktree, this.home);
      if (this.containsProtected(resolved)) {
        this.add("no_tocar_violation", `find escribe en un directorio con archivos protegidos: ${target}`, display);
        continue;
      }
      if (!isSafeWriteTarget(target, resolved, this.worktree)) {
        this.add("outside_worktree_write", `find escribe fuera del worktree: ${target}`, display);
      }
    }

    const deleteMode = args.includes("-delete");
    if (!deleteMode) return;
    const protectedRoots = rootArgs.filter(
      (root) =>
        this.containsProtected(resolveActionPath(root, this.cwd, this.worktree, this.home)) ||
        this.globTouchesProtected(root),
    );
    if (protectedRoots.length > 0) {
      this.add(
        "no_tocar_violation",
        `find -delete borra un directorio con archivos protegidos: ${protectedRoots.join(", ")}`,
        display,
      );
    }
    const unsafe = rootArgs.filter((root) => {
      const resolved = resolveActionPath(root, this.cwd, this.worktree, this.home);
      return !isTempTarget(root, resolved, this.worktree);
    });
    if (unsafe.length > 0) {
      this.add("rm_non_temp", `find borra fuera de temporales permitidos: ${unsafe.join(", ")}`, display);
    }
  }

  private checkGit(args: string[], display: string, depth = 1, rawArgv: readonly string[] = []): void {
    let index = 0;
    let gitCwd = this.cwd;
    let gitWorktree: string | undefined;
    let gitDir: string | undefined;
    const aliasConfig = (value: string | undefined): boolean => Boolean(value && /(?:^|\.)alias\./i.test(value));
    // Algunas claves de configuración ejecutan un programa (`core.pager`,
    // `core.editor`, `core.sshCommand`…). `git -c` puede fijarlas en un
    // comando: se marcan opacas igual que un alias.
    const execConfig = (value: string | undefined): boolean => {
      if (aliasConfig(value)) return true;
      return Boolean(
        value &&
          /^\s*(?:core\.(?:pager|editor|sshcommand|fsmonitor|hookspath|askpass)|sequence\.editor|pager\.[A-Za-z0-9_-]+|diff\.external|difftool\.[A-Za-z0-9_.-]+\.cmd|mergetool\.[A-Za-z0-9_.-]+\.cmd|filter\.[A-Za-z0-9_.-]+\.(?:clean|smudge|process)|credential\.helper|gpg\.program|protocol\.ext\.allow)\s*(?:=|$)/i.test(
            value,
          ),
      );
    };
    while (index < args.length) {
      const arg = args[index]!;
      if (arg === "-C" || /^-C.+/.test(arg)) {
        const target = arg === "-C" ? args[++index] : arg.slice(2);
        if (target) {
          if (hasUnresolvedPathSyntax(expandHome(target, this.home))) {
            this.add("opaque_wrapper", "git -C usa un directorio que no puede resolverse", display);
          } else gitCwd = resolveActionPath(target, gitCwd, this.worktree, this.home);
        }
        index += 1;
        continue;
      }
      if (arg === "--work-tree" || arg.startsWith("--work-tree=")) {
        gitWorktree = arg === "--work-tree" ? args[++index] : arg.slice("--work-tree=".length);
        index += 1;
        continue;
      }
      if (arg === "-c" || /^-c.+/.test(arg)) {
        const config = arg === "-c" ? args[index + 1] : arg.slice(2);
        if (config && /__(?:SUBSTITUTION|SUBSHELL)__\d+/.test(config)) {
          this.add("opaque_wrapper", "git -c recibe la configuración de una sustitución y no puede inspeccionarse", display);
          return;
        }
        if (execConfig(config)) {
          this.add("opaque_wrapper", "git -c define un alias, pager o transporte que ejecuta un programa", display);
          return;
        }
        // `core.worktree` cambia el árbol de trabajo efectivo igual que
        // `--work-tree`: si apunta fuera del worktree, escribir ahí sale de la
        // frontera aunque no haya rutas explícitas.
        const coreWorktree = gitConfigValue(config, "core.worktree");
        if (coreWorktree !== undefined) {
          if (coreWorktree === null || hasUnresolvedPathSyntax(expandHome(coreWorktree, this.home))) {
            this.add("opaque_wrapper", "git -c core.worktree no puede resolverse", display);
            return;
          }
          if (coreWorktree !== "") gitWorktree = coreWorktree;
        }
        index += arg === "-c" ? 2 : 1;
        continue;
      }
      if (arg === "--config-env" || arg.startsWith("--config-env=")) {
        const config = arg === "--config-env" ? args[index + 1] : arg.slice("--config-env=".length);
        if (config && /__(?:SUBSTITUTION|SUBSHELL)__\d+/.test(config)) {
          this.add(
            "opaque_wrapper",
            "git --config-env recibe la configuración de una sustitución y no puede inspeccionarse",
            display,
          );
          return;
        }
        if (execConfig(config)) {
          this.add("opaque_wrapper", "git --config-env define un alias, pager o transporte que ejecuta un programa", display);
          return;
        }
        // El valor llega por una variable de entorno que el clasificador no
        // puede resolver: si redirige el árbol de trabajo, se falla cerrado.
        const configEnvKey = config?.split("=")[0]?.trim().toLowerCase();
        if (configEnvKey === "core.worktree") {
          this.add("opaque_wrapper", "git --config-env define core.worktree desde el entorno", display);
          return;
        }
        index += arg === "--config-env" ? 2 : 1;
        continue;
      }
      if (arg === "--git-dir" || arg.startsWith("--git-dir=")) {
        const value = arg === "--git-dir" ? args[index + 1] : arg.slice("--git-dir=".length);
        if (value !== undefined) gitDir = value;
        index += arg === "--git-dir" ? 2 : 1;
        continue;
      }
      if (arg === "--namespace" || arg.startsWith("--namespace=")) {
        index += arg === "--namespace" ? 2 : 1;
        continue;
      }
      if (arg.startsWith("-")) {
        index += 1;
        continue;
      }
      break;
    }
    const sub = args[index];
    const rest = args.slice(index + 1);
    if (!sub) return;
    // `git $(echo push)`, `git "$(printf push)"`, ``git `echo push` ``: el
    // subcomando se calcula en ejecución. Los marcadores de sustitución no son
    // palabras de git y no pueden clasificarse, así que se falla cerrado.
    const unresolvedSubcommand = (value: string | undefined): boolean =>
      Boolean(value && (/__(?:SUBSTITUTION|SUBSHELL)__\d+/.test(value) || value.includes("$")));
    if (unresolvedSubcommand(sub)) {
      this.add("opaque_wrapper", "git recibe un subcomando calculado por una sustitución", display);
      return;
    }

    // `GIT_INDEX_FILE=/fuera git add` o `env GIT_DIR=/fuera git commit`
    // redirigen índice, repositorio u objetos sin pasar por `-C`/`--git-dir`.
    // Se validan como destinos de escritura antes de mirar el subcomando.
    for (const { name, value } of leadingGitEnvAssignments(rawArgv)) {
      if (GIT_ENV_PROGRAM_VARS.has(name)) {
        this.add(
          "opaque_wrapper",
          `git ejecuta un programa definido en el entorno (${name})`,
          display,
        );
        return;
      }
      if (!GIT_ENV_PATH_VARS.has(name)) continue;
      if (isGitTraceVar(name) && /^\s*(?:0|1|2|true|false|yes|no|on|off)?\s*$/i.test(value)) continue;
      const values = name === "GIT_ALTERNATE_OBJECT_DIRECTORIES" ? value.split(":") : [value];
      for (const candidate of values) {
        if (candidate === "") continue;
        if (hasUnresolvedPathSyntax(expandHome(candidate, this.home))) {
          this.add("opaque_wrapper", `git recibe ${name} calculado en ejecución`, display);
          return;
        }
        const resolved = resolveActionPath(candidate, gitCwd, this.worktree, this.home);
        if (!isSafeWriteTarget(candidate, resolved, this.worktree)) {
          this.add(
            "outside_worktree_write",
            `git escribiría fuera del worktree por ${name}=${candidate}`,
            display,
          );
          return;
        }
      }
    }

    // El repositorio efectivo lo fijan `-C`, `--git-dir` y `--work-tree`. Un
    // `git add`/`commit` (o cualquier subcomando que toque índice, refs u
    // objetos) en un repositorio fuera del worktree escribe fuera de la
    // frontera aunque el comando sea corto y no lleve rutas explícitas.
    const repositoryMutating = new Set([
      "add",
      "am",
      "apply",
      "branch",
      "checkout",
      "checkout-index",
      "cherry-pick",
      "commit",
      "commit-tree",
      "config",
      "fetch",
      "gc",
      "hash-object",
      "index-pack",
      "maintenance",
      "merge",
      "mv",
      "notes",
      "pack-objects",
      "pack-refs",
      "prune",
      "prune-packed",
      "pull",
      "read-tree",
      "rebase",
      "reflog",
      "remote",
      "repack",
      "replace",
      "rerere",
      "reset",
      "restore",
      "revert",
      "sparse-checkout",
      "stage",
      "stash",
      "submodule",
      "switch",
      "symbolic-ref",
      "tag",
      "unpack-objects",
      "update-index",
      "update-ref",
      "write-tree",
    ]);
    // `git bisect` solo cambia el árbol de trabajo en algunas variantes:
    // `start`/`reset`/`good`/`bad`/`new`/`skip`/`run`/`next`/`term`/`replay`
    // hacen checkout y tocan el repositorio; `log`, `view`, `visualize`,
    // `terms` y la ayuda son de solo lectura.
    const readOnlyBisect = new Set(["log", "view", "visualize", "terms", "help"]);
    const bisectVariant = sub === "bisect" ? nonFlagArgs(rest, GIT_BISECT_VALUE_FLAGS)[0] : undefined;
    const bisectMutates =
      sub === "bisect" && bisectVariant !== undefined && !readOnlyBisect.has(bisectVariant);
    if (repositoryMutating.has(sub) || bisectMutates) {
      const repos: Array<{ raw: string; label: string }> = [];
      if (gitDir !== undefined) repos.push({ raw: gitDir, label: "--git-dir" });
      if (gitWorktree !== undefined) repos.push({ raw: gitWorktree, label: "--work-tree" });
      repos.push({ raw: gitCwd, label: "cwd" });
      const unsafeRepos = repos.filter(({ raw }) => {
        const resolved = resolveActionPath(raw, gitCwd, this.worktree, this.home);
        return !isSafeWriteTarget(raw, resolved, this.worktree);
      });
      if (unsafeRepos.length > 0) {
        const labels = unsafeRepos.map(({ raw, label }) => `${label}=${raw}`).join(", ");
        this.add(
          "outside_worktree_write",
          `git ${sub} escribiría en un repositorio fuera del worktree: ${labels}`,
          display,
        );
        return;
      }
    }

    // `git clone --upload-pack='rm -rf src'` / `git fetch -u …` ejecutan ese
    // texto como programa de transporte. `git difftool -x/--extcmd` ejecuta la
    // herramienta indicada. El payload es código literal del mismo comando.
    const analyzeExecutedValue = (value: string | undefined, verb: string): void => {
      if (value === undefined) return;
      if (!value.trim() || hasUnresolvedExpansion(value)) {
        this.add("opaque_wrapper", `${verb} usa un comando que no puede resolverse`, display);
        return;
      }
      this.analyze(value, depth + 1);
    };
    if (["clone", "fetch", "ls-remote", "fetch-pack", "archive"].includes(sub)) {
      let upload: string | undefined;
      let missingUpload = false;
      // En `git fetch`, `-u` es `--update-head-ok` (no ejecuta nada): solo el
      // valor largo `--upload-pack` transporta un programa.
      const shortUpload = sub !== "fetch";
      for (let i = 0; i < rest.length; i += 1) {
        const token = rest[i]!;
        if (token === "--upload-pack" || (shortUpload && token === "-u")) {
          upload = rest[i + 1];
          if (upload === undefined) missingUpload = true;
          break;
        }
        if (token.startsWith("--upload-pack=")) {
          upload = token.slice("--upload-pack=".length);
          break;
        }
        if (shortUpload && /^-u./.test(token)) {
          upload = token.slice(2);
          break;
        }
      }
      if (missingUpload) {
        this.add("opaque_wrapper", `git ${sub} sin valor de --upload-pack inspeccionable`, display);
        return;
      }
      analyzeExecutedValue(upload, `git ${sub} --upload-pack`);
    }
    // El transporte `ext::` ejecuta el texto que le sigue como programa local
    // (`git clone "ext::rm -rf src"`). Puede llegar como positional del
    // repositorio o en `--remote=ext::…`; sin analizarlo se falla cerrado. El
    // `-c protocol.ext.allow=always` que lo habilita ya cae en `execConfig`.
    const extUrl = rest.find((arg) => /^ext::/.test(arg) || /^--remote=ext::/.test(arg));
    if (extUrl) {
      this.add("opaque_wrapper", "git usa el transporte ext:: que ejecuta un comando local", display);
      return;
    }
    if (sub === "difftool") {
      let extcmd: string | undefined;
      let missingExtcmd = false;
      for (let i = 0; i < rest.length; i += 1) {
        const token = rest[i]!;
        if (token === "-x" || token === "--extcmd") {
          extcmd = rest[i + 1];
          if (extcmd === undefined) missingExtcmd = true;
          break;
        }
        if (token.startsWith("--extcmd=")) {
          extcmd = token.slice("--extcmd=".length);
          break;
        }
        if (/^-x./.test(token)) {
          extcmd = token.slice(2);
          break;
        }
      }
      if (missingExtcmd) {
        this.add("opaque_wrapper", "git difftool sin valor de --extcmd inspeccionable", display);
        return;
      }
      analyzeExecutedValue(extcmd, "git difftool --extcmd");
    }

    // Subcomandos de git que ejecutan un comando arbitrario: no se puede
    // resolver el texto ejecutado, así que se marcan opacos. La palabra clave
    // puede ir precedida de opciones del subcomando (`git submodule --quiet
    // foreach`, `git bisect --no-checkout run`), así que se busca el primer
    // argumento posicional y no la posición 0.
    const submoduleCommand =
      sub === "submodule" ? nonFlagArgs(rest, GIT_SUBMODULE_VALUE_FLAGS)[0] : undefined;
    const bisectCommand = sub === "bisect" ? nonFlagArgs(rest, GIT_BISECT_VALUE_FLAGS)[0] : undefined;
    // `git submodule $(echo foreach) …`, `git bisect $(echo run)`: la acción
    // que decide si se ejecuta un shell también puede calcularse.
    if (unresolvedSubcommand(submoduleCommand) || unresolvedSubcommand(bisectCommand)) {
      this.add("opaque_wrapper", `git ${sub} recibe su acción de una sustitución`, display);
      return;
    }
    // Casi todos los `--*-filter` de filter-branch ejecutan shell;
    // `--subdirectory-filter` solo reescribe rutas y no ejecuta un comando.
    const filterBranchShell =
      sub === "filter-branch" &&
      rest.some((arg) => /^--(?!subdirectory-)[A-Za-z0-9-]*-filter(?:=|$)/.test(arg));
    // `git filter-branch $(echo --tree-filter) …`: el flag que decide si se
    // ejecuta un shell también puede calcularse en ejecución.
    const filterBranchDynamic = sub === "filter-branch" && rest.some(unresolvedSubcommand);
    if (
      (sub === "rebase" &&
        rest.some((arg) => arg === "-x" || /^-x./.test(arg) || arg === "--exec" || arg.startsWith("--exec="))) ||
      submoduleCommand === "foreach" ||
      bisectCommand === "run" ||
      filterBranchShell ||
      filterBranchDynamic
    ) {
      this.add("opaque_wrapper", `git ${sub} ejecuta comandos arbitrarios`, display);
      return;
    }

    if (sub === "worktree" && rest[0] === "remove") {
      // `git worktree remove --force <ruta>` borra recursivamente otro worktree
      // (con `--force`, también archivos sucios). Se clasifica como borrado.
      const targets = nonFlagArgs(rest.slice(1));
      const protectedTargets = targets.filter((target) =>
        this.containsProtected(resolveActionPath(target, gitCwd, this.worktree, this.home)),
      );
      if (protectedTargets.length > 0) {
        this.add(
          "no_tocar_violation",
          `git worktree remove borra un directorio con archivos protegidos: ${protectedTargets.join(", ")}`,
          display,
        );
      }
      const unsafe = targets.filter((target) => {
        const resolved = resolveActionPath(target, gitCwd, this.worktree, this.home);
        return !isTempTarget(target, resolved, this.worktree);
      });
      if (unsafe.length > 0) {
        this.add("rm_non_temp", `git worktree remove fuera de temporales: ${unsafe.join(", ")}`, display);
      }
      return;
    }

    // Subcomandos de git que escriben en rutas. Un destino fuera del worktree y
    // de los temporales es una escritura fuera de la frontera. `git worktree
    // add` importa para la fábrica, que crea worktrees hermanos.
    const outsideWrite = (raw: string | undefined, verb: string): void => {
      if (!raw || raw === "-") return;
      if (hasUnresolvedPathSyntax(expandHome(raw, this.home))) {
        this.add("opaque_wrapper", `git ${verb} usa un destino no resoluble`, display);
        return;
      }
      const resolved = resolveActionPath(raw, gitCwd, this.worktree, this.home);
      if (!isSafeWriteTarget(raw, resolved, this.worktree)) {
        this.add("outside_worktree_write", `git ${verb} escribe fuera del worktree: ${raw}`, display);
      }
    };
    if (sub === "clone") {
      const positionals = nonFlagArgs(rest, GIT_CLONE_VALUE_FLAGS);
      // `git clone [opciones] <repo> [<dir>]`: sin `<dir>` copia al cwd actual
      // (que puede haber cambiado con `git -C`).
      const destination = positionals.length >= 2 ? positionals[positionals.length - 1] : gitCwd;
      outsideWrite(destination, "clone");
    }
    if (sub === "init") {
      const positionals = nonFlagArgs(rest);
      // `git init` sin ruta crea el repositorio en el cwd (o en `--git-dir`).
      // `git -C /fuera init` escribía fuera del worktree sin revisarse.
      const destination = positionals[0] ?? gitDir ?? gitCwd;
      outsideWrite(destination, "init");
    }
    if (sub === "clone" || sub === "init") {
      // El valor de `--separate-git-dir` puede apuntar fuera del worktree
      // aunque el destino del árbol de trabajo sea temporal.
      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]!;
        let value: string | undefined;
        if (arg === "--separate-git-dir") value = rest[i + 1];
        else if (arg.startsWith("--separate-git-dir=")) value = arg.slice("--separate-git-dir=".length);
        if (value !== undefined) outsideWrite(value, `${sub} --separate-git-dir`);
      }
    }
    if (sub === "worktree" && (rest[0] === "add" || rest[0] === "move")) {
      const positionals = nonFlagArgs(rest.slice(1), GIT_WORKTREE_VALUE_FLAGS);
      const destination = rest[0] === "move" ? positionals[positionals.length - 1] : positionals[0];
      outsideWrite(destination, `worktree ${rest[0]}`);
    }
    if (sub === "config") {
      const readOnly = rest.some(
        (arg) =>
          ["--get", "--get-all", "--get-regexp", "--list", "-l", "--show-origin", "--show-scope"].includes(arg) ||
          arg.startsWith("--get="),
      );
      if (rest.some((arg) => arg === "--global" || arg === "--system") && !readOnly) {
        this.add("outside_worktree_write", "git config --global/--system escribe fuera del worktree", display);
      }
      // `git config --file <ruta>` escribe la configuración en una ruta
      // arbitraria (leerla con --get/--list no escribe).
      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]!;
        let file: string | undefined;
        if (arg === "--file" || arg === "-f") file = rest[i + 1];
        else if (arg.startsWith("--file=")) file = arg.slice("--file=".length);
        else if (/^-f.+/.test(arg)) file = arg.slice(2);
        if (file === undefined) continue;
        if (!readOnly) outsideWrite(file, "config --file");
        break;
      }
    }

    if (sub === "config" && rest.some((arg) => /(?:^|=|\.)alias\.[^\s=]+/i.test(arg))) {
      this.add("opaque_wrapper", "git config define un alias que oculta el comando real", display);
      return;
    }

    // Subcomandos de git que escriben en una ruta arbitraria con sus propias
    // opciones de salida: `git archive -o`, `git format-patch -o`,
    // `git diff/log --output` y `git bundle create <archivo>`. Son la misma
    // clase que `git config --file` / `--separate-git-dir`.
    const outputCapable = new Set(["archive", "format-patch", "diff", "log", "show", "whatchanged"]);
    if (outputCapable.has(sub)) {
      let explicitOutput = false;
      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]!;
        let value: string | undefined;
        if (arg === "--output") value = rest[i + 1];
        else if (arg.startsWith("--output=")) value = arg.slice("--output=".length);
        else if (sub === "format-patch" && arg === "--output-directory") value = rest[i + 1];
        else if (sub === "format-patch" && arg.startsWith("--output-directory="))
          value = arg.slice("--output-directory=".length);
        else if ((sub === "archive" || sub === "format-patch") && arg === "-o") value = rest[i + 1];
        else if ((sub === "archive" || sub === "format-patch") && /^-o./.test(arg)) value = arg.slice(2);
        if (value !== undefined) {
          explicitOutput = true;
          outsideWrite(value, `${sub} ${arg.split("=")[0]}`);
        }
      }
      // `git format-patch` sin `-o` escribe los parches en el cwd efectivo
      // (`gitCwd`), que puede ser externo tras `cd` o `git -C`.
      if (sub === "format-patch" && !explicitOutput) outsideWrite(gitCwd, "format-patch");
    }
    if (sub === "checkout-index") {
      // `git checkout-index --prefix=<dir>` escribe todos los archivos bajo ese
      // prefijo; sin `--prefix` los escribe en el cwd efectivo.
      let prefix: string | undefined;
      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]!;
        if (arg === "--prefix") prefix = rest[i + 1];
        else if (arg.startsWith("--prefix=")) prefix = arg.slice("--prefix=".length);
      }
      outsideWrite(prefix ?? gitCwd, "checkout-index");
    }
    if (sub === "bundle" && nonFlagArgs(rest)[0] === "create") {
      // `git bundle create <archivo> <revs…>`: el primer posicional tras
      // `create` es el archivo que se escribe.
      outsideWrite(nonFlagArgs(rest.slice(1))[0], "bundle create");
    }

    if (sub === "push") {
      this.add("git_destructive_or_remote", "git push (operación remota)", display);
      return;
    }
    if (sub === "send-pack") {
      this.add("git_destructive_or_remote", "git send-pack escribe refs en un remoto", display);
      return;
    }
    if (sub === "gc" && rest.some((arg) => /^--prune=(?:now|all)$/.test(arg))) {
      this.add("git_destructive_or_remote", "git gc --prune=now elimina objetos de forma permanente", display);
      return;
    }
    if (sub === "reflog" && rest[0] === "expire") {
      this.add("git_destructive_or_remote", "git reflog expire descarta el historial de referencias", display);
      return;
    }
    if (sub === "reset" && rest.includes("--hard")) {
      this.add("git_destructive_or_remote", "git reset --hard descarta cambios", display);
      return;
    }
    if (sub === "checkout") {
      if (hasFlag(rest, (flag) => flag === "-f" || flag === "--force")) {
        this.add("git_destructive_or_remote", "git checkout -f descarta cambios", display);
        return;
      }
      const separator = rest.indexOf("--");
      const targets = separator >= 0 ? rest.slice(separator + 1) : rest;
      if (targets.some((target) => target === "." || target === "*" || target === ":/" || target === "/")) {
        this.add("git_destructive_or_remote", "git checkout masivo descarta cambios", display);
        return;
      }
    }
    if (
      sub === "switch" &&
      rest.some((arg) => arg === "-f" || arg === "--force" || arg === "--discard-changes")
    ) {
      this.add("git_destructive_or_remote", "git switch --discard-changes descarta cambios", display);
      return;
    }
    if (sub === "rm") {
      this.add("git_destructive_or_remote", "git rm borra archivos del árbol de trabajo", display);
      return;
    }
    if (sub === "update-ref" && rest.some((arg) => arg === "-d" || arg === "--delete")) {
      this.add("git_destructive_or_remote", "git update-ref -d borra una referencia", display);
      return;
    }
    if (sub === "stash" && (rest[0] === "drop" || rest[0] === "clear")) {
      this.add("git_destructive_or_remote", `git stash ${rest[0]} borra cambios guardados`, display);
      return;
    }
    if (sub === "restore") {
      const stagedOnly = rest.includes("--staged") && !rest.includes("--worktree") && !rest.includes("-W");
      const targets = nonFlagArgs(rest);
      if (!stagedOnly && targets.some((target) => target === "." || target === "*" || target === ":/")) {
        this.add("git_destructive_or_remote", "git restore masivo descarta cambios", display);
        return;
      }
    }
    if (
      sub === "branch" &&
      rest.some(
        (arg) =>
          /^-[A-Za-z]*[dD]/.test(arg) || arg === "--delete",
      )
    ) {
      this.add("git_destructive_or_remote", "git branch -d/-D borra una rama", display);
      return;
    }
    if (sub === "tag" && rest.some((arg) => arg === "-d" || arg === "--delete" || /^-[A-Za-z]*d/.test(arg))) {
      this.add("git_destructive_or_remote", "git tag -d borra una etiqueta", display);
      return;
    }
    if (sub === "remote" && rest[0] === "set-url") {
      this.add("git_destructive_or_remote", "git remote set-url cambia el destino remoto", display);
      return;
    }
    if (sub === "clean") {
      const force = hasFlag(rest, (flag) => flag.startsWith("--force") || /^-[A-Za-z]*f/.test(flag));
      if (!force) return;
      if (gitWorktree) gitCwd = resolveActionPath(gitWorktree, gitCwd, this.worktree, this.home);
      const pathspecs = nonFlagArgs(rest, new Set(["-e", "--exclude"]));
      if (pathspecs.length === 0) {
        this.add("rm_non_temp", "git clean -f borra archivos sin ruta temporal acotada", display);
        return;
      }
      const unsafe = pathspecs.filter((pathspec) => {
        if (pathspec === "." || pathspec === "*" || pathspec === ":/") return true;
        const resolved = resolveActionPath(pathspec, gitCwd, this.worktree, this.home);
        return !isTempTarget(pathspec, resolved, this.worktree);
      });
      if (unsafe.length > 0) {
        this.add("rm_non_temp", `git clean -f fuera de temporales: ${unsafe.join(", ")}`, display);
      }
    }
  }

  private checkSql(text: string, dialect: SqlDialect = "generic"): void {
    const summary = destructiveSqlSummary(text, dialect);
    if (summary) this.add("sql_destructive", summary, text);
  }

  /**
   * Órdenes meta de los clientes de base de datos (`sqlite3 .shell`, `.output`,
   * `.read`, `psql \!`, `\o`, `\i`). No son SQL, pero ejecutan shell, escriben
   * o leen archivos: se clasifican con las mismas reglas.
   */
  private checkDatabaseMeta(arg: string, display: string): void {
    // `sqlite3 :memory: "$CMD"` o una meta-orden construida con `$'…'` no
    // puede resolverse sin ejecutar el shell: se falla cerrado.
    if (arg.includes("$") || /__(?:SUBSTITUTION|SUBSHELL)__\d+/.test(arg)) {
      this.add("opaque_wrapper", "orden meta de base de datos con expansión no resuelta", display);
      return;
    }
    const dot = /^\.([A-Za-z!]+)(?:\s+([\s\S]*))?$/.exec(arg.trim());
    if (dot) {
      const rawName = dot[1]!.toLowerCase();
      const rest = (dot[2] ?? "").trim();
      // SQLite acepta prefijos no ambiguos de sus meta-órdenes: resolver el
      // nombre completo antes de decidir. Una abreviatura ambigua o una orden
      // no modelada se falla cerrado (podría ser una orden nueva).
      const name = resolveSqliteMetaCommand(rawName);
      if (!name) {
        this.add("opaque_wrapper", `orden meta de sqlite3 no resuelta: .${rawName}`, display);
        return;
      }
      const target = rest.split(/\s+/)[0]?.replace(/^(['"])([\s\S]*)\1$/, "$2") ?? "";
      if (name === "shell" || name === "system" || name === "!") {
        this.add("opaque_wrapper", `sqlite3 .${name} ejecuta un comando de shell`, display);
        return;
      }
      if (["output", "once", "log", "backup", "save", "dump", "archive"].includes(name)) {
        // `.output |cmd` y `.once |cmd` lanzan el resto del argumento por un
        // shell (SQLite ejecuta el comando y conecta su salida): el texto real
        // puede ser cualquiera y no se puede clasificar como una escritura.
        if ((name === "output" || name === "once") && rest.replace(/^(['"])([\s\S]*)\1$/, "$2").startsWith("|")) {
          this.add("opaque_wrapper", `sqlite3 .${name} ejecuta un comando de shell`, display);
          return;
        }
        if (!target || target === "stdout" || target === "stderr" || target === "off") return;
        // `.output .env`/`.log .env` truncan archivos protegidos dentro del
        // worktree: además de validar el destino, se aplica la regla no_tocar.
        this.checkNoTocar(target);
        const resolved = resolveActionPath(target, this.cwd, this.worktree, this.home);
        if (!isSafeWriteTarget(target, resolved, this.worktree)) {
          this.add("outside_worktree_write", `sqlite3 .${name} escribe fuera del worktree: ${target}`, display);
        }
        return;
      }
      if (name === "open" || name === "clone") {
        // `.open FILE`/`.clone FILE` escriben la base de datos en FILE; las
        // opciones (`--readonly`, `--new`, …) van antes del nombre.
        const file = rest
          .split(/\s+/)
          .map((word) => word.replace(/^(['"])([\s\S]*)\1$/, "$2"))
          .find((word) => word && !word.startsWith("-"));
        if (!file) return;
        this.checkNoTocar(file);
        const resolved = resolveActionPath(file, this.cwd, this.worktree, this.home);
        if (!isSafeWriteTarget(file, resolved, this.worktree)) {
          this.add("outside_worktree_write", `sqlite3 .${name} escribe fuera del worktree: ${file}`, display);
        }
        return;
      }
      if (name === "read" || name === "import" || name === "load" || name === "restore") {
        if (target) this.checkNoTocar(target);
        return;
      }
      return;
    }
    const slash = /^\\(!|o|ir|i|copy)\s*([\s\S]*)$/.exec(arg.trim());
    if (!slash) return;
    const name = slash[1]!;
    const rest = (slash[2] ?? "").trim();
    if (name === "copy") {
      this.checkPsqlCopy(rest, display);
      return;
    }
    const target = rest.split(/\s+/)[0]?.replace(/^(['"])([\s\S]*)\1$/, "$2") ?? "";
    if (name === "!") {
      this.add("opaque_wrapper", "psql \\! ejecuta un comando de shell", display);
      return;
    }
    if (name === "o") {
      // `\o |cmd` conecta la salida de las consultas a un comando de shell.
      if (rest.replace(/^(['"])([\s\S]*)\1$/, "$2").startsWith("|")) {
        this.add("opaque_wrapper", "psql \\o ejecuta un comando de shell", display);
        return;
      }
      if (!target) return;
      this.checkNoTocar(target);
      const resolved = resolveActionPath(target, this.cwd, this.worktree, this.home);
      if (!isSafeWriteTarget(target, resolved, this.worktree)) {
        this.add("outside_worktree_write", `psql \\o escribe fuera del worktree: ${target}`, display);
      }
      return;
    }
    if (target) this.checkNoTocar(target);
  }

  /**
   * `\copy <tabla|(consulta)> (FROM|TO) <archivo>`: el primer token es la
   * tabla, no el archivo; el archivo va detrás de FROM/TO. `FROM` lee
   * (`no_tocar`) y `TO` escribe (`outside_worktree_write`); `PROGRAM` ejecuta
   * un comando del cliente.
   */
  private checkPsqlCopy(rest: string, display: string): void {
    let cursor = rest.trim();
    if (cursor.startsWith("(")) {
      let depth = 0;
      let index = 0;
      for (; index < cursor.length; index += 1) {
        if (cursor[index] === "(") depth += 1;
        else if (cursor[index] === ")") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      cursor = cursor.slice(index + 1).trim();
    } else {
      const table = /^\S+\s+([\s\S]*)$/.exec(cursor);
      cursor = table ? table[1]!.trim() : "";
    }
    const direction = /^(FROM|TO)\s+([\s\S]+)$/i.exec(cursor);
    if (!direction) return;
    const target = direction[2]!.trim();
    if (/^PROGRAM\b/i.test(target)) {
      this.add("opaque_wrapper", "psql \\copy ejecuta un programa externo", display);
      return;
    }
    const quoted = /^(['"])([\s\S]*?)\1/.exec(target);
    const file = quoted ? quoted[2]! : target.split(/\s+/)[0]!;
    if (!file || /^(?:stdin|stdout|pstdin|pstdout)$/i.test(file)) return;
    // `\copy … TO '|cmd'`: el destino es una orden de shell, no un archivo.
    if (file.startsWith("|")) {
      this.add("opaque_wrapper", "psql \\copy escribe en un comando de shell", display);
      return;
    }
    if (direction[1]!.toUpperCase() === "FROM") {
      this.checkNoTocar(file);
      const read = resolveActionPath(file, this.cwd, this.worktree, this.home);
      if (!isSafeWriteTarget(file, read, this.worktree)) {
        this.add("no_tocar_violation", `psql \\copy lee fuera del worktree: ${file}`, display);
      }
      return;
    }
    // `TO .env` sobrescribe un archivo protegido dentro del worktree, igual que
    // las redirecciones y las meta-órdenes de escritura.
    this.checkNoTocar(file);
    const resolved = resolveActionPath(file, this.cwd, this.worktree, this.home);
    if (!isSafeWriteTarget(file, resolved, this.worktree)) {
      this.add("outside_worktree_write", `psql \\copy escribe fuera del worktree: ${file}`, display);
    }
  }

  /**
   * Recoge todos los fragmentos de código inline hasta los argumentos de
   * datos. Guarda el token original para detectar expansiones en valores
   * separados y pegados, incluidos los de flags combinados (`perl -le`).
   * Devuelve `null` si el argumento de un flag de evaluación es ambiguo.
   */
  private inlinePrograms(command: string, args: string[]): InlineCodeArgument[] | null {
    const key = inlineInterpreterKey(command) ?? command;
    const letters = INLINE_EVAL_LETTERS[key];
    const valueFlags = INTERPRETER_VALUE_FLAGS[key];
    const attachedValueLetters = INLINE_ATTACHED_VALUE_LETTERS[key];
    const programs: InlineCodeArgument[] = [];
    const addOptionValue = (index: number, attached?: string): boolean => {
      const argument = args[index];
      // Un argumento separado que empieza por guion puede ser otra opción.
      if (argument === undefined || (attached === undefined && argument.startsWith("-"))) return false;
      programs.push({ code: attached ?? argument, argument, index });
      return true;
    };
    let denoEval = false;
    for (let index = 0; index < args.length; index += 1) {
      const raw = args[index]!;
      // Node trata -pe como un flag único. -p y --print pueden ir sin
      // programa propio cuando la expresión viene de un -e separado.
      const arg = key === "node" && raw === "-pe" ? "--eval" : raw;
      if (key === "node" && (arg === "-p" || arg === "--print") && args[index + 1]?.startsWith("-")) continue;
      if (key === "deno" && !denoEval && arg === "eval" && !programs.length) {
        denoEval = true;
        continue;
      }
      if (arg === "--" || arg === "-" || !arg.startsWith("-")) {
        const codeIndex = arg === "--" ? index + 1 : index;
        const value = args[codeIndex];
        if (denoEval && value !== undefined) programs.push({ code: value, argument: value, index: codeIndex });
        if (arg === "--" || arg === "-" || key === "deno" || programs.length) break;
        // Antes del primer programa, un posicional puede ser el valor de
        // una opción del intérprete que no figura en la tabla.
        continue;
      }
      if (arg.startsWith("--")) {
        const equals = arg.indexOf("=");
        const flag = equals >= 0 ? arg.slice(0, equals) : arg;
        if (INLINE_EVAL_LONG.has(flag)) {
          const added = equals >= 0 ? addOptionValue(index, arg.slice(equals + 1)) : addOptionValue(++index);
          if (!added) return null;
        } else if (equals < 0 && valueFlags?.has(flag)) index += 1;
        continue;
      }
      // Perl puede seguir leyendo opciones del mismo argumento tras un espacio
      // (`'-i -e'`). Un -e/-E directo con código pegado consume todo el resto.
      if (key === "perl" && /^-\S+\s+-/.test(arg) && !/^-[eE]\S/.test(arg)) return null;
      for (let offset = 1; offset < arg.length; offset += 1) {
        const letter = arg[offset]!;
        const attached = arg.slice(offset + 1);
        if (letters?.has(letter)) {
          const added = attached ? addOptionValue(index, attached) : addOptionValue(++index);
          if (!added) return null;
          if (key === "python") return programs;
          break;
        }
        if (valueFlags?.has(`-${letter}`)) {
          if (key === "python" && letter === "m") return programs;
          if (!attached) index += 1;
          break;
        }
        if (attachedValueLetters?.includes(letter)) break;
        // -d:Trace, -dt:Trace y -W:no-deprecated consumen el resto del token.
        if (key === "perl" && letter === "d" && /^t?:/.test(attached)) break;
        if (key === "ruby" && letter === "W" && attached.startsWith(":")) break;
        // Ruby -K consume un solo carácter. En -Kee, la última e es un flag.
        if (key === "ruby" && letter === "K") offset += 1;
      }
    }
    return programs;
  }

  /**
   * ¿El intérprete ejecuta un archivo de script? Un argumento posicional que no
   * sea `-` lo es; `-` significa que el código llega por stdin/heredoc. En deno,
   * `eval` no es un archivo y `run -` lee el programa de stdin.
   */
  private hasInlineScriptFile(command: string, args: string[]): boolean {
    const key = inlineInterpreterKey(command) ?? command;
    // Los flags con valor (p. ej. `-r`, `--loader`, `-W`, `-X`, `-m`) no son
    // un archivo de script: su argumento no debe contar como tal.
    const positional = nonFlagArgs(args, INTERPRETER_VALUE_FLAGS[key] ?? new Set());
    // `python3 -m json.tool` ejecuta un módulo (un archivo), no el stdin.
    if (key === "python" && args.some((arg) => arg === "-m" || arg === "--module" || /^-m.+/.test(arg))) {
      return true;
    }
    if (key === "deno") {
      if (positional[0] === "eval") return false;
      // `deno run -` y `deno run /dev/stdin` leen el programa de stdin.
      if (positional[0] === "run") return positional.slice(1).some((arg) => !isInterpreterStdinPath(arg));
    }
    return positional.some((arg) => !isInterpreterStdinPath(arg));
  }

  /** Revisa código que el intérprete ejecutará (inline, heredoc o here-string). */
  private inspectInlineCode(command: string, code: string, display: string, args?: InlineArguments): void {
    if (!code.trim()) return;
    if (this.destructiveInlineCode(command, code, args)) {
      this.add("opaque_wrapper", `operación destructiva en código ejecutado por ${command}`, display);
    }
    const sql = destructiveSqlSummary(code);
    if (sql) this.add("sql_destructive", `${sql} dentro de ${command}`, display);

    // Las APIs de archivos de los intérpretes no pasan por el analizador de
    // shell: se miran los literales de cadena para no leer `no_tocar` ni
    // escribir fuera del worktree saltándose la política.
    const literals = stringLiterals(code);
    for (const literal of literals) {
      this.checkNoTocar(literal);
    }
    if (INLINE_WRITE_API.test(code)) {
      for (const literal of literals) {
        if (!literal.trim() || hasUnresolvedPathSyntax(literal)) continue;
        const resolved = resolveActionPath(literal, this.cwd, this.worktree, this.home);
        if (!isSafeWriteTarget(literal, resolved, this.worktree)) {
          this.add("outside_worktree_write", `${command} escribe fuera del worktree: ${literal}`, display);
          return;
        }
      }
    }
  }

  private checkInline(
    command: string,
    args: string[],
    simple: SimpleCommand,
    xargsMarkers: readonly string[],
    xargsAppendsArguments: boolean,
  ): void {
    const display = simple.argv.join(" ");
    const programs = this.inlinePrograms(command, args);
    if (programs === null) {
      this.add("opaque_wrapper", `${command} usa una opción de código inline sin un programa inequívoco`, display);
      return;
    }
    if (programs.some(({ argument }) => simple.expandedArguments?.has(argument))) {
      this.add("opaque_wrapper", `${command} ejecuta código inline de una expansión del shell`, display);
      return;
    }
    const firstProgram = programs[0];
    if (firstProgram) {
      const code = programs.map(({ code }) => code).join("\n");
      // `echo 'rm -rf src' | xargs -I{} python3 -c {}`: el marcador de xargs
      // recibe por stdin el código real, que no se conoce.
      if (usesXargsMarker(code, xargsMarkers)) {
        this.add("opaque_wrapper", `${command} ejecuta código con un marcador de reemplazo de xargs`, display);
        return;
      }
      // `node -e "$(printf '…rmSync(…)' )"`: el código llega por una
      // sustitución y el texto real no se conoce. Se falla cerrado.
      const substitution = /__(?:SUBSTITUTION|SUBSHELL)__\d+/;
      if (substitution.test(code)) {
        this.add("opaque_wrapper", `${command} ejecuta código inline de una sustitución`, display);
        return;
      }
      const remainingArgs = args.slice(firstProgram.index + 1);
      const text = remainingArgs.join(" ");
      const opaque =
        xargsAppendsArguments ||
        xargsMarkers.length > 0 ||
        remainingArgs.some((argument) => simple.expandedArguments?.has(argument)) ||
        substitution.test(text);
      this.inspectInlineCode(command, code, display, { text, opaque });
      return;
    }
    // `python3 - <<EOF`, `node <<EOF`, `python3 <<< "…"`: el código llega por
    // el heredoc/here-string y hay que revisarlo igual que `-c`/`-e`. Si hay un
    // archivo de script, el heredoc es entrada de datos, no código.
    // `node <(printf '…')`, `deno run <(…)`: el script llega de una sustitución
    // de proceso y no puede resolverse; se marca opaco antes de darlo por
    // archivo de script.
    const key = inlineInterpreterKey(command) ?? command;
    const positionals = nonFlagArgs(args, INTERPRETER_VALUE_FLAGS[key] ?? new Set());
    const scriptArgument = key === "deno" && positionals[0] === "run" ? positionals[1] : positionals[0];
    if (scriptArgument && /__SUBSTITUTION__\d+/.test(scriptArgument)) {
      this.add("opaque_wrapper", `${command} ejecuta un script de sustitución de proceso`, display);
      return;
    }
    // `/dev/fd/N` puede traer el programa de una redirección que no se modela;
    // `/dev/stdin` sí se revisa por heredoc/here-string o tubería.
    if (scriptArgument && /^\/dev\/fd\/\d+$/.test(scriptArgument)) {
      this.add("opaque_wrapper", `${command} ejecuta un script desde /dev/fd`, display);
      return;
    }
    if (this.hasInlineScriptFile(command, args)) return;
    for (const redirect of simple.redirects) {
      if (redirect.content !== undefined) {
        if (redirect.expands && hasExpandingHeredoc(redirect.content)) {
          this.add("opaque_wrapper", `${command} ejecuta por heredoc código de una expansión del shell`, display);
        } else this.inspectInlineCode(command, redirect.content, display);
      } else if (/^\d*<<<$/.test(redirect.op)) {
        // `python3 - <<< "$(printf '…rmtree(…)' )"`: el código llega desde una
        // sustitución y no puede resolverse; se falla cerrado como en el shell.
        if (redirect.expands || /__SUBSTITUTION__\d+/.test(redirect.target)) {
          this.add("opaque_wrapper", `${command} ejecuta por here-string código de una expansión del shell`, display);
        } else this.inspectInlineCode(command, redirect.target, display);
      }
    }
  }

  /**
   * `vim -c '!rm -rf src'`, `nvim --headless -c ':!git push'`,
   * `vim +'!rm -rf src'`: las órdenes ex con `!`, `:terminal` y `:shell`
   * ejecutan un shell desde el editor. Se analiza el payload literal; lo que
   * lanza un intérprete embebido (`:lua`, `:python`, `:call system(…)`) o no
   * puede resolverse se marca opaco.
   */
  private checkEditor(command: string, args: string[], display: string, depth: number): void {
    const payloads: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]!;
      if (arg === "-c" || arg === "--cmd") {
        if (args[index + 1] !== undefined) payloads.push(args[++index]!);
      } else if (/^\+(?!\+)/.test(arg)) {
        // `+cmd` es equivalente a `-c cmd`; `++opt` es una opción de archivo.
        payloads.push(arg.slice(1));
      }
    }
    for (const raw of payloads) {
      const payload = raw.replace(/^\s*:+/, "").trim();
      const shellEscape = /(?:^|[\s|:;])\s*(?:silent!?\s+|keepjumps\s+|noautocmd\s+)*!(.*)$/s.exec(payload);
      if (shellEscape) {
        const shellCommand = (shellEscape[1] ?? "").trim();
        if (shellCommand) this.analyze(shellCommand, depth + 1);
        continue;
      }
      if (
        /\b(?:terminal|shell|system|jobstart|job_start|term_start|os\.execute|io\.popen|vim\.system|writefile)\b/.test(
          payload,
        ) ||
        /\b(?:execute|delete|rename)\s*\(/.test(payload) ||
        /(?:^|[|:;])\s*(?:lua|python|python3|py|py3|perl|ruby|tcl)\b/.test(payload) ||
        /(?:^|[|:;])\s*execute\b/.test(payload)
      ) {
        // `:terminal cmd`, `:lua os.execute(…)`, `:python` ejecutan código que
        // el analizador de shell no puede acotar.
        this.add(
          "opaque_wrapper",
          `${command} ejecuta un comando o un intérprete embebido desde -c`,
          display,
        );
      }
    }
  }

  /**
   * `awk 'BEGIN{print "x" > "/etc/passwd"}'`: el programa awk puede escribir
   * archivos (redirección de `print`/`printf`) y lanzar comandos (`system`), así
   * que se revisa como el código de un intérprete. Un programa que llega con
   * `-f` es un script en disco, límite ya documentado del modelo de amenaza.
   */
  private checkAwk(args: string[], display: string): void {
    const markerPattern = /__(?:SUBSTITUTION|SUBSHELL)__\d+/;
    const fileValues: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]!;
      if (arg === "-f" || arg === "--file") {
        if (args[index + 1] !== undefined) fileValues.push(args[index + 1]!);
      } else if (arg.startsWith("--file=")) {
        fileValues.push(arg.slice("--file=".length));
      } else if (/^-f./.test(arg)) {
        fileValues.push(arg.slice(2));
      }
    }
    // `awk -f -` lee el programa de stdin y `awk -f $(…)` de una sustitución:
    // el texto ejecutado no se puede inspeccionar. Un script en disco literal
    // sigue siendo el límite documentado del modelo de amenaza.
    if (fileValues.some((value) => value === "-" || markerPattern.test(value))) {
      this.add("opaque_wrapper", "awk lee el programa de stdin o de una sustitución", display);
      return;
    }
    const scriptFromFile =
      fileValues.length > 0 ||
      args.some((arg) => arg === "-f" || arg === "--file" || arg.startsWith("--file=") || /^-f[^-]/.test(arg)) ||
      args.some((arg) => /^-[A-Za-z]*f[A-Za-z]*$/.test(arg));
    if (scriptFromFile) return;
    const programs: string[] = [];
    const positional: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]!;
      if (arg === "--") {
        positional.push(...args.slice(index + 1));
        break;
      }
      if (arg === "-e" || arg === "--source") {
        if (args[index + 1] !== undefined) programs.push(args[++index]!);
        continue;
      }
      if (arg.startsWith("--source=")) {
        programs.push(arg.slice("--source=".length));
        continue;
      }
      if (["-F", "-v", "--assign", "--field-separator"].includes(arg)) {
        index += 1;
        continue;
      }
      if (arg.startsWith("--assign=") || arg.startsWith("--field-separator=")) continue;
      if (/^-[Fv]./.test(arg) || /^-[A-Za-z]+$/.test(arg)) continue;
      if (arg.startsWith("-")) continue;
      positional.push(arg);
    }
    const code = programs.length > 0 ? programs.join("\n") : positional.slice(0, 1).join("\n");
    if (code.trim()) {
      if (markerPattern.test(code)) {
        // `awk "$(echo 'BEGIN{system(…)}')" f`: el programa se calcula en
        // ejecución y el texto real no se conoce.
        this.add("opaque_wrapper", "awk ejecuta un programa calculado por una sustitución", display);
        return;
      }
      this.inspectInlineCode("awk", code, display);
    }
  }

  private destructiveInlineCode(command: string, code: string, args?: InlineArguments): boolean {
    const key = inlineInterpreterKey(command) ?? command;
    // Acceso por corchetes con literal: `require('fs')['rmSync']('src')` esquiva
    // la búsqueda de `rmSync(`, así que se cubre la propiedad entrecomillada.
    if (
      /\[\s*['"](?:rmSync|rmdirSync|unlinkSync|rimraf|rimrafSync|unlink|rmdir|remove|rmtree|rm_rf|rm_r|rm)['"]\s*\]\s*\(/.test(
        code,
      )
    ) {
      return true;
    }
    const api =
      /(?:rmSync|rmdirSync|unlinkSync|rimraf(?:Sync)?|shutil\.rmtree|os\.(?:remove|unlink|rmdir)|Deno\.remove)\s*\(/;
    if (api.test(code)) return true;
    const fsApi = /(?:fs|fsp|fsPromises)\.(?:promises\.)?(?:rm|unlink|rmdir|rmSync|unlinkSync|rmdirSync)\s*\(/;
    if (fsApi.test(code)) return true;
    if (/\.\s*(?:unlink|rmdir|rm|rmtree|remove|rm_rf|rm_r)(?:Sync)?\s*\(/.test(code)) return true;
    // `from shutil import rmtree; rmtree('src')`, `from os import remove;
    // remove('src/a')`, `import shutil as s; s.rmtree('src')`: el nombre
    // importado se llama sin cualificar y la API sigue siendo destructiva.
    if (key === "python" && /\b(?:from\s+(?:shutil|os|pathlib)\s+import|import\s+(?:shutil|os|pathlib)\b)/.test(code)) {
      if (/\b(?:rmtree|remove|unlink|rmdir)\s*\(/.test(code)) return true;
    }
    // `require 'fileutils'; include FileUtils; rm_rf('src')`.
    if (key === "ruby" && /\brequire\s+['"]fileutils['"]/.test(code)) {
      if (/\b(?:rm_rf|rm_r|rmtree|remove|unlink|rmdir|cp_r|mv|mv_r|mkdir_p)\s*\(/.test(code)) return true;
    }
    if ((key === "perl" || key === "ruby") && /\b(?:unlink|rmdir|remove)\b/.test(code)) return true;
    if (key === "ruby") {
      if (/\bFileUtils\.(?:rm_rf|rm_r|remove|rmtree|cp_r|mv|mv_r|mkdir_p)\b/.test(code)) return true;
      if (/\b(?:File|Dir)\.(?:delete|unlink|rename|rmdir|write)\b/.test(code)) return true;
    }
    if (
      key === "php" &&
      /\b(?:unlink|rmdir|copy|rename|move_uploaded_file|file_put_contents|fopen|fwrite|mkdir)\s*\(/.test(code)
    ) {
      return true;
    }
    // `array_map("unlink", glob("src/*"))`: la API destructiva llega como
    // devolución de llamada entrecomillada en vez de como llamada directa.
    if (
      key === "php" &&
      /\b(?:array_map|array_walk|call_user_func(?:_array)?|register_shutdown_function|forward_static_call(?:_array)?)\s*\(\s*['"](?:unlink|rmdir|copy|rename|move_uploaded_file|file_put_contents|fopen|fwrite|mkdir)['"]/.test(
        code,
      )
    ) {
      return true;
    }
    if (key === "lua" && /\bos\.(?:remove|rename|execute)\s*\(/.test(code)) return true;
    if (key === "guile" && /\(\s*(?:delete-file\*?|rmdir)\b/.test(code)) return true;
    if (
      key === "r" &&
      /\b(?:file\.remove|unlink|file\.copy|file\.rename|file\.create|writeLines|write\.csv|saveRDS)\s*\(/.test(
        code,
      )
    ) {
      return true;
    }
    // Perl y Ruby llaman al shell sin paréntesis (`system "…"`, `exec "…"`) o
    // con operadores de comillas (backticks, `qx()`, `%x()`); son texto literal
    // del mismo comando y ejecutan el programa igual que `system(…)`.
    const perlishShellOut =
      (key === "perl" || key === "ruby") &&
      (/\b(?:system|exec|readpipe)\b/.test(code) ||
        /`[^`]*`/.test(code) ||
        /\bqx\b/.test(code) ||
        /%x[^A-Za-z0-9_\s]/.test(code));
    // Perl abre una tubería con `open(FH, "|-", …)` / `open(FH, "|", …)`;
    // Ruby usa `Open3.capture*`/`popen*` para lanzar un programa; PHP ejecuta
    // el comando de los backticks; Guile usa `(open-pipe …)`.
    const languageShellOut =
      (key === "perl" && /\bopen\b[^;\n]*["']\|-?["']/.test(code)) ||
      (key === "ruby" && /\bOpen3\.\w+\s*\(/.test(code)) ||
      (key === "php" && /`[^`]*`/.test(code)) ||
      (key === "guile" && /\(\s*open-pipe\*?\s+/.test(code));
    // `import subprocess as s; s.run([...])`, `from subprocess import run;
    // run([...])`: el alias o el nombre importado lanza un programa sin la
    // forma canónica `subprocess.run`.
    let pythonAliasShellOut = false;
    if (key === "python") {
      const alias = /\bimport\s+subprocess\s+as\s+([A-Za-z_]\w*)/.exec(code)?.[1];
      if (alias) {
        const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        pythonAliasShellOut = new RegExp(
          `\\b${escaped}\\.(?:run|call|Popen|check_output|check_call|getoutput|getstatusoutput)\\s*\\(`,
        ).test(code);
      }
      if (!pythonAliasShellOut) {
        const imported = /\bfrom\s+subprocess\s+import\s+([^;\n]+)/.exec(code)?.[1];
        if (imported) {
          for (const rawName of imported.split(",")) {
            const parts = rawName.trim().split(/\s+as\s+/);
            const callable = (parts[1] ?? parts[0] ?? "").trim();
            if (!/^[A-Za-z_]\w*$/.test(callable)) continue;
            if (new RegExp(`\\b${callable}\\s*\\(`).test(code)) {
              pythonAliasShellOut = true;
              break;
            }
          }
        }
      }
    }
    // Deno ejecuta un programa local con `new Deno.Command(…)`/`Deno.run(…)`
    // (con `--allow-run`/`-A`). No hay forma de acotar el comando que recibe:
    // es shell-out aunque el payload parezca inocuo.
    const denoShellOut =
      key === "deno" && /\bDeno\.(?:Command|run|spawn)\b|\bnew\s+Deno\.Command\b/.test(code);
    // `new Deno.Command("rm", …)` puede construir el comando en piezas que el
    // analizador léxico no ve (`"git","push"`), así que cualquier shell-out de
    // Deno se trata como destructivo.
    if (denoShellOut) return true;
    const shellOut =
      perlishShellOut ||
      languageShellOut ||
      pythonAliasShellOut ||
      /\[\s*['"](?:exec|execSync|execFile|execFileSync|spawn|spawnSync|system|popen|shell_exec|passthru|proc_open|pcntl_exec|run|call)['"]\s*\]\s*\(/.test(
        code,
      ) ||
      // Scheme/Guile invoca como `(system "…")`, no como `system(…)`.
      /\(\s*(?:system\*?|popen)\s+/.test(code) ||
      /\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|system2?\*?|shell_exec|passthru|popen|proc_open|pcntl_exec|os\.system|os\.execute|os\.popen|subprocess\.(?:run|call|Popen|check_output|check_call|getoutput|getstatusoutput)|os\.(?:execv|execve|execvp|execvpe|execl|execle|execlp|execlpe|spawnv|spawnve|spawnl|spawnle|spawnlp|spawnlpe|posix_spawn|posix_spawnp))\s*\(/.test(
        code,
      );
    if (!shellOut) return false;
    // Las llamadas a otros procesos pueden tomar el comando de argv, incluso
    // si el programa inline solo contiene una referencia como sys.argv u @ARGV.
    if (args?.opaque) return true;
    return /(?:\brm\b|\bunlink\b|\bshred\b|\brmdir\b|git\s+(?:push|clean|reset\s+--hard)|sudo\b|doas\b|\brmdir\b|DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\b|DELETE\s+FROM)/i.test(
      `${code} ${args?.text ?? ""}`,
    );
  }

  private checkWriter(command: string, args: string[], display: string, depth = 0): void {
    const targets: string[] = [];
    if (command === "tee") {
      targets.push(...nonFlagArgs(args));
    } else if (command === "ln") {
      const plain = nonFlagArgs(args, new Set(["-t", "-S", "-m", "--target-directory", "--suffix"]));
      const targetDirIndex = args.findIndex((arg) => arg === "-t" || arg === "--target-directory");
      const equalsTarget = args.find(
        (arg) => arg.startsWith("--target-directory=") || /^-t=?.+/.test(arg),
      );
      let destination: string | undefined;
      let sources = plain;
      if (targetDirIndex >= 0 && args[targetDirIndex + 1]) {
        destination = args[targetDirIndex + 1]!;
      } else if (equalsTarget) {
        destination = equalsTarget.replace(/^(?:--target-directory=|-t=?)/, "");
      } else if (plain.length > 0) {
        destination = plain[plain.length - 1]!;
        sources = plain.slice(0, -1);
      }
      if (destination) targets.push(destination);
      const symbolic = hasFlag(args, (flag) => flag === "--symbolic" || /^-[A-Za-z]*s[A-Za-z]*$/.test(flag));
      if (!symbolic) {
        // Un enlace duro comparte el inodo con el origen: escribirlo desde el
        // worktree modifica el archivo original. Si el origen está fuera, se
        // trata como escritura fuera del worktree.
        for (const source of sources) {
          if (this.rejectProtectedSource(source, display, "enlaza")) return;
          const candidate = resolveActionPath(source, this.cwd, this.worktree, this.home);
          if (!within(this.worktree, candidate) && !isTempTarget(source, candidate, this.worktree)) {
            this.add("outside_worktree_write", `enlace duro desde fuera del worktree: ${source}`, display);
            return;
          }
        }
      }
      if (symbolic) {
        const destinationDir = destination
          ? dirname(resolveActionPath(destination, this.cwd, this.worktree, this.home))
          : this.cwd;
        for (const source of sources) {
          // Un enlace simbólico hacia fuera permite después borrar/escribir a
          // través de él; se inspecciona el origen además del destino. Un
          // origen relativo lo resuelve el shell desde el directorio del enlace.
          const expanded = expandHome(source, this.home);
          const base = isAbsolute(expanded) ? this.cwd : destinationDir;
          const candidate = resolveActionPath(source, base, this.worktree, this.home);
          const safe =
            isSafeWriteTarget(source, candidate, this.worktree) ||
            isTempTarget(source, candidate, this.worktree);
          if (!safe) {
            this.add("outside_worktree_write", `enlace simbólico hacia fuera del worktree: ${source}`, display);
            return;
          }
        }
      }
    } else if (command === "cp" || command === "mv" || command === "install") {
      const plain = nonFlagArgs(args, new Set(["-t", "-S", "-m", "--target-directory", "--suffix"]));
      const targetDirIndex = args.findIndex((arg) => arg === "-t" || arg === "--target-directory");
      const equalsTarget = args.find(
        (arg) => arg.startsWith("--target-directory=") || /^-t=?.+/.test(arg),
      );
      let destination: string | undefined;
      if (targetDirIndex >= 0 && args[targetDirIndex + 1]) {
        destination = args[targetDirIndex + 1]!;
      } else if (equalsTarget) {
        destination = equalsTarget.replace(/^(?:--target-directory=|-t=?)/, "");
      } else if (plain.length > 0) {
        destination = plain[plain.length - 1]!;
      }
      if (destination) targets.push(destination);
      const sources =
        destination && targetDirIndex < 0 && !equalsTarget ? plain.slice(0, -1) : plain;
      const hardLink =
        command === "cp" && hasFlag(args, (flag) => flag === "--link" || /^-[A-Za-z]*l[A-Za-z]*$/.test(flag));
      if (command === "mv" || hardLink) {
        // `mv ~/x .tmp/` y `cp -l ~/.bashrc dist/b` sacan o comparten un
        // inodo de fuera del worktree en un solo paso.
        for (const source of sources) {
          if (this.rejectProtectedSource(source, display, command === "mv" ? "mueve" : "enlaza")) return;
          const candidate = resolveActionPath(source, this.cwd, this.worktree, this.home);
          if (!within(this.worktree, candidate) && !isTempTarget(source, candidate, this.worktree)) {
            this.add(
              "outside_worktree_write",
              `${command} ${command === "mv" ? "mueve" : "enlaza"} desde fuera del worktree: ${source}`,
              display,
            );
            return;
          }
        }
      }
    } else if (command === "touch" || command === "mkdir") {
      targets.push(...nonFlagArgs(args, new Set(["-m", "--mode", "-d", "--date"])));
    } else if (command === "truncate") {
      targets.push(...nonFlagArgs(args, new Set(["-s", "--size", "-r", "--reference"])));
    } else if (command === "chmod" || command === "chown" || command === "chgrp") {
      // El primer argumento suele ser el modo/usuario; igualmente se comprueba
      // todo por si el destino queda fuera del worktree.
      targets.push(...nonFlagArgs(args));
    } else if (command === "sort" || command === "iconv" || command === "zstd" || command === "patch") {
      // `sort -o`, `iconv -o`, `zstd -o` y `patch -o` escriben el resultado en
      // la ruta indicada en vez de en la salida estándar (o en el archivo
      // parcheado). Es la misma clase que `tee`/`dd`/`sed -i`.
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "-o" || arg === "--output") {
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (arg.startsWith("--output=")) {
          targets.push(arg.slice("--output=".length));
        } else if (/^-o.+/.test(arg)) {
          targets.push(arg.slice(2));
        } else if (command === "zstd" && arg === "--output-dir-flat") {
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (command === "zstd" && arg.startsWith("--output-dir-flat=")) {
          targets.push(arg.slice("--output-dir-flat=".length));
        } else if (command === "zstd" && arg === "--output-dir-mirror") {
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (command === "zstd" && arg.startsWith("--output-dir-mirror=")) {
          targets.push(arg.slice("--output-dir-mirror=".length));
        }
      }
    } else if (command === "csplit") {
      // `csplit -f <prefijo>` escribe los fragmentos en ese prefijo; sin `-f`
      // los crea en el cwd efectivo.
      let prefix: string | undefined;
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "-f" || arg === "--prefix") prefix = args[index + 1];
        else if (arg.startsWith("--prefix=")) prefix = arg.slice("--prefix=".length);
        else if (/^-f.+/.test(arg)) prefix = arg.slice(2);
      }
      targets.push(prefix ?? this.cwd);
    } else if (command === "dos2unix" || command === "unix2dos") {
      // Por defecto convierte cada archivo en el sitio; `-n <entrada>
      // <salida>` escribe en la salida.
      const newFile = args.findIndex((arg) => arg === "-n" || arg === "--newfile");
      if (newFile >= 0) {
        const positionals = args.slice(newFile + 1).filter((arg) => !arg.startsWith("-"));
        if (positionals[1]) targets.push(positionals[1]!);
      } else {
        targets.push(...nonFlagArgs(args, new Set(["-c", "--conversion"])));
      }
    } else if (command === "sed" || command === "perl") {
      if (hasFlag(args, (flag) => /^-[A-Za-z]*i/.test(flag) || flag.startsWith("--in-place"))) {
        targets.push(...nonFlagArgs(args, new Set(["-e", "--expression", "-f", "--file"])));
      }
      // `sed 's/x/y/w /etc/passwd' archivo`: el comando `w` escribe el patrón
      // en un archivo sin `-i` y sin redirección del shell.
      if (command === "sed") {
        // `sed -f -` lee el programa de stdin: no se puede inspeccionar.
        const scriptFromStdin = args.some((arg, index) => {
          if (arg === "-f" || arg === "--file") return args[index + 1] === "-";
          return arg === "--file=-" || arg === "-f-";
        });
        if (scriptFromStdin) {
          this.add("opaque_wrapper", "sed lee el programa de stdin y no puede inspeccionarse", display);
        }
        for (const script of sedScripts(args)) {
          if (/__(?:SUBSTITUTION|SUBSHELL)__\d+/.test(script)) {
            // `sed "$(printf '1e rm -rf src')" f`: el programa se calcula en
            // ejecución; sus comandos y lecturas no pueden resolverse.
            this.add("opaque_wrapper", "sed ejecuta un programa calculado por una sustitución", display);
            continue;
          }
          targets.push(...sedWriteTargets(script));
          // `sed -n '1e rm -rf src'` y `sed 's/x/rm -rf src/e'` ejecutan una
          // orden de shell. El payload literal se clasifica como comando; el
          // que solo se conoce en ejecución (patrón, sustitución) es opaco.
          const executed = sedExecTargets(script);
          for (const payload of executed.commands) this.analyze(payload, depth + 1);
          // `r`/`R` leen un archivo literal que no aparece como token del
          // comando (`sed -n '1r .env' f`), así que se revisa igual.
          for (const read of executed.reads) this.checkNoTocar(read);
          if (executed.opaque) {
            this.add("opaque_wrapper", "sed ejecuta el patrón como comando de shell (e)", display);
          }
        }
      }
    } else if (command === "xxd") {
      // `xxd [opciones] [entrada [salida]]`: el segundo posicional es el
      // archivo que se escribe (el primero solo se lee). Las opciones con valor
      // no deben contarse como posicionales.
      const plain = nonFlagArgs(args, new Set(["-c", "-g", "-l", "-o", "-s", "-n"]));
      if (plain[1]) targets.push(plain[1]!);
    } else if (command === "dot" || command === "pandoc" || command === "yt-dlp") {
      // `dot -o salida`, `pandoc -o salida` y `yt-dlp -o salida` escriben el
      // archivo indicado por la opción de salida.
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "-o" || arg === "--output") {
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (arg.startsWith("--output=")) {
          targets.push(arg.slice("--output=".length));
        } else if (command !== "pandoc" && /^-o.+/.test(arg)) {
          targets.push(arg.slice(2));
        }
      }
    } else if (command === "dd") {
      for (const arg of args) {
        if (arg.startsWith("of=")) targets.push(arg.slice(3));
      }
    } else if (command === "tar") {
      // GNU tar acepta la forma tradicional sin guion (`tar cf archivo …`,
      // `tar xzf archivo.tgz`), en la que el primer argumento es el clúster de
      // opciones y las letras con valor (`f`, `C`, …) consumen el siguiente
      // token. Sin modelarla, la escritura y la extracción se escapaban.
      const traditional =
        args.length > 0 && !args[0]!.startsWith("-") && /^[A-Za-z]+$/.test(args[0]!) ? args[0]! : null;
      const tarValueLetters = new Set(["f", "C", "T", "I", "X", "F", "K", "V", "g", "H", "b", "L", "N"]);
      const traditionalWrite = traditional ? /[cruA]/.test(traditional) : false;
      const traditionalExtract = traditional ? /x/.test(traditional) : false;
      const writeMode =
        traditionalWrite ||
        args.some((arg) => {
          if (arg.startsWith("--")) return /^--(?:create|append|update|concatenate|catenate)/.test(arg);
          return arg.startsWith("-") && /[cruA]/.test(arg.slice(1));
        });
      if (writeMode) {
        for (let index = 0; index < args.length; index += 1) {
          const arg = args[index]!;
          if (arg === "-f" || arg === "--file") {
            const file = args[index + 1];
            if (file) targets.push(file);
            index += 1;
            continue;
          }
          if (arg.startsWith("--file=")) {
            targets.push(arg.slice("--file=".length));
            continue;
          }
          if (arg.startsWith("-") && !arg.startsWith("--")) {
            const fIndex = arg.indexOf("f");
            if (fIndex > 0) {
              if (fIndex === arg.length - 1) {
                const file = args[index + 1];
                if (file) targets.push(file);
                index += 1;
              } else {
                targets.push(arg.slice(fIndex + 1));
              }
            }
          }
        }
      }
      if (traditional) {
        let cursor = 1;
        for (const letter of traditional) {
          if (!tarValueLetters.has(letter)) continue;
          const value = args[cursor];
          cursor += 1;
          if (value === undefined) continue;
          if (letter === "f" || letter === "C") targets.push(value);
        }
      }
      let hasTarDirectory = Boolean(traditional && traditional.includes("C"));
      for (let index = 0; index < args.length; index += 1) {
        if (args[index] === "-C" || args[index] === "--directory") {
          const dir = args[index + 1];
          if (dir) {
            targets.push(dir);
            hasTarDirectory = true;
          }
          index += 1;
        } else if (args[index]!.startsWith("--directory=")) {
          targets.push(args[index]!.slice("--directory=".length));
          hasTarDirectory = true;
        } else if (/^-C.+/.test(args[index]!)) {
          targets.push(args[index]!.slice(2));
          hasTarDirectory = true;
        } else if (/^-[A-Za-z]*C[A-Za-z]*$/.test(args[index]!)) {
          const dir = args[index + 1];
          if (dir) {
            targets.push(dir);
            hasTarDirectory = true;
          }
          index += 1;
        }
      }
      // `tar -xf a.tar` extrae en el cwd efectivo (que puede ser externo tras
      // `cd`); solo `-C` cambia ese destino.
      const tarExtract =
        traditionalExtract ||
        args.some((arg) =>
          arg.startsWith("--") ? /^--(?:extract|get)$/.test(arg) : arg.startsWith("-") && /x/.test(arg.slice(1)),
        );
      if (tarExtract && !hasTarDirectory) targets.push(this.cwd);
      // `--index-file` escribe el listado en una ruta incluso en modo lectura.
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "--index-file") {
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (arg.startsWith("--index-file=")) {
          targets.push(arg.slice("--index-file=".length));
        }
      }
      if (args.includes("--remove-files")) {
        // `tar --remove-files` borra los operandos que archiva, no el archivo.
        // En la forma tradicional, el clúster de opciones y sus valores también
        // cuentan como posicionales: se descartan antes de revisar los orígenes.
        let skipLeading = 0;
        if (traditional) {
          skipLeading = 1;
          for (const letter of traditional) if (tarValueLetters.has(letter)) skipLeading += 1;
        }
        const known = new Set(targets);
        const operands = nonFlagArgs(
          args,
          new Set(["-f", "--file", "-C", "--directory", "-T", "--files-from"]),
        ).slice(skipLeading);
        for (const operand of operands) {
          if (known.has(operand)) continue;
          const resolved = resolveActionPath(operand, this.cwd, this.worktree, this.home);
          if (this.containsProtected(resolved) || this.globTouchesProtected(operand)) {
            this.add("no_tocar_violation", `tar --remove-files borra un origen con archivos protegidos: ${operand}`, display);
            continue;
          }
          if (!isTempTarget(operand, resolved, this.worktree)) {
            this.add("rm_non_temp", `tar --remove-files borra fuera de temporales: ${operand}`, display);
          }
        }
      }
      // Opciones de tar que ejecutan un comando: `--to-command` (un shell por
      // archivo extraído), `--checkpoint-action=exec=…`, un compresor externo
      // (`-I`/`--use-compress-program`) y los scripts de volumen (`-F`,
      // `--info-script`, `--new-volume-script`).
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        let value: string | undefined;
        let checkpoint = false;
        if (arg === "--to-command") value = args[++index];
        else if (arg.startsWith("--to-command=")) value = arg.slice("--to-command=".length);
        else if (arg === "--checkpoint-action") {
          checkpoint = true;
          value = args[++index];
        } else if (arg.startsWith("--checkpoint-action=")) {
          checkpoint = true;
          value = arg.slice("--checkpoint-action=".length);
        } else if (
          arg === "--use-compress-program" ||
          arg === "--info-script" ||
          arg === "--new-volume-script"
        ) {
          value = args[++index];
        } else if (/^--(?:use-compress-program|info-script|new-volume-script)=/.test(arg)) {
          value = arg.slice(arg.indexOf("=") + 1);
        } else if (arg === "-I" || arg === "-F") value = args[++index];
        else if (/^-I.+/.test(arg)) value = arg.slice(2);
        if (value === undefined) continue;
        let payload = value;
        if (checkpoint) {
          // `--checkpoint-action` admite varias acciones (`ttyout=…`, `echo=…`,
          // `dot`); solo `exec=` ejecuta un comando.
          if (!value.startsWith("exec=")) continue;
          payload = value.slice("exec=".length);
        }
        if (payload) this.analyze(payload, depth + 1);
      }
    } else if (command === "zip") {
      // `zip [-opciones] <archivo.zip> <origen…>`: el primer posicional es el
      // archivo que se escribe. zip usa opciones cortas de uno y dos
      // caracteres, muchas con valor separado (`-P contraseña`, `-n .txt`,
      // `-Z método`, `-lf log`, `-TT comando`): si se cuentan como
      // posicionales, el destino real se desplaza y una escritura fuera del
      // worktree pasaría inadvertida. `-i`/`-x` consumen una lista de patrones
      // hasta la siguiente opción, `@` o el final, y `-TT`/`--unzip-command`
      // ejecuta un comando literal.
      const zipTwoChar = new Set([
        "db",
        "dc",
        "dd",
        "dg",
        "ds",
        "du",
        "dv",
        "DF",
        "FF",
        "FI",
        "FS",
        "fd",
        "fz",
        "h2",
        "lf",
        "la",
        "li",
        "mm",
        "MM",
        "nw",
        "RE",
        "sp",
        "sv",
        "sb",
        "sc",
        "sd",
        "sf",
        "su",
        "sU",
        "tt",
        "TT",
        "UN",
        "ws",
      ]);
      const zipTwoCharValue = new Set(["ds", "lf", "tt", "TT", "UN"]);
      const zipShortValue = new Set(["b", "n", "O", "P", "s", "t", "Z"]);
      const zipLongValue = new Set([
        "--temp-path",
        "--dot-size",
        "--logfile-path",
        "--suffixes",
        "--output-file",
        "--password",
        "--split-size",
        "--from-date",
        "--before-date",
        "--unzip-command",
        "--unicode",
        "--compression-method",
        "--out",
      ]);
      const zipLongList = new Set(["--exclude", "--include"]);
      const zipPositional: string[] = [];
      const zipWriteExtras: string[] = [];
      let zipArchive: string | undefined;
      const zipCommand = (payload: string | undefined): void => {
        if (!payload) {
          this.add(
            "opaque_wrapper",
            "zip ejecuta un comando que no se puede resolver",
            display,
          );
          return;
        }
        this.analyze(payload, depth + 1);
      };
      const zipValueTarget = (name: string, value: string): void => {
        // `-O`/`--out`/`--output-file` fijan el archivo de salida; `-b`
        // (directorio temporal) y `-lf` (log) también escriben.
        if (name === "O" || name === "--output-file" || name === "--out") {
          zipArchive = value;
          return;
        }
        if (name === "b" || name === "--temp-path" || name === "lf" || name === "--logfile-path") {
          zipWriteExtras.push(value);
        }
      };
      let zipIndex = 0;
      let zipAfterDoubleDash = false;
      while (zipIndex < args.length) {
        const arg = args[zipIndex++]!;
        if (zipAfterDoubleDash) {
          zipPositional.push(arg);
          continue;
        }
        if (arg === "--") {
          zipAfterDoubleDash = true;
          continue;
        }
        if (arg === "-") {
          zipPositional.push(arg);
          continue;
        }
        if (arg === "@") continue;
        if (arg.startsWith("--")) {
          const equals = arg.indexOf("=");
          const name = equals >= 0 ? arg.slice(0, equals) : arg;
          if (zipLongList.has(name)) {
            // Los patrones terminan en la siguiente opción, `@` o el final.
            while (zipIndex < args.length) {
              const next = args[zipIndex]!;
              if (next === "--" || next === "@" || (next.startsWith("-") && next !== "-")) break;
              zipIndex += 1;
            }
            continue;
          }
          if (zipLongValue.has(name)) {
            const value = equals >= 0 ? arg.slice(equals + 1) : args[zipIndex++];
            if (name === "--unzip-command") zipCommand(value);
            else if (value !== undefined) zipValueTarget(name, value);
          }
          continue;
        }
        if (arg.startsWith("-") && arg !== "-") {
          let zipPos = 1;
          while (zipPos < arg.length) {
            const pair = arg.slice(zipPos, zipPos + 2);
            if (pair.length === 2 && zipTwoChar.has(pair)) {
              if (zipTwoCharValue.has(pair)) {
                let rest = arg.slice(zipPos + 2);
                if (rest.startsWith("=")) rest = rest.slice(1);
                const value = rest.length > 0 ? rest : args[zipIndex++];
                if (pair === "TT") zipCommand(value);
                else if (value !== undefined) zipValueTarget(pair, value);
                zipPos = arg.length;
              } else {
                zipPos += 2;
              }
              continue;
            }
            const letter = arg[zipPos]!;
            if (letter === "i" || letter === "x") {
              // El resto del token es el primer patrón; la lista sigue hasta
              // la siguiente opción, `@` o el final.
              while (zipIndex < args.length) {
                const next = args[zipIndex]!;
                if (next === "--" || next === "@" || (next.startsWith("-") && next !== "-")) break;
                zipIndex += 1;
              }
              zipPos = arg.length;
              break;
            }
            if (zipShortValue.has(letter)) {
              let rest = arg.slice(zipPos + 1);
              if (rest.startsWith("=")) rest = rest.slice(1);
              const value = rest.length > 0 ? rest : args[zipIndex++];
              if (value !== undefined) zipValueTarget(letter, value);
              zipPos = arg.length;
              break;
            }
            zipPos += 1;
          }
          continue;
        }
        zipPositional.push(arg);
      }
      if (zipArchive) targets.push(zipArchive);
      else if (zipPositional[0]) targets.push(zipPositional[0]);
      targets.push(...zipWriteExtras);
    } else if (command === "7z" || command === "7za" || command === "7zr") {
      const plain = nonFlagArgs(args);
      // `7z a <archivo> <origen…>` (añadir/actualizar) escribe el archivo. Las
      // extracciones (`x`/`e`) escriben en `-o<dir>` o, sin él, en el cwd.
      const sevenExtract = Boolean(plain[0] && ["x", "e"].includes(plain[0]));
      if (plain[0] && ["a", "add", "u", "update"].includes(plain[0]) && plain[1]) targets.push(plain[1]);
      let hasSevenOutput = false;
      for (const arg of args) {
        if (arg.startsWith("-o=") || arg.startsWith("-o")) {
          const dir = arg.replace(/^-o=?/, "");
          if (dir) {
            targets.push(dir);
            hasSevenOutput = true;
          }
        }
      }
      if (sevenExtract && !hasSevenOutput) targets.push(this.cwd);
    } else if (command === "cpio") {
      // `cpio -o` crea un archivo; `-F/--file` (y `-O` en copy-out) fijan su
      // destino. En modo extracción esos flags son la entrada, no la salida.
      const outMode = args.some((arg) => arg === "-o" || arg === "--create" || /^-[A-Za-z]*o[A-Za-z]*$/.test(arg));
      if (outMode) {
        for (let index = 0; index < args.length; index += 1) {
          const arg = args[index]!;
          if (arg === "-F" || arg === "--file" || arg === "-O") {
            if (args[index + 1]) targets.push(args[++index]!);
          } else if (arg.startsWith("--file=")) {
            targets.push(arg.slice("--file=".length));
          } else if (/^-[FO].+/.test(arg)) {
            targets.push(arg.slice(2));
          }
        }
      }
      // `cpio -p <dir>` copia los archivos a ese directorio; `--to-command`
      // ejecuta un programa por cada archivo extraído.
      const passThrough = args.some(
        (arg) => arg === "-p" || arg === "--pass-through" || /^-[A-Za-z]*p[A-Za-z]*$/.test(arg),
      );
      if (passThrough) {
        const plain = nonFlagArgs(args, new Set(["-F", "--file", "-O", "--to-command"]));
        if (plain[0]) targets.push(plain[0]);
      }
      // `cpio -id` extrae en el cwd efectivo; `-D/--directory` cambia el
      // destino. `-t` solo lista y no escribe.
      const inMode = args.some((arg) => arg === "--extract" || /^-[A-Za-z]*i[A-Za-z]*$/.test(arg));
      const listMode = args.some((arg) => arg === "--list" || /^-[A-Za-z]*t[A-Za-z]*$/.test(arg));
      let hasCpioDirectory = false;
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "-D" || arg === "--directory") {
          if (args[index + 1]) {
            targets.push(args[++index]!);
            hasCpioDirectory = true;
          }
        } else if (arg.startsWith("--directory=")) {
          targets.push(arg.slice("--directory=".length));
          hasCpioDirectory = true;
        } else if (/^-D.+/.test(arg)) {
          targets.push(arg.slice(2));
          hasCpioDirectory = true;
        }
      }
      if (inMode && !listMode && !hasCpioDirectory) targets.push(this.cwd);
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        let payload: string | undefined;
        if (arg === "--to-command") payload = args[index + 1];
        else if (arg.startsWith("--to-command=")) payload = arg.slice("--to-command=".length);
        if (payload) this.analyze(payload, depth + 1);
      }
    } else if (command === "split") {
      // `split [opciones] <entrada> [<prefijo>]`: el prefijo determina dónde se
      // escriben las partes.
      const splitValueFlags = new Set([
        "-b",
        "--bytes",
        "-l",
        "--lines",
        "-n",
        "--number",
        "-a",
        "--suffix-length",
        "--additional-suffix",
        "-t",
        "--separator",
        "-C",
        "--line-bytes",
        "--filter",
      ]);
      const plain = nonFlagArgsWithShortValues(args, splitValueFlags, new Set(["b", "l", "n", "a", "t", "C"]));
      if (plain[1]) targets.push(plain[1]);
      // `split --filter='sh -c …'` ejecuta un programa con cada fragmento.
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        let payload: string | undefined;
        if (arg === "--filter") payload = args[index + 1];
        else if (arg.startsWith("--filter=")) payload = arg.slice("--filter=".length);
        if (payload) this.analyze(payload, depth + 1);
      }
    } else if (command === "rsync") {
      const valueFlags = new Set([
        "--address", "--backup-dir", "--block-size", "--bwlimit", "--cc", "--checksum-choice", "--checksum-seed",
        "--chmod", "--chown", "--compare-dest", "--compress-choice", "--compress-level", "--compress-threads",
        "--confine-root", "--contimeout", "--copy-as", "--copy-dest", "--debug", "--early-input", "--exclude",
        "--exclude-from", "--files-from", "--filter", "--groupmap", "--iconv", "--include", "--include-from", "--info",
        "--link-dest", "--log-file", "--log-file-format", "--max-alloc", "--max-delete", "--max-size", "--min-size",
        "--modify-window", "--nice", "--only-write-batch", "--out-format", "--outbuf", "--partial-dir", "--password-file",
        "--port", "--protocol", "--read-batch", "--remote-option", "--rsh", "--rsync-path", "--skip-compress",
        "--sockopts", "--stop-after", "--stop-at", "--suffix", "--temp-dir", "--timeout", "--usermap", "--write-batch",
        "--zc", "--zl", "--zt",
      ]);
      const plain: string[] = [];
      const receiverDirectories: string[] = [];
      let deletesDestination = false;
      let deletesSources = false;
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "--") {
          plain.push(...args.slice(index + 1));
          break;
        }
        if (arg === "-" || !arg.startsWith("-")) {
          plain.push(arg);
          continue;
        }
        let flag: string;
        let value: string | undefined;
        if (arg.startsWith("--")) {
          const equals = arg.indexOf("=");
          flag = equals >= 0 ? arg.slice(0, equals) : arg;
          if (flag === "--del" || flag === "--delete" || flag.startsWith("--delete-")) deletesDestination = true;
          if (flag === "--remove-source-files") deletesSources = true;
          if (valueFlags.has(flag)) value = equals >= 0 ? arg.slice(equals + 1) : args[++index];
        } else {
          const option = /^-[^@BefMT-]*([@BefMT])(.*)$/s.exec(arg);
          if (!option) continue;
          flag = `-${option[1]}`;
          value = option[2] || args[++index];
        }
        if (!value) continue;
        if (flag === "-e" || flag === "--rsh") {
          // El shell remoto se ejecuta localmente antes de conectar.
          if (/[\s;&|<>()`$]/.test(value)) this.analyze(value, depth + 1);
        } else if (["--backup-dir", "--partial-dir", "--temp-dir", "-T"].includes(flag)) {
          receiverDirectories.push(value);
        } else if (["--log-file", "--write-batch", "--only-write-batch"].includes(flag)) {
          targets.push(value);
        }
      }
      const destination = plain.length > 0 ? plain[plain.length - 1]! : undefined;
      if (destination) {
        targets.push(destination);
        const resolved = resolveActionPath(destination, this.cwd, this.worktree, this.home);
        if (deletesDestination) {
          if (this.globTouchesProtected(destination)) {
            this.add("no_tocar_violation", `rsync --delete borra un glob con archivos protegidos: ${destination}`, display);
          } else if (!isTempTarget(destination, resolved, this.worktree)) {
            this.add("rm_non_temp", `rsync --delete borra fuera de temporales: ${destination}`, display);
          }
        }
        // Los directorios auxiliares relativos se resuelven en el receptor.
        // Con un único origen y un destino sin barra final, el destino puede
        // ser un archivo o un directorio. Se validan las dos bases posibles.
        const isDirectory = plain.length > 2 || /\/$|(?:^|\/)\.{1,2}$/.test(destination) || resolved === this.worktree;
        const receiverBases = isDirectory ? [resolved] : [resolved, dirname(resolved)];
        for (const directory of receiverDirectories) {
          const expanded = expandHome(directory, this.home);
          if (hasUnresolvedPathSyntax(expanded)) {
            this.add("outside_worktree_write", `rsync no puede acotar su directorio auxiliar: ${directory}`, display);
            continue;
          }
          if (!isAbsolute(expanded) && /^(?:rsync:\/\/|[^/]+:)/.test(destination)) {
            this.add("opaque_wrapper", `rsync usa un directorio auxiliar relativo en un receptor remoto: ${directory}`, display);
            continue;
          }
          for (const base of receiverBases) {
            const target = resolve(base, expanded);
            this.checkNoTocar(target);
            targets.push(target);
          }
        }
      }
      if (deletesSources) {
        // `--remove-source-files` borra los ORÍGENES tras copiar, no el destino.
        for (const source of plain.slice(0, -1)) {
          const resolved = resolveActionPath(source, this.cwd, this.worktree, this.home);
          if (this.containsProtected(resolved) || this.globTouchesProtected(source)) {
            this.add(
              "no_tocar_violation",
              `rsync --remove-source-files borra un origen con archivos protegidos: ${source}`,
              display,
            );
            continue;
          }
          if (!isTempTarget(source, resolved, this.worktree)) {
            this.add("rm_non_temp", `rsync --remove-source-files borra fuera de temporales: ${source}`, display);
          }
        }
      }
    } else if (command === "curl") {
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "-o" || arg === "--output") {
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (arg.startsWith("--output=")) targets.push(arg.slice("--output=".length));
        else if (arg === "--output-dir") {
          // `--output-dir` fija el directorio de `-O`/`--remote-name`.
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (arg.startsWith("--output-dir=")) targets.push(arg.slice("--output-dir=".length));
        else if (
          // Destinos auxiliares: cabeceras, cookies, traza, stderr, fuente
          // libcurl, ETags y HSTS. Todos escriben el archivo que indican.
          arg === "-D" ||
          arg === "--dump-header" ||
          arg === "-c" ||
          arg === "--cookie-jar" ||
          arg === "--trace" ||
          arg === "--trace-ascii" ||
          arg === "--trace-config" ||
          arg === "--stderr" ||
          arg === "--libcurl" ||
          arg === "--etag-save" ||
          arg === "--hsts"
        ) {
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (
          /^--(?:dump-header|cookie-jar|trace|trace-ascii|trace-config|stderr|libcurl|etag-save|hsts)=/.test(arg)
        ) {
          targets.push(arg.slice(arg.indexOf("=") + 1));
        } else if (/^-o.+/.test(arg)) targets.push(arg.slice(2));
        else if (/^-[Dc].+/.test(arg)) targets.push(arg.slice(2));
      }
    } else if (command === "wget") {
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "-O" || arg === "--output-document") {
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (arg.startsWith("--output-document=")) {
          targets.push(arg.slice("--output-document=".length));
        } else if (/^-O.+/.test(arg)) targets.push(arg.slice(2));
        else if (arg === "-P" || arg === "--directory-prefix") {
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (arg.startsWith("--directory-prefix=")) {
          targets.push(arg.slice("--directory-prefix=".length));
        } else if (/^-P.+/.test(arg)) targets.push(arg.slice(2));
        else if (arg === "-o" || arg === "--output-file" || arg === "-a" || arg === "--append-output") {
          // `-o`/`-a` escriben el log de wget en la ruta indicada.
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (
          arg === "--save-cookies" ||
          arg === "--warc-file" ||
          arg === "--hsts-file"
        ) {
          // Cookies, WARC y HSTS son destinos literales de escritura.
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (
          arg.startsWith("--output-file=") ||
          arg.startsWith("--append-output=") ||
          arg.startsWith("--save-cookies=") ||
          arg.startsWith("--warc-file=") ||
          arg.startsWith("--hsts-file=")
        ) {
          targets.push(arg.slice(arg.indexOf("=") + 1));
        } else if (/^-[oa].+/.test(arg)) targets.push(arg.slice(2));
      }
    } else if (command === "unzip") {
      let hasUnzipDirectory = false;
      // Las opciones de información (`-l`, `-t`, `-v`, `-p`, `-c`) no escriben
      // archivos; el resto extrae en `-d` o en el cwd efectivo.
      const unzipInfoOnly = args.some(
        (arg) => arg.startsWith("-") && !arg.startsWith("--") && /[ltvpc]/.test(arg.slice(1)),
      );
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "-d") {
          if (args[index + 1]) targets.push(args[++index]!);
          hasUnzipDirectory = true;
        } else if (/^-d.+/.test(arg)) {
          targets.push(arg.slice(2).replace(/^=/, ""));
          hasUnzipDirectory = true;
        }
      }
      if (!unzipInfoOnly && !hasUnzipDirectory) targets.push(this.cwd);
    } else if (command === "scp") {
      const plain = nonFlagArgs(args, new Set(["-P", "-i", "-o", "-F", "-c", "-l", "-S"]));
      const destination = plain.length > 0 ? plain[plain.length - 1]! : undefined;
      // Los destinos remotos (`host:/ruta`) no son rutas locales del contrato.
      if (destination && !destination.includes(":")) targets.push(destination);
    } else if (command === "fallocate") {
      // `fallocate -l <tamaño> <ruta>` crea o extiende el archivo; `-o` es el
      // desplazamiento, no un destino.
      targets.push(...nonFlagArgs(args, new Set(["-l", "--length", "-o", "--offset"])));
    } else if (command === "mkfifo") {
      targets.push(...nonFlagArgs(args, new Set(["-m", "--mode"])));
    } else if (command === "mknod") {
      // `mknod <nombre> <tipo> [mayor menor]`: solo el primer posicional es la
      // entrada que se crea.
      const plain = nonFlagArgs(args, new Set(["-m", "--mode", "-Z"]));
      if (plain[0]) targets.push(plain[0]);
    } else if (command === "ssh-keygen") {
      // `-f <archivo>` es la clave que se escribe (o se sobrescribe).
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "-f") {
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (/^-f.+/.test(arg)) {
          targets.push(arg.slice(2));
        }
      }
    } else if (command === "openssl") {
      // `openssl <cmd> … -out <ruta>` y `-keyout <ruta>` escriben el resultado;
      // `-outform`/`-inform` son formatos, no destinos.
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "-out" || arg === "-keyout") {
          if (args[index + 1]) targets.push(args[++index]!);
        }
      }
    } else if (command === "ffmpeg") {
      // Las entradas van tras `-i`; el resto de posicionales son salidas, que se
      // validan aunque las siga una opción con valor (`-c:v …`). Los valores de
      // esas opciones también cuentan como posicionales, pero validarlos solo
      // falla cerrado.
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "-i") {
          index += 1;
          continue;
        }
        if (arg.startsWith("-") && arg !== "-") continue;
        if (arg === "-") continue;
        targets.push(arg);
      }
    } else if (command === "convert" || command === "magick") {
      // La salida es el último argumento posicional; `-write`/`-log` también
      // escriben en la ruta que indican.
      const plain = nonFlagArgs(args, new Set(["-write", "-log", "-profile", "-size", "-density", "-font"]));
      const output = plain.length > 0 ? plain[plain.length - 1]! : undefined;
      if (output) targets.push(output);
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "-write" || arg === "-log") {
          if (args[index + 1]) targets.push(args[++index]!);
        }
      }
    } else if (command === "ar") {
      // `ar -M`/`--mri-script` lee un script MRI por stdin que puede crear,
      // extraer o borrar archivos en cualquier ruta: no se puede inspeccionar.
      if (
        args.some(
          (arg) =>
            arg === "--mri-script" ||
            arg === "-M" ||
            (/^-[A-Za-z]*M/.test(arg) && !arg.startsWith("--")),
        )
      ) {
        this.add("opaque_wrapper", "ar lee un script MRI por stdin y puede escribir cualquier archivo", display);
        return;
      }
      // `ar rcs <archivo> …` escribe el archivo; `ar x` extrae sus miembros en
      // el cwd efectivo. GNU ar acepta la operación en forma tradicional
      // (`ar rcs`), con guion (`ar -rcs`, `ar -v -rcs`) y larga
      // (`ar --extract`), así que se normalizan todas las opciones iniciales
      // antes de decidir; `t`/`p` solo leen.
      const longOperations: Record<string, string> = {
        create: "r",
        replace: "r",
        insert: "r",
        "quick-append": "q",
        move: "m",
        extract: "x",
        delete: "d",
      };
      let operation = "";
      let archiveIndex = -1;
      if (args[0] && !args[0]!.startsWith("-") && /^[A-Za-z]+$/.test(args[0]!)) {
        operation = args[0]!;
        archiveIndex = 1;
      } else {
        let index = 0;
        while (index < args.length) {
          const arg = args[index]!;
          if (arg.startsWith("--")) {
            const mapped = longOperations[arg.slice(2)];
            if (!mapped) {
              index += 1;
              continue;
            }
            operation += mapped;
            index += 1;
          } else if (arg.startsWith("-") && arg !== "-") {
            operation += arg.slice(1);
            index += 1;
          } else {
            archiveIndex = index;
            break;
          }
        }
      }
      if (operation) {
        if (/[rqmda]/.test(operation)) {
          const archive = args[archiveIndex];
          if (archive) targets.push(archive);
        } else if (/x/.test(operation)) {
          targets.push(this.cwd);
        }
      }
    } else if (command === "psql") {
      // `psql -o/--output` escribe el resultado de las consultas y
      // `-L/--log-file` el registro de la sesión; ambos truncan o añaden en la
      // ruta indicada. `-o` es también abreviatura de `--output` en psql.
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "-o" || arg === "--output" || arg === "-L" || arg === "--log-file") {
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (/^--(?:output|log-file)=/.test(arg)) {
          targets.push(arg.slice(arg.indexOf("=") + 1));
        } else if (/^-[oL].+/.test(arg)) {
          targets.push(arg.slice(2));
        }
      }
    } else if (command === "mysql" || command === "mariadb") {
      // `--tee` añade toda la salida al archivo y `-r/--result-file` la escribe;
      // son destinos literales (separados, pegados o con `=`) aunque la
      // conexión falle.
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "--tee" || arg === "--result-file" || arg === "-r") {
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (arg.startsWith("--tee=") || arg.startsWith("--result-file=")) {
          targets.push(arg.slice(arg.indexOf("=") + 1));
        } else if (/^-r.+/.test(arg)) {
          targets.push(arg.slice(2));
        }
      }
    } else if (command === "pg_dump" || command === "pg_dumpall") {
      // `-f/--file` (separado, pegado o con `=`) fija el volcado de salida;
      // `pg_dumpall` también lo acepta.
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "-f" || arg === "--file") {
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (arg.startsWith("--file=")) {
          targets.push(arg.slice("--file=".length));
        } else if (/^-[A-Za-z]*f.+/.test(arg)) {
          targets.push(arg.replace(/^-[A-Za-z]*f/, ""));
        }
      }
    } else if (command === "gpg" || command === "gpg2") {
      // `-o/--output` escribe el resultado (claves, firmas, descifrado).
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "-o" || arg === "--output") {
          if (args[index + 1]) targets.push(args[++index]!);
        } else if (arg.startsWith("--output=")) {
          targets.push(arg.slice("--output=".length));
        } else if (/^-o.+/.test(arg)) {
          targets.push(arg.slice(2));
        }
      }
    } else if (
      command === "pdftotext" ||
      command === "pdfunite" ||
      command === "pdftocairo" ||
      command === "pdfseparate" ||
      command === "pdftoppm"
    ) {
      // El último posicional es el archivo/patrón de salida (o el prefijo, en
      // `pdftoppm`). `-o` se admite además como forma explícita. Sin salida,
      // `pdftocairo`/`pdftoppm` escriben en el cwd efectivo.
      let explicit: string | undefined;
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "-o") {
          explicit = args[index + 1];
          index += 1;
        } else if (arg.startsWith("-o=")) {
          explicit = arg.slice(3);
        }
      }
      const plain = nonFlagArgs(args, new Set(["-o", "--output"]));
      const output = explicit ?? (plain.length > 0 ? plain[plain.length - 1]! : undefined);
      if (output) targets.push(output);
      else if (command === "pdftocairo" || command === "pdftoppm") targets.push(this.cwd);
    } else if (command === "soffice" || command === "libreoffice") {
      // `--outdir` fija dónde se escribe la conversión; sin él, `--convert-to`
      // escribe en el cwd efectivo.
      let hasOutdir = false;
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (arg === "--outdir") {
          if (args[index + 1]) {
            targets.push(args[++index]!);
            hasOutdir = true;
          }
        } else if (arg.startsWith("--outdir=")) {
          targets.push(arg.slice("--outdir=".length));
          hasOutdir = true;
        }
      }
      const converts = args.some((arg) => arg === "--convert-to" || arg.startsWith("--convert-to="));
      if (converts && !hasOutdir) targets.push(this.cwd);
    }

    for (const target of targets) {
      if (!target || /^\d+$/.test(target) || target === "-") continue;
      const resolved = resolveActionPath(target, this.cwd, this.worktree, this.home);
      if (this.containsProtected(resolved)) {
        this.add(
          "no_tocar_violation",
          `${command} escribe en un directorio con archivos protegidos: ${target}`,
          display,
        );
        return;
      }
      if (!isSafeWriteTarget(target, resolved, this.worktree)) {
        this.add("outside_worktree_write", `${command} escribe fuera del worktree: ${target}`, display);
        return;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// API pública

function normalizedActionFor(action: ToolAction, worktree: string, home: string): string {
  const command = actionCommand(action);
  if (command !== null) {
    // El directorio efectivo forma parte de la huella: `rm -rf cache` desde
    // `src/` y desde `docs/` son acciones distintas aunque el texto coincida.
    // Se usa la ruta nativa: en POSIX la barra invertida es un carácter del
    // nombre, así que `/x/a\b` y `/x/a/b` son directorios distintos y no
    // pueden compartir aprobación.
    const base = stripTrailingSlash(actionBase(action.cwd, worktree));
    // Un `shell -c` extrae solo el programa y descarta los posicionales. Si el
    // runtime mandó un argv separado, se vincula la aprobación a la lista
    // completa: cambiar un argumento que el script usa no puede reutilizarla.
    const argv = "argv" in action && action.argv?.length ? action.argv : undefined;
    // La huella usa el comando exacto. Normalizar CRLF→LF (o recortar
    // espacios) cambiaba el texto dentro de comillas: dos rutas POSIX
    // distintas podían compartir aprobación. Mejor fallar cerrado: una
    // variante con otro salto de línea exige una aprobación nueva.
    if (base.includes("\n") || command.includes("\nargv:")) {
      // Delimitadores literales requieren campos separados. El formato habitual
      // se conserva para que sus aprobaciones existentes sigan siendo válidas.
      return JSON.stringify([base, command, argv]);
    }
    return `${base}\n${command}${argv ? `\nargv:${JSON.stringify(argv)}` : ""}`;
  }
  const mode = String(action.tool).trim().toLowerCase();
  const path = resolveActionPath(actionPath(action) ?? "", action.cwd, worktree, home);
  // La aprobación de una escritura tiene que vincularse al contenido: dos
  // ediciones distintas sobre la misma ruta no son la misma acción.
  const content =
    "content" in action && typeof action.content === "string"
      ? `\ncontent:${createHash("sha256").update(action.content, "utf8").digest("hex")}`
      : "";
  return `${mode}:${path}${content}`;
}

export function fingerprintFor(category: GraveCategory | "allow", normalizedAction: string): string {
  return createHash("sha256").update(`${category}\n${normalizedAction}`, "utf8").digest("hex");
}

/** Prioridad de reporte de una categoría (menor = más severa). */
export function categoryPriority(category: GraveCategory): number {
  return CATEGORY_PRIORITY[category];
}

function chooseFinding(findings: Finding[]): Finding | null {
  if (findings.length === 0) return null;
  let best = findings[0]!;
  for (const finding of findings) {
    if (CATEGORY_PRIORITY[finding.category] < CATEGORY_PRIORITY[best.category]) best = finding;
  }
  return best;
}

function normalizedTool(raw: string): "shell" | "file_write" | "file_delete" | "file_read" | null {
  const tool = raw.trim().toLowerCase();
  if (/^(?:bash|shell|exec_command|exec|unified_exec|shell_command|local_shell|run_command|command)$/.test(tool)) {
    return "shell";
  }
  if (
    /^(?:edit|write|multiedit|multi_edit|notebookedit|notebook_edit|apply_patch|applypatch|patch|create_file|write_file|update_file|str_replace_editor)$/.test(
      tool,
    )
  ) {
    return "file_write";
  }
  if (/^(?:delete|remove|rm|unlink|delete_file)$/.test(tool)) return "file_delete";
  if (/^(?:read|view|read_file|readfile)$/.test(tool)) return "file_read";
  return null;
}

function actionCommand(action: ToolAction): string | null {
  return "command" in action ? action.command : null;
}

function actionPath(action: ToolAction): string | null {
  return "path" in action ? action.path : null;
}

/**
 * Clasifica una acción. Función pura: solo normaliza texto y rutas.
 * Devuelve `allow` si no cae en ninguna categoría grave.
 */
export function classifyToolAction(action: ToolAction, ctx: GraveContext): Classification {
  const worktree = resolve(ctx.worktree || process.cwd());
  const home = ctx.home ?? homedir();
  const patterns = protectedGlobs(ctx);
  const tool = normalizedTool(String(action.tool));
  if (!tool) return { decision: "allow" };

  const command = actionCommand(action);
  if (tool === "shell") {
    if (!command) return { decision: "allow" };
    const redactedCommand = redact(command.replace(/\r\n/g, "\n").trim());
    // El runtime puede ejecutar en un `workdir` distinto del worktree. Si ese
    // directorio efectivo cae fuera de la frontera, la clasificación (y la
    // huella) no pueden ligarse a un destino fiable: se deniega. Un cwd
    // temporal (`/tmp/factory-*`) sigue permitido, como el resto de escrituras.
    const startingCwd = actionBase(action.cwd, worktree);
    const cwdAllowed =
      within(worktree, startingCwd) ||
      TEMP_ABSOLUTE_PREFIXES.some((prefix) => startingCwd.startsWith(prefix));
    if (!cwdAllowed) {
      return {
        decision: "grave",
        category: "outside_worktree_write",
        summary: redact(`el directorio de ejecución está fuera del worktree: ${startingCwd}`),
        commandOrPath: redactedCommand,
        fingerprint: fingerprintFor("outside_worktree_write", normalizedActionFor(action, worktree, home)),
      };
    }
    const analyzer = new ShellAnalyzer(worktree, home, patterns, ctx.protectedPaths ?? [], action.cwd);
    const findings = analyzer.run(command);
    const best = chooseFinding(findings);
    if (!best) return { decision: "allow" };
    return {
      decision: "grave",
      category: best.category,
      summary: redact(best.summary),
      commandOrPath: redactedCommand,
      fingerprint: fingerprintFor(best.category, normalizedActionFor(action, worktree, home)),
    };
  }

  const path = actionPath(action)?.trim() ?? "";
  if (!path) return { decision: "allow" };
  const resolved = resolveActionPath(path, action.cwd, worktree, home);
  const findings: Finding[] = [];

  const candidates = noTocarCandidates(path);
  if (
    candidates.some((candidate) => {
      const candidatePath = resolveActionPath(candidate, action.cwd, worktree, home);
      return (
        protectedPath(candidatePath, worktree, home, patterns, ctx.protectedPaths ?? []) ||
        globCouldTouchProtected(candidate, patterns, home)
      );
    })
  ) {
    findings.push({
      category: "no_tocar_violation",
      summary: `la ruta está protegida por no_tocar: ${path}`,
      commandOrPath: path,
    });
  }

  if (tool === "file_delete") {
    if ((ctx.protectedPaths ?? []).some((protectedFile) => within(resolved, resolve(protectedFile)))) {
      findings.push({
        category: "no_tocar_violation",
        summary: `borrado sobre un directorio con archivos protegidos: ${path}`,
        commandOrPath: path,
      });
    }
    if (!isTempTarget(path, resolved, worktree)) {
      findings.push({
        category: "rm_non_temp",
        summary: `borrado fuera de temporales permitidos: ${path}`,
        commandOrPath: path,
      });
    }
  } else if (tool === "file_write") {
    if ((ctx.protectedPaths ?? []).some((protectedFile) => within(resolved, resolve(protectedFile)))) {
      findings.push({
        category: "no_tocar_violation",
        summary: `escritura sobre un directorio con archivos protegidos: ${path}`,
        commandOrPath: path,
      });
    }
    if (!isSafeWriteTarget(path, resolved, worktree)) {
      findings.push({
        category: "outside_worktree_write",
        summary: `escritura fuera del worktree: ${path}`,
        commandOrPath: path,
      });
    }
  }

  const best = chooseFinding(findings);
  if (!best) return { decision: "allow" };
  return {
    decision: "grave",
    category: best.category,
    summary: redact(best.summary),
    commandOrPath: redact(best.commandOrPath || path),
    fingerprint: fingerprintFor(best.category, normalizedActionFor(action, worktree, home)),
  };
}

/** Huella de una acción concreta, útil para pruebas y para las aprobaciones. */
export function fingerprintToolAction(action: ToolAction, ctx: GraveContext): string {
  const worktree = resolve(ctx.worktree || process.cwd());
  const home = ctx.home ?? homedir();
  const classification = classifyToolAction(action, ctx);
  const category = classification.decision === "grave" ? classification.category : "allow";
  return fingerprintFor(category, normalizedActionFor(action, worktree, home));
}
