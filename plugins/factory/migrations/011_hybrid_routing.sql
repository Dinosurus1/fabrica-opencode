-- 011 · Ruteo híbrido ChatGPT/Go
--
-- Aditivo e idempotente. No reutiliza 010: `scripts/sql/010_session_handoffs.sql`
-- es manual y no lo ejecuta el runner.
--
-- Añade:
--  - categoría explícita de precio por modelo (metered/free/subscription/local/unknown);
--  - variante real, pricing kind, fallback y estimación de cuota en el execution log;
--  - aplicación de perfil por proyecto (no transform global);
--  - aprobaciones de un solo uso ligadas a acción/recurso/alcance/versión;
--  - ventanas de cuota estimada para suscripciones.

BEGIN;

ALTER TABLE factory_models
  ADD COLUMN IF NOT EXISTS pricing_kind text NOT NULL DEFAULT 'unknown';

ALTER TABLE factory_models
  DROP CONSTRAINT IF EXISTS factory_models_pricing_kind_check;
ALTER TABLE factory_models
  ADD CONSTRAINT factory_models_pricing_kind_check
  CHECK (pricing_kind IN ('metered', 'free', 'subscription', 'local', 'unknown'));

UPDATE factory_models
SET pricing_kind = CASE
  WHEN cost_input = 0 AND cost_output = 0 THEN 'free'
  WHEN cost_input IS NOT NULL OR cost_output IS NOT NULL THEN 'metered'
  WHEN provider_id = 'openai' THEN 'subscription'
  WHEN provider_id = 'ollama' THEN 'local'
  ELSE 'unknown'
END
WHERE pricing_kind = 'unknown';

CREATE INDEX IF NOT EXISTS factory_models_pricing_kind_idx
  ON factory_models (pricing_kind);

ALTER TABLE factory_execution_log
  ADD COLUMN IF NOT EXISTS model_variant text;
ALTER TABLE factory_execution_log
  ADD COLUMN IF NOT EXISTS pricing_kind text;
ALTER TABLE factory_execution_log
  ADD COLUMN IF NOT EXISTS fallback_from text;
ALTER TABLE factory_execution_log
  ADD COLUMN IF NOT EXISTS quota_estimate jsonb;
ALTER TABLE factory_execution_log
  ADD COLUMN IF NOT EXISTS approval_id uuid;

CREATE TABLE IF NOT EXISTS factory_profile_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL REFERENCES factory_execution_profiles (id) ON DELETE CASCADE,
  project_id text NOT NULL,
  location text,
  scope text NOT NULL DEFAULT 'project' CHECK (scope IN ('project', 'session')),
  session_id text,
  profile_revision text NOT NULL,
  approval_id uuid,
  active boolean NOT NULL DEFAULT true,
  applied_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by_session text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE UNIQUE INDEX IF NOT EXISTS factory_profile_applications_active_project_idx
  ON factory_profile_applications (project_id)
  WHERE active;

CREATE INDEX IF NOT EXISTS factory_profile_applications_profile_idx
  ON factory_profile_applications (profile_id, applied_at DESC);

CREATE TABLE IF NOT EXISTS factory_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  action text NOT NULL,
  resource text NOT NULL,
  scope text NOT NULL,
  version text NOT NULL,
  nonce text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'used', 'rejected', 'expired')),
  requested_by_session text,
  requested_by_agent text,
  approved_by_session text,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  used_by_session text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS factory_approvals_lookup_idx
  ON factory_approvals (action, resource, scope, version, status, expires_at DESC);

CREATE TABLE IF NOT EXISTS factory_quota_windows (
  provider_id text NOT NULL,
  window_kind text NOT NULL CHECK (window_kind IN ('5h', 'week', 'month')),
  window_start timestamptz NOT NULL,
  window_end timestamptz NOT NULL,
  estimated_used_weighted bigint NOT NULL DEFAULT 0,
  observed_429 integer NOT NULL DEFAULT 0,
  limit_estimate bigint,
  reserve_pct integer,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_id, window_kind, window_start)
);

-- Las suscripciones no son "unknown" ni "gratis": amplían el dominio de
-- cost_source para que review/subtask/plan/phase puedan registrarlas.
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
VALUES ('schema_version', '11'::jsonb, now())
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

COMMIT;
