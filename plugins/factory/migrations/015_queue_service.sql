-- 015 · Servicio persistente de la cola.
-- Aditiva e idempotente: el runner la vuelve a ejecutar en cada arranque.

BEGIN;

SELECT pg_advisory_xact_lock(hashtext('opencode_factory_migration'));

CREATE TABLE IF NOT EXISTS factory_rt_projects (
  project_path text PRIMARY KEY,
  paused boolean NOT NULL DEFAULT false,
  paused_reason text,
  priority integer NOT NULL DEFAULT 100,
  integrate_enabled boolean NOT NULL DEFAULT false,
  integrate_until timestamptz,
  integrate_max integer CHECK (integrate_max > 0),
  integrate_count integer NOT NULL DEFAULT 0,
  integrate_scope text,
  integrate_granted_by text,
  integrate_granted_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE factory_rt_claims
  ADD COLUMN IF NOT EXISTS owner text,
  ADD COLUMN IF NOT EXISTS attempt_id uuid,
  ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz;

CREATE INDEX IF NOT EXISTS factory_rt_claims_active_owner_idx
  ON factory_rt_claims (owner) WHERE released_at IS NULL;

CREATE OR REPLACE FUNCTION factory_rt_notify() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  project text;
  task uuid;
  status text;
  payload text;
BEGIN
  IF TG_TABLE_NAME <> 'factory_rt_projects' THEN
    IF TG_OP = 'UPDATE' THEN
      IF NEW.status IS NOT DISTINCT FROM OLD.status
         AND NEW.resume_at IS NOT DISTINCT FROM OLD.resume_at THEN
        RETURN NEW;
      END IF;
    END IF;
    status := NEW.status;
  END IF;

  IF TG_TABLE_NAME IN ('factory_rt_tasks', 'factory_rt_projects') THEN
    project := NEW.project_path;
  END IF;
  IF TG_TABLE_NAME = 'factory_rt_tasks' THEN
    task := NEW.id;
  END IF;

  payload := json_build_object(
    'table', TG_TABLE_NAME, 'op', TG_OP, 'project', project, 'task', task, 'status', status
  )::text;
  -- Una ruta excepcionalmente larga no debe impedir la escritura que originó el aviso.
  IF octet_length(payload) >= 8000 THEN
    payload := json_build_object(
      'table', TG_TABLE_NAME, 'op', TG_OP, 'project', NULL, 'task', task, 'status', status
    )::text;
  END IF;
  PERFORM pg_notify('factory_rt', payload);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS factory_rt_notify_task ON factory_rt_tasks;
CREATE TRIGGER factory_rt_notify_task AFTER INSERT OR UPDATE ON factory_rt_tasks
  FOR EACH ROW EXECUTE FUNCTION factory_rt_notify();

DROP TRIGGER IF EXISTS factory_rt_notify_project ON factory_rt_projects;
CREATE TRIGGER factory_rt_notify_project AFTER INSERT OR UPDATE ON factory_rt_projects
  FOR EACH ROW EXECUTE FUNCTION factory_rt_notify();

DROP TRIGGER IF EXISTS factory_rt_notify_runtime ON factory_runtime_state;
CREATE TRIGGER factory_rt_notify_runtime AFTER INSERT OR UPDATE ON factory_runtime_state
  FOR EACH ROW EXECUTE FUNCTION factory_rt_notify();

INSERT INTO factory_meta (key, value, updated_at)
VALUES ('schema_version', '15'::jsonb, now())
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

COMMIT;
