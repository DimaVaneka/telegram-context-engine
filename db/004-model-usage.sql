CREATE TABLE IF NOT EXISTS model_usage (
 id uuid PRIMARY KEY, created_at timestamptz NOT NULL,
 provider text NOT NULL, model text NOT NULL,
 input_tokens bigint, output_tokens bigint,
 cache_read_tokens bigint NOT NULL, cache_write_tokens bigint NOT NULL,
 estimated_usd numeric
);
