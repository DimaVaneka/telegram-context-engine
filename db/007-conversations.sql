CREATE TABLE IF NOT EXISTS conversations (
 id uuid PRIMARY KEY, title text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS conversation_turns (
 id uuid PRIMARY KEY, chat_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
 question text NOT NULL, query text,
 status text NOT NULL CHECK(status IN ('pending','complete','failed')),
 response jsonb, error text,
 created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
 lease_until timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS conversations_updated ON conversations(updated_at DESC,id);
CREATE INDEX IF NOT EXISTS conversation_turns_chat_time ON conversation_turns(chat_id,created_at,id);
CREATE INDEX IF NOT EXISTS conversation_turns_pending ON conversation_turns(chat_id,lease_until) WHERE status='pending';
