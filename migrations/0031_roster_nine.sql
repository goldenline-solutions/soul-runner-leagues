-- A roster holds nine players now: every team gets an 8TH and a 9TH slot after the first seven.
INSERT INTO roster_slots (team_id, slot)
  SELECT t.id, s.slot FROM teams t CROSS JOIN (VALUES ('8TH'), ('9TH')) AS s(slot)
  ON CONFLICT DO NOTHING;
