# DeepSeek directo en horario off-peak de Colombia

La fábrica puede enviar trabajo a la API propia de DeepSeek mediante el proveedor `deepseek` de OpenCode. Este grupo de gasto es independiente de los modelos DeepSeek servidos por `opencode-go`. No se ha conectado ni verificado aquí la API del dueño y la fábrica no conoce su saldo oficial: el gasto local es una estimación y no se descuenta de un saldo remoto.

## Conectar la API en la copia

Con la base de datos de desarrollo y la configuración de memoria de la copia ya preparadas, abre desde el checkout:

```bash
scripts/opencode-copy.sh
```

Dentro de esa instancia usa `/connect`, selecciona DeepSeek e introduce la clave en el diálogo de OpenCode. No la pegues en tareas, documentación, argumentos de comandos ni salidas de pruebas. El script mantiene datos y sesiones de esta copia separados de la instalación habitual; no copia credenciales.

Comprueba después el catálogo desde el mismo entorno aislado:

```bash
scripts/opencode-copy.sh models deepseek
```

El modelo predeterminado solicitado es exactamente `deepseek/deepseek-v4.1-flash-1017`. El dueño debe confirmar su ID con ese catálogo cuando conecte la API. Si el catálogo devuelve otro ID válido del proveedor `deepseek`, configura `FACTORY_DEEPSEEK_MODEL`; no se presupone que el ID predeterminado esté disponible.

Para ejecución headless conserva la configuración aislada del worker existente. `FACTORY_OPENCODE_WORKER_HOME` define sus directorios de configuración, estado, caché y runtime. `FACTORY_OPENCODE_AUTH_HOME` puede apuntar al mismo hogar de datos usado por la copia (`FACTORY_OPENCODE_HOME`, por defecto `$HOME/.local/share/factory/opencode-copy`) para reutilizar la conexión mediante `XDG_DATA_HOME`, sin leer ni copiar archivos de credenciales. El opt-in sigue siendo `FACTORY_HEADLESS_OPENCODE=1`; sin servidor explícito el adaptador usa `--standalone`. No apuntes el worker a la configuración o al servicio de fondo de la instalación habitual.

## Variables

Para DeepSeek directo el adaptador exige configuración aislada y usa siempre `--standalone`, incluso si se configuró `FACTORY_OPENCODE_SERVER`. Así el timeout supervisa el servidor privado junto con el CLI; un servidor externo podría continuar trabajando tras terminar el cliente. Los demás proveedores conservan su configuración habitual del adaptador.

| Variable | Predeterminado | Uso |
|---|---|---|
| `FACTORY_DEEPSEEK_MODEL` | `deepseek/deepseek-v4.1-flash-1017` | Modelo directo, con prefijo `deepseek/`; confirmar ID al conectar. |
| `FACTORY_DEEPSEEK_BUDGET_USD` | `10` | Presupuesto acumulado local en USD; puede reducirse y nunca superar 10. |
| `FACTORY_DEEPSEEK_WARN_USD` | `5` | Umbral de aviso en USD, dentro del presupuesto configurado. |

Por ejemplo, un presupuesto de 5 USD puede ajustarse al saldo inicial declarado por el dueño. El valor de estas variables no añade crédito a la cuenta. Configura el mismo presupuesto en todos los procesos que compartan la base de datos.

## Horario y selección de tareas

`offpeak.ts` calcula el horario de `America/Bogota` como UTC-5 fijo, sin DST y sin depender de la zona horaria del sistema. La tabla semanal es configurable por parámetro en las funciones puras; no requiere cambiar la zona horaria del servidor.

| Día colombiano | Franjas peak: DeepSeek directo no admisible |
|---|---|
| Domingo | 20:00–23:00 |
| Lunes a jueves | 01:00–05:00 y 20:00–23:00 |
| Viernes | 01:00–05:00 |
| Sábado | Ninguna |

