#!/usr/bin/env bash
# Backup verificable de PostgreSQL para Factory Brain (T0.1, P0-5).
#
# Uso:
#   FACTORY_SOURCE_DATABASE_URL='postgres://…' [FACTORY_BACKUP_DIR=…] scripts/backup-db.sh
#
# - La URL de origen SOLO se lee del entorno: no se acepta por argumentos,
#   no se imprime y no aparece en la línea de comandos de pg_dump.
# - `opencode_memory` (base real) se rechaza como origen, sin excepción.
# - El destino (FACTORY_BACKUP_DIR, por defecto $HOME/backups/fabrica-brain)
#   debe quedar fuera del repositorio.
# - Genera <db>-<UTC>.dump (formato custom, modo 600), .sha256 y
#   .manifest.json con tablas, memorias totales y activas capturadas ANTES del
#   dump. Si algo falla, los parciales se borran (trap).
set -euo pipefail
umask 077

readonly PROTECTED_DB="opencode_memory"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
readonly SCRIPT_DIR REPO_ROOT

# Estado para el trap de limpieza.
COMMITTED=0
FINAL_STARTED=0
TMP_DIR=""
DUMP=""
SHA_FILE=""
MANIFEST=""

die() {
  printf 'backup-db: %s\n' "$*" >&2
  exit 1
}

cleanup() {
  local rc=$?
  if [[ "$COMMITTED" -ne 1 ]]; then
    if [[ -n "$TMP_DIR" ]]; then rm -rf -- "$TMP_DIR"; fi
    if [[ "$FINAL_STARTED" -eq 1 ]]; then
      rm -f -- "$DUMP" "$SHA_FILE" "$MANIFEST"
    fi
    if [[ "$rc" -ne 0 ]]; then
      printf 'backup-db: fallo; parciales eliminados\n' >&2
    fi
  fi
  exit "$rc"
}
# Limpieza en cualquier salida (EXIT) y ante señales (INT/TERM/HUP/QUIT). Las
# señales salen con 130 y dejan que el trap EXIT borre temporales y finales.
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
    *) die "la URL debe empezar por postgres:// o postgresql://" ;;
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

sql() {
  psql -X -At -v ON_ERROR_STOP=1 -c "$1"
}

# --- Entrada -----------------------------------------------------------------

