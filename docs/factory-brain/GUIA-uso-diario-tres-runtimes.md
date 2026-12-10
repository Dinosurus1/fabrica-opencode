# Guía de uso diario — tres runtimes

Cola multi-runtime: Claude Code, Codex, OpenCode y, opcionalmente, Antigravity trabajan sobre la misma cola de PostgreSQL. Para elegir proyecto y agente de forma interactiva, ver la [entrada a proyectos](GUIA-entrada-proyectos.md).

## 0. Una vez

```bash
ln -s ~/.config/opencode/scripts/factory ~/.local/bin/factory
echo 'export FACTORY_DATABASE_URL=postgres://opencode@127.0.0.1:5433/opencode_memory_dev' >> ~/.config/fish/conf.d/factory.fish   # o tu shell; la base opencode_memory (producción) exige además FACTORY_ALLOW_PRODUCTION_DB=1
cd <proyecto> && factory init && git add .factory .claude/commands AGENTS.md && git commit -m "chore: fábrica multi-runtime"
factory doctor
```

`factory init` crea `.factory/config.json` (rama de integración y compuertas), `.factory/.gitignore` (bandeja), `/factory-next` para Claude Code, `.factory/prompts/codex-next.md` y la sección «Fábrica multi-runtime» de `AGENTS.md`. Edita las compuertas:

```json
{ "integrationBranch": "main", "gates": [{ "name": "test", "command": "npm test" }] }
```

## 0b. Uno, dos o tres runtimes y quién audita

La fábrica funciona con cualquier combinación de Claude Code, Codex y OpenCode. Por defecto usa los CLI que encuentra en el PATH (`claude`, `codex`, `opencode`); `factory doctor` muestra cuáles quedaron habilitados, el auditor y si acepta auditorías de la misma familia.

| Ajuste | Contrato (`.factory/config.json` o `projects/<slug>.json`) | Variable de entorno |
| --- | --- | --- |
| Runtimes | `"runtimes": ["codex"]` | `FACTORY_RUNTIMES=codex` |
| Auditor preferido | `"auditor": ["opencode:free:*", "codex"]` | `FACTORY_AUDITOR=opencode:free` |
| Auditoría de la misma familia | `"allowSameFamilyAudit": true` | `FACTORY_ALLOW_SAME_FAMILY_AUDIT=1` |
| Tope de rondas de revisión con cambios | `"maxReviewRounds": 3` | `FACTORY_MAX_REVIEW_ROUNDS=3` |
| Cadena propia por rol | `"roles": { "impl_hard": ["codex:gpt-6.1-sol"] }` | — |

- **Un solo runtime** (p. ej., solo Codex): todos los roles van a ese CLI con su modelo por defecto y su propia auditoría se acepta, marcada como `independence=broken`. Ejecuta en una sesión nueva, pero es de la misma familia: si puedes, elige un auditor de otra familia.
- **Auditor**: `codex`, `claude-code:opus`, `opencode:free:*` (los modelos gratuitos de OpenCode), `opencode:<proveedor/modelo>`… Va primero en la cadena de revisión. Si no está disponible por cupo o por privacidad, la revisión sigue con la cadena normal. Las tareas sensibles (auth, pagos, secretos, `noTocar`) nunca van a modelos gratuitos, porque esos proveedores entrenan con los datos.
- **Dos runtimes**: los roles conservan la matriz. Si la cadena de un rol no nombra ningún runtime habilitado, se usa el modelo por defecto de los habilitados.
- **Sin otra familia disponible** (cupo agotado, saldo, horario): la revisión **no** pasa a la familia del autor. Queda aparcada hasta que vuelva otra familia, o bloqueada si no hay hora de vuelta. Solo `allowSameFamilyAudit` (o un único runtime habilitado) permite la autorrevisión. Una autorrevisión que pide cambios no converge: el 09-12, DeepSeek se revisó a sí mismo 31 rondas seguidas hasta agotar el saldo.
- **Tope de rondas**: tras `maxReviewRounds` (3 por defecto) revisiones seguidas con cambios solicitados, la tarea pasa a `blocked` y el servicio te avisa. Lee las notas en el HANDOFF de la rama y decide: `factory reroute <id>` abre otra tanda de rondas (ajusta antes la descripción o el alcance si hace falta), o `factory cancel <id>`.

## 1. Encolar trabajo (orquestador)

```bash
factory enqueue --role impl_hard --difficulty medium \
  --title "Parser de límites" --files 'tools/factory/runtimes/limits.ts' \
  --acceptance "Reconoce el aviso de 5 h con hora de reinicio; test verde"
```

