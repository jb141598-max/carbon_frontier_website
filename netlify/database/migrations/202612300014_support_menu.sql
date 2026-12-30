-- NULL means the existing in-game shift hasn't been synced yet.
ALTER TABLE cf_support_links ADD COLUMN duty_until BIGINT;
CREATE TABLE cf_support_queue (
  ticket UUID PRIMARY KEY,
  issue TEXT,
  audience UUID[] NOT NULL DEFAULT '{}',
  started_at TIMESTAMPTZ NOT NULL,
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX cf_support_recent ON cf_support_queue(refreshed_at);
