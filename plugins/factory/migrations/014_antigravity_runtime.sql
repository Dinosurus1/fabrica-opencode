-- 014 · Cuarto runtime: Antigravity (agy, Gemini 4 Neon)
--
-- Aditivo e idempotente: el runner ejecuta todas las migraciones en cada
-- inicio. Amplía el CHECK de factory_runtime_state para admitir
-- 'antigravity' (si ya lo admite, no lo toca) y sube schema_version a 14.
-- Las tareas y claims no tienen CHECK de runtime: no cambian.
-- Sin down: el rollback de esquema es el backup verificado.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'factory_runtime_state_runtime_check'
      AND conrelid = 'factory_runtime_state'::regclass
      AND pg_get_constraintdef(oid) LIKE '%antigravity%'
  ) THEN
    ALTER TABLE factory_runtime_state DROP CONSTRAINT IF EXISTS factory_runtime_state_runtime_check;
    ALTER TABLE factory_runtime_state
      ADD CONSTRAINT factory_runtime_state_runtime_check
      CHECK (runtime IN ('opencode', 'claude-code', 'codex', 'antigravity', 'fake'));
  END IF;
END
$$;

INSERT INTO factory_meta (key, value, updated_at)
VALUES ('schema_version', '14'::jsonb, now())
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

COMMIT;
