CREATE TABLE cf_support_codes (
  moderator TEXT PRIMARY KEY,
  digest TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE cf_support_links (
  member_id UUID PRIMARY KEY REFERENCES cf_profiles(id) ON DELETE CASCADE,
  moderator TEXT UNIQUE NOT NULL
);
ALTER TABLE cf_notifications
  ALTER COLUMN card_id DROP NOT NULL,
  ADD COLUMN support_id UUID,
  DROP CONSTRAINT cf_notifications_kind_check,
  ADD CONSTRAINT cf_notification_source CHECK (
    (kind = 'support' AND support_id IS NOT NULL AND card_id IS NULL) OR
    (kind IN ('assignment','reply','change') AND card_id IS NOT NULL AND support_id IS NULL)
  );
CREATE UNIQUE INDEX cf_support_once ON cf_notifications(recipient,support_id) WHERE support_id IS NOT NULL;