Los extremos son `[inicio, fin)`: 01:00 y 20:00 pertenecen a peak cuando aplica la franja; 05:00 y 23:00 ya son off-peak. Todo el tiempo restante es off-peak. `nextOffPeak(now)` devuelve la primera salida de peak y devuelve el instante actual si ya es off-peak.

El destino de cadena `opencode:offpeak:deepseek` se expande al modelo configurado y conserva la restricción horaria. También se protege un destino directo `opencode:deepseek/<modelo>` para evitar saltarse la guarda mediante una preferencia explícita. En peak, `decide()` salta el destino; si no queda alternativa adecuada, aparca la tarea con la próxima ventana off-peak como candidato de reanudación. Las cuotas o límites temporales pueden retrasarla más.

En headless el timeout se limita además al siguiente inicio peak, calculado por `nextPeak()`, para terminar el proceso local al entrar en esa franja. Una petición ya enviada al proveedor puede seguir en vuelo y generar coste después de terminar el proceso; ese límite local no garantiza la cancelación remota. DeepSeek directo exige ejecución headless supervisada: `claim` y `next` rechazan su asignación en modo pull, porque la fábrica no podría observar el coste ni controlar el proceso interactivo.

La prioridad por rol queda así:

- `impl_repetitive` y `security_qa`: DeepSeek off-peak → su modelo Go → modelos gratuitos del catálogo.
- `impl_hard`: Claude Code → Codex → DeepSeek off-peak → respaldo Go; los destinos débiles se excluyen cuando la dificultad es `hard`, por lo que esas tareas se aparcan antes de bajar.
- `review`: mantiene los destinos fuertes existentes y añade DeepSeek off-peak antes de Go. Su familia es siempre `deepseek`, incluso con un ID configurado; se mantienen el filtro de familia del autor y la marca `independence=broken` cuando solo queda una opción de esa misma familia.

## Gasto y alcance del tope

El adaptador lee el coste USD que reporta `opencode run --format json`. Antes de lanzar el proceso, la fábrica registra un evento `spend_pending` en `factory_rt_events`, con `detail.group = "deepseek"` y un `execution_id`. Al finalizar registra `spend`, con ese mismo identificador y `detail.cost_usd`, que resuelve el pendiente. La suma de costes es global para todos los proyectos que comparten esa base de datos; no se reinicia al cambiar de franja, de día o de ventana de cinco horas. No se añaden tablas ni migraciones para contabilizarlo.

Mientras exista un `spend_pending` sin su `spend` final, se bloquean otras ejecuciones directas. Esto cubre tanto una ejecución activa como un proceso que haya caído antes de registrar el resultado. `factory run` comparte con `factory dispatch` el lock de PostgreSQL por runtime para evitar ejecuciones simultáneas desde esas dos entradas. Tras una caída, concilia el coste de la ejecución pendiente antes de permitir nuevo consumo; no borres el pendiente ni lo trates como cero para desbloquearla.

Al alcanzar el aviso el grupo pasa a `near_limit`; al alcanzar el presupuesto pasa a `disabled`, con una nota explicativa, y no se admiten nuevas ejecuciones directas. Si una ejecución no permite determinar el coste, la guarda también deshabilita el grupo: un dato desconocido no se considera gasto cero. No borres eventos ni reactives el grupo para eludir el presupuesto; un coste desconocido exige conciliar primero lo consumido.

Esto es una **estimación local**, no un saldo oficial. El coste se recibe al finalizar la ejecución: la última ejecución puede sobrepasar el presupuesto restante. Para exigir una factura absoluta de como máximo 10 USD hace falta además un límite del proveedor que impida sobrepasarla. El control local bloquea nuevas ejecuciones cuando conoce que el tope se ha alcanzado; no garantiza por sí solo el máximo facturado. Tampoco suma consumos realizados fuera de la fábrica o con otra base de datos.

