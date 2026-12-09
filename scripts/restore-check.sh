#!/usr/bin/env bash
# Restauración verificada (T0.1, P0-5): restaura un dump en una base temporal
# de nombre único, compara tablas y conteos con el fixture y elimina la base
# temporal al salir (trap EXIT).
#
# Uso:
#   scripts/restore-check.sh <archivo.dump> [fixture.json]
#
# Conexión (opcional): FACTORY_RESTORE_ADMIN_DATABASE_URL. Si no está definida,
# se usan las variables PG* del entorno. La URL no se imprime ni va por argv.
# Nunca se restaura sobre una base existente: `opencode_memory` y
# `opencode_memory_dev` están vetadas como destino.
set -euo pipefail
umask 077
export LC_ALL=C

readonly PROTECTED_DBS=("opencode_memory" "opencode_memory_dev")
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
readonly SCRIPT_DIR

CREATED=0
CREATING=0
TEMP_DB=""
TMP_PARENT=""
TMP_DIR=""
RESTORE_SQL=""
FILTERED_SQL=""

die() {
  printf 'restore-check: %s\n' "$*" >&2
  exit 1
}

cleanup() {
  local rc=$?
  if [[ -n "$TMP_DIR" ]]; then rm -rf -- "$TMP_DIR"; fi
  if [[ -n "$RESTORE_SQL" ]]; then
    rm -f -- "$RESTORE_SQL"
  fi
  if [[ -n "$FILTERED_SQL" ]]; then
    rm -f -- "$FILTERED_SQL"
  fi
  if [[ "$CREATED" -eq 1 || "$CREATING" -eq 1 ]]; then
    if PGDATABASE=postgres psql -X -q -v ON_ERROR_STOP=1 \
        -c "DROP DATABASE IF EXISTS \"$TEMP_DB\" WITH (FORCE)" >/dev/null 2>&1; then
      printf 'restore-check: base temporal %s eliminada\n' "$TEMP_DB"
    else
      printf 'restore-check: AVISO: no se pudo eliminar la base temporal %s\n' "$TEMP_DB" >&2
      rc=1
    fi
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP QUIT

url_decode() {
  local s="$1"
  printf '%b' "${s//%/\\x}"
}

# Traduce una URL postgres:// a variables PG* sin imprimirla.
export_pg_from_url() {
  local url="$1" rest query="" authority path="" userinfo="" hostport="" host="" port=""
  local -a params=()
  local p
  unset PGHOST PGPORT PGUSER PGPASSWORD PGSSLMODE PGDATABASE

  case "$url" in
    postgres://*) rest="${url#postgres://}" ;;
    postgresql://*) rest="${url#postgresql://}" ;;
    *) die "la URL de administración debe empezar por postgres:// o postgresql://" ;;
  esac

  if [[ "$rest" == *"?"* ]]; then
    query="${rest#*\?}"
    rest="${rest%%\?*}"
  fi
  authority="${rest%%/*}"
  if [[ "$rest" == */* ]]; then
    path="${rest#*/}"
  fi
  if [[ "$authority" == *"@"* ]]; then
    userinfo="${authority%@*}"
    hostport="${authority##*@}"
  else
    hostport="$authority"
  fi

  if [[ "$hostport" == \[*\]* ]]; then
    die "host IPv6 no soportado; usa un hostname o una IPv4"
  fi

  if [[ -n "$userinfo" ]]; then
    if [[ "$userinfo" == *":"* ]]; then
      export PGUSER="$(url_decode "${userinfo%%:*}")"
      export PGPASSWORD="$(url_decode "${userinfo#*:}")"
    else
      export PGUSER="$(url_decode "$userinfo")"
    fi
  fi

  if [[ "$hostport" == *":"* ]]; then
    host="${hostport%%:*}"
    port="${hostport##*:}"
  else
    host="$hostport"
  fi
  if [[ -n "$host" ]]; then export PGHOST="$(url_decode "$host")"; fi
  if [[ -n "$port" ]]; then export PGPORT="$port"; fi
  export PGDATABASE="$(url_decode "$path")"

  if [[ -n "$query" ]]; then
    IFS='&' read -r -a params <<< "$query"
    for p in "${params[@]}"; do
      case "$p" in
        sslmode=*) export PGSSLMODE="${p#sslmode=}" ;;
      esac
    done
  fi
}

# --- Entrada -----------------------------------------------------------------

DUMP="${1:-}"
FIXTURE="${2:-$SCRIPT_DIR/fixtures/memory-expected.json}"

if [[ $# -gt 2 ]]; then
  die "uso: restore-check.sh <archivo.dump> [fixture.json]"
fi
if [[ -z "$DUMP" ]]; then
  die "uso: restore-check.sh <archivo.dump> [fixture.json]"
fi
if [[ ! -f "$DUMP" ]]; then
  die "no existe el dump indicado"
fi
if [[ ! -s "$DUMP" ]]; then
  die "el dump está vacío"
fi
if [[ ! -f "$FIXTURE" ]]; then
  die "no existe el fixture indicado"
fi
command -v python3 >/dev/null || die "hace falta python3 para leer el fixture"
command -v pg_restore >/dev/null || die "hace falta pg_restore"
command -v psql >/dev/null || die "hace falta psql"

DUMP="$(realpath -- "$DUMP")"

if [[ -f "$DUMP.sha256" ]]; then
  EXPECTED_SHA="$(awk 'NR==1 {print $1}' "$DUMP.sha256")"
  ACTUAL_SHA_LINE="$(sha256sum -- "$DUMP")"
  if [[ "${ACTUAL_SHA_LINE%% *}" != "$EXPECTED_SHA" ]]; then
    die "el SHA256 del dump no coincide con $(basename -- "$DUMP.sha256")"
  fi
  printf 'restore-check: SHA256 verificado contra .sha256\n'
elif [[ "${FACTORY_ALLOW_UNVERIFIED_DUMP:-}" == "1" ]]; then
  printf 'restore-check: AVISO: dump sin .sha256; se acepta por FACTORY_ALLOW_UNVERIFIED_DUMP=1\n' >&2
else
  die "falta ${DUMP}.sha256; restaura solo dumps verificados o define FACTORY_ALLOW_UNVERIFIED_DUMP=1 para un dump de confianza"
fi

# --- Fixture -----------------------------------------------------------------

# Validación previa (antes de conectar o crear ninguna base): JSON bien formado,
# claves requeridas, enteros no negativos y tipos correctos.
python3 - "$FIXTURE" <<'PY' || die "fixture inválido (ver mensaje anterior); no se ha creado ninguna base"
import json, re, sys

NAME = re.compile(r"[A-Za-z0-9_]+")

def fail(msg):
    sys.exit("fixture inválido: " + msg)

def is_nonneg_int(v):
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0

try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        d = json.load(fh)
except (OSError, UnicodeDecodeError, ValueError) as exc:
    fail("JSON no legible o mal formado (%s)" % type(exc).__name__)

if not isinstance(d, dict):
    fail("la raíz debe ser un objeto JSON")
for key in ("tables_count", "memories_total", "memories_active"):
    if key not in d:
        fail("falta la clave requerida '%s'" % key)
    if not is_nonneg_int(d[key]):
        fail("'%s' debe ser un entero no negativo" % key)
for key in ("table_names", "table_counts"):
    if key not in d:
        fail("falta la clave requerida '%s'" % key)
names = d["table_names"]
if not isinstance(names, list) or not all(isinstance(n, str) and NAME.fullmatch(n) for n in names):
    fail("'table_names' debe ser una lista de nombres de tabla (solo [A-Za-z0-9_])")
counts = d["table_counts"]
if not isinstance(counts, dict):
    fail("'table_counts' debe ser un objeto {tabla: conteo}")
for name, cnt in counts.items():
    if not NAME.fullmatch(name):
        fail("nombre de tabla no válido en 'table_counts'")
    if not is_nonneg_int(cnt):
        fail("el conteo de '%s' en 'table_counts' debe ser un entero no negativo" % name)
PY

EXPECTED="$(python3 - "$FIXTURE" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    d = json.load(fh)
print(int(d["tables_count"]))
print(int(d["memories_total"]))
print(int(d["memories_active"]))
PY
)" || die "fixture no válido (tables_count, memories_total, memories_active)"
{
  read -r EXP_TABLES
  read -r EXP_TOTAL
  read -r EXP_ACTIVE
} <<< "$EXPECTED"

EXP_NAMES="$(python3 - "$FIXTURE" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    d = json.load(fh)
for name in d.get("table_names", []):
    print(name)
PY
)" || die "fixture no válido (table_names)"

EXP_TABLE_COUNTS="$(python3 - "$FIXTURE" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    d = json.load(fh)
for name, count in d.get("table_counts", {}).items():
    print(name, int(count))
PY
)" || die "fixture no válido (table_counts)"

