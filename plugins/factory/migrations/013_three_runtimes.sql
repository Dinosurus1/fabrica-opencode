-- 013 · Tres runtimes (OpenCode, Claude Code, Codex)
--
-- Aditivo e idempotente: el runner ejecuta todas las migraciones en cada
-- inicio. No modifica tablas existentes.
--
-- Añade:
--  - estado de cuota por runtime/grupo (estimación local, nunca saldo oficial);
--  - cola de tareas independiente del runtime, con claims de archivos;
--  - log de eventos multi-runtime (asignación, límite, reruteo, aparcado,
--    traspaso, revisión, integración).
-- Sin down: el rollback de esquema es el backup verificado.

BEGIN;

CREATE TABLE IF NOT EXISTS factory_runtime_state (
  runtime text NOT NULL,
  quota_group text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'available',
  window_started_at timestamptz,
  last_limit_hit_at timestamptz,
  resume_at timestamptz,
  source text NOT NULL DEFAULT 'estimated',
  requests_in_window integer NOT NULL DEFAULT 0,
  limit_hits integer NOT NULL DEFAULT 0,
  note text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (runtime, quota_group),
  CONSTRAINT factory_runtime_state_runtime_check
    CHECK (runtime IN ('opencode', 'claude-code', 'codex', 'fake')),
  CONSTRAINT factory_runtime_state_status_check
    CHECK (status IN ('available', 'near_limit', 'cooling_down', 'disabled')),
  CONSTRAINT factory_runtime_state_source_check
    CHECK (source IN ('observed', 'estimated', 'manual'))
);

CREATE TABLE IF NOT EXISTS factory_rt_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_path text NOT NULL,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  role text NOT NULL,
  difficulty text NOT NULL DEFAULT 'medium',
  acceptance text NOT NULL,
  files_allowed text[] NOT NULL DEFAULT '{}',
  runtime_preference text[] NOT NULL DEFAULT '{}',
  depends_on uuid[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'queued',
  assigned_runtime text,
  assigned_model text,
  degraded boolean NOT NULL DEFAULT false,
  branch text NOT NULL,
  base_ref text NOT NULL,
  resume_at timestamptz,
  parked_reason text,
  attempts integer NOT NULL DEFAULT 0,
  author_runtime text,
  author_model text,
  review_of uuid REFERENCES factory_rt_tasks(id) ON DELETE SET NULL,
  independence text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT factory_rt_tasks_role_check
    CHECK (role IN ('architecture', 'review', 'impl_hard', 'impl_repetitive', 'security_qa')),
  CONSTRAINT factory_rt_tasks_difficulty_check
    CHECK (difficulty IN ('easy', 'medium', 'hard')),
  CONSTRAINT factory_rt_tasks_status_check
    CHECK (status IN ('queued', 'claimed', 'ready_for_review', 'parked_until_reset', 'blocked', 'integrated', 'cancelled')),
  CONSTRAINT factory_rt_tasks_independence_check
    CHECK (independence IS NULL OR independence IN ('ok', 'broken'))
);

CREATE INDEX IF NOT EXISTS factory_rt_tasks_project_status_idx
  ON factory_rt_tasks (project_path, status);
CREATE INDEX IF NOT EXISTS factory_rt_tasks_resume_idx
  ON factory_rt_tasks (resume_at) WHERE status = 'parked_until_reset';

CREATE TABLE IF NOT EXISTS factory_rt_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES factory_rt_tasks(id) ON DELETE CASCADE,
  project_path text NOT NULL,
  runtime text NOT NULL,
  worktree text NOT NULL,
  files text[] NOT NULL DEFAULT '{}',
  claimed_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  release_reason text
);

-- Un solo claim activo por tarea; el solapamiento de archivos entre tareas se
-- comprueba en la transacción con pg_advisory_xact_lock (globs, no igualdad).
CREATE UNIQUE INDEX IF NOT EXISTS factory_rt_claims_active_task_idx
  ON factory_rt_claims (task_id) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS factory_rt_claims_active_project_idx
  ON factory_rt_claims (project_path) WHERE released_at IS NULL;

CREATE TABLE IF NOT EXISTS factory_rt_events (
  id bigserial PRIMARY KEY,
  task_id uuid REFERENCES factory_rt_tasks(id) ON DELETE SET NULL,
  runtime text,
  kind text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS factory_rt_events_task_idx
  ON factory_rt_events (task_id, created_at);

INSERT INTO factory_meta (key, value, updated_at)
VALUES ('schema_version', '13'::jsonb, now())
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

COMMIT;
