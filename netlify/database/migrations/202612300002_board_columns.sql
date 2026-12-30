CREATE TABLE cf_board_columns (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 40 AND name=btrim(name)),
  color TEXT NOT NULL CHECK (color ~ '^#[0-9a-fA-F]{6}$'),
  version INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX cf_column_name ON cf_board_columns (lower(name));

INSERT INTO cf_board_columns (name, color) VALUES
  ('Backlog', '#aca9bc'),
  ('In progress', '#5cafff'),
  ('In review', '#ffba57'),
  ('Done', '#61d796');

-- Keep existing cards in place and enforce valid destinations on every write.
ALTER TABLE cf_cards
  DROP CONSTRAINT cf_cards_status_check,
  ADD CONSTRAINT cf_card_column FOREIGN KEY (status) REFERENCES cf_board_columns(name)
    ON UPDATE CASCADE ON DELETE RESTRICT;
CREATE INDEX cf_cards_by_column ON cf_cards (status);