# --- Base temporal -----------------------------------------------------------

TMP_PARENT="${TMPDIR:-/tmp}"
if [[ ! -d "$TMP_PARENT" ]]; then die "TMPDIR no es un directorio: $TMP_PARENT"; fi
TMP_PARENT_MODE="$(stat -c %a -- "$TMP_PARENT")" || die "no se puede leer el modo de TMPDIR"
if (( (8#$TMP_PARENT_MODE & 8#022) != 0 )) && (( (8#$TMP_PARENT_MODE & 8#1000) == 0 )); then die "TMPDIR es escribible por grupo u otros y no tiene sticky bit; usa un directorio privado o /tmp"; fi

if [[ -n "${FACTORY_RESTORE_ADMIN_DATABASE_URL:-}" ]]; then
  export_pg_from_url "$FACTORY_RESTORE_ADMIN_DATABASE_URL"
fi
export PGDATABASE=postgres

ROLE_SUPER="$(psql -X -At -v ON_ERROR_STOP=1 \
  -c "SELECT rolsuper FROM pg_roles WHERE rolname = current_user")"
if [[ "$ROLE_SUPER" == "t" && "${FACTORY_ALLOW_SUPERUSER:-}" != "1" ]]; then
  die "el rol de restauración es superusuario; usa un rol no superusuario o define FACTORY_ALLOW_SUPERUSER=1 para un dump de confianza"
fi

TEMP_DB="fabrica_restore_check_$(date -u +%Y%m%d%H%M%S)_$$_$RANDOM"
if [[ ! "$TEMP_DB" =~ ^[a-z0-9_]+$ ]]; then
  die "nombre de base temporal no válido"
fi
for protected in "${PROTECTED_DBS[@]}"; do
  if [[ "$TEMP_DB" == "$protected" ]]; then
    die "destino rechazado: $protected está protegida"
  fi
done

EXISTS_DB="$(PGDATABASE=postgres psql -X -At -v ON_ERROR_STOP=1 \
  -c "SELECT 1 FROM pg_database WHERE datname = '$TEMP_DB'")"
if [[ "$EXISTS_DB" == "1" ]]; then
  die "la base temporal $TEMP_DB ya existe; posible resto de una ejecución anterior"
fi

# CREATED solo se activa tras un CREATE DATABASE exitoso (set -e aborta antes si
# falla). Así, si la creación falla, el trap no borra una base que no es nuestra
# (por ejemplo, una homónima ya existente).
CREATING=1
psql -X -q -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"$TEMP_DB\"" >/dev/null || { CREATING=0; die "no se pudo crear la base temporal"; }
if [[ -n "${FACTORY_RESTORE_TEST_PAUSE_AFTER_CREATE:-}" ]]; then
  sleep "$FACTORY_RESTORE_TEST_PAUSE_AFTER_CREATE"
fi
CREATED=1
CREATING=0
printf 'restore-check: base temporal %s creada\n' "$TEMP_DB"
if [[ -n "${FACTORY_RESTORE_TEST_PAUSE:-}" ]]; then
  sleep "$FACTORY_RESTORE_TEST_PAUSE"
fi

TMP_DIR="$(mktemp -d -- "$TMP_PARENT/fabrica-restore-XXXXXX")"
chmod 700 -- "$TMP_DIR"
RESTORE_SQL="$TMP_DIR/restore"
FILTERED_SQL="$TMP_DIR/filtered"
# pg_restore 18 inyecta SET transaction_timeout, que un servidor 16 no
# reconoce. Se genera el SQL y se filtra antes de aplicarlo con psql.
pg_restore --no-owner --no-privileges --exit-on-error --file="$RESTORE_SQL" \
  "$DUMP" >/dev/null || die "pg_restore no pudo generar el SQL de restauración"
set +e
awk '
  BEGIN { removed = 0; copy = 0 }
  /^COPY / { copy = 1 }
  !removed && !copy && /^[[:space:]]*SET[[:space:]]+transaction_timeout/ { removed = 1; next }
  { print }
' "$RESTORE_SQL" > "$FILTERED_SQL"
AWK_RC=$?
set -e
if [[ "$AWK_RC" -ne 0 ]]; then
  die "awk falló al filtrar el volcado de restauración (rc=$AWK_RC)"
fi
PGDATABASE="$TEMP_DB" psql -X -q -v ON_ERROR_STOP=1 -f "$FILTERED_SQL" >/dev/null \
  || die "psql falló al restaurar en la base temporal"
rm -rf -- "$TMP_DIR"
TMP_DIR=""
RESTORE_SQL=""
FILTERED_SQL=""

tsql() {
  PGDATABASE="$TEMP_DB" psql -X -At -v ON_ERROR_STOP=1 -c "$1"
}

RESOLVED_DB="$(tsql "SELECT current_database()")"
if [[ "$RESOLVED_DB" != "$TEMP_DB" ]]; then
  die "la base resuelta no es la temporal"
fi
for protected in "${PROTECTED_DBS[@]}"; do
  if [[ "$RESOLVED_DB" == "$protected" ]]; then
    die "destino rechazado por nombre resuelto"
  fi
done

# --- Medición ----------------------------------------------------------------

ACT_TABLES="$(tsql "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")"
ACT_NAMES="$(tsql "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name")"
ACT_TOTAL=0
ACT_ACTIVE=0
HAS_MEMORIES="$(tsql "SELECT to_regclass('public.memories') IS NOT NULL")"
if [[ "$HAS_MEMORIES" == "t" ]]; then
  ACT_TOTAL="$(tsql "SELECT count(*) FROM public.memories")"
  HAS_DELETED="$(tsql "SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'memories' AND column_name = 'deleted_at'")"
  if [[ "$HAS_DELETED" == "1" ]]; then
    ACT_ACTIVE="$(tsql "SELECT count(*) FROM public.memories WHERE deleted_at IS NULL")"
  else
    die "el dump no tiene memories.deleted_at; no se puede verificar memorias activas según el fixture"
  fi
fi

# --- Comparación -------------------------------------------------------------

FAILS=0
check() {
  local label="$1" got="$2" want="$3"
  if [[ "$got" == "$want" ]]; then
    printf 'OK    %-28s %s\n' "$label" "$got"
  else
    printf 'FAIL  %-28s obtenido=%s esperado=%s\n' "$label" "$got" "$want"
    FAILS=$((FAILS + 1))
  fi
}

check "tablas public" "$ACT_TABLES" "$EXP_TABLES"
check "memorias totales" "$ACT_TOTAL" "$EXP_TOTAL"
check "memorias activas" "$ACT_ACTIVE" "$EXP_ACTIVE"

if [[ -n "$EXP_NAMES" ]]; then
  while IFS= read -r name; do
    [[ "$name" =~ ^[A-Za-z0-9_]+$ ]] || die "nombre de tabla no válido en el fixture"
  done <<< "$EXP_NAMES"
  if diff <(printf '%s\n' "$EXP_NAMES" | sort) <(printf '%s\n' "$ACT_NAMES" | sort) >/dev/null; then
    printf 'OK    %-28s coinciden (%s)\n' "nombres de tablas" "$(printf '%s\n' "$EXP_NAMES" | grep -c .)"
  else
    printf 'FAIL  %-28s los nombres de tablas no coinciden con el fixture\n' "nombres de tablas"
    FAILS=$((FAILS + 1))
  fi
else
  printf 'INFO  %-28s el fixture no incluye nombres; solo se comparan conteos\n' "nombres de tablas"
fi

if [[ -n "$EXP_TABLE_COUNTS" ]]; then
  while read -r name want; do
    [[ -n "${name:-}" ]] || continue
    [[ "$name" =~ ^[A-Za-z0-9_]+$ ]] || die "nombre de tabla no válido en el fixture"
    got="$(tsql "SELECT count(*) FROM \"$name\"")"
    check "tabla $name" "$got" "$want"
  done <<< "$EXP_TABLE_COUNTS"
fi

if [[ "$FAILS" -gt 0 ]]; then
  die "$FAILS comprobación(es) fallida(s); restauración NO verificada"
fi

printf 'restore-check: OK restauración verificada (tablas=%s, memorias=%s, activas=%s)\n' \
  "$ACT_TABLES" "$ACT_TOTAL" "$ACT_ACTIVE"
