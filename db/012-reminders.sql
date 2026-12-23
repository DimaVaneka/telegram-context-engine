CREATE TABLE IF NOT EXISTS telegram_reminders (
  id text PRIMARY KEY,
  bot_id text NOT NULL,
  group_id text NOT NULL,
  thread_id text NOT NULL,
  user_id text NOT NULL,
  update_id bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('once','digest')),
  body text NOT NULL,
  due_at timestamptz NOT NULL,
  available_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  changed_at timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL DEFAULT 0,
  status text NOT NULL CHECK(status IN ('draft','scheduled','sending','cancelled','sent','failed','uncertain','expired')),
  UNIQUE(bot_id,update_id)
);
CREATE INDEX IF NOT EXISTS telegram_reminders_due ON telegram_reminders(bot_id,available_at) WHERE status='scheduled';
CREATE UNIQUE INDEX IF NOT EXISTS telegram_digest_unique ON telegram_reminders(bot_id,group_id,thread_id)
  WHERE kind='digest' AND status IN ('scheduled','sending');
