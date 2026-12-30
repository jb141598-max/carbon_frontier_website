ALTER TABLE wiki_email_codes
  ADD COLUMN pending_username TEXT,
  ADD COLUMN pending_hide_email BOOLEAN NOT NULL DEFAULT TRUE;

-- Password and Google accounts share their verified, normalized email.
CREATE TABLE cf_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  username TEXT CHECK (username ~ '^[A-Za-z0-9_]{3,24}$'),
  hide_email BOOLEAN NOT NULL DEFAULT TRUE,
  board_role TEXT CHECK (board_role IN ('tester','developer','contributor'))
);
CREATE UNIQUE INDEX cf_username ON cf_profiles (lower(username));
INSERT INTO cf_profiles(email)
  SELECT email FROM wiki_accounts UNION SELECT email FROM wiki_members;

CREATE TABLE cf_cards (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 5000),
  category TEXT NOT NULL CHECK (category IN ('Bug','Task','Feature','Idea')),
  status TEXT NOT NULL CHECK (status IN ('Backlog','In progress','In review','Done')),
  priority TEXT NOT NULL CHECK (priority IN ('Low','Normal','High','Urgent')),
  assignee UUID REFERENCES cf_profiles(id) ON DELETE SET NULL,
  creator UUID REFERENCES cf_profiles(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version INTEGER NOT NULL DEFAULT 1
);
