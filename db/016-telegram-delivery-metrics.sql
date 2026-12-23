ALTER TABLE telegram_bot_deliveries ADD COLUMN IF NOT EXISTS sent_at timestamptz;
