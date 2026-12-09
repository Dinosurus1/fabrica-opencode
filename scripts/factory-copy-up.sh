#!/usr/bin/env bash
# Arranca la fábrica de la COPIA: servidor OpenCode aislado (scripts/opencode-copy.sh)
# en 127.0.0.1:${FACTORY_COPY_PORT:-49811} y la consola web en 127.0.0.1:${FACTORY_UI_PORT:-4174}.
# No usa ~/.config/opencode ni el servicio de fondo de producción. La contraseña de
# sesión del servidor se lee de su log y se pasa a la consola sin imprimirla.
#
#   FACTORY_DATABASE_URL=postgres://opencode@127.0.0.1:5433/factory_brain_work scripts/factory-copy-up.sh
set -euo pipefail
root="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
: "${FACTORY_DATABASE_URL:?Define FACTORY_DATABASE_URL (base de la fábrica, nunca opencode_memory)}"
port="${FACTORY_COPY_PORT:-49811}"
home="${FACTORY_OPENCODE_HOME:-$HOME/.local/share/factory/opencode-copy}"
log="$home/serve.log"
mkdir -p "$home"; : > "$log"; chmod 600 "$log"
"$root/scripts/opencode-copy.sh" serve --hostname 127.0.0.1 --port "$port" >> "$log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT INT TERM
for _ in $(seq 1 60); do grep -q '^server password ' "$log" && break; sleep 1; done
pw="$(sed -n 's/^server password //p' "$log" | tail -1)"
[[ -n "$pw" ]] || { echo "factory-copy-up: el servidor no arrancó; ver $log" >&2; exit 1; }
# Contraseña de la consola: FACTORY_UI_PASSWORD o una generada y guardada (0600) en $home/ui-password.
if [[ -z "${FACTORY_UI_PASSWORD:-}" ]]; then
  if [[ ! -s "$home/ui-password" ]]; then
    (umask 077; head -c 18 /dev/urandom | base64 | tr -d '/+=' > "$home/ui-password")
  fi
  FACTORY_UI_PASSWORD="$(cat "$home/ui-password")"
fi
export FACTORY_UI_PASSWORD
echo "Servidor de la copia: http://127.0.0.1:$port · consola: http://127.0.0.1:${FACTORY_UI_PORT:-4174}"
echo "Contraseña de la consola: FACTORY_UI_PASSWORD o el archivo $home/ui-password"
cd "$root/ui"
[[ -d node_modules ]] || npm ci
[[ -f dist/index.html ]] || npm run build
OPENCODE_URL="http://127.0.0.1:$port" OPENCODE_PASSWORD="$pw" FACTORY_UI_PORT="${FACTORY_UI_PORT:-4174}" \
  FACTORY_UI_HOST=127.0.0.1 node server/index.mjs
