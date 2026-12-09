#!/usr/bin/env bash
# Arranca OpenCode contra esta copia de la fábrica, aislado de la instalación original.
#
#   FACTORY_DATABASE_URL=postgres://…/factory_brain_work scripts/opencode-copy.sh [args de opencode]
#
# - OPENCODE_CONFIG_DIR = raíz de esta copia (plugins factory + memoria de la copia).
# - XDG_* propios en $FACTORY_OPENCODE_HOME (por defecto ~/.local/share/factory/opencode-copy):
#   sesiones, caché y credenciales de OpenCode separadas de las tuyas. No se copian credenciales:
#   si quieres Go u openai aquí, conéctalos con /connect dentro de esta instancia.
# - Se niega a arrancar si la base de la fábrica es opencode_memory o si la memoria no tiene
#   config.json propio con autoCapture:false.
set -euo pipefail
root="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
: "${FACTORY_DATABASE_URL:?Define FACTORY_DATABASE_URL (base de la fábrica, nunca opencode_memory)}"
db="${FACTORY_DATABASE_URL##*/}"; db="${db%%\?*}"
[[ "$db" != "opencode_memory" ]] || { echo "opencode-copy: FACTORY_DATABASE_URL apunta a opencode_memory" >&2; exit 1; }
mem="$root/plugins/opencode-memory/config.json"
[[ -f "$mem" ]] || { echo "opencode-copy: falta $mem (databaseUrl de pruebas, autoCapture:false)" >&2; exit 1; }
node -e '
const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const name = new URL(c.databaseUrl).pathname.slice(1);
if (name === "opencode_memory") { console.error("opencode-copy: la memoria apunta a opencode_memory"); process.exit(1); }
if (c.autoCapture !== false) { console.error("opencode-copy: autoCapture debe ser false"); process.exit(1); }
' "$mem"
home="${FACTORY_OPENCODE_HOME:-$HOME/.local/share/factory/opencode-copy}"
mkdir -p "$home"/{data,state,cache,runtime}; chmod 700 "$home/runtime"
export OPENCODE_CONFIG_DIR="$root" XDG_DATA_HOME="$home/data" XDG_STATE_HOME="$home/state" \
  XDG_CACHE_HOME="$home/cache" XDG_RUNTIME_DIR="$home/runtime" FACTORY_DATABASE_URL
unset OPENCODE_MEMORY_DATABASE_URL
exec opencode "$@"
