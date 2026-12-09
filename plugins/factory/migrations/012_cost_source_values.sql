-- 012 · Ampliar cost_source para suscripciones y modelos gratuitos/locales
--
-- La 011 creó las tablas nuevas, pero las tablas históricas de revisiones y
-- ejecuciones conservaban el CHECK de la 003/004. Esta migración es idempotente
-- y actualiza las instalaciones que ya aplicaron la 011.

BEGIN;

ALTER TABLE review_runs
  DROP CONSTRAINT IF EXISTS review_runs_cost_source_check;
ALTER TABLE review_runs
  ADD CONSTRAINT review_runs_cost_source_check
  CHECK (cost_source IN ('provider', 'catalog', 'subscription', 'free', 'local', 'unknown'));

ALTER TABLE subtask_runs
  DROP CONSTRAINT IF EXISTS subtask_runs_cost_source_check;
ALTER TABLE subtask_runs
  ADD CONSTRAINT subtask_runs_cost_source_check
  CHECK (cost_source IN ('provider', 'catalog', 'subscription', 'free', 'local', 'unknown'));

ALTER TABLE plan_reviews
  DROP CONSTRAINT IF EXISTS plan_reviews_cost_source_check;
ALTER TABLE plan_reviews
  ADD CONSTRAINT plan_reviews_cost_source_check
  CHECK (cost_source IN ('provider', 'catalog', 'subscription', 'free', 'local', 'unknown'));

ALTER TABLE phase_closures
  DROP CONSTRAINT IF EXISTS phase_closures_cost_source_check;
ALTER TABLE phase_closures
  ADD CONSTRAINT phase_closures_cost_source_check
  CHECK (cost_source IN ('provider', 'catalog', 'subscription', 'free', 'local', 'unknown'));

INSERT INTO factory_meta (key, value, updated_at)
VALUES ('schema_version', '12'::jsonb, now())
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

COMMIT;
