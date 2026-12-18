-- Player sign-ups (src/signup.js): the stats screenshots a player attaches to their registration.
-- The sign-up itself is a 'player' row in registrations; its answers live in that row's JSON.
-- Private: only commissioners can read these.
CREATE TABLE IF NOT EXISTS registration_images (
  registration_id INTEGER NOT NULL REFERENCES registrations(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,                    -- 1, 2, 3: the order they were attached in
  mime TEXT NOT NULL,
  image BYTEA NOT NULL,
  PRIMARY KEY (registration_id, seq)
);
