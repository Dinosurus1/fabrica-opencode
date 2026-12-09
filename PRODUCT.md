# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Una sola persona: el dueño de la fábrica, un desarrollador que la opera solo. En el PC orquesta agentes de código (Claude Code, Codex, Antigravity, OpenCode) desde la terminal; fuera del PC sigue el trabajo desde el celular y toma las decisiones que la cola no puede tomar sola.

## Product Purpose

Fábrica de software con agentes de IA: cola persistente multi-runtime, compuertas, revisión cruzada entre familias de modelos y memoria. La consola es la ventana de supervisión: vigilar y decidir. No es fuente de verdad (lo es PostgreSQL) ni sustituye las compuertas. Éxito: en un vistazo se sabe si la fábrica avanza y qué espera una decisión.

## Operating Context

- Celular: PWA instalada, acceso remoto por Tailscale con login propio.
- PC: app de escritorio Tauri que envuelve la misma consola (bandeja, avisos, inicio con la sesión); la terminal (`fabrica`, `factory`) sigue siendo la entrada para trabajar.
- El servicio de la cola corre como unidad systemd de usuario y avisa por notificaciones de escritorio.

## Capabilities and Constraints

- Desde la consola se puede: pausar o reanudar la cola (global o por proyecto), cambiar prioridades, dar o retirar el permiso de integración por proyecto y aprobar o rechazar lo pendiente del Brain.
- Nunca desde la consola: push, deploy, migraciones ni cambios de alcance.
- Confirmación explícita solo para acciones de riesgo (permiso de integración, aprobar/rechazar en el Brain); pausar, reanudar y prioridad van directas porque se deshacen.
- Puede mostrar proyectos privados en ejecución (local y autenticada), pero ningún archivo versionado nombra clientes.
- Idioma de la interfaz: español.

## Product Principles

1. Lo que espera una decisión va primero.
2. La consola refleja el estado de la base; no lo inventa ni lo adelanta.
3. Lo reversible es inmediato; lo irreversible pide confirmación.
4. Un solo código para PC y celular.

## Accessibility & Inclusion

Uso con el pulgar en el celular: controles de al menos 44 px; respeta `prefers-reduced-motion`.
