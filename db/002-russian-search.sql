-- Expression index adds Russian word-form matching without replacing source text.
CREATE INDEX IF NOT EXISTS chunks_search_russian ON chunks
USING gin(to_tsvector('russian', title || ' ' || content));
