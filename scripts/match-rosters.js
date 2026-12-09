// One-off (December 2026): makes the rosters match the league's Teams & rosters page.
// A name that is clearly a player we already have keeps that record (and gets the league's
// spelling as an alias); every other name becomes a new player. Players who are on a roster here
// but not on the league's list come off it. Nothing is announced in Discord: the moves are
// marked as posted, so run /roster sync afterwards to bring roles in line.
//
//   node scripts/match-rosters.js          shows what would change, saves nothing
//   node scripts/match-rosters.js --apply  saves it
import { loadEnv } from '../src/env.js';
import { connectPostgres } from '../src/db.js';
import * as api from '../src/api.js';

// [league, team, owner, { slot: name }]. "Theirs = ours" where the record here is spelled differently.
const SAME = {
  Che: 'CHE', Supreme: 'SUPREME', Lament: 'LAMENT', Doodie: 'Doodie1k', Insanitii: 'TTV Insanytii_',
  Senju: 'SenJu', 'Need a Crew': 'need a crew', sshonk: 'sshonk15', yCaos_: 'ycaos_',
  Carter: 'Carter from thehitmovierushhour', Bucket: 'Mr.goGetabucket', JaeAustin: 'JaeAustin36', Luigi: 'Luigi OG',
  Swanson: 'Swawnson', Nels: 'NELS', Opalsquidd: 'opalsquidd', Lilmane: 'lilmane4kt', TookyoEBT: 'TookYoEBTFN',
  Str8_Mactive_Shooter: 'Str8_Shootin_Blinkers', XBrandimoniumX: 'XBrandomoniumX', Tavianot: 'tavianot', 'Hint of Lime': 'HintofLime',
  Darcekniight: 'darcekniight',
};
const TEAMS = [
  ['premier', 'Ireland', 'Che', { PG: 'Che', SG: 'Darcekniight', SF: 'Supreme', PF: 'Lament', C: 'Scam Likely', '6TH': 'Banditluce', '7TH': 'Chuckdagoat' }],
  ['premier', 'Brazil', 'Piece', { PG: 'Invictus', SG: 'Romi', SF: 'Doodie', PF: 'Piece', C: 'Insanitii' }],
  ['premier', 'Mexico', 'Knight', { PG: 'Knight', SG: 'ClutchGod', SF: 'Loctavio', PF: 'Zaguinho', C: 'yCaos_', '6TH': 'Asere Eucobio', '7TH': 'Kurt' }],
  ['premier', 'Canada', 'Carter', { PG: 'Carter', SG: 'Rxflect', SF: 'Bucket', PF: 'JaeAustin', C: 'Deep', '6TH': 'Lee', '7TH': 'Luigi OG' }],
  ['premier', 'Serbia', 'Swanson', { PG: 'Nels', SG: 'Semaj_XL', SF: 'TheAce', PF: 'Venkz', C: 'Swanson', '6TH': 'Opalsquidd', '7TH': 'Jspra' }],
  ['premier', 'USA', 'Valtras (captain)', { PG: 'One', SG: 'Booch', SF: 'Grass', PF: 'HQreloadzz', C: 'Kazumisai', '6TH': 'Robdog32', '7TH': 'Valtras' }],
  ['premier', 'India', 'Dailee (captain)', { PG: 'Dailee', SG: 'patty', SF: 'LostChronos', PF: 'sid', C: 'Brytside', '6TH': 'sai', '7TH': 'Oly' }],
  ['premier', 'Switzerland', 'Huell Babineaux', { PG: 'Lilmane', SG: 'Rediscover Batty', SF: 'TookyoEBT', PF: 'Cooter', C: 'Huell Babineaux', '6TH': 'Slumpsoo', '7TH': 'Vinnytypez' }],
  ['premier', 'Saudi Arabia', 'KyBoT', { PG: 'KyBoT', SG: 'DR', SF: 'Swerve', PF: 'Noro', C: 'Reek', '6TH': 'Chromey', '7TH': 'Dolla' }],
  ['premier', 'Haiti', 'Icon', { PG: 'Raymond Reddington', SG: 'ThatBoyAshh', SF: 'Str8_Mactive_Shooter', PF: 'Bomb Enthusiast Enjoyer', C: 'Winnebago', '6TH': 'Kenjiseii', '7TH': 'KeithfromVegas' }],
  ['premier', 'Bangladesh', 'Mewzerk', { PG: 'Bishal', SG: 'Scholomolo', SF: 'CookieJay', PF: 'Farzinhossain', C: 'Mewzerk', '6TH': 'Kris', '7TH': 'Money Bean' }],
  ['premier', 'Egypt', 'GopherGuts', { PG: 'Nivek', SG: 'Rayyan', SF: 'Mad Hats', PF: 'JadedDrippz', C: 'Backyard Boogeyman', '6TH': 'Pencilvester', '7TH': 'Tavianot' }],
  ['affiliate', 'Dublin Hounds', '', { PG: 'Ammo', SG: 'IQ Official', SF: 'SmokeZaaa', PF: 'Sully', C: 'Splash Bandicoot', '6TH': 'Zach', '7TH': 'Captain Kicka' }],
  ['affiliate', 'Brazilian Flight', '', { PG: 'Need a Crew', SG: 'Jean-Marc', SF: 'Senju', PF: 'Jerd', C: 'sshonk', '6TH': 'AyJay' }],
  // Their list has eleven; a roster here holds seven. Not placed: Ceejbruh, Cado, Waltwhite, Wick.
  ['affiliate', 'Northern Lights', '', { PG: 'Webwon', SG: 'joke is back', SF: 'Ace', PF: 'B+', C: 'Luigi', '6TH': 'Chewie', '7TH': 'Corruption' }],
  ['affiliate', 'Port-au-Price Pirates', 'Jinx', { PG: 'BabyGlitchHOF', SG: 'XBrandimoniumX', SF: 'Jinx', PF: 'jaylonzopayrollent', C: 'TripleSevenKevin', '6TH': 'FreeSmokeTV', '7TH': 'Icon' }],
  ['affiliate', 'Maui Mantis Shrimp', '', { PG: 'Tavianot', SG: 'Cerifis', SF: 'Pencilvester', PF: 'Hint of Lime', C: 'Soul', '6TH': 'KingDunder', '7TH': 'Thump' }],
];

