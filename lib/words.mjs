// Put one line of a Playwright test into the words a person would use for it.
//
// The pane is read by someone who wants to know what the browser did, not how
// the test spelled it: `page.getByRole('button', { name: 'Save' }).click()` is
// `click "Save"`. A quoted word is text the test wrote out; a bare one is the
// name of a value it computed, because that is all the source line knows.
//
// Only what can be said truthfully is said. A line this does not understand
// comes back as null, and is shown as it was written.

const OPEN = '([{';
const CLOSE = ')]}';

/** Split on a separator that is not inside quotes or brackets. */
function split(text, sep) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"' || c === '`') quote = c;
    else if (OPEN.includes(c)) depth += 1;
    else if (CLOSE.includes(c)) depth -= 1;
    else if (c === sep && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (quote || depth !== 0) return null;
  parts.push(text.slice(start));
  return parts.map((p) => p.trim());
}

/** Where the bracket opened at `open` closes; -1 when it never does. */
function closing(text, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"' || c === '`') quote = c;
    else if (OPEN.includes(c)) depth += 1;
    else if (CLOSE.includes(c)) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** `a.b(c).d()` as [{name:'a'}, {name:'b', args:'c'}, {name:'d', args:''}]; null if it is not that simple. */
function chain(text) {
  const parts = split(text, '.');
  if (!parts) return null;
  const segs = [];
  for (const part of parts) {
    const m = /^([A-Za-z_$][\w$]*)(?:\(([\s\S]*)\))?$/.exec(part);
    if (!m) return null;
    if (m[2] !== undefined && closing(part, m[1].length) !== part.length - 1) return null;
    segs.push({ name: m[1], args: m[2] === undefined ? null : m[2].trim() });
  }
  return segs;
}

/** The text of a string written out in the source, or null for anything computed. */
function literal(src) {
  const s = (src || '').trim();
  const q = s[0];
  if (q !== "'" && q !== '"' && q !== '`') return null;
  for (let i = 1; i < s.length; i += 1) {
    if (s[i] === '\\') i += 1;
    else if (s[i] === q) {
      if (i !== s.length - 1) return null;
      const body = s.slice(1, -1);
      if (q === '`' && body.includes('${')) return null;
      return body.replace(/\\(['"`\\])/g, '$1');
    }
  }
  return null;
}

const short = (s, max = 48) => {
  const one = String(s).replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

/** A computed value, as written — a template's `${id}` reading as `{id}`. */
const computed = (src) => short(String(src || '').trim().replace(/^`([\s\S]*)`$/, '$1').replace(/\$\{/g, '{'));

/** A value as it reads in a sentence: "Save" when written out, `name` when computed. */
function say(src) {
  const text = literal(src);
  return text !== null ? `"${short(text)}"` : computed(src);
}

/** The same without the quotes: an address, a key, a number. */
function bare(src) {
  const text = literal(src);
  return text !== null ? short(text) : computed(src);
}

/** `{ name: 'Save', exact: true }` → the source of one of its values. */
function option(src, key) {
  const s = (src || '').trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return null;
  for (const pair of split(s.slice(1, -1), ',') || []) {
    const at = pair.indexOf(':');
    if (at > 0 && pair.slice(0, at).trim().replace(/^['"]|['"]$/g, '') === key) return pair.slice(at + 1).trim();
  }
  return null;
}

const LOCATORS = new Set(['getByRole', 'getByText', 'getByLabel', 'getByPlaceholder', 'getByTestId', 'getByTitle', 'getByAltText', 'locator']);

function one(seg) {
  const a = split(seg.args, ',') || [];
  if (!a[0]) return null;
  switch (seg.name) {
    case 'getByRole': {
      const name = option(a[1], 'name');
      return name ? say(name) : `the ${bare(a[0])}`;
    }
    case 'getByTestId': return `[${bare(a[0])}]`;
    case 'locator': return bare(a[0]);
    default: return say(a[0]);
  }
}

/** What a locator chain points at: `"Delete" in "Reagents"`. */
function target(segs) {
  const found = [];
  for (const s of segs) {
    if (!LOCATORS.has(s.name) || s.args === null) continue;
    const said = one(s);
    if (said === null) return null;
    found.push(said);
  }
  if (!found.length) return null;
  const which = segs.some((s) => s.name === 'first') ? 'the first ' : segs.some((s) => s.name === 'last') ? 'the last ' : '';
  const last = found[found.length - 1];
  return `${which}${last}${found.length > 1 ? ` in ${found[found.length - 2]}` : ''}`;
}

const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head']);

function action(text) {
  const segs = chain(text);
  if (!segs || segs.length < 2) return null;
  const last = segs[segs.length - 1];
  if (last.args === null) return null;
  const a = split(last.args, ',') || [];
  const before = segs.slice(0, -1);
  const owner = before[before.length - 1].name;

  if (owner === 'keyboard') {
    if (last.name === 'press') return `press ${bare(a[0])}`;
    if (last.name === 'type' || last.name === 'insertText') return `type ${say(a[0])}`;
    return null;
  }
  if (owner === 'request' && METHODS.has(last.name)) return `${last.name.toUpperCase()} ${bare(a[0])}`;

  const t = target(before);
  if (t !== null) {
    switch (last.name) {
      case 'click': return `click ${t}`;
      case 'dblclick': return `double-click ${t}`;
      case 'tap': return `tap ${t}`;
      case 'fill': return literal(a[0]) !== null ? `fill ${t} with ${say(a[0])}` : `fill ${t}`;
      case 'clear': return `clear ${t}`;
      case 'type':
      case 'pressSequentially': return `type into ${t}`;
      case 'press': return `press ${bare(a[0])} in ${t}`;
      case 'check': return `check ${t}`;
      case 'uncheck': return `uncheck ${t}`;
      case 'selectOption': return `choose ${say(a[0])} in ${t}`;
      case 'hover': return `hover over ${t}`;
      case 'focus': return `focus ${t}`;
      case 'setInputFiles': return `attach a file to ${t}`;
      case 'scrollIntoViewIfNeeded': return `scroll to ${t}`;
      case 'waitFor': return `wait for ${t}`;
      default: return null;
    }
  }

  if (owner !== 'page') return null;
  switch (last.name) {
    case 'goto': return `go to ${bare(a[0])}`;
    case 'reload': return 'reload the page';
    case 'goBack': return 'go back';
    case 'goForward': return 'go forward';
    case 'waitForURL': return `wait for the address ${bare(a[0])}`;
    case 'waitForLoadState': return 'wait for the page to load';
    case 'waitForTimeout': return `wait ${bare(a[0])}ms`;
    case 'waitForResponse': return 'wait for a response';
    case 'waitForRequest': return 'wait for a request';
    case 'screenshot': return 'take a screenshot';
    case 'evaluate':
    case 'evaluateHandle': return 'run a script in the page';
    // The older spelling, with the selector as the first argument.
    case 'click': return a[0] ? `click ${bare(a[0])}` : null;
    case 'fill': return a[0] ? `fill ${bare(a[0])}` : null;
    case 'check': return a[0] ? `check ${bare(a[0])}` : null;
    case 'hover': return a[0] ? `hover over ${bare(a[0])}` : null;
    case 'press': return a[1] ? `press ${bare(a[1])} in ${bare(a[0])}` : null;
    default: return null;
  }
}

function expectation(text) {
  const head = /^expect(?:\.soft)?\(/.exec(text);
  if (!head) return null;
  const open = head[0].length - 1;
  const close = closing(text, open);
  if (close < 0) return null;
  const inner = split(text.slice(open + 1, close), ',');
  const rest = chain(text.slice(close + 1).replace(/^\./, ''));
  if (!inner || !inner[0] || !rest) return null;
  const not = rest[0].name === 'not' && rest[0].args === null;
  const matcher = rest[not ? 1 : 0];
  if (!matcher || matcher.args === null || rest.length !== (not ? 2 : 1)) return null;
  const a = split(matcher.args, ',') || [];
  const subject = inner[0].replace(/^await\s+/, '');
  const pick = (yes, no) => (not ? no : yes);

  if (/(^|\.)page$/.test(subject)) {
    if (matcher.name === 'toHaveURL') return pick(`the address is ${bare(a[0])}`, `the address is not ${bare(a[0])}`);
    if (matcher.name === 'toHaveTitle') return pick(`the page title is ${say(a[0])}`, `the page title is not ${say(a[0])}`);
    return null;
  }

  const segs = chain(subject);
  const t = segs ? target(segs) : null;
  if (t !== null) {
    switch (matcher.name) {
      case 'toBeVisible': return pick(`see ${t}`, `${t} is not shown`);
      case 'toBeHidden': return pick(`${t} is gone`, `see ${t}`);
      case 'toBeAttached': return pick(`${t} is on the page`, `${t} is not on the page`);
      case 'toHaveText': return pick(`${t} reads ${say(a[0])}`, `${t} does not read ${say(a[0])}`);
      case 'toContainText': return pick(`${t} contains ${say(a[0])}`, `${t} does not contain ${say(a[0])}`);
      case 'toHaveValue': return pick(`${t} holds ${say(a[0])}`, `${t} does not hold ${say(a[0])}`);
      case 'toHaveCount': return pick(bare(a[0]) === '0' ? `no ${t}` : `${bare(a[0])} × ${t}`, `not ${bare(a[0])} × ${t}`);
      case 'toBeEnabled': return pick(`${t} is enabled`, `${t} is disabled`);
      case 'toBeDisabled': return pick(`${t} is disabled`, `${t} is enabled`);
      case 'toBeChecked': return pick(`${t} is checked`, `${t} is not checked`);
      case 'toBeFocused': return pick(`${t} has the focus`, `${t} does not have the focus`);
      case 'toBeEmpty': return pick(`${t} is empty`, `${t} is not empty`);
      case 'toBeEditable': return pick(`${t} can be edited`, `${t} cannot be edited`);
      case 'toBeInViewport': return pick(`${t} is in view`, `${t} is out of view`);
      case 'toHaveAttribute': return pick(`${t} has ${bare(a[0])}${a[1] ? ` = ${say(a[1])}` : ''}`, `${t} does not have ${bare(a[0])}${a[1] ? ` = ${say(a[1])}` : ''}`);
      default: return null;
    }
  }

  // A plain value, not something on the page: `response.status()`, `items`.
  const s = short(subject, 40);
  const v = a[0] ? short(a[0], 40) : '';
  switch (matcher.name) {
    case 'toBe':
    case 'toEqual':
    case 'toStrictEqual': return pick(`${s} is ${v}`, `${s} is not ${v}`);
    case 'toContain':
    case 'toContainEqual': return pick(`${s} contains ${v}`, `${s} does not contain ${v}`);
    case 'toHaveLength': return pick(`${s} has ${v} item${v === '1' ? '' : 's'}`, `${s} does not have ${v} items`);
    case 'toMatch':
    case 'toMatchObject': return pick(`${s} matches ${v}`, `${s} does not match ${v}`);
    case 'toBeGreaterThan': return pick(`${s} > ${v}`, `${s} ≤ ${v}`);
    case 'toBeGreaterThanOrEqual': return pick(`${s} ≥ ${v}`, `${s} < ${v}`);
    case 'toBeLessThan': return pick(`${s} < ${v}`, `${s} ≥ ${v}`);
    case 'toBeLessThanOrEqual': return pick(`${s} ≤ ${v}`, `${s} > ${v}`);
    case 'toBeTruthy': return pick(`${s} is set`, `${s} is not set`);
    case 'toBeFalsy': return pick(`${s} is not set`, `${s} is set`);
    case 'toBeNull': return pick(`${s} is null`, `${s} is not null`);
    case 'toBeDefined': return pick(`${s} is defined`, `${s} is not defined`);
    case 'toBeUndefined': return pick(`${s} is not defined`, `${s} is defined`);
    default: return null;
  }
}

/** One source line in plain words, or null when it cannot be said for certain. */
export function plain(line) {
  let text = String(line || '').trim().replace(/;\s*$/, '');
  text = text.replace(/^(?:const|let|var)\s+[\w$]+\s*=\s*/, '').replace(/^return\s+/, '').replace(/^await\s+/, '').trim();
  if (!/^[A-Za-z_$][\w$]*[.(]/.test(text) || !text.endsWith(')')) return null;
  try {
    return (text.startsWith('expect(') || text.startsWith('expect.soft(') ? expectation(text) : action(text)) || null;
  } catch {
    return null;
  }
}

/**
 * How a step reads in the pane.
 *
 * A step is one of three things: a line of the test (put into words), a claim
 * the fixture made on a channel — `api: POST /api/items → 201` — which is
 * words already and loses only its tag, or plumbing. Plumbing is `quiet`: when
 * it passed it is not worth a line, and when it failed it is shown like any
 * other step.
 */
export function describe(title) {
  const tagged = /^(ui|api|data|cleanup): (.+)$/.exec(String(title || ''));
  if (tagged) {
    const [, tag, rest] = tagged;
    // The screenshot is shown as the screenshot, cleanup is not about the
    // feature, and "a POST … was sent" is said again, with its status, by the
    // line that follows it.
    const quiet = tag === 'cleanup' || (tag === 'ui' && /^final screen\b/.test(rest)) || (tag === 'api' && /\bwas sent$/.test(rest));
    return { words: tag === 'cleanup' ? `clean up: ${rest}` : rest, ...(quiet ? { quiet: true } : {}) };
  }
  const words = plain(title);
  return words === null ? {} : { words };
}
