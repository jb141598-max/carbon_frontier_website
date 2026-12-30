CREATE TABLE cf_moderator_audit (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id uuid NOT NULL UNIQUE,
  occurred_at timestamptz NOT NULL,
  event jsonb NOT NULL
);
CREATE INDEX cf_audit_time ON cf_moderator_audit(occurred_at DESC, seq DESC);
CREATE INDEX cf_audit_kind ON cf_moderator_audit((event->>'kind'), occurred_at DESC, seq DESC);
