ALTER TABLE model_usage
  ADD COLUMN IF NOT EXISTS telegram_bot_id text,
  ADD COLUMN IF NOT EXISTS telegram_update_id bigint,
  ADD COLUMN IF NOT EXISTS latency_ms int,
  ADD COLUMN IF NOT EXISTS call_failed boolean;

CREATE INDEX IF NOT EXISTS model_usage_telegram_request
  ON model_usage(telegram_bot_id,telegram_update_id) WHERE telegram_bot_id IS NOT NULL;
