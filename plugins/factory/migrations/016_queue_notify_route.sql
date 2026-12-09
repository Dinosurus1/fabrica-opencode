-- 016 · El aviso de la cola también salta al enrutar una tarea.
-- `enqueue` inserta la tarea y después le asigna runtime sin cambiar su estado
-- (sigue en `queued`). Con la 015 ese cambio no avisaba: el trabajador que
-- despertaba con el INSERT aún no la veía enrutada y esperaba al sondeo de
-- respaldo. Solo reemplaza la función del trigger; idempotente.

BEGIN;

SELECT pg_advisory_xact_lock(hashtext('opencode_factory_migration'));

CREATE OR REPLACE FUNCTION factory_rt_notify() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  project text;
  task uuid;
  status text;
  payload text;
  changed boolean;
BEGIN
  IF TG_TABLE_NAME <> 'factory_rt_projects' THEN
    IF TG_OP = 'UPDATE' THEN
      changed := NEW.status IS DISTINCT FROM OLD.status
        OR NEW.resume_at IS DISTINCT FROM OLD.resume_at;
      -- Solo factory_rt_tasks tiene assigned_runtime: se mira en un bloque aparte.
      IF NOT changed AND TG_TABLE_NAME = 'factory_rt_tasks' THEN
        changed := NEW.assigned_runtime IS DISTINCT FROM OLD.assigned_runtime;
      END IF;
      IF NOT changed THEN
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

INSERT INTO factory_meta (key, value, updated_at)
VALUES ('schema_version', '16'::jsonb, now())
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

COMMIT;
