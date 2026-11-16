-- 010 · linaje y traspasos de sesiones
--
-- Persiste en PostgreSQL lo que hoy vive en localStorage: la cadena de
-- continuaciones (`session_lineage`) y los traspasos (`session_handoffs`).
-- Es aditivo e idempotente: se puede ejecutar dos veces sin duplicar ni fallar,
-- porque el runner del plugin reejecuta todas las migraciones en cada init.
--
-- No toca `memories` ni `capture_state`. El linaje NO caduca (si caducara,
-- quedarían hijas huérfanas); solo los traspasos llevan `expires_at`.

BEGIN;

CREATE TABLE IF NOT EXISTS session_lineage (
  session_id text PRIMARY KEY,
  project_id text NOT NULL,
  root_id    text NOT NULL,
  parent_id  text,
  generation integer NOT NULL DEFAULT 0,
  title      text NOT NULL,
  source     text NOT NULL DEFAULT 'server',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT session_lineage_generation_check CHECK (generation >= 0),
  CONSTRAINT session_lineage_title_check CHECK (btrim(title) <> ''),
  CONSTRAINT session_lineage_source_check CHECK (source IN ('local', 'server', 'import'))
);

CREATE INDEX IF NOT EXISTS session_lineage_project_root_idx
  ON session_lineage (project_id, root_id);
CREATE INDEX IF NOT EXISTS session_lineage_parent_idx
  ON session_lineage (parent_id) WHERE parent_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS session_handoffs (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id        text NOT NULL,
  parent_session_id text,
  project_id        text NOT NULL,
  kind              text NOT NULL DEFAULT 'manual',
  generation        integer NOT NULL DEFAULT 0,
  objective         text NOT NULL DEFAULT '',
  last_request      text NOT NULL DEFAULT '',
  body              text NOT NULL,
  tokens            integer NOT NULL DEFAULT 0,
  pinned            text[] NOT NULL DEFAULT '{}'::text[],
  repo              jsonb NOT NULL DEFAULT '{}'::jsonb,
  redactions        text[] NOT NULL DEFAULT '{}'::text[],
  size_bytes        integer NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz,
  CONSTRAINT session_handoffs_kind_check CHECK (kind IN ('manual', 'auto', 'continuation')),
  CONSTRAINT session_handoffs_generation_check CHECK (generation >= 0),
  CONSTRAINT session_handoffs_tokens_check CHECK (tokens >= 0),
  CONSTRAINT session_handoffs_size_check CHECK (size_bytes >= 0),
  CONSTRAINT session_handoffs_body_check CHECK (btrim(body) <> ''),
  -- Un solo traspaso automático por sesión y generación: el checkpoint de 2b
  -- es idempotente aunque el evento se repita.
  CONSTRAINT session_handoffs_kind_generation_key UNIQUE (session_id, kind, generation)
);

CREATE INDEX IF NOT EXISTS session_handoffs_project_created_idx
  ON session_handoffs (project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS session_handoffs_session_idx
  ON session_handoffs (session_id);
CREATE INDEX IF NOT EXISTS session_handoffs_expires_idx
  ON session_handoffs (expires_at) WHERE expires_at IS NOT NULL;
-- Búsqueda de /recall (2c): full-text en español, sin llamadas a modelo.
CREATE INDEX IF NOT EXISTS session_handoffs_search_idx
  ON session_handoffs
  USING gin (to_tsvector('spanish'::regconfig, objective || ' ' || body));

INSERT INTO factory_meta (key, value, updated_at)
VALUES ('schema_version', '10'::jsonb, now())
ON CONFLICT (key) DO UPDATE
SET value = EXCLUDED.value, updated_at = now();

COMMIT;
