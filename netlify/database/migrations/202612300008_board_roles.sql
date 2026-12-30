-- Board role names describe ordinary team access. Wiki staff privileges remain separate.
ALTER TABLE cf_board_options DROP CONSTRAINT cf_board_options_kind_check,
  ADD CONSTRAINT cf_board_options_kind_check CHECK (kind IN ('team','tag','category','priority','role'));

INSERT INTO cf_board_options(kind,name,color) VALUES
  ('role','Tester','#8fc2ff'), ('role','Developer','#c5a7ff'), ('role','Contributor','#83e3b8');

ALTER TABLE cf_profiles DROP CONSTRAINT cf_profiles_board_role_check;
UPDATE cf_profiles SET board_role=initcap(board_role) WHERE board_role IS NOT NULL;
ALTER TABLE cf_profiles
  ADD COLUMN role_kind TEXT NOT NULL DEFAULT 'role' CHECK (role_kind='role'),
  ADD CONSTRAINT cf_member_role FOREIGN KEY (role_kind,board_role)
    REFERENCES cf_board_options(kind,name) ON UPDATE CASCADE;
