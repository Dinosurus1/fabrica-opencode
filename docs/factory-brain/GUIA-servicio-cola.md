# Servicio de la cola (`factory servicio`)

Proceso de larga vida que trabaja las colas de todos los proyectos sin que nadie
tenga que dejar una terminal abierta. Corre como servicio de usuario de systemd
(`factory-cola.service`) y sustituye al piloto en bash
(`scripts/factory-autopilot.sh`, ya obsoleto), a su archivo `STOP` y a los
scripts de desbloqueo y aviso que se escribían por proyecto.

Todo su estado (pausas, prioridades, permisos, latidos) vive en PostgreSQL:
sobrevive a reinicios y la CLI lo cambia sin tocar el proceso.

## Instalación

Requiere las migraciones 015 y 016 (`factory db migrate` en una base de pruebas; en
producción, con la promoción).

```bash
export FACTORY_DATABASE_URL=postgres://usuario@127.0.0.1:5433/mi_base
factory servicio instalar             # escribe la unidad; no arranca nada
factory servicio instalar --arrancar  # además: systemctl --user enable --now
```

- La unidad queda en `~/.config/systemd/user/factory-cola.service` con el
  `PATH` actual (para encontrar `claude`, `codex`, `opencode` y `agy`).
- La base va en `~/.config/factory/servicio.env` (modo 0600). Si ya existe, se
  conserva.
- Registro: `journalctl --user -u factory-cola -f` (una línea JSON por evento).

Al arrancar trabaja **todas** las colas no pausadas de la base. Si quieres
empezar con calma, pausa antes: `factory servicio pausar`.

## Uso diario

```bash
factory servicio estado                       # vivo/detenido, pausa, proyectos, métricas
factory servicio estado --dias 30 --json

factory servicio pausar --motivo "reviso a mano"            # toda la cola
factory servicio pausar --project ~/Projects/mi-proyecto    # solo ese proyecto
factory servicio reanudar [--project ~/Projects/mi-proyecto]

factory servicio prioridad 10 --project ~/Projects/mi-proyecto   # menor va antes (100 por defecto)

factory servicio integrar on --project ~/Projects/mi-proyecto --horas 8 --max 5 --alcance "fase 2"
factory servicio integrar on --project ~/Projects/mi-proyecto --sin-caducidad
factory servicio integrar off --project ~/Projects/mi-proyecto
```

Pausar no corta lo que está en curso: termina la ejecución actual y no toma
nada nuevo. Sin `--horas`, el permiso de integración caduca a las 24 h; cada
`integrar on` reinicia el contador del tope.

## Cómo decide

- **Un trabajador por runtime** con headless habilitado. Cada uno lanza como
  mucho una ejecución a la vez y comparte el lock por runtime de
  `factory dispatch` y `factory run`: si lanzas uno a mano, el servicio espera.
- **Cuándo despierta:** con cada aviso de PostgreSQL (`NOTIFY factory_rt` al
  cambiar una tarea, un proyecto o un cupo), con un sondeo de respaldo cada
  60 s y con un temporizador al próximo `resume_at` (tarea aparcada o cupo que
  se renueva). Si la conexión de avisos se cae, se reconecta sola.
- **Orden entre proyectos:** prioridad; cada 2 h de espera de su tarea más
  vieja, un proyecto gana un punto (envejecimiento); a igualdad, el que hace
  más que no se atiende.
- **Entorno por runtime:** el servicio aplica los ajustes que fijaba el piloto
  (p. ej., Codex con esfuerzo `xhigh` y 50 min por tarea, Claude Code 30 min,
  3 intentos, 30 % de reserva para uso manual). El entorno del proceso manda, y
  `NOMBRE__RUNTIME` afina uno solo:
  `FACTORY_TASK_TIMEOUT_MINUTES__CODEX=40`. Antigravity sigue siendo opt-in
  (`FACTORY_HEADLESS_ANTIGRAVITY=1`).
- **Bloqueadas por falta de runtime** («Ninguna alternativa adecuada…»): se
  reintentan solas, sin gastar intento, como mucho cada 5 min por tarea.
- **Avisos de escritorio** (`notify-send`; `FACTORY_SERVICE_NOTIFY=0` los
  apaga): tarea bloqueada que necesita al dueño, cola de un proyecto
  terminada y proyecto sin avanzar en 12 h. Cada situación se avisa una vez.

## Seguridad

- **Integra solo con permiso vigente** (activado, sin caducar, bajo el tope),
  revisión independiente de la entrega vigente y compuertas en verde. El permiso
  se descuenta de forma atómica justo antes de publicar: una base en rojo o
  compuertas fallidas no lo gastan, y uno revocado durante las compuertas no
  publica.
- **Revalida antes de publicar:** si durante las compuertas la tarea se
  cancela, se reencola o se vuelve a entregar, no se publica.
- **Latido:** cada claim del servicio lleva dueño, intento y latido (30 s). Un
  claim sin latido durante 3 min, o de un proceso de esta máquina que ya no
  existe, se recupera: lo hecho queda en la rama (checkpoint), lo que está fuera
  del alcance se copia completo a `_rescate/` y la tarea vuelve a la cola sin
  contar intento.
- **Nunca toca claims del modo pull** (`factory next` desde una terminal): no
  caducan, no se retoman y un límite del servicio no los rerutea.
- **Un solo servicio por base** (lock en PostgreSQL). Al parar con trabajo en
  curso, sale de inmediato y mata a sus procesos hijos; al volver, recupera ese
  trabajo como cualquier claim huérfano.
- Una revisión que termina sin `VEREDICTO` cuenta como intento fallido y se
  bloquea al llegar al tope, en lugar de relanzarse sin fin.

## Métricas (`factory servicio estado`)

Duraciones en segundos de los últimos días (`--dias`, 7 por defecto), con p50 y
p90:

| Métrica | Qué mide |
| --- | --- |
| aprobación → inicio de integración | Latencia del integrador. **Objetivo: p90 < 30 s.** |
| aprobación → integrada | Incluye las compuertas. |
| compuertas | Duración de cada corrida de compuertas. |
| espera en cola | De encolada a la primera toma. |

## Migrar desde el piloto

1. Para las unidades antiguas: `systemctl --user disable --now <unidad>` para
   cada piloto, desbloqueo o aviso que tuvieras por proyecto.
2. `factory servicio instalar`, revisa `factory servicio estado` y arranca con
   `systemctl --user enable --now factory-cola.service`.
3. Concede permisos de integración solo a los proyectos que deban integrarse
   solos (`integrar on`); sin permiso, el servicio trabaja y revisa pero no
   integra.

Límite conocido: si el proceso se corta justo entre «lista para revisión» y el
alta de su revisión, la entrega queda en `ready_for_review` sin revisor y
requiere intervención manual.
