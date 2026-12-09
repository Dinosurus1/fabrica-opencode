#!/usr/bin/env bash
# Pruebas de scripts/factory-check-publico con repositorios desechables.
# Requiere git y gitleaks. Uso: scripts/tests/check-publico.test.sh
set -euo pipefail

script="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)/factory-check-publico"
base="$(mktemp -d "${TMPDIR:-/tmp}/check-publico-test.XXXXXX")"
trap 'rm -rf -- "$base"' EXIT
command -v gitleaks >/dev/null || { echo "Falta gitleaks." >&2; exit 2; }

export FACTORY_PRIVADO="$base/privado.txt"
printf '# prueba\nclienteSecreto\nproyecto.?oculto\n' >"$FACTORY_PRIVADO"
export GIT_CONFIG_GLOBAL="$base/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --global user.name Publico
git config --global user.email publico@example.org
git config --global init.defaultBranch main

pasa=0
contiene() { # <texto que debe salir> — sobre la salida de la última prueba
  grep -qF -- "$1" "$base/salida" || { echo "FALLA: la salida no dice «$1»"; sed 's/^/     /' "$base/salida"; exit 1; }
}
espera() { # <código esperado> <descripción> <comando…>
  local esperado="$1" nombre="$2" rc=0; shift 2
  "$@" >"$base/salida" 2>&1 || rc=$?
  if [[ "$rc" == "$esperado" ]]; then pasa=$((pasa + 1)); echo "ok   $nombre"
  else echo "FALLA $nombre: código $rc (esperado $esperado)"; sed 's/^/     /' "$base/salida"; exit 1; fi
}

repo="$base/repo"
git init -q "$repo"; cd "$repo"
printf 'hola\n' >README.md; git add .; git commit -qm "inicio"

espera 0 "árbol limpio" "$script" HEAD
espera 0 "historial limpio" "$script" --historial HEAD

printf 'contrato con clienteSecreto\n' >notas.txt; git add .; git commit -qm "notas"
espera 1 "nombre privado en el árbol" "$script" HEAD
git rm -q notas.txt; git commit -qm "quita notas"
espera 0 "árbol limpio tras borrar" "$script" HEAD
espera 1 "el historial conserva el nombre borrado" "$script" --historial HEAD~2..HEAD

printf 'x\n' >informe.local.md; git add .; git commit -qm "informe"; git rm -q informe.local.md; git commit -qm "fuera"
espera 1 "ruta prohibida añadida y borrada en el historial" "$script" --historial HEAD~2..HEAD
contiene "informe.local.md"

printf 'oculto.txt export-ignore\n' >.gitattributes; printf 'proyecto oculto\n' >oculto.txt; git add .; git commit -qm "export-ignore"
espera 1 "archivo con export-ignore también se revisa" "$script" HEAD
contiene "oculto.txt"
git rm -q oculto.txt .gitattributes; git commit -qm "limpia"

GIT_AUTHOR_EMAIL=yo@clienteSecreto.com git commit -q --allow-empty -m "vacío"
espera 1 "correo del autor en la lista negra" "$script" --historial HEAD~1..HEAD
contiene "yo@clienteSecreto.com"
git reset -q --hard HEAD~1

cp "$FACTORY_PRIVADO" "$base/buena.txt"; printf 'roto(\n' >>"$FACTORY_PRIVADO"
espera 2 "expresión inválida en la lista negra no da «limpio»" "$script" HEAD
contiene "expresión inválida"
cp "$base/buena.txt" "$FACTORY_PRIVADO"

ln -s README.md enlace; git add enlace; git commit -qm "enlace"
espera 1 "symlink en el árbol" "$script" HEAD
git rm -q enlace; git commit -qm "sin enlace"

# Hook: remoto desnudo, worktree y una ruta con «$» en la carpeta del script.
copia="$base/con \$dolar"; mkdir -p "$copia"; cp "$script" "$copia/factory-check-publico"
remoto="$base/remoto.git"; git init -q --bare "$remoto"; git remote add origin "$remoto"
git worktree add -q "$base/wt" -b otra
espera 0 "instala el hook desde un worktree" "$copia/factory-check-publico" --instalar-hook "$base/wt"
[[ -x "$(git rev-parse --git-common-dir)/hooks/pre-push" ]] || { echo "FALLA hook fuera de hooks/ común"; exit 1; }
pasa=$((pasa + 1)); echo "ok   el hook queda en hooks/ del repositorio común"

# El historial de main ya contiene un nombre privado (borrado): el primer push se bloquea.
espera 1 "pre-push bloquea historial privado" git push -q origin main
contiene "el historial de"
# Rama limpia desde un commit huérfano: se publica.
git checkout -q --orphan limpia; git rm -rq --cached . >/dev/null; rm -f README.md
printf 'limpio\n' >LEEME.md; git add LEEME.md; git commit -qm "limpio"
espera 0 "pre-push deja pasar una rama limpia" git push -q origin limpia
# Una ref remota local obsoleta no excluye commits que el remoto no tiene.
git update-ref refs/remotes/origin/fantasma main
espera 1 "ref remota obsoleta no oculta el historial" git push -q origin main:otra-rama
contiene "el historial de"
git update-ref -d refs/remotes/origin/fantasma
# Etiqueta anotada con mensaje privado.
git tag -a v1 -m "entrega para clienteSecreto"
espera 1 "pre-push revisa etiquetas anotadas" git push -q origin v1
contiene "la etiqueta"

echo "$pasa pruebas en verde."
