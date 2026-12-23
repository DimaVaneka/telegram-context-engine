CREATE TABLE IF NOT EXISTS message_identities (
 chat text NOT NULL, message_id text NOT NULL, author_id text, forwarded_from text,
 PRIMARY KEY(chat,message_id)
);
CREATE INDEX IF NOT EXISTS message_identities_author ON message_identities(author_id,chat,message_id);