if [[ $# -ne 0 ]]; then
  die "no admite argumentos; la URL solo se acepta por FACTORY_SOURCE_DATABASE_URL"
fi
if [[ -z "${FACTORY_SOURCE_DATABASE_URL:-}" ]]; then
  die "define FACTORY_SOURCE_DATABASE_URL en el entorno"
fi

export_pg_from_url "$FACTORY_SOURCE_DATABASE_URL"

if [[ -z "${PGDATABASE:-}" ]]; then
  die "la URL de origen no indica base de datos"
fi
if [[ ! "$PGDATABASE" =~ ^[A-Za-z0-9_-]+$ ]]; then
  die "nombre de base de origen no válido"
fi
if [[ "$PGDATABASE" == "$PROTECTED_DB" ]]; then
  die "origen rechazado: $PROTECTED_DB es la base real y no se toca en esta fase"
fi

# --- Destino -----------------------------------------------------------------

BACKUP_DIR="${FACTORY_BACKUP_DIR:-$HOME/backups/fabrica-brain}"
RESOLVED_DIR="$(realpath -m -- "$BACKUP_DIR")"
case "$RESOLVED_DIR" in
  "$REPO_ROOT"|"$REPO_ROOT"/*)
    die "el destino de backup no puede estar dentro del repositorio" ;;
esac
mkdir -p -- "$RESOLVED_DIR"
BACKUP_DIR="$(cd -- "$RESOLVED_DIR" && pwd -P)"
case "$BACKUP_DIR" in
  "$REPO_ROOT"|"$REPO_ROOT"/*)
    die "el destino de backup no puede estar dentro del repositorio" ;;
esac
DIR_MODE="$(stat -c %a -- "$BACKUP_DIR")" || die "no se puede leer el modo del destino"
if (( (8#$DIR_MODE & 8#022) != 0 )); then die "el destino $BACKUP_DIR es escribible por grupo u otros; usa un directorio privado"; fi

# --- Comprobación del origen por nombre resuelto ------------------------------

RESOLVED_DB="$(sql "SELECT current_database()")" || die "no se puede conectar al origen"
if [[ "$RESOLVED_DB" == "$PROTECTED_DB" ]]; then
  die "origen rechazado: $PROTECTED_DB (nombre resuelto) no se toca en esta fase"
fi
if [[ "$RESOLVED_DB" != "$PGDATABASE" ]]; then
  die "el nombre resuelto no coincide con el de la URL"
fi

# --- Conteos justo antes del dump -------------------------------------------

TABLES="$(sql "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")"
HAS_MEMORIES="$(sql "SELECT to_regclass('public.memories') IS NOT NULL")"
MEM_TOTAL=0
MEM_ACTIVE=0
if [[ "$HAS_MEMORIES" == "t" ]]; then
  MEM_TOTAL="$(sql "SELECT count(*) FROM public.memories")"
  HAS_DELETED="$(sql "SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'memories' AND column_name = 'deleted_at'")"
  if [[ "$HAS_DELETED" == "1" ]]; then
    MEM_ACTIVE="$(sql "SELECT count(*) FROM public.memories WHERE deleted_at IS NULL")"
  else
    MEM_ACTIVE="$MEM_TOTAL"
  fi
fi
for n in "$TABLES" "$MEM_TOTAL" "$MEM_ACTIVE"; do
  [[ "$n" =~ ^[0-9]+$ ]] || die "conteo SQL no numérico"
done
COUNTS_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# --- Dump --------------------------------------------------------------------

STAMP="$(date -u +%Y%m%d-%H%M%S)"
BASE="$BACKUP_DIR/$PGDATABASE-$STAMP-$$-$RANDOM"
DUMP="$BASE.dump"
SHA_FILE="$DUMP.sha256"
MANIFEST="$BASE.manifest.json"
if [[ -e "$DUMP" || -e "$SHA_FILE" || -e "$MANIFEST" ]]; then
  die "ya existe un backup con ese sello en el destino"
fi

TMP_DIR="$(mktemp -d -- "$BACKUP_DIR/.partial-XXXXXX")"
chmod 700 -- "$TMP_DIR"
TMP_DUMP="$TMP_DIR/dump"
TMP_SHA="$TMP_DIR/sha256"
TMP_MANIFEST="$TMP_DIR/manifest.json"

# La conexión va por PG* (ya exportadas); nunca por argv.
pg_dump --format=custom --no-owner --no-privileges --file="$TMP_DUMP"

if [[ ! -s "$TMP_DUMP" ]]; then
  die "el dump ha quedado vacío"
fi
pg_restore --list "$TMP_DUMP" >/dev/null || die "pg_restore no puede leer el dump generado"

chmod 600 -- "$TMP_DUMP"
SHA_LINE="$(sha256sum -- "$TMP_DUMP")"
SHA="${SHA_LINE%% *}"
BYTES="$(stat -c %s -- "$TMP_DUMP")"
DUMP_NAME="$(basename -- "$DUMP")"
CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

printf '%s  %s\n' "$SHA" "$DUMP_NAME" > "$TMP_SHA"
cat > "$TMP_MANIFEST" <<EOF
{
  "database": "$PGDATABASE",
  "resolved_database": "$RESOLVED_DB",
  "created_at": "$CREATED_AT",
  "counts_captured_at": "$COUNTS_AT",
  "counts_note": "conteos capturados antes del dump; pueden diferir si hubo escrituras concurrentes",
  "format": "pg_dump-custom",
  "dump_file": "$DUMP_NAME",
  "sha256": "$SHA",
  "bytes": $BYTES,
  "counts": {
    "tables": $TABLES,
    "memories_total": $MEM_TOTAL,
    "memories_active": $MEM_ACTIVE
  },
  "counts_captured": "before_dump"
}
EOF
chmod 600 -- "$TMP_SHA" "$TMP_MANIFEST"

# Ventana de publicación: si cualquier mv falla (o llega una señal), el trap
# cleanup elimina los tres finales (FINAL_STARTED=1) y los temporales restantes.
# COMMITTED=1 solo tras el último mv; antes de eso nada se considera publicado.
FINAL_STARTED=1
mv -- "$TMP_DUMP" "$DUMP" || die "no se pudo publicar el dump"
mv -- "$TMP_SHA" "$SHA_FILE" || die "no se pudo publicar el .sha256"
mv -- "$TMP_MANIFEST" "$MANIFEST" || die "no se pudo publicar el manifest"
[[ -f "$DUMP" && ! -L "$DUMP" ]] || die "el dump publicado no es un archivo regular"
[[ -f "$SHA_FILE" && ! -L "$SHA_FILE" ]] || die "el .sha256 publicado no es un archivo regular"
[[ -f "$MANIFEST" && ! -L "$MANIFEST" ]] || die "el manifiesto publicado no es un archivo regular"
COMMITTED=1
rmdir -- "$TMP_DIR" 2>/dev/null || true
TMP_DIR=""

printf 'backup-db: OK base=%s dump=%s\n' "$PGDATABASE" "$DUMP"
printf 'backup-db: sha256=%s bytes=%s\n' "$SHA" "$BYTES"
printf 'backup-db: tablas=%s memorias_total=%s memorias_activas=%s\n' "$TABLES" "$MEM_TOTAL" "$MEM_ACTIVE"
