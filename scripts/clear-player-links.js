// Starts player links over: unlinks every player record from its Discord account and deletes
// every player's saved availability and profile claims, so everyone comes back in through the
// player sign-up form. Players, rosters, stats and team owners are not touched.
//
//   node scripts/clear-player-links.js          shows what would be removed, changes nothing
//   node scripts/clear-player-links.js --yes    saves it to backups/player-links-<time>.json, then removes it
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { root, loadEnv } from '../src/env.js';
import { connectPostgres } from '../src/db.js';
import { playerLinks, clearPlayerLinks } from '../src/signup.js';

loadEnv();
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Put it in .env or the environment.');
  process.exit(1);
}
const db = connectPostgres(process.env.DATABASE_URL, { max: 1 });
try {
  const links = await playerLinks(db);
  const counts = `${links.players.length} Discord links, ${links.player_availability.length} saved weeks, ${links.availability_overrides.length} changed dates, ${links.profile_claims.length} profile claims`;
  if (!process.argv.includes('--yes')) {
    console.log(`Would remove: ${counts}.\nNothing was changed. Run again with --yes to remove them.`);
  } else {
    const dir = join(root, 'backups');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `player-links-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    writeFileSync(file, JSON.stringify(links, null, 2));
    await clearPlayerLinks(db);
    console.log(`Saved ${file}.\nRemoved: ${counts}.`);
  }
} finally {
  await db.close();
}