Roles: `architecture`, `review`, `impl_hard`, `impl_repetitive`, `security_qa`. `--prefer codex:gpt-6.1-sol,claude-code:opus` sobrescribe la cadena. La salida dice a qué runtime fue (o si quedó aparcada).

## 2. Abrir las terminales (modo pull)

**Claude Code** — en el checkout del proyecto:

```bash
claude
> /factory-next
```

**Codex** — en el checkout del proyecto:

```bash
codex "$(cat .factory/prompts/codex-next.md)"
```

**OpenCode** — el agente `factory` puede usar la misma CLI: pídele «toma la siguiente tarea con `factory next --runtime opencode`». Dentro de la fábrica, `subtask_run` sigue funcionando como antes.

Cada agente: `factory next --runtime <id>` → trabaja en el worktree que indica → `factory checkpoint <id> -m …` a menudo → mantiene `HANDOFF.md` → `factory done <id>`. Las revisiones llegan a la bandeja del runtime de **otra familia** y se cierran con `factory review <id> --verdict approved|changes_requested --notes …`.

Si un CLI avisa de límite, el agente ejecuta (o ejecutas tú):

```bash
factory limit claude-code --message "<texto exacto del aviso>"
```

La tarea se rerutea al siguiente runtime desde el último checkpoint; si no hay alternativa adecuada, queda aparcada con hora de reanudación.

## 3. Ver el estado

```bash
factory status          # runtimes (cuota estimada), activas, aparcadas, MODO ESPERA
factory runtime status  # solo runtimes · alias: factory quota status
factory tasks --status parked_until_reset
ls .factory/inbox/*/    # bandeja legible por runtime
```

Desde la consola/RPC: `quota.status` (ventanas ChatGPT estimadas) y `runtime.status` (cola multi-runtime, solo lectura).

**Todo lo que muestra cuota es una estimación local**, no el saldo oficial. Para el saldo real: `/status` en Codex y `/usage` en Claude Code.

## 4. Ajustes manuales

```bash
factory runtime set-resume codex +2h15m          # o una hora ISO
factory runtime set-resume claude-code 2026-11-17T23:00:00-05:00
factory runtime disable opencode --group opencode-go --note "allowance agotado"
factory runtime enable opencode --group opencode-go
factory reroute <id> --reason "atascado"         # mueve la tarea al siguiente runtime
factory resume-due                               # reanuda aparcadas vencidas
```

## 5. Integrar (con tu aprobación)

```bash
factory integrate <id>             # dry-run: revisión, familia, archivos, compuertas
factory integrate <id> --approve   # merge --no-ff a la rama de integración
```

Rechaza integrar sin revisión aprobada **del commit vigente** (una aprobación anterior a la última entrega, o a un commit posterior, no vale), con archivos fuera de alcance, con compuertas en rojo, con el checkout principal sucio y con `independence=broken`, salvo `--accept-same-family` o que el contrato acepte la misma familia.

- Las compuertas prueban un único candidato (integración actual + commit revisado) y se publica ese mismo commit con fast-forward. Si la integración avanzó mientras corrían, devuelve `base_moved` y se repite.
- Si una compuerta también falla en la base sin la tarea, devuelve `base_red`. La tarea no vuelve al autor ni se repiten las compuertas para la misma pareja base+entrega, y se integra cuando la base cambie. `factory status` la muestra con el motivo.
- `factory integrate-ready --approve` hace esto con todas las entregas listas; es lo que usa el piloto cada 30 s (`FACTORY_INTEGRATE_SECONDS`).

## 6. Headless (opcional, apagado)

Consume la **misma ventana** de tu suscripción (verificado 2026-11-17). Solo si quieres que la fábrica lance el CLI por ti:

```bash
FACTORY_HEADLESS_CLAUDE=1 factory run --runtime claude-code
FACTORY_HEADLESS_CODEX=1  factory run --runtime codex
```

`--no-done` deja la tarea con checkpoint sin cerrar (útil para traspasos).

## 7. Reanudación programada (opcional, no instalada)

```ini
# ~/.config/systemd/user/factory-resume.service
[Service]
Type=oneshot
Environment=FACTORY_DATABASE_URL=postgres://opencode@127.0.0.1:5433/opencode_memory_dev
Environment=FACTORY_PROJECT=%h/Projects/fabrica-brain
ExecStart=/bin/sh -c 'out=$(%h/.local/bin/factory resume-due); [ "$out" = "Nada que reanudar." ] || notify-send "Fábrica" "$out"'

# ~/.config/systemd/user/factory-resume.timer
[Timer]
OnCalendar=*:0/10
[Install]
WantedBy=timers.target
```

