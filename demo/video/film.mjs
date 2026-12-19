// Step 4 of the demo video: the film.
//
//   node film.mjs <work dir> <out dir>
//
// Reads what capture.sh kept and what render-pane.mjs laid out, opens
// film.html in a headless browser, asks it for one frame after another, and
// has ffmpeg put the frames together: demo.mp4, demo.gif and demo.png.
//
// Every word of hstack's on screen is cut from its captured output here, and
// a line that cannot be found stops the build: nothing is retyped.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { chromium } from '@playwright/test';

const HERE = dirname(fileURLToPath(import.meta.url));
const [work, out] = process.argv.slice(2).map((p) => resolve(p));
if (!work || !out) { console.error('usage: node film.mjs <work dir> <out dir>'); process.exit(2); }
// Sixty frames a second, so that what moves moves evenly.
const FPS = 60;

const kept = (name) => readFileSync(join(work, 'capture', name), 'utf8');
/** The first line of a captured text that matches, trimmed; the build stops without one. */
function cut(name, pattern, text = kept(name)) {
  const hit = text.split('\n').find((l) => pattern.test(l));
  if (hit === undefined) throw new Error(`${name} no longer has a line matching ${pattern}: the film would be saying something hstack did not`);
  return hit.trim();
}

const block = JSON.parse(kept('stop.1.json'));
if (block.decision !== 'block') throw new Error('the gate did not send the first turn back');
const passed = kept('stop.4.json').trim();
if (passed !== '') throw new Error(`the gate did not let the last turn end: ${passed}`);
const sentence = /[^.]*\(attempt \d+ of \d+\)\./.exec(block.reason);
if (!sentence) throw new Error('the block no longer says which attempt it is');

const FILM = {
  turn: JSON.parse(readFileSync(join(HERE, 'turn.json'), 'utf8')),
  pane: JSON.parse(readFileSync(join(work, 'pane.json'), 'utf8')),
  changed: kept('change.1.txt').split('\n').filter(Boolean).map((l) => ({ isNew: l.startsWith('??'), path: l.slice(3) })),
  block: {
    head: cut('stop.1.json', /checks? failed/, block.reason).replace(/^hstack: /, ''),
    failing: cut('stop.1.json', /^\s*✖ (?!failing tests)/, block.reason).replace(/ \([\d.]+ms\)$/, ''),
    actual: cut('stop.1.json', /^\s*\+ '/, block.reason),
    expected: cut('stop.1.json', /^\s*- '/, block.reason),
    attempt: sentence[0].trim(),
  },
  fix1: { del: cut('diff.2.txt', /^-\s+return /), add: cut('diff.2.txt', /^\+\s+return /) },
  check2: cut('check.2.txt', /^✓ \d+ checks? passed/),
  prove3: `${cut('prove.3.txt', /^\s*✗ data: /)}\n${cut('prove.3.txt', /^✗ .*journeys? failed/)}`,
  fix2: { add: cut('diff.4.txt', /^\+\s+items\.set\(/) },
  prove4: cut('prove.4.txt', /^✓ \d+ journeys? passed/),
  check4: `${cut('check.4.txt', /^✓ \d+ checks? passed/)}\n${cut('check.4.txt', /^proof: /)}`,
  shots: { failed: `data:image/png;base64,${readFileSync(join(work, 'capture', 'screens.3', 'final.png')).toString('base64')}` },
};

const frames = join(work, 'film');
rmSync(frames, { recursive: true, force: true });
mkdirSync(frames, { recursive: true });
mkdirSync(out, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 2 });
page.on('pageerror', (e) => { console.error(String(e)); process.exit(1); });
await page.goto(pathToFileURL(join(HERE, 'film.html')).href);
await page.evaluate(() => document.fonts.ready);
const length = await page.evaluate((F) => window.setup(F), FILM);

const only = process.argv.indexOf('--at');
if (only > 0) {
  // A look at chosen moments, for whoever is changing the film: --at 12,30.5
  for (const t of process.argv[only + 1].split(',').map(Number)) {
    await page.evaluate((s) => window.show(s), t);
    await page.screenshot({ path: join(out, `at-${t}.png`) });
  }
  await browser.close();
  process.exit(0);
}

const total = Math.ceil(length * FPS);
for (let i = 0; i < total; i += 1) {
  await page.evaluate((s) => window.show(s), i / FPS);
  await page.screenshot({ path: join(frames, `${String(i).padStart(5, '0')}.png`) });
  if (i % 300 === 0) console.error(`· frame ${i} of ${total}`);
}
// The picture for where a video cannot play: the moment the store is caught out.
const poster = await page.evaluate(() => window.posterAt());
await page.evaluate((s) => window.show(s), poster);
await page.screenshot({ path: join(out, 'demo.png') });
await browser.close();

const ffmpeg = (...args) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], { stdio: 'inherit' });
const input = ['-framerate', String(FPS), '-i', join(frames, '%05d.png')];
// Filmed at 2560×1440 and brought down to 1080p: sharper letters than filming at 1080p.
ffmpeg(...input, '-vf', 'scale=1920:1080:flags=lanczos', '-c:v', 'libx264', '-preset', 'slow', '-crf', '14', '-tune', 'animation', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', join(out, 'demo.mp4'));
ffmpeg(...input, '-vf', 'fps=15,scale=1280:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=256:stats_mode=full[p];[b][p]paletteuse=dither=sierra2_4a:diff_mode=rectangle', join(out, 'demo.gif'));
console.error(`· ${length.toFixed(1)}s, ${total} frames: ${join(out, 'demo.mp4')}, demo.gif, demo.png`);
