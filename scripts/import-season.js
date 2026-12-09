// Imports a season export file as a past season, the same as Commissioner's Desk → Past seasons.
//   node scripts/import-season.js <file>          checks the file and shows what would happen
//   node scripts/import-season.js <file> --apply  imports it (a season of the same name is replaced)
import { readFileSync } from 'node:fs';
import { loadEnv } from '../src/env.js';
import { connectPostgres, setup } from '../src/db.js';
import * as past from '../src/pastseason.js';

const file = process.argv[2];
if (!file) { console.error('Usage: node scripts/import-season.js <file> [--apply]'); process.exit(1); }
loadEnv();
const db = connectPostgres(process.env.DATABASE_URL, { max: 1 });
try {
  await setup(db);
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  const r = process.argv.includes('--apply') ? await past.importSeason(db, doc) : await past.previewImport(db, doc);
  console.log(`${r.id ? 'Imported' : 'Checked (nothing saved)'}: ${r.season}${r.replaces ? ' (replaces the season of that name)' : ''}`);
  console.log(`  ${Object.entries(r.counts).map(([k, v]) => `${v} ${k}`).join(', ')}`);
  for (const e of r.errors) console.log(`  problem: ${e}`);
  for (const w of r.warnings) console.log(`  warning: ${w}`);
  console.log(`  matched to profiles (${r.linked.length}): ${r.linked.map(l => (l.name === l.tag ? l.name : `${l.name} = ${l.tag}`)).join(', ')}`);
  if (r.shared.length) console.log(`  one profile, several names: ${r.shared.map(s => `${s.tag} (${s.names.join(', ')})`).join('; ')}`);
  if (r.ambiguous.length) console.log(`  fits more than one profile: ${r.ambiguous.map(a => `${a.name} (${a.tags.join(', ')})`).join('; ')}`);
  console.log(`  no profile (${r.unlinked.length}): ${r.unlinked.join(', ')}`);
} catch (err) {
  console.error(`Failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  await db.close();
}
