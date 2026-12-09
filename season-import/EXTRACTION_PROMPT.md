# Prompt for exporting Season 1

Give ChatGPT (the one that built or has access to the league site and its data) these two files
together with the prompt below:

- `season-export.schema.json` (the format)
- `season-export.example.json` (a made-up sample in that format)

Copy everything between the lines.

---

I need a full export of the Season 1 league data from my site, so it can be loaded into another
league website. Two files are attached: `season-export.schema.json` is a JSON Schema that defines
the exact format, and `season-export.example.json` is a made-up sample that follows it.

Produce ONE file named `season-1-export.json` that is valid against the schema.

**What to include**

1. Every league or division in Season 1, every team in it, and each team's final roster, owner
   and captains.
2. Every player who appears on any roster or in any box score, once each, in `players`.
3. Every game of the season: regular season, playoffs and forfeits. One entry per game, with the
   final score and a box score line for each player who played.
4. Season awards and the per-player season totals the site shows, if it has them.

**Rules**

1. Use the real stored data: the site's database, data files, or saved game records. Read all of
   it. Do not work from a summary, a sample, or what a page happens to display.
2. Never invent, guess, estimate or fill in a value. If something is not recorded, write `null`.
   Write `0` only when the data says zero.
3. Do not derive per-game stats from season totals or averages. If a game has a score but no
   player stats, give it an empty `box_score` and add a line to `unknowns`.
4. Copy names exactly as stored, including capitals, spaces and symbols. Use one spelling per
   player and per team throughout the file. If the same person appears under more than one name,
   pick the most common as `name` and list the others in `other_names`.
5. `fgm` and `fga` are all field goals, 2-pointers and 3-pointers together. If the site stores
   2-pointers separately, add them to the 3-pointers. `reb` is total rebounds.
6. `home_team` and `away_team`: use the site's own home and away. If it does not record that,
   put the team listed first as home and say so in `source.notes`.
7. Do not add fields that are not in the schema. Put anything that does not fit, and anything
   missing or inconsistent, in `unknowns` as plain sentences.
8. Do not shorten the output: no "...", no "and so on", no "remaining games follow the same
   pattern". Every game and every player line must be written out.

**How to produce it**

Write a script that reads the data and writes the file, then run it, rather than typing the JSON
by hand. Give me the finished file as a download. If you cannot run code or cannot reach the
stored data, stop and tell me exactly what you need from me (for example a database export or the
data files) instead of producing a partial file.

**Check it before you hand it over, and show me the results**

1. The file validates against `season-export.schema.json`.
2. Counts: leagues, teams, players, games, box score lines. Compare the game count with the
   number of games the site says were played.
3. For each game with a box score: each side's player points add up to that side's score. List
   every game where they do not.
4. For each line: `fgm` ≤ `fga`, `tpm` ≤ `tpa`, `ftm` ≤ `fta`, `tpm` ≤ `fgm`, and
   `pts` = 2 × `fgm` + `tpm` + `ftm`. List every line that fails.
5. Every team name in `games` exists in that league's `teams`, and every player name in a roster
   or box score exists in `players`.
6. Each team's wins and losses, counted from `games`, match its `final_record`. List differences.

Do not fix a failed check by changing numbers. Report it and add it to `unknowns`.

---
