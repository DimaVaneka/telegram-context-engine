CREATE TABLE IF NOT EXISTS telegram_summary_feedback (
 bot_id text NOT NULL,
 update_id bigint NOT NULL,
 group_id text NOT NULL,
 thread_id text NOT NULL,
 user_id text NOT NULL,
 summary_version text NOT NULL,
 model text,
 latency_ms integer NOT NULL CHECK (latency_ms >= 0),
 estimated_usd numeric CHECK (estimated_usd >= 0),
 message_id bigint,
 delivered_at timestamptz,
 vote text CHECK (vote IN ('ok','time','missing','stale','other')),
 vote_update_id bigint,
 PRIMARY KEY (bot_id,update_id),
 FOREIGN KEY (bot_id,update_id) REFERENCES telegram_bot_deliveries(bot_id,update_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS telegram_summary_feedback_period
 ON telegram_summary_feedback(bot_id,group_id,thread_id,delivered_at DESC)
 WHERE delivered_at IS NOT NULL;
