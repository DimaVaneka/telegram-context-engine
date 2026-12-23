CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS chunk_embeddings (
 chunk_id text NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
 model text NOT NULL, embedding vector(256), created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(chunk_id,model)
);
-- NULL embedding records a processed fragment with no usable tokens (for example emoji).
-- HNSW is built by the indexer after the initial backfill, avoiding expensive incremental builds.
