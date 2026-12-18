-- Stat cards (src/statcards.js): screenshots of a player's own 2K stat cards (Rec, City...), read
-- by the bot with OCR. Each row is one screenshot and what was read from it. A card from a
-- sign-up points at its picture in registration_images; a card uploaded from a profile carries
-- its own picture. player_id is empty until the sign-up is approved. These numbers are shown on
-- the player's profile under their own heading, apart from league stats.
CREATE TABLE IF NOT EXISTS stat_cards (
  id SERIAL PRIMARY KEY,
  player_id INTEGER REFERENCES players(id) ON DELETE CASCADE,
  registration_id INTEGER REFERENCES registrations(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL DEFAULT 0,          -- which screenshot of the sign-up
  mime TEXT NOT NULL DEFAULT '',
  image BYTEA,                             -- profile uploads only
  status TEXT NOT NULL DEFAULT 'waiting',  -- waiting, read, unreadable
  mode TEXT NOT NULL DEFAULT '',           -- rec, city, proam, or '' when the card does not say
  stats TEXT NOT NULL DEFAULT '[]',        -- JSON: [{ "label": "PPG", "value": "21.4" }, ...]
  text TEXT NOT NULL DEFAULT '',           -- everything the reader saw, for checking a wrong read
  created_at TEXT NOT NULL DEFAULT to_char(timezone('utc', now()), 'YYYY-MM-DD HH24:MI:SS'),
  read_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS stat_cards_signup ON stat_cards (registration_id, seq) WHERE registration_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS stat_cards_player ON stat_cards (player_id);
