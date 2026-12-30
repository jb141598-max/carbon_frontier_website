-- One owner-approved device. No site session or reusable secret is stored here.
CREATE TABLE cf_board_assistant (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  fingerprint text NOT NULL CHECK(fingerprint ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL
);

ALTER TABLE cf_cards
  ADD COLUMN flagged boolean NOT NULL DEFAULT false,
  ADD COLUMN discord_url text,
  ADD COLUMN codex_created boolean NOT NULL DEFAULT false,
  ADD COLUMN codex_edited boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT cf_discord_source UNIQUE(discord_url);
ALTER TABLE cf_card_replies ADD COLUMN codex_reply boolean NOT NULL DEFAULT false;
