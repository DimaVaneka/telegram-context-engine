ALTER TABLE telegram_bot_deliveries ADD COLUMN IF NOT EXISTS voice bytea;
CREATE TABLE IF NOT EXISTS telegram_bot_preferences (
 bot_id text NOT NULL, group_id text NOT NULL, thread_id text NOT NULL, user_id text NOT NULL,
 voice_mode text NOT NULL CHECK(voice_mode IN ('auto','on','off')),
 PRIMARY KEY(bot_id,group_id,thread_id,user_id)
);
CREATE TABLE IF NOT EXISTS telegram_voice_transcripts (
 bot_id text NOT NULL, group_id text NOT NULL, message_id text NOT NULL, text text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(bot_id,group_id,message_id)
);
