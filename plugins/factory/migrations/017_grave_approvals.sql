-- 017 · Aprobaciones puntuales de acciones graves.
-- Aditiva e idempotente: el runner la vuelve a ejecutar en cada arranque.
-- Una acción grave bloqueada deja una fila `pending`; el humano la aprueba,
-- rechaza o la tarea se cancela. La aprobación se consume una sola vez.

BEGIN;

SELECT pg_advisory_xact_lock(hashtext('opencode_factory_migration'));

CREATE TABLE IF NOT EXISTS factory_rt_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES factory_rt_tasks(id) ON DELETE CASCADE,
  project_path text NOT NULL,
  runtime text NOT NULL,
  category text NOT NULL,
  action_summary text NOT NULL,
  command_or_path text NOT NULL,
  fingerprint text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  decided_by text,
  decided_at timestamptz,
  decision_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT factory_rt_approvals_status_check
    CHECK (status IN ('pending', 'approved', 'rejected', 'consumed', 'expired'))
);

CREATE INDEX IF NOT EXISTS factory_rt_approvals_status_created_idx
  ON factory_rt_approvals (status, created_at);
CREATE INDEX IF NOT EXISTS factory_rt_approvals_task_status_idx
  ON factory_rt_approvals (task_id, status);

-- La 017 no toca `factory_rt_notify()`: la comparten las tablas de tareas,
-- proyectos y cuota desde la 015/016. Las aprobaciones tienen su propia función
-- para que, entre el COMMIT de la 016 y el de la 017, ninguna escritura de
-- aprobaciones dependa de una función que lee `NEW.resume_at`.
CREATE OR REPLACE FUNCTION factory_rt_notify_approval() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  payload text;
BEGIN
  -- Como el trigger compartido: solo avisa en UPDATE si cambia el estado.
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;

  payload := json_build_object(
    'table', TG_TABLE_NAME, 'op', TG_OP, 'project', NEW.project_path, 'task', NEW.task_id, 'status', NEW.status
  )::text;
  -- Una ruta excepcionalmente larga no debe impedir la escritura que originó el aviso.
  IF octet_length(payload) >= 8000 THEN
    payload := json_build_object(
      'table', TG_TABLE_NAME, 'op', TG_OP, 'project', NULL, 'task', NEW.task_id, 'status', NEW.status
    )::text;
  END IF;
  PERFORM pg_notify('factory_rt', payload);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS factory_rt_notify_approval ON factory_rt_approvals;
CREATE TRIGGER factory_rt_notify_approval AFTER INSERT OR UPDATE ON factory_rt_approvals
  FOR EACH ROW EXECUTE FUNCTION factory_rt_notify_approval();

INSERT INTO factory_meta (key, value, updated_at)
VALUES ('schema_version', '17'::jsonb, now())
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

COMMIT;
