#!/usr/bin/env bash
# Instala la app de escritorio de la fábrica (Tauri, carpeta desktop/) para el
# usuario actual, sin root:
#
#   instalar-escritorio.sh               compila (si hace falta) e instala
#   instalar-escritorio.sh --inicio      además la abre oculta en la bandeja al iniciar sesión
#   instalar-escritorio.sh --sin-inicio  quita solo el inicio automático
#   instalar-escritorio.sh --quitar      desinstala (mueve los archivos a ~/backups/)
#
# Instala:
#   ~/.local/bin/fabrica-escritorio                             binario
#   ~/.local/share/icons/hicolor/128x128/apps/fabrica-escritorio.png
#   ~/.local/share/applications/fabrica-escritorio.desktop
#   ~/.config/autostart/fabrica-escritorio.desktop              solo con --inicio
#
# Nunca borra: lo que reemplaza o quita va a ~/backups/fabrica-escritorio-<fecha>/.
# La app abre la consola local (factory-ui.service); FABRICA_CONSOLA_URL cambia el destino.
set -euo pipefail

repo="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
nombre="fabrica-escritorio"
bin_dir="${HOME}/.local/bin"
icono_dir="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/128x128/apps"
apps_dir="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
auto_dir="${XDG_CONFIG_HOME:-$HOME/.config}/autostart"
# Una carpeta por ejecución (fecha + PID): dos ejecuciones en el mismo segundo no se pisan.
respaldo="${HOME}/backups/${nombre}-$(date +%Y%m%d-%H%M%S)-$$"

archivos=(
  "${bin_dir}/${nombre}"
  "${icono_dir}/${nombre}.png"
  "${apps_dir}/${nombre}.desktop"
  "${auto_dir}/${nombre}.desktop"
)

respaldar() {
  local f="$1"
  [[ -e "$f" || -L "$f" ]] || return 0
  mkdir -p "$respaldo"
  mv -- "$f" "${respaldo}/$(basename "$f")$( [[ "$f" == "${auto_dir}/"* ]] && echo .autostart)"
}

entrada_desktop() {
  local exec_args="$1"
  cat <<EOF
[Desktop Entry]
Type=Application
Name=Fabrica Panel
GenericName=Consola de la fábrica
Comment=Cola en vivo, relevos y decisiones pendientes
Exec=${bin_dir}/${nombre}${exec_args}
Icon=${nombre}
Terminal=false
Categories=Development;
StartupWMClass=${nombre}
EOF
}

case "${1:-}" in
  --quitar)
    for f in "${archivos[@]}"; do respaldar "$f"; done
    if [[ -d "$respaldo" ]]; then
      echo "Desinstalada. Respaldo en ${respaldo}"
    else
      echo "No estaba instalada."
    fi
    exit 0
    ;;
  --sin-inicio)
    respaldar "${auto_dir}/${nombre}.desktop"
    echo "Ya no se abre al iniciar sesión."
    exit 0
    ;;
  "" | --inicio) ;;
  *)
    sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac

binario="${repo}/desktop/target/release/${nombre}"
if [[ ! -x "$binario" || -n "$(find "${repo}/desktop/src" "${repo}/desktop/launcher" "${repo}/desktop/Cargo.toml" "${repo}/desktop/tauri.conf.json" -newer "$binario" -print -quit)" ]]; then
  echo "Compilando la app (la primera vez tarda unos minutos)…"
  cargo build --release --manifest-path "${repo}/desktop/Cargo.toml"
fi

mkdir -p "$bin_dir" "$icono_dir" "$apps_dir"
respaldar "${bin_dir}/${nombre}"
install -m 0755 "$binario" "${bin_dir}/${nombre}"
respaldar "${icono_dir}/${nombre}.png"
install -m 0644 "${repo}/desktop/icons/128x128.png" "${icono_dir}/${nombre}.png"
respaldar "${apps_dir}/${nombre}.desktop"
entrada_desktop "" > "${apps_dir}/${nombre}.desktop"

if [[ "${1:-}" == "--inicio" ]]; then
  mkdir -p "$auto_dir"
  respaldar "${auto_dir}/${nombre}.desktop"
  entrada_desktop " --oculta" > "${auto_dir}/${nombre}.desktop"
fi

command -v update-desktop-database >/dev/null && update-desktop-database "$apps_dir" >/dev/null 2>&1 || true
echo "Instalada: ${bin_dir}/${nombre} (menú de aplicaciones: «Fabrica Panel»)."
[[ "${1:-}" == "--inicio" ]] && echo "Se abrirá oculta en la bandeja al iniciar sesión."
[[ -d "$respaldo" ]] && echo "Versión anterior respaldada en ${respaldo}"
exit 0
