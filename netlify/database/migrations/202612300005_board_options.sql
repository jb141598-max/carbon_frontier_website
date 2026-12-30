CREATE TABLE cf_board_options (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('team','tag','category','priority')),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  color TEXT NOT NULL CHECK (color ~ '^#[a-fA-F0-9]{6}$'),
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (kind,name)
);
CREATE UNIQUE INDEX cf_option_name ON cf_board_options (kind,lower(name));

INSERT INTO cf_board_options(kind,name,color) VALUES
  ('team','PC testers','#8fc2ff'),('team','Mobile testers','#c5a7ff'),
  ('tag','Mouse','#83e3b8'),
  ('category','Task','#8fc2ff'),('category','Bug','#ff8995'),
  ('category','Feature','#c5a7ff'),('category','Idea','#ffc174'),
  ('priority','Low','#b0aeb8'),('priority','Normal','#b0aeb8'),
  ('priority','High','#ffb478'),('priority','Urgent','#ff808c');

-- Keep existing card values and propagate label renames to them.
ALTER TABLE cf_cards
  DROP CONSTRAINT cf_cards_category_check,
  DROP CONSTRAINT cf_cards_priority_check,
  ADD COLUMN category_kind TEXT NOT NULL DEFAULT 'category' CHECK (category_kind='category'),
  ADD COLUMN priority_kind TEXT NOT NULL DEFAULT 'priority' CHECK (priority_kind='priority'),
  ADD CONSTRAINT cf_card_category FOREIGN KEY (category_kind,category)
    REFERENCES cf_board_options(kind,name) ON UPDATE CASCADE,
  ADD CONSTRAINT cf_card_priority FOREIGN KEY (priority_kind,priority)
    REFERENCES cf_board_options(kind,name) ON UPDATE CASCADE;

ALTER TABLE cf_profiles ADD COLUMN labels_version INTEGER NOT NULL DEFAULT 1;
CREATE TABLE cf_member_labels (
  member_id UUID REFERENCES cf_profiles(id) ON DELETE CASCADE,
  option_id INTEGER REFERENCES cf_board_options(id),
  PRIMARY KEY (member_id,option_id)
);

-- Group cards store the matching criteria, never a frozen list of people.
CREATE TABLE cf_card_targets (
  card_id INTEGER REFERENCES cf_cards(id) ON DELETE CASCADE,
  option_id INTEGER REFERENCES cf_board_options(id),
  PRIMARY KEY (card_id,option_id)
);