`systemctl --user enable --now factory-resume.timer`. El aviso te dice qué tarea volvió a la cola; tú abres la terminal del runtime.

## 8. DeepSeek directo solo off-peak

Conecta la API en la copia con `scripts/opencode-copy.sh` y `/connect`; confirma el ID con `scripts/opencode-copy.sh models deepseek`. El alias `opencode:offpeak:deepseek` usa `FACTORY_DEEPSEEK_MODEL` (predeterminado `deepseek/deepseek-v4.1-flash-1017`, pendiente de confirmar al conectar). Se prioriza para trabajo repetitivo y seguridad; las tareas `hard` de implementación o revisión conservan sus destinos fuertes.

La guarda aplica la hora de Colombia (UTC-5 fijo): peak domingo 20–23, lunes a jueves 01–05 y 20–23, viernes 01–05; sábado entero off-peak. Los intervalos incluyen el inicio y excluyen el final. En peak se usa la siguiente alternativa adecuada o se aparca hasta off-peak.

DeepSeek directo exige `factory run --runtime opencode` o `factory dispatch --runtime opencode --projects <rutas>`, con `FACTORY_HEADLESS_OPENCODE=1` y el entorno aislado del worker. `claim` y `next` rechazan pull para este proveedor porque no permitiría observar su coste. El timeout headless termina el proceso local al siguiente inicio peak; una petición remota ya en vuelo puede seguir generando coste.

`factory status` y `factory runtime status` muestran la franja, la próxima ventana y el gasto local DeepSeek acumulado frente al presupuesto. `FACTORY_DEEPSEEK_BUDGET_USD` limita nuevas ejecuciones desde 10 USD por defecto (puede reducirse); `FACTORY_DEEPSEEK_WARN_USD` avisa desde 5 USD. El gasto procede del JSON de OpenCode, se comparte entre proyectos de la misma base y no se reinicia por ventanas. Antes de ejecutar se registra `spend_pending`; el evento `spend` final lo resuelve por `execution_id`. Un pendiente sin cierre, un coste desconocido o el tope alcanzado bloquean nuevo uso; tras una caída hay que conciliar el gasto. `run` y `dispatch` comparten el lock de PostgreSQL por runtime. Es una estimación local: la última ejecución puede exceder el restante y el máximo estricto exige un límite adicional del proveedor. Consulta [conexión, horario, presupuesto y límites de verificación](DEEPSEEK-offpeak.md).

## 9. Abrir la fábrica de la copia (consola + OpenCode) y conectar proveedores

```bash
export FACTORY_DATABASE_URL=postgres://opencode@127.0.0.1:5433/factory_brain_work
~/.local/share/opencode/worktrees/fabrica-brain/three-runtimes/scripts/factory-copy-up.sh
# Consola: http://127.0.0.1:4174  · contraseña: ~/.local/share/factory/opencode-copy/ui-password
```

No usa `~/.config/opencode` ni el servicio de producción (`:49374`), ni tu consola de producción (`:4173`).

**Conectar DeepSeek / ChatGPT (openai) en la copia** (una vez; las credenciales quedan solo en el entorno aislado de la copia y los workers de la fábrica las reutilizan):

```bash
export FACTORY_DATABASE_URL=postgres://opencode@127.0.0.1:5433/factory_brain_work
~/.local/share/opencode/worktrees/fabrica-brain/three-runtimes/scripts/opencode-copy.sh --standalone
# dentro de OpenCode:  /connect  → DeepSeek (pega tu API key)  · /connect → OpenAI (ChatGPT Plus)
```

Comprobar: `scripts/opencode-copy.sh auth list --standalone` y `scripts/opencode-copy.sh models deepseek --standalone`.
Para que los despachadores usen esas credenciales: `FACTORY_OPENCODE_WORKER_HOME=~/.local/share/factory/opencode-worker FACTORY_OPENCODE_AUTH_HOME=~/.local/share/factory/opencode-copy`.

**Trabajar un proyecto con los tres:** `factory status` muestra la cola; los despachadores (`factory dispatch --runtime claude-code|codex|opencode --projects ~/Projects/mi-proyecto`) trabajan en worktrees propios y nunca tocan tu rama base; integras con `factory integrate <id> --approve`.
