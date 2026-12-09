#!/usr/bin/env bash
# Estado de la fábrica refrescado cada 15 s (cuota estimada, cola, aparcadas).
export FACTORY_DATABASE_URL="${FACTORY_DATABASE_URL:-postgres://opencode@127.0.0.1:5433/factory_brain_work}"
root="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
cd "${FACTORY_PROJECT:-$PWD}"
while true; do clear; date '+%H:%M:%S'; "$root/scripts/factory" status; sleep 15; done
