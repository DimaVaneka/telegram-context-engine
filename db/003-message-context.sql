CREATE INDEX IF NOT EXISTS chunks_chat_message ON chunks ((metadata->>'chat'),(metadata->>'messageId'));
CREATE INDEX IF NOT EXISTS chunks_chat_reply ON chunks ((metadata->>'chat'),(metadata->>'replyTo'));
CREATE INDEX IF NOT EXISTS chunks_author_date ON chunks (lower(metadata->>'author'),(metadata->>'date'),id);
