-- G-League teams take the names the league uses (they were placeholder cities), and a team can
-- be marked as withdrawn from the season: it keeps its results, and its unplayed matchups drop
-- off the schedule and out of scheduling. Mexico stepped down in December 2026.
-- (A new database gets the same names and flag from the seed; these lines fix existing ones.)

ALTER TABLE teams ADD COLUMN withdrawn BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE teams SET name = 'Northern Lights' WHERE league_id = 'affiliate' AND name = 'Cleveland';
UPDATE teams SET name = 'Dublin Hounds' WHERE league_id = 'affiliate' AND name = 'Detroit';
UPDATE teams SET name = 'Maui Mantis Shrimp' WHERE league_id = 'affiliate' AND name = 'Las Vegas';
UPDATE teams SET name = 'Brazilian Flight' WHERE league_id = 'affiliate' AND name = 'Miami';
UPDATE teams SET name = 'Port-au-Price Pirates' WHERE league_id = 'affiliate' AND name = 'San Diego';

UPDATE teams SET withdrawn = TRUE WHERE league_id = 'premier' AND name = 'Mexico';
