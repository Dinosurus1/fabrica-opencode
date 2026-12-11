# Instalar la fábrica con tu agente

Este documento está escrito para un **agente de código** (Claude Code, Codex,
Gemini en Antigravity, OpenCode u otro) que monta la fábrica en el equipo de su
usuario. La persona solo tiene que pegarle esto:

> Lee https://github.com/Dinosurus1/fabrica-opencode/blob/main/INSTALAR-CON-TU-AGENTE.md
> y monta la fábrica en este equipo siguiendo esos pasos. Pregúntame antes de
> instalar algo con permisos de administrador, antes de tocar mi configuración
> actual de OpenCode y cuando llegues a registrar mis proyectos.

> *English:* Read https://github.com/Dinosurus1/fabrica-opencode/blob/main/INSTALAR-CON-TU-AGENTE.md
> and set up the factory on this machine following those steps. Ask me before
> installing anything that needs admin rights, before touching my current
> OpenCode configuration, and when you get to registering my projects.

---

## Reglas para el agente

1. **Por fases y verificando.** Cada paso termina con un comando que demuestra
   que funcionó. No pases al siguiente si falla: explica el error y propone el
   arreglo. Al final distingue lo *verificado* (lo ejecutaste y viste el
   resultado) de lo *esperado*.
2. **Nada de administrador sin permiso.** Si algo necesita `sudo`, el
   instalador de Windows con elevación o `wsl --install`, muestra el comando
   exacto y espera a que la persona lo ejecute o te autorice.
3. **No borres nada.** Si una carpeta ya existe (por ejemplo, la configuración
   de OpenCode), muévela a una copia de seguridad con fecha; no la sobrescribas.
4. **Secretos fuera de la vista.** No imprimas contraseñas, tokens ni cadenas de
   conexión completas. Guárdalos en variables de entorno o en archivos con
   permisos de solo el usuario.
5. **Los proyectos del usuario son suyos.** No subas nada a ningún sitio. Los
   contratos y el registro de proyectos van fuera del repositorio de la fábrica.

## 0. Detectar el sistema

| Sistema | Camino |
|---|---|
| Linux | Nativo. Es la plataforma probada. |
| macOS | Nativo. La cola como servicio (systemd) no existe en macOS: se lanza a mano (paso 7). |
| Windows | **Recomendado: WSL2** (Ubuntu) y seguir los pasos de Linux dentro de WSL. Windows nativo es experimental y aún sin probar: la CLI y la consola están pensadas para arrancar, pero el servicio de la cola y el guardián de comandos graves todavía son de Linux. |

En Windows, comprueba `wsl --status`. Si WSL no está instalado, la persona debe
ejecutar `wsl --install` en una terminal de administrador y reiniciar: pídeselo.
Desde ahí, todo lo demás se hace **dentro de WSL**.

## 1. Requisitos

Comprueba cada uno con su versión y anota lo que falta:

| Herramienta | Comprobación | Necesaria para |
|---|---|---|
| Git | `git --version` | todo |
| Node.js 20 o superior y npm | `node --version`, `npm --version` | todo |
| OpenCode V2 | `opencode --version` | el plugin, la consola y los modelos gratuitos |
| PostgreSQL 16 con pgvector | ver paso 4 | memoria, compuertas y la cola |
| Docker (o Podman) | `docker --version` | la forma más simple de tener PostgreSQL + pgvector |
| Agentes opcionales | `claude --version`, `codex --version`, `agy --version` | la cola y la entrada multi-agente usan los que encuentre |
| Escáneres opcionales | `gitleaks version`, `osv-scanner --version`, `trivy --version`, `semgrep --version` | la compuerta de seguridad |

Para instalar lo que falte, usa el gestor del sistema o el instalador oficial
de cada herramienta, sin permisos de administrador cuando se pueda (por
ejemplo, Node con `mise`, `fnm` o `nvm`; Semgrep con `uv tool install semgrep`
o `pipx install semgrep`). OpenCode: sigue su guía oficial (opencode.ai).

## 2. Clonar en la configuración de OpenCode

La fábrica es la configuración global de OpenCode. En Linux, macOS y WSL vive
en `~/.config/opencode`:

```bash
# Solo si ya existe: copia de seguridad con fecha (pregunta antes).
mv ~/.config/opencode ~/.config/opencode.antes-de-la-fabrica-$(date +%Y%m%d)
git clone https://github.com/Dinosurus1/fabrica-opencode.git ~/.config/opencode
cd ~/.config/opencode
cp opencode.example.json opencode.json
```

Si la persona no quiere tocar su configuración, clona en otra carpeta y arranca
OpenCode con `OPENCODE_CONFIG_DIR=<esa carpeta>`.

En `opencode.json`, quita los servidores MCP que no vaya a usar (los de ROCm
solo sirven con GPU AMD) y deja el token de Context7 en blanco si no tiene uno.

**Verifica:** `git -C ~/.config/opencode log --oneline -1` muestra un commit.

## 3. Dependencias y comandos `factory` y `fabrica`

```bash
cd ~/.config/opencode
npm --prefix plugins/factory ci
npm --prefix ui ci          # solo si quiere el panel web
npm link                    # instala los comandos factory y fabrica
```

Si `npm link` pide permisos de administrador, es porque Node está instalado
para todo el sistema: en vez de `sudo`, propón un gestor de versiones de Node
por usuario o un alias (`alias factory="node ~/.config/opencode/scripts/factory.mjs"`).

**Verifica:** `factory help` muestra la ayuda (la primera vez compila; tarda
unos segundos).

## 4. Base de datos

