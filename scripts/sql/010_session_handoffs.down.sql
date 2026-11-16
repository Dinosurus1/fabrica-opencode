-- 010 · vuelta atrás del linaje y los traspasos
--
-- NO vive en plugins/factory/migrations/: el runner ejecuta todos los `*.sql`
-- de esa carpeta en cada init y no distingue migraciones de "down".
-- Se aplica a mano, solo tras respaldo, y pierde los datos persistidos por 010.
--
-- `schema_version` solo vuelve a 9 si sigue en 10; si otra migración ya avanzó
-- el número, este script no lo toca.

BEGIN;

DROP TABLE IF EXISTS session_handoffs;
DROP TABLE IF EXISTS session_lineage;

UPDATE factory_meta
SET value = '9'::jsonb, updated_at = now()
WHERE key = 'schema_version' AND value = '10'::jsonb;

COMMIT;
