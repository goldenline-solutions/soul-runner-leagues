-- The positions a player plays, read by the bot from their Discord position roles (PG, SG, SF,
-- PF, C: the same roles the solo queue reads). Comma separated, in that order: 'PG,SG'. Blank
-- when they hold none, have no Discord account on record, or the bot has not looked yet.
ALTER TABLE players ADD COLUMN IF NOT EXISTS positions TEXT NOT NULL DEFAULT '';