Para ejecutar una tarea directa usa `factory run --runtime opencode` o el despachador headless `factory dispatch --runtime opencode --projects <rutas>`, con el opt-in y el entorno aislado preparados. El modo pull se rechaza para DeepSeek directo, ya que OpenCode quedaría fuera del adaptador y no se observaría automáticamente su JSON de coste. Un uso manual de la API fuera de estas entradas queda fuera del presupuesto contabilizado y debe contrastarse con el proveedor.

## Consultar estado y reanudar

```bash
factory status
factory runtime status
factory tasks --status parked_until_reset
factory resume-due
```

El estado incluye el bloque `deepseek`, también en `runtime.status`, con `period` (`peak` u `off-peak`), `next_off_peak`, `spent_usd`, `budget_usd`, `warn_usd` y `estimate: true`. El importe mostrado es el acumulado local frente al tope, además del estado y la nota del grupo `opencode/deepseek`. En off-peak, `next_off_peak` es el instante actual. Reanudar una tarea vuelve a evaluar disponibilidad, horario y presupuesto; no fuerza el uso de DeepSeek.

## Evidencia y límites de verificación

En este worktree se verificaron TypeScript y 62 pruebas dirigidas (60 de horario/política/adaptadores y 2 de contabilidad en memoria). La compuerta completa `npm test` falla en tres archivos: el entorno devuelve `spawnSync git EPERM` y stdout vacío en pruebas de subprocesos, incluidas pruebas existentes ajenas a este cambio. Sigue pendiente validar la suite completa en un entorno que permita esos procesos.

Las pruebas unitarias cubren los bordes horarios, los días, los cruces de medianoche, la selección y el aparcado, y los umbrales de presupuesto. El parser se contrasta con el esquema del SDK instalado `@opencode/schema`.

Se intentó capturar una respuesta del modelo gratuito `opencode/mimo-v2.6-flash-free`, con `HOME`, `OPENCODE_CONFIG_DIR` y `XDG_*` aislados y `--standalone`. El sandbox rechazó la apertura del servidor local con `EPERM` en `listen`, antes de ejecutar el modelo. `fixtures/opencode-free-real-error.jsonl` conserva solo ese error real; `fixtures/opencode-step-finish-synthetic.jsonl` representa el formato de coste con datos sintéticos. Por ello no hay una captura JSON exitosa real del CLI ni verificación de gasto de la API directa. Queda pendiente repetir esta captura en un entorno que permita el servidor aislado y confirmar el ID del modelo y la conexión de la API con el dueño.

Para repetir únicamente la captura gratuita en un entorno que permita el servidor local, este ejemplo de Bash crea un hogar temporal vacío y no hereda credenciales ni configuración de OpenCode. No conecta proveedores ni usa el servicio de fondo:

```bash
capture_root="$(mktemp -d)"
opencode_binary="$(command -v opencode)"
mkdir -p "$capture_root"/{home,config,data,state,cache,runtime,work}
chmod 700 "$capture_root/runtime"
(
  cd "$capture_root/work"
  env -i PATH="$PATH" \
    HOME="$capture_root/home" \
    OPENCODE_CONFIG_DIR="$capture_root/config" \
    XDG_CONFIG_HOME="$capture_root/config" \
    XDG_DATA_HOME="$capture_root/data" \
    XDG_STATE_HOME="$capture_root/state" \
    XDG_CACHE_HOME="$capture_root/cache" \
    XDG_RUNTIME_DIR="$capture_root/runtime" \
    "$opencode_binary" run --standalone --format json --auto \
      --model opencode/mimo-v2.6-flash-free \
      'Responde solamente OK. No leas archivos ni uses herramientas.' \
      > "$capture_root/opencode-free.jsonl" \
      2> "$capture_root/opencode-free.stderr"
)
```

La captura solo sirve como evidencia si el modelo termina correctamente y emite eventos `step_finish` con `part.type = "step-finish"` y `part.cost` numérico. Un coste cero reportado es válido; la ausencia de ese campo no demuestra coste cero. Antes de incorporar una captura como fixture, conserva únicamente los eventos necesarios y sanitiza identificadores y rutas. Una salida de error de arranque no sustituye esa evidencia.
