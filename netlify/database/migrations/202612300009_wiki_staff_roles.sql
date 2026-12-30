-- Permission keys stay stable when the team renames a role.
ALTER TABLE cf_board_options ADD COLUMN staff_role TEXT UNIQUE
  CHECK (staff_role IS NULL OR (kind='role' AND staff_role IN ('owner','admin','wiki_editor')));

INSERT INTO cf_board_options(kind,staff_role,name,color) VALUES
  ('role','wiki_editor','Wiki Editor','#83e3b8'),
  ('role','admin','Admin','#ffbf69'),
  ('role','owner','Owner','#ff7582');

ALTER TABLE wiki_members ADD CONSTRAINT cf_staff_membership
  FOREIGN KEY (role) REFERENCES cf_board_options(staff_role);

INSERT INTO cf_profiles(email) SELECT email FROM wiki_members ON CONFLICT (email) DO NOTHING;
