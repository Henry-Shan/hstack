// Step 3 of the demo video: the pane's element trees, laid out as text.
//
//   node render-pane.mjs <work dir>      reads frames.tsv, writes pane.json
//
// The trees are what hstack's pane drew (build-pane.sh). Claude Code lays such
// a tree out in the terminal itself; here Ink does, which has the same boxes
// and the same rules for them. Two things are this file's and not the pane's:
// the `1: ` Claude Code puts before a button that has a hotkey, and the
// colours given to the theme's names.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

process.env.FORCE_COLOR = '3';
const React = (await import('react')).default;
const { Box, Text, render } = await import('ink');

const h = React.createElement;
const THEME = { success: '#3fb950', error: '#f85149', warning: '#d29922', suggestion: '#58a6ff', permission: '#58a6ff', claude: '#d97757', inactive: '#8b949e', subtle: '#8b949e', text: undefined };
const unknown = new Set();

function colour(name) {
  if (name === undefined) return undefined;
  if (name in THEME) return THEME[name];
  if (/^(#|rgb|ansi)/.test(name)) return name;
  unknown.add(name);
  return undefined;
}

const BOX = ['flexDirection', 'justifyContent', 'alignItems', 'alignSelf', 'flexGrow', 'flexShrink', 'flexBasis', 'flexWrap', 'gap', 'rowGap', 'columnGap', 'width', 'height', 'minWidth', 'minHeight',
  'padding', 'paddingX', 'paddingY', 'paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom', 'margin', 'marginX', 'marginY', 'marginLeft', 'marginRight', 'marginTop', 'marginBottom',
  'borderStyle', 'borderDimColor', 'borderTop', 'borderBottom', 'borderLeft', 'borderRight', 'overflow', 'overflowX', 'overflowY'];

function text(node, i) {
  const p = node.props ?? {};
  const kids = (node.children ?? []).map((c, j) => (typeof c === 'string' ? c : text(c, j)));
  return h(Text, {
    key: i, bold: p.bold === true, dimColor: p.dimColor === true, italic: p.italic === true, underline: p.underline === true, inverse: p.inverse === true,
    color: colour(p.color), backgroundColor: colour(p.backgroundColor), wrap: p.wrap ?? 'wrap',
  }, ...kids);
}

function element(node, i) {
  if (typeof node === 'string') return h(Text, { key: i }, node);
  const p = node.props ?? {};
  if (node.type === 'Text') return text(node, i);
  if (node.type === 'Button') {
    const key = p.hotkey ? [h(Text, { key: 'hotkey', dimColor: true }, `${p.hotkey}: `)] : [];
    const kids = node.children?.length ? node.children.map(element) : [h(Text, { key: 'label', dimColor: p.dimColor === true }, p.label ?? '')];
    return h(Box, { key: i, flexDirection: 'row', flexShrink: 1 }, ...key, ...kids);
  }
  const props = { key: i };
  for (const name of BOX) if (p[name] !== undefined) props[name] = p[name];
  if (p.borderColor !== undefined) props.borderColor = colour(p.borderColor);
  return h(Box, props, ...(node.children ?? []).map(element));
}

function draw(tree, columns) {
  const stdout = new PassThrough();
  Object.assign(stdout, { columns, rows: 200, isTTY: false });
  let last = '';
  stdout.on('data', (d) => { last = String(d); });
  const app = render(element(tree, 0), { stdout, debug: true, patchConsole: false, exitOnCtrlC: false });
  app.unmount();
  return last.replace(/\n+$/, '');
}

const work = process.argv[2];
const frames = {};
for (const line of readFileSync(join(work, 'frames.tsv'), 'utf8').split('\n')) {
  const tab = line.indexOf('\t');
  if (tab < 0) continue;
  const tree = JSON.parse(line.slice(tab + 1));
  const columns = tree.children?.[0]?.props?.width ?? 58;
  frames[line.slice(0, tab)] = draw(tree, columns);
}
writeFileSync(join(work, 'pane.json'), JSON.stringify(frames, null, 1));
if (unknown.size) console.error(`· colours with no meaning here, drawn plain: ${[...unknown].join(', ')}`);
console.error(`· ${Object.keys(frames).length} frames laid out in ${join(work, 'pane.json')}`);
if (process.argv.includes('--print')) for (const [label, t] of Object.entries(frames)) console.log(`\n=== ${label}\n${t.replace(/\x1b\[[0-9;]*m/g, '')}`);
