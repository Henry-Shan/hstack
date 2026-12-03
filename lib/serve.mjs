// The viewer's server: the journeys of one checkout, as a page that follows
// them, served to this machine and to nothing else.
//
// What it is careful about, since it is a web server on a developer's machine:
//
//   - It listens on 127.0.0.1 only, and answers only requests addressed to
//     that name — a page elsewhere that points a hostname of its own at this
//     machine gets nothing.
//   - Every address begins with a token made at random. Another program here,
//     or a page in the same browser, cannot guess where the journeys are.
//   - It serves a fixed set of things. A picture is asked for by a name the
//     server made up; no path in a request is ever opened.
//   - It reads. Nothing a browser sends changes anything but `stop`.
//   - It ends by itself when nobody has looked for a while.

import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';

import { MIME, PAGE, SCRIPT, STYLE, viewData } from './view.mjs';

/** Where a running viewer says how to reach it: beside hstack's other state. */
export const VIEWER = 'viewer.json';

const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const NEVER_STORED = { 'Cache-Control': 'no-store' };

export function readViewer(dir) {
  try {
    const was = JSON.parse(readFileSync(join(dir, VIEWER), 'utf8'));
    return typeof was.port === 'number' && /^[0-9a-f]{32}$/.test(was.token) ? was : null;
  } catch { return null; }
}

export const viewerUrl = ({ port, token }) => `http://127.0.0.1:${port}/${token}/`;

/**
 * Serve the journeys `read()` returns — `{ journeys, title, run }`, read
 * again whenever a file in `watch` has changed — until `idleMs` have passed
 * with no page open.
 *
 * A viewer that ran here before left its port and token behind: they are
 * used again when they can be, so that a page left open in a browser finds
 * the new server at the address it already has and carries on by itself.
 */
export function serve({ dir, read, watch = [], port, token, idleMs = 30 * 60_000, pollMs = 400 }) {
  const was = readViewer(dir);
  const secret = token || was?.token || randomBytes(16).toString('hex');
  const wanted = port ?? was?.port ?? 0;

  const pictures = new Map();
  const pages = new Set();
  let held = { stamp: null, rev: '', body: '{}' };
  let touched = Date.now();
  let timers = [];
  let done;
  const closed = new Promise((resolve) => { done = resolve; });

  const stamp = () => watch.map((file) => { try { const is = statSync(file); return `${is.mtimeMs}:${is.size}`; } catch { return '-'; } }).join('|');

  /** The journeys as they stand, read again only when something was written. */
  const now = () => {
    const at = stamp();
    if (at === held.stamp) return held;
    let seen = { journeys: [], title: '', run: '' };
    try { seen = read() || seen; } catch { /* a journal half written: the next look reads it whole */ }
    const { data, files } = viewData(seen);
    for (const [id, file] of files) { pictures.delete(id); pictures.set(id, file); }
    // Pictures of runs long past are let go; the newest are the last put in.
    while (pictures.size > 4000) pictures.delete(pictures.keys().next().value);
    const rev = createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 12);
    held = { stamp: at, rev, body: JSON.stringify({ ...data, rev }) };
    return held;
  };

  const tell = () => {
    const before = held.rev;
    const { rev } = now();
    if (rev !== before) for (const page of pages) page.write(`data: ${rev}\n\n`);
  };

  const server = createServer((req, res) => {
    const send = (status, type, body, headers = NEVER_STORED) => {
      res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...headers });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const { port: listening } = server.address();
    if (req.headers.host !== `127.0.0.1:${listening}` && req.headers.host !== `localhost:${listening}`) return send(403, 'text/plain', 'not for this address');
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'text/plain', 'read only');
    let path;
    try { path = new URL(req.url, 'http://127.0.0.1').pathname; } catch { return send(404, 'text/plain', 'nothing here'); }
    if (!path.startsWith(`/${secret}/`)) return send(404, 'text/plain', 'nothing here');
    const what = path.slice(secret.length + 2);
    touched = Date.now();

    if (what === '') return send(200, 'text/html; charset=utf-8', PAGE, { ...NEVER_STORED, 'Content-Security-Policy': POLICY });
    if (what === 'app.css') return send(200, 'text/css; charset=utf-8', STYLE);
    if (what === 'app.js') return send(200, 'text/javascript; charset=utf-8', SCRIPT);
    if (what === 'data') return send(200, 'application/json; charset=utf-8', now().body);
    if (what === 'ping') return send(200, 'text/plain', `hstack ${process.pid}`);
    if (what === 'stop') { send(200, 'text/plain', 'stopping'); return void close(); }

    if (what === 'events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      // The revision held now, at once: a page that was cut off learns from
      // it whether it missed anything.
      res.write(`retry: 1000\n\ndata: ${now().rev}\n\n`);
      pages.add(res);
      req.on('close', () => { pages.delete(res); touched = Date.now(); });
      return undefined;
    }

    const picture = /^img\/([0-9a-f]{16})$/.exec(what);
    const file = picture && (now(), pictures.get(picture[1]));
    if (file && existsSync(file)) {
      res.writeHead(200, { 'Content-Type': MIME[extname(file).toLowerCase()], 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=31536000, immutable' });
      if (req.method === 'HEAD') return void res.end();
      return void createReadStream(file).on('error', () => res.destroy()).pipe(res);
    }
    return send(404, 'text/plain', 'nothing here');
  });

  function close() {
    for (const t of timers) clearInterval(t);
    timers = [];
    for (const page of pages) page.end();
    pages.clear();
    // Only its own note: another viewer may have started here since. The
    // address is left in it, with nobody's name on it: the next viewer here
    // takes the same one, and a page still open finds it again by itself.
    const noted = readViewer(dir);
    if (noted && noted.pid === process.pid && existsSync(dir)) writeFileSync(join(dir, VIEWER), JSON.stringify({ port: noted.port, token: noted.token }), { mode: 0o600 });
    server.close(() => done());
    server.closeAllConnections?.();
  }

  return new Promise((resolve, reject) => {
    const listen = (at) => {
      server.once('error', (err) => {
        // The port from last time is taken: any other will do.
        if (err.code === 'EADDRINUSE' && at !== 0) return listen(0);
        return reject(err);
      });
      server.listen(at, '127.0.0.1', () => {
        server.removeAllListeners('error');
        const here = { port: server.address().port, token: secret, pid: process.pid };
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, VIEWER), JSON.stringify(here), { mode: 0o600 });
        timers = [
          setInterval(() => { if (pages.size) tell(); }, pollMs),
          // A page with nothing to hear would be dropped by what lies between.
          setInterval(() => { for (const page of pages) page.write(': still here\n\n'); }, 20_000),
          setInterval(() => {
            const noted = readViewer(dir);
            const isReplaced = !noted || noted.pid !== process.pid;
            if (!existsSync(dir) || (pages.size === 0 && (isReplaced || Date.now() - touched > idleMs))) close();
          }, Math.max(50, Math.min(15_000, idleMs / 2))),
        ];
        for (const t of timers) t.unref();
        resolve({ ...here, url: viewerUrl(here), close, closed });
      });
    };
    listen(wanted);
  });
}

/** Whether the viewer a note names is there, and is a viewer. */
export async function isUp(noted, ms = 800) {
  if (!noted) return false;
  try {
    const answer = await fetch(`${viewerUrl(noted)}ping`, { signal: AbortSignal.timeout(ms) });
    return answer.ok && (await answer.text()).startsWith('hstack ');
  } catch { return false; }
}
