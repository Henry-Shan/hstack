// Puts the pane driver together: the engine stand-in from hstack's own tests,
// and what capture.sh kept, as a module the driver imports.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { HOST_FROM, DRIVER, CAPTURED, SHOP, OUT, COLUMNS_OF_PANE } = process.env;

const tests = readFileSync(HOST_FROM, 'utf8');
const from = tests.indexOf('/** Everything beneath the plugin');
const to = tests.indexOf('\nconst STOP =');
if (from < 0 || to < from) throw new Error('hooks/register.test.tsx no longer holds host() where this looks for it');
let host = tests.slice(from, to);

const whole = "    yield { stream: 'stdout' as const, text: stream(e.argv) }\n";
if (!host.includes(whole)) throw new Error('host() no longer hands a spawned command its output in one piece');
// A spawned command hands over a line and waits until the driver has looked
// at the pane: a line is asked for when the one before has been dealt with.
host = host.replace(whole, `    let n = 0
    for (const line of stream(e.argv).split('\\n').filter(Boolean)) {
      yield { stream: 'stdout' as const, text: line + '\\n' }
      n += 1
      if (pace.wait !== undefined) await pace.wait(n)
    }
    pace.over?.()
`);
host = host.replace('project: object = PROJECT', 'project: object');
// The session is the captured one, in the shop.
for (const [was, is] of [["on('session.cwd', () => ({ value: '/repo' }))", "on('session.cwd', () => ({ value: CAPTURE.shop }))"], ["on('session.id', () => ({ value: 's1' }))", "on('session.id', () => ({ value: 'demo' }))"]]) {
  if (!host.includes(was)) throw new Error(`host() no longer says ${was}`);
  host = host.replace(was, is);
}

const capture = { shop: SHOP, columns: Number(COLUMNS_OF_PANE), ...JSON.parse(readFileSync(new URL('./turn.json', import.meta.url), 'utf8')) };
for (const name of readdirSync(CAPTURED, { withFileTypes: true })) {
  if (name.isFile()) capture[name.name] = readFileSync(join(CAPTURED, name.name), 'utf8');
}

writeFileSync(join(OUT, 'demo-capture.ts'), `export const CAPTURE: Record<string, string> & { shop: string; columns: number; prompt: string; verified: string } = ${JSON.stringify(capture, null, 1)} as never\n`);
writeFileSync(join(OUT, 'demo.test.tsx'), readFileSync(DRIVER, 'utf8').replace('/*HOST*/', host));
