# Factory Brain: empezar aquí

Factory Brain reúne lo que la fábrica añade sobre OpenCode: varios agentes
(Claude Code, Codex, OpenCode y Gemini en Antigravity) que comparten una cola
en PostgreSQL, una entrada única a los proyectos y un Brain en Markdown con
memoria por agente y memoria conjunta.

| Documento | Uso |
| --- | --- |
| [Entrada a proyectos](GUIA-entrada-proyectos.md) | `fabrica`: elegir proyecto y agente, chats de los cuatro agentes, skills, Brain y cierre estilo Hermes. |
| [Uso diario de la cola](GUIA-uso-diario-tres-runtimes.md) | Encolar, reclamar, entregar, revisar, integrar y ver el estado de la cola multi-runtime. |
| [Servicio de la cola](GUIA-servicio-cola.md) | `factory servicio`: el proceso de larga vida que trabaja las colas, con pausa, prioridad, permisos de integración, recuperación tras reinicio y métricas. |
| [ADR-002 · Varios runtimes](propuestas/ADR-002-tres-runtimes.md) | Adaptadores, cuota, matriz de roles y política de límites sobre un cerebro compartido. |
| [ADR-001 · Ruteo híbrido](propuestas/ADR-001-ruteo-hibrido-chatgpt-go.md) | Ruteo de modelos entre suscripciones y proveedores. |
| [Implementación de los runtimes](IMPLEMENTACION-tres-runtimes.md) | Evidencia: pruebas, concurrencia real y E2E con los tres primeros runtimes. |
| [Implementación del ruteo híbrido](IMPLEMENTACION-ruteo-hibrido.md) | Evidencia y límites del ruteo. |
| [DeepSeek en horas valle](DEEPSEEK-offpeak.md) | Proveedor DeepSeek directo, restringido a horas valle. |

Reglas que atraviesan todo:

- PostgreSQL guarda decisiones y estados; Git y los runtimes aportan la
  evidencia. El Markdown define alcance e informa, pero no cambia estados.
- Los datos de cada persona (registro de proyectos, Brain, cupos, contraseñas)
  viven fuera del repositorio. `scripts/factory-check-publico` comprueba un
  árbol antes de publicarlo.
- Push, deploy, migraciones destructivas y cambios de alcance requieren
  aprobación humana.
