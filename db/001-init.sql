CREATE TABLE IF NOT EXISTS jobs (
 id text PRIMARY KEY, status text NOT NULL DEFAULT 'queued', input jsonb NOT NULL,
 attempts integer NOT NULL DEFAULT 0, available_at timestamptz NOT NULL DEFAULT now(),
 lease_until timestamptz, lease_token text, error text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobs_pending ON jobs (available_at) WHERE status IN ('queued','running');
CREATE TABLE IF NOT EXISTS chunks (
 id text PRIMARY KEY, title text NOT NULL, content text NOT NULL, metadata jsonb NOT NULL,
 search tsvector GENERATED ALWAYS AS (to_tsvector('simple', title || ' ' || content)) STORED
);
CREATE INDEX IF NOT EXISTS chunks_search ON chunks USING gin(search);
