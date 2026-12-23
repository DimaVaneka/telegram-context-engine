CREATE TABLE IF NOT EXISTS telegram_bot_offsets (
 bot_id text PRIMARY KEY, next_offset bigint NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS telegram_bot_dialogs (
 bot_id text NOT NULL, group_id text NOT NULL, thread_id text NOT NULL, user_id text NOT NULL,
 conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
 PRIMARY KEY(bot_id,group_id,thread_id,user_id)
);
CREATE TABLE IF NOT EXISTS telegram_bot_deliveries (
 bot_id text NOT NULL, update_id bigint NOT NULL, text text NOT NULL,
 status text NOT NULL CHECK(status IN ('ready','sending','sent')),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(bot_id,update_id)
);
