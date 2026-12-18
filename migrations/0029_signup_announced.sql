-- Player sign-ups are posted in a Discord channel by the bot (bot/signup.js): this says which
-- ones it has posted. Everything sent in before this column existed counts as posted.
ALTER TABLE registrations ADD COLUMN IF NOT EXISTS announced BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE registrations SET announced = TRUE;
