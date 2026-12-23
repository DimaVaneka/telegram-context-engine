ALTER TABLE telegram_bot_inbox
  ADD COLUMN IF NOT EXISTS first_claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS retrieval_ms bigint,
  ADD COLUMN IF NOT EXISTS delivery_ms bigint,
  ADD COLUMN IF NOT EXISTS delivery_attempts int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS delivery_retries int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS generation_failed boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS telegram_bot_inbox_ai_accepted
  ON telegram_bot_inbox(accepted_at) WHERE kind='ai';
