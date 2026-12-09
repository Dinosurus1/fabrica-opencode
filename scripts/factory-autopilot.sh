#!/usr/bin/env bash
# OBSOLETO: lo sustituye el servicio persistente de la cola (`factory servicio`, unidad
# systemd factory-cola.service; guía en docs/factory-brain/GUIA-servicio-cola.md), que atiende
# todos los proyectos, guarda pausa/prioridad/permisos en PostgreSQL y recupera el trabajo tras
# un reinicio. Se conserva para quien aún no haya migrado; no recibe mejoras nuevas.
#
# Piloto automático de la fábrica para un proyecto: mantiene vivos los despachadores de los
# runtimes habilitados (Codex, Claude Code y/o OpenCode; cada uno sale cuando no tiene trabajo
# y aquí se relanza) e integra con --approve las entregas con revisión vigente (las compuertas
# deciden). Funciona con uno, dos o los tres runtimes: `factory runtime enabled` decide cuáles
# (contrato del proyecto, FACTORY_RUNTIMES o los CLI instalados).
# Parar: touch ~/.local/share/factory/STOP  (se borra al arrancar).
#
#   FACTORY_PROJECT=~/Projects/mi-proyecto scripts/factory-autopilot.sh
#   FACTORY_AUTOPILOT_INTEGRATE=0  → no integra (solo trabaja y revisa).
#   FACTORY_IDLE_SECONDS=30        → espera de un despachador sin trabajo antes de volver a mirar.
#   FACTORY_INTEGRATE_SECONDS=30   → cada cuánto se buscan entregas aprobadas.
set -uo pipefail
root="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
F="$root/scripts/factory"
export FACTORY_DATABASE_URL="${FACTORY_DATABASE_URL:-postgres://opencode@127.0.0.1:5433/factory_brain_work}"
project="${FACTORY_PROJECT:-$PWD}"
logs="$HOME/.local/share/factory/runs/dispatch"; mkdir -p "$logs"
stop="$HOME/.local/share/factory/STOP"; rm -f "$stop"
idle="${FACTORY_IDLE_SECONDS:-30}"
integrate_every="${FACTORY_INTEGRATE_SECONDS:-30}"
cd "$project" || { echo "No existe el proyecto $project" >&2; exit 1; }

# Duerme N segundos, despertando cada segundo para respetar STOP.
nap() { local i; for ((i = 0; i < $1; i++)); do [[ -e "$stop" ]] && return; sleep 1; done; }

loop() { # runtime log env...
  local runtime=$1 log=$2; shift 2
  while [[ ! -e "$stop" ]]; do
    env "$@" "$F" dispatch --runtime "$runtime" --projects "$project" --max-runs 20 >> "$logs/$log" 2>&1
    nap "$idle"
  done
}

mapfile -t runtimes < <("$F" runtime enabled --project "$project")
if [[ ${#runtimes[@]} -eq 0 ]]; then
  echo "Ningún runtime habilitado (instala claude, codex u opencode, o define FACTORY_RUNTIMES)." >&2
  exit 1
fi
echo "$(date -Iseconds) piloto en $project con: ${runtimes[*]}" >> "$logs/autopilot.log"

for runtime in "${runtimes[@]}"; do
  case "$runtime" in
    codex)
      loop codex codex.log FACTORY_HEADLESS_CODEX=1 FACTORY_CODEX_EFFORT="${FACTORY_CODEX_EFFORT:-xhigh}" \
        FACTORY_TASK_TIMEOUT_MINUTES=50 FACTORY_MAX_ATTEMPTS=3 FACTORY_RESERVE_RATIO="${FACTORY_RESERVE_RATIO:-0.3}" & ;;
    claude-code)
      loop claude-code claude.log FACTORY_HEADLESS_CLAUDE=1 FACTORY_TASK_TIMEOUT_MINUTES=30 \
        FACTORY_MAX_ATTEMPTS=3 FACTORY_RESERVE_RATIO="${FACTORY_RESERVE_RATIO:-0.3}" & ;;
    opencode)
      loop opencode opencode.log FACTORY_HEADLESS_OPENCODE=1 \
        FACTORY_OPENCODE_WORKER_HOME="${FACTORY_OPENCODE_WORKER_HOME:-$HOME/.local/share/factory/opencode-worker}" \
        FACTORY_OPENCODE_AUTH_HOME="${FACTORY_OPENCODE_AUTH_HOME:-$HOME/.local/share/factory/opencode-copy}" \
        FACTORY_DEEPSEEK_MODEL="${FACTORY_DEEPSEEK_MODEL:-deepseek/deepseek-flash}" \
        FACTORY_TASK_TIMEOUT_MINUTES=50 FACTORY_MAX_ATTEMPTS=3 & ;;
  esac
done

if [[ "${FACTORY_AUTOPILOT_INTEGRATE:-1}" == "1" ]]; then
  # integrate-ready solo toma entregas cuya revisión aprobada corresponde al commit vigente;
  # una base roja ya diagnosticada no repite compuertas, así que mirar seguido es barato.
  while [[ ! -e "$stop" ]]; do
    out=$("$F" integrate-ready --approve --project "$project" 2>&1)
    [[ -n "$out" ]] && printf '{"at":"%s","runtime":"integrador"}\n%s\n' "$(date -Iseconds)" "$out" >> "$logs/integrator.log"
    nap "$integrate_every"
  done &
fi
wait
