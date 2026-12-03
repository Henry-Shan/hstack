// Plain-terminal output, for when hstack is run as a command rather than drawn
// in the pane. The rules are the ones in UI.md: a row per named check, a symbol
// with every colour, the failure and the verdict last, and nothing animated.

const SYMBOL = { passed: '✓', failed: '✗', known: '~', skipped: '–' };

export function painter(stream, { color } = {}) {
  // Colour only for a person at a terminal. Each stream is asked separately:
  // stdout piped into a file while stderr is a TTY is the ordinary case.
  const on = color ?? Boolean(stream.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb');
  const wrap = (code) => (text) => (on ? `\x1b[${code}m${text}\x1b[0m` : text);
  return { green: wrap(32), red: wrap(31), yellow: wrap(33), dim: wrap(2), bold: wrap(1) };
}

export function seconds(ms) {
  return ms < 950 ? `${(ms / 1000).toFixed(1)}s` : ms < 60000 ? `${(ms / 1000).toFixed(ms < 9950 ? 1 : 0)}s` : `${Math.floor(ms / 60000)}m${String(Math.round((ms % 60000) / 1000)).padStart(2, '0')}s`;
}

/** One finished check: `✓ lint  1.2s`. */
export function row(check, paint, width = 0) {
  const mark = SYMBOL[check.state] || '·';
  const tint = { passed: paint.green, failed: paint.red, known: paint.yellow }[check.state] || paint.dim;
  const note = check.state === 'known' ? paint.dim('  already failing before this turn') : '';
  const summary = check.summary ? paint.dim(`  ${check.summary}`) : '';
  return `${tint(mark)} ${check.name.padEnd(width)}  ${paint.dim(seconds(check.ms || 0))}${summary}${note}`;
}

/** The last line: what happened, in one sentence. */
export function verdict(result, paint) {
  const n = result.checks.length;
  if (!n) return paint.dim(`– nothing to check${result.reason ? `: ${result.reason}` : ''}`);
  const known = result.known?.length ? paint.dim(` · already failing before this turn: ${result.known.join(', ')}`) : '';
  const passed = result.checks.filter((c) => c.state === 'passed').length;
  if (result.ok) return `${paint.green('✓')} ${passed} check${passed === 1 ? '' : 's'} passed  ${paint.dim(seconds(result.ms))}${known}`;
  return `${paint.red('✗')} ${result.failed.length} of ${n} check${n === 1 ? '' : 's'} failed: ${result.failed.join(', ')}${known}`;
}

const MARK = { passed: '✓', failed: '✗', timedOut: '✗', interrupted: '✗', skipped: '–', running: '›' };

/**
 * A Playwright run as text: every test, and the steps of the ones that
 * failed. A passing journey is one line here; the pane is where its steps are
 * worth the room.
 */
export function journeyLines(journey, paint) {
  const lines = [];
  for (const t of journey.tests) {
    const bad = t.status !== 'passed' && t.status !== 'skipped';
    const tint = t.status === 'passed' ? paint.green : bad ? paint.red : paint.dim;
    lines.push(`    ${tint(MARK[t.status] || '·')} ${t.title}  ${paint.dim(seconds(t.ms || 0))}`);
    if (!bad) continue;
    for (const s of t.steps.slice(-12)) {
      const stepTint = s.status === 'failed' ? paint.red : paint.dim;
      lines.push(`        ${stepTint(MARK[s.status] || '·')} ${'  '.repeat(s.depth)}${s.title}${s.error ? paint.red(` — ${s.error}`) : ''}`);
    }
    if (t.screen) lines.push(paint.dim(`        screen: ${t.screen}`));
  }
  return lines;
}

/** Everything after the rows: what could not run, the failures' output, the verdict. */
export function epilogue(result, paint) {
  const lines = [];
  for (const u of result.unavailable || []) lines.push(paint.dim(`– ${u.name}  ${u.why}`));
  for (const n of result.notes || []) lines.push(paint.dim(`  note: ${n}`));
  for (const c of result.checks.filter((x) => x.journey)) {
    lines.push('', `${c.state === 'failed' ? paint.red('✗') : paint.green('✓')} ${paint.bold(c.name)}  ${paint.dim(c.journey.summary)}`);
    lines.push(...journeyLines(c.journey, paint));
  }
  for (const c of result.checks.filter((x) => x.state === 'failed' && !x.journey)) {
    lines.push('', `${paint.red('✗')} ${paint.bold(c.name)}  ${paint.dim(c.source || '')}`);
    for (const l of c.tail) lines.push(`    ${l}`);
  }
  if (lines.length) lines.push('');
  lines.push(verdict(result, paint));
  return lines.join('\n');
}

/** `hstack list`: every check, the command behind it, and why it exists. */
export function listing(p, paint) {
  const lines = [];
  const width = Math.max(4, ...p.checks.map((c) => c.name.length), ...p.unavailable.map((u) => u.name.length));
  const command = (c) => (c.builtin ? '(built in)' : c.argv.map((a) => a.replace(p.root + '/', '')).join(' '));
  if (!p.checks.length && !p.unavailable.length) lines.push(paint.dim('No checks found. Add some under "checks" in .hstack.json.'));
  for (const c of p.checks) {
    const where = c.cwd && c.cwd !== '.' ? paint.dim(`  in ${c.cwd}`) : '';
    lines.push(`${p.selected.includes(c.name) ? paint.green('●') : paint.dim('○')} ${c.name.padEnd(width)}  ${command(c)}${where}`);
    lines.push(paint.dim(`  ${' '.repeat(width)}  from ${c.source}`));
  }
  for (const u of p.unavailable) lines.push(paint.dim(`– ${u.name.padEnd(width)}  ${u.why}`));
  for (const n of p.notes) lines.push(paint.dim(`  note: ${n}`));
  lines.push('');
  if (p.checks.length) {
    lines.push(paint.dim(p.selected.length
      ? `● would run now, for the ${p.changed.length} file${p.changed.length === 1 ? '' : 's'} this branch has changed`
      : `Nothing would run now: ${p.reason || 'no check is in scope'}. --all runs everything.`));
  }
  if (p.gateOff) lines.push(paint.dim('The gate is switched off in .hstack.json.'));
  else if (p.paused) lines.push('The gate is paused here. `hstack resume` turns it back on.');
  return lines.join('\n');
}