loadEnv();
const apply = process.argv.includes('--apply');
const db = connectPostgres(process.env.DATABASE_URL, { max: 1 });
const DRY = new Error('dry run');
try {
  await db.tx(async t => {
    const known = new Map((await t.all('SELECT id, discord_tag FROM players')).map(p => [p.discord_tag.toLowerCase(), p]));
    const lastMove = (await t.get('SELECT COALESCE(MAX(id), 0)::int AS id FROM roster_moves')).id;
    const before = new Set((await t.all('SELECT DISTINCT player_id FROM roster_slots WHERE player_id IS NOT NULL')).map(r => r.player_id));
    const created = [], aliases = [];
    for (const [league, name, owner, slots] of TEAMS) {
      const team = await t.get('SELECT * FROM teams WHERE league_id = ? AND name = ?', league, name);
      if (!team) throw new Error(`No team ${name} in ${league}.`);
      const roster = {};
      for (const [slot, theirs] of Object.entries(slots)) {
        const tag = SAME[theirs] ?? theirs;
        if (SAME[theirs] && !known.has(tag.toLowerCase())) throw new Error(`${theirs}: expected our player "${tag}", who is not there.`);
        if (!known.has(tag.toLowerCase())) created.push(`${tag} (${name})`);
        else if (theirs.toLowerCase() !== tag.toLowerCase()) aliases.push([known.get(tag.toLowerCase()).id, theirs, tag]);
        roster[slot] = known.get(tag.toLowerCase())?.discord_tag ?? tag;
      }
      await api.updateTeam(t, team.id, { owner_coach: owner, stream_url: team.stream_url, affiliated_teams: team.affiliated_teams, roster });
    }
    for (const [id, alias, tag] of new Map(aliases.map(a => [a[1].toLowerCase(), a])).values()) {
      await api.addAlias(t, id, { commissioner: true }, { alias }).catch(err => console.log(`  alias "${alias}" for ${tag} skipped: ${err.message}`));
    }
    // Quiet: the bot posts and applies roles only for moves not yet marked as posted.
    const moves = await t.run('UPDATE roster_moves SET posted = true WHERE id > ? AND NOT posted', lastMove);
    // Players who came off a roster and have no Discord account are in-game names from test
    // uploads, not free agents looking for a team.
    const after = new Set((await t.all('SELECT DISTINCT player_id FROM roster_slots WHERE player_id IS NOT NULL')).map(r => r.player_id));
    const dropped = [...before].filter(id => !after.has(id));
    for (const id of dropped) await t.run('UPDATE players SET free_agent = false WHERE id = ? AND discord_id IS NULL', id);
    const names = async ids => (ids.length ? (await t.all(`SELECT discord_tag FROM players WHERE id IN (${ids.join(',')}) ORDER BY lower(discord_tag)`)).map(p => p.discord_tag) : []);

    console.log(`${apply ? 'Saved' : 'Dry run (nothing saved)'}: ${TEAMS.length} teams.`);
    console.log(`New players (${created.length}): ${created.join(', ')}`);
    console.log(`Kept with the league's spelling as an alias (${new Set(aliases.map(a => a[1])).size}): ${[...new Set(aliases.map(a => `${a[1]} = ${a[2]}`))].join(', ')}`);
    console.log(`Off every roster now (${dropped.length}): ${(await names(dropped)).join(', ')}`);
    console.log(`Roster moves recorded and marked as posted: ${moves.changes}`);
    for (const [league, name] of TEAMS) {
      const rows = await t.all(`SELECT rs.slot, p.discord_tag FROM roster_slots rs JOIN teams tm ON tm.id = rs.team_id LEFT JOIN players p ON p.id = rs.player_id
        WHERE tm.league_id = ? AND tm.name = ? ORDER BY array_position(ARRAY['PG','SG','SF','PF','C','6TH','7TH'], rs.slot)`, league, name);
      console.log(`  ${name}: ${rows.map(r => `${r.slot} ${r.discord_tag ?? '-'}`).join(' · ')}`);
    }
    if (!apply) throw DRY;
  });
} catch (err) {
  if (err !== DRY) { console.error(`Failed, nothing saved: ${err.message}`); process.exitCode = 1; }
} finally {
  await db.close();
}
