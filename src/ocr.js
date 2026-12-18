// OCR for stat cards (src/statcards.js): reads the text on a screenshot with Tesseract, on this
// machine, free. Only the Discord bot loads this file; the site never does.
//
// Game screens are light text on a dark picture and arrive shrunk by the browser, which
// Tesseract reads badly as they are. So the picture is first enlarged, turned grey and (when it
// is dark) inverted to dark text on white (sharp). The English language data comes from the
// @tesseract.js-data/eng package, so nothing is downloaded when the bot runs.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

let worker = null;

async function start() {
  const { createWorker } = await import('tesseract.js');
  const require = createRequire(import.meta.url);
  const langPath = join(dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int');
  return createWorker('eng', 1, { langPath, cacheMethod: 'none' });
}

// Three passes, each with another way of finding text on the page: scattered words, one block
// of text, and automatic layout. Small labels are often found by only one of them.
const PASSES = ['11', '6', '3'];
const WORK_WIDTH = 3200;   // the picture is enlarged to about this wide (at most 2x)
// One number box read five ways: [enlarge, black/white cut-off (0 = none), page mode].
const BOX_READS = [[1, 140, '7'], [1.5, 120, '6'], [2, 0, '7'], [2, 100, '7'], [3, 140, '7']];

// image: a Buffer (PNG, JPG or WebP). Returns
//   text, lines   every word found: lines of { words: [{ text, x0, x1, y0, y1, confidence }] };
//                 the same word can be in there from more than one pass
//   value(box)    the number right under the label at `box` ({ x0, x1, y0, y1 }), read five ways:
//                 five strings, '' where nothing was read
//   colours(box)  the share of strong red, yellow and white in that part of the picture
// Places are in the enlarged picture's pixels throughout.
export async function readImage(image) {
  const { default: sharp } = await import('sharp');
  worker ??= start();
  const w = await worker;
  const meta = await sharp(image).metadata();
  const k = Math.max(1, Math.min(2, WORK_WIDTH / meta.width));
  const width = Math.round(meta.width * k), height = Math.round(meta.height * k);
  const { channels } = await sharp(image).stats();
  const dark = channels.slice(0, 3).reduce((sum, c) => sum + c.mean, 0) / Math.min(3, channels.length) < 128;
  let prep = sharp(image).resize({ width, height, fit: 'fill', kernel: 'lanczos3' }).grayscale();
  if (dark) prep = prep.negate({ alpha: false });
  const big = await prep.normalise().png().toBuffer();

  const lines = [], texts = [];
  for (const mode of PASSES) {
    await w.setParameters({ tessedit_pageseg_mode: mode, tessedit_char_whitelist: '' });
    const { data } = await w.recognize(big, {}, { text: true, blocks: true });
    texts.push(data.text ?? '');
    for (const l of (data.blocks ?? []).flatMap(b => b.paragraphs.flatMap(p => p.lines))) {
      lines.push({ words: l.words.map(x => ({ text: x.text, x0: x.bbox.x0, x1: x.bbox.x1, y0: x.bbox.y0, y1: x.bbox.y1, confidence: x.confidence })) });
    }
  }

  const inside = r => {
    const left = Math.max(0, Math.round(r.x0)), top = Math.max(0, Math.round(r.y0));
    return { left, top, width: Math.max(1, Math.min(width, Math.round(r.x1)) - left), height: Math.max(1, Math.min(height, Math.round(r.y1)) - top) };
  };
  async function value(box) {
    const h = box.y1 - box.y0;
    const rect = inside({ x0: box.x0 - 100, x1: box.x1 + 100, y0: box.y1 + 0.35 * h, y1: box.y1 + 2.45 * h });
    const out = [];
    for (const [grow, cut, mode] of BOX_READS) {
      let crop = sharp(big).extract(rect).resize({ height: Math.round(rect.height * grow) });
      if (cut) crop = crop.threshold(cut);
      await w.setParameters({ tessedit_pageseg_mode: mode, tessedit_char_whitelist: '0123456789.%' });
      const { data } = await w.recognize(await crop.extend({ top: 20, bottom: 20, left: 20, right: 20, background: '#fff' }).png().toBuffer(), {}, { text: true });
      out.push((data.text ?? '').trim());
    }
    return out;
  }
  async function colours(box) {
    const r = inside(box);
    const rect = { left: Math.floor(r.left / k), top: Math.floor(r.top / k), width: Math.max(1, Math.floor(r.width / k)), height: Math.max(1, Math.floor(r.height / k)) };
    const { data, info } = await sharp(image).extract(rect).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    let red = 0, yellow = 0, white = 0;
    for (let i = 0; i < data.length; i += info.channels) {
      const r8 = data[i], g8 = data[i + 1], b8 = data[i + 2];
      if (r8 > 180 && g8 < 110 && b8 < 110) red++;
      else if (r8 > 180 && g8 > 150 && b8 < 110) yellow++;
      else if (r8 > 200 && g8 > 200 && b8 > 200) white++;
    }
    const n = info.width * info.height;
    return { red: red / n, yellow: yellow / n, white: white / n };
  }
  return { text: texts.join('\n'), lines, value, colours };
}

export async function stopOcr() {
  if (!worker) return;
  const w = await worker.catch(() => null);
  worker = null;
  await w?.terminate();
}