Con Docker (lo más simple). Pide a la persona una contraseña o genera una y
guárdala solo en su entorno, nunca en el repositorio:

```bash
docker run -d --name fabrica-pg --restart unless-stopped \
  -p 127.0.0.1:5433:5432 \
  -e POSTGRES_USER=opencode -e POSTGRES_PASSWORD="$FABRICA_PG_PASSWORD" \
  -e POSTGRES_DB=opencode_memory \
  -v fabrica-pg:/var/lib/postgresql/data \
  pgvector/pgvector:pg16
docker exec fabrica-pg psql -U opencode -d opencode_memory -c 'CREATE EXTENSION IF NOT EXISTS vector'
docker exec fabrica-pg createdb -U opencode fabrica_cola
```

Variables que necesita el entorno donde se ejecutan OpenCode y `factory`
(perfil del shell, o `~/.config/factory/servicio.env` para la cola):

- `FACTORY_DATABASE_URL`: la base del plugin, por ejemplo
  `postgres://opencode:<contraseña>@127.0.0.1:5433/opencode_memory`.
- Para la cola, `factory` usa la base que diga `FACTORY_DATABASE_URL` en su
  propio entorno; lo recomendable es una aparte (`fabrica_cola`).

**Verifica:** `FACTORY_DATABASE_URL=<url de fabrica_cola> factory db migrate`
termina sin errores y lista las migraciones aplicadas.

## 5. Arrancar OpenCode y diagnosticar

Arranca (o reinicia) OpenCode para que cargue el plugin: aplica sus migraciones
al arrancar. Dentro de OpenCode, ejecuta la herramienta `factory_doctor`.

**Verifica:** `factory_doctor` devuelve `0 error`. Los avisos de memoria
(`opencode-memory` no viene incluido) son normales: las compuertas funcionan,
pero `task_close` no puede cerrar. Fuera de OpenCode, `factory doctor` lista qué
agentes (Claude Code, Codex, OpenCode, Antigravity) encontró.

## 6. Panel web (opcional)

```bash
cd ~/.config/opencode
npm --prefix ui run build
FACTORY_UI_PASSWORD='<elige una>' node ui/server/index.mjs
```

Ábrelo en `http://127.0.0.1:4173`. En Linux, `scripts/install-factory-autostart.sh`
lo deja arrancando con la sesión. Desde el panel se registran proyectos
(Projects), se abren chats en un proyecto o en «General» (lo que no es de
ningún proyecto) y se sigue la cola.

**Verifica:** `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4173/healthz` da `200`.

## 7. La cola (opcional)

La cola reparte tareas entre los agentes instalados, con revisión cruzada y
compuertas. En Linux:

```bash
factory servicio instalar --arrancar   # unidad de systemd de usuario
factory servicio estado
```

En macOS (y en Windows nativo) todavía no hay servicio: se lanza en una
terminal con `factory servicio run`, o se usa solo en modo manual
(`factory next --runtime <agente>` desde una sesión del agente).

## 8. Registrar los proyectos (conversando)

Pregunta a la persona qué proyectos quiere llevar con la fábrica. Para cada uno,
pregunta y anota:

1. **Carpeta** del proyecto (debe ser un repositorio git; si no lo es, pregunta
   antes de hacer `git init`).
2. **¿Es de un cliente o tiene datos sensibles?** Si sí, se registra con
   `--cliente`: nunca va a modelos gratuitos (entrenan con los datos) ni a
   DeepSeek.
3. **Qué no se toca nunca** (`.env`, credenciales, volcados, datos de clientes).
4. **Cómo se comprueba que funciona**: los comandos de pruebas, lint, tipos y
   build que debe pasar cualquier cambio.
5. **Rama base** (por ejemplo `main`): la fábrica trabaja en una rama de
   integración propia y nunca mezcla en la base.

Con eso, regístralo (también se puede desde el panel, en Projects):

```bash
factory registrar <carpeta> [--nombre "Nombre"] [--cliente]
```

Si va a usar la cola, crea su contrato **fuera del repositorio de la fábrica**,
en `~/.config/factory/contratos/<carpeta>.json` (el nombre del archivo es el de
la carpeta del proyecto en minúsculas y con guiones: `Mi App` → `mi-app.json`), y apunta `FACTORY_CONTRACTS_DIR` a esa carpeta (en
`~/.config/factory/servicio.env` si usa el servicio):

```json
{
  "integrationBranch": "factory/integration/mi-proyecto",
  "baseBranch": "main",
  "noTocar": [".env", ".env.*", "**/*.pem", "secrets/**"],
  "gates": [
    { "name": "test", "command": "npm test" },
    { "name": "lint", "command": "npm run lint" }
  ],
  "agentCommands": ["npm test"],
  "allowFreeModels": false
}
```

`allowFreeModels: false` en los proyectos de clientes. Los campos opcionales
(`runtimes`, `roles`, `auditor`, `reviewSkipPaths`…) están documentados en
`tools/factory/runtimes/orchestrator.ts` (`ProjectConfig`).

**Verifica:** `factory proyectos` lista el proyecto; `fabrica` abre el menú para
entrar en él con el agente que la persona elija.

## 9. Informe final

Termina con un resumen corto para la persona:

- Qué quedó instalado y **verificado** (con el comando que lo demuestra).
- Qué quedó **pendiente** o solo **esperado** (por ejemplo, el servicio de la
  cola en macOS o Windows).
- Qué proyectos quedaron registrados y cuáles como cliente.
- Cómo empezar mañana: `fabrica` (menú de proyectos) o el panel.
