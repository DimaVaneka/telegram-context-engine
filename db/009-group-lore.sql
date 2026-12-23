CREATE TABLE IF NOT EXISTS lore_people (
 chat text NOT NULL, author_id text NOT NULL, name text NOT NULL, aliases text[] NOT NULL,
 messages integer NOT NULL, first_date text NOT NULL, last_date text NOT NULL,
 PRIMARY KEY(chat,author_id)
);
CREATE TABLE IF NOT EXISTS lore_cards (
 id uuid PRIMARY KEY, chat text NOT NULL, key text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('person','meme','event','style','note')),
 title text NOT NULL, summary text NOT NULL, subjects text[] NOT NULL DEFAULT '{}',
 evidence jsonb NOT NULL, manual boolean NOT NULL DEFAULT false, deleted boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 search tsvector GENERATED ALWAYS AS (to_tsvector('russian',title || ' ' || summary)) STORED,
 UNIQUE(chat,key)
);
CREATE INDEX IF NOT EXISTS lore_cards_search ON lore_cards USING gin(search);
CREATE INDEX IF NOT EXISTS lore_cards_group ON lore_cards(chat,manual,updated_at);
CREATE TABLE IF NOT EXISTS lore_queue (
 seq bigserial PRIMARY KEY, chat text NOT NULL, chunk_id text NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','done','failed')),
 attempts integer NOT NULL DEFAULT 0, token uuid, lease_until timestamptz, available_at timestamptz NOT NULL DEFAULT now(), error text,
 UNIQUE(chat,chunk_id)
);
CREATE INDEX IF NOT EXISTS lore_queue_pending ON lore_queue(chat,status,seq);
-- A slower old batch must not overwrite a newer recollection with the same key.
CREATE OR REPLACE FUNCTION lore_preserve_chronology() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_date text; new_date text;
BEGIN
 IF NOT NEW.manual AND NOT OLD.manual THEN
  SELECT max(e->>'date') INTO old_date FROM jsonb_array_elements(OLD.evidence) e;
  SELECT max(e->>'date') INTO new_date FROM jsonb_array_elements(NEW.evidence) e;
  IF coalesce(new_date,'')<coalesce(old_date,'') THEN RETURN NULL; END IF;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS lore_chronology ON lore_cards;
CREATE TRIGGER lore_chronology BEFORE UPDATE ON lore_cards FOR EACH ROW EXECUTE FUNCTION lore_preserve_chronology();
