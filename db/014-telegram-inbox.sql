CREATE TABLE IF NOT EXISTS telegram_bot_inbox (
  bot_id text NOT NULL,
  update_id bigint NOT NULL,
  lane text NOT NULL,
  scope text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('fast','ai','archive')),
  payload jsonb,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
  accepted_at timestamptz NOT NULL DEFAULT now(),
  available_at timestamptz NOT NULL DEFAULT now(),
  claim_token uuid,
  lease_until timestamptz,
  attempts int NOT NULL DEFAULT 0,
  finished_at timestamptz,
  PRIMARY KEY (bot_id,update_id)
);
CREATE INDEX IF NOT EXISTS telegram_bot_inbox_lane
  ON telegram_bot_inbox(bot_id,lane,update_id) WHERE status IN ('queued','running');
CREATE INDEX IF NOT EXISTS telegram_bot_inbox_poll
  ON telegram_bot_inbox(bot_id,kind,update_id) WHERE status IN ('queued','running');
CREATE INDEX IF NOT EXISTS telegram_bot_inbox_archive
  ON telegram_bot_inbox(bot_id,scope,update_id) WHERE kind='archive' AND status IN ('queued','running');
