CREATE TABLE cf_card_replies (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  card_id INTEGER NOT NULL REFERENCES cf_cards(id) ON DELETE CASCADE,
  author UUID REFERENCES cf_profiles(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('comment','fixed','broken','passed')),
  message TEXT NOT NULL CHECK (length(message) <= 2000 AND (kind <> 'comment' OR length(btrim(message)) > 0)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX cf_card_replies_thread ON cf_card_replies (card_id, id DESC);
