-- A single release can be pending. The revision protects two open owner tabs.
CREATE TABLE cf_release_control (
  id integer PRIMARY KEY CHECK (id=1),
  revision integer NOT NULL DEFAULT 0,
  state jsonb NOT NULL
);
INSERT INTO cf_release_control(id,state) VALUES
  (1,'{"gate":"open","minimum":{"menu":0,"world":0},"plan":null,"live":null}');
CREATE TABLE cf_release_history (
  revision integer PRIMARY KEY,
  action text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor uuid,
  state jsonb NOT NULL
);
CREATE TABLE cf_release_servers (
  session uuid PRIMARY KEY,
  place text NOT NULL,
  version integer NOT NULL,
  status text NOT NULL,
  players integer NOT NULL,
  seen timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cf_release_seen ON cf_release_servers(seen);
