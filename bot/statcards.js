// Stat cards (src/statcards.js): the bot is the reader. Every 20 seconds it picks up screenshots
// that are waiting (from sign-ups and from profile uploads), reads them with OCR (src/ocr.js) and
// saves the mode and the stats, which then show on the player's profile. No commands.
import { readWaiting } from '../src/statcards.js';
import { readImage } from '../src/ocr.js';
import { logOnce, clearLog } from './util.js';

const TICK_MS = 20_000;

let busy = false;
async function sync(ctx) {
  if (busy) return;
  busy = true;
  try {
    const n = await readWaiting(ctx.db, readImage);
    if (n) console.log(`Stat cards: read ${n}.`);
    clearLog('Stat cards');
  } catch (err) {
    logOnce('Stat cards', err);
  } finally {
    busy = false;
  }
}

export function start(client, ctx) {
  sync(ctx);
  setInterval(() => sync(ctx), TICK_MS);
}

export default { commands: [], names: [], handle: async () => {}, start };
