ALTER TABLE cf_profiles
  ADD COLUMN notify_assignments BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN notify_replies BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN notify_changes BOOLEAN NOT NULL DEFAULT TRUE;

CREATE TABLE cf_notifications (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  recipient UUID NOT NULL REFERENCES cf_profiles(id) ON DELETE CASCADE,
  card_id INTEGER NOT NULL REFERENCES cf_cards(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('assignment','reply','change')),
  detail TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_read BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX cf_inbox ON cf_notifications(recipient,id DESC);
CREATE INDEX cf_unread ON cf_notifications(recipient) WHERE NOT is_read;

-- Each deployment database has a stable application key pair across cold starts.
CREATE TABLE cf_push_keys (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  public_key TEXT NOT NULL,
  private_key TEXT NOT NULL
);
CREATE TABLE cf_push_devices (
  endpoint TEXT PRIMARY KEY CHECK (length(endpoint) <= 2048),
  member_id UUID NOT NULL REFERENCES cf_profiles(id) ON DELETE CASCADE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX cf_push_member ON cf_push_devices(member_id);
