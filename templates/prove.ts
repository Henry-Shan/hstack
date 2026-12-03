/**
 * Three-channel verification, as a Playwright fixture.
 *
 * A browser assertion alone cannot tell you a change worked. An optimistic row
 * renders before the save returns, so the screen can be right while the POST
 * 500s and nothing persists. Equally, a 201 can come back while nothing was
 * stored, and a record can land and never appear on screen. Each of those is
 * invisible to two of the three observers and obvious to the third, so a
 * journey asserts on all three:
 *
 *   ui     what the user sees          Playwright's `page`
 *   api    what went over the wire     every response, with method and status
 *   data   what actually landed        read back, not through the page
 *
 * The data channel reads through the product's own API rather than the
 * database. That needs no new credential and behaves the same on a laptop and
 * in CI. Its limit is worth stating: a bug where the API lies the same way on
 * write and on read survives this check.
 *
 * It signs in as nobody. Reads reuse whatever the app itself just used — the
 * browser's cookies, and the Authorization header of the app's own most recent
 * call — so there is no second login to configure or to drift.
 *
 * Copied into your project by hstack; it is yours to edit.
 */

import { test as base, expect, type APIResponse, type CDPSession, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Every record a journey creates carries this, so strays are recognisable. */
export const DISPOSABLE_PREFIX = '__e2e_disposable_';
export const disposable = (label: string) => `${DISPOSABLE_PREFIX}${label}_${randomUUID().slice(0, 8)}`;

/** A URL without its origin: what is worth reading in a report. */
const pathOf = (url: string) => { try { const u = new URL(url); return u.pathname + u.search; } catch { return url; } };

// ─────────────────────────────────────────────────────────── channel: api

export interface SeenCall {
  method: string;
  url: string;
  status: number;
  /** Request headers worth replaying: how the app identified itself. */
  headers: Record<string, string>;
}

/** Headers the data channel copies from the app's own calls, beside Authorization. */
const FORWARD = (process.env.PROVE_FORWARD_HEADERS || '')
  .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);

/** One thing a journey asserted about the wire, kept for the record of the run. */
export interface AssertedCall {
  method: string;
  pattern: string;
  expected: number;
  /** The status that came back, or null when no such call was sent at all. */
  actual: number | null;
  url?: string;
  ok: boolean;
}

export class ApiRecorder {
  readonly calls: SeenCall[] = [];
  /** What was asserted, pass or fail — the pane shows these beside the steps. */
  readonly asserted: AssertedCall[] = [];
  noServerErrors: boolean | null = null;

  constructor(private readonly page: Page) {
    page.on('response', (r) => {
      const req = r.request();
      const sent = req.headers();
      const headers: Record<string, string> = {};
      for (const name of ['authorization', ...FORWARD]) if (sent[name]) headers[name] = sent[name];
      this.calls.push({ method: req.method(), url: req.url(), status: r.status(), headers });
    });
  }

  /** Calls matching a method and a URL pattern, newest last. */
  matching(method: string, pattern: RegExp): SeenCall[] {
    return this.calls.filter((c) => c.method === method && pattern.test(c.url));
  }

  /**
   * Assert at least one matching call, and that the last one had this status.
   *
   * Waits for the call to land, up to `timeout`. A journey usually asserts
   * right after the click that causes the request, and a check that only
   * looked at what had already come back would race the response: it reported
   * "no POST was sent" for a POST that answered 500 a moment later, which is
   * the wrong failure and hides the real one.
   */
  async expectCall(method: string, pattern: RegExp, status = 200, { timeout = 5000 } = {}): Promise<SeenCall> {
    const deadline = Date.now() + timeout;
    while (!this.matching(method, pattern).length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    const hits = this.matching(method, pattern);
    const last = hits[hits.length - 1];
    // Recorded before it is asserted, so a failure is in the record too.
    this.asserted.push({
      method, pattern: pattern.source, expected: status,
      actual: last ? last.status : null, url: last?.url, ok: Boolean(last) && last.status === status,
    });
    // The messages double as the step's name in a report, so they are written
    // to read true when the assertion passes: "api: POST /items → 201".
    expect(hits, `api: a ${method} matching ${pattern} was sent`).not.toHaveLength(0);
    expect(last.status, `api: ${method} ${pathOf(last.url)} → ${status}`).toBe(status);
    return last;
  }

  /**
   * No server error fired during the journey. Worth asserting on its own: a
   * screen can look right while a background call fails, and that failure is
   * the one that bites the next user.
   */
  expectNoServerErrors(): void {
    const bad = this.calls.filter((c) => c.status >= 500);
    this.noServerErrors = bad.length === 0;
    expect(bad.map((c) => `${c.status} ${c.method} ${c.url}`), 'api: no call answered with a server error').toEqual([]);
  }

  /** How the app last identified itself to this origin, for the data channel to reuse. */
  identityFor(origin: string): Record<string, string> {
    for (let i = this.calls.length - 1; i >= 0; i -= 1) {
      const c = this.calls[i];
      if (c.url.startsWith(origin) && Object.keys(c.headers).length) return c.headers;
    }
    return {};
  }
}

// ────────────────────────────────────────────────────────── channel: data

export interface Read<T = unknown> {
  status: number;
  ok: boolean;
  body: T;
}

export class DataReader {
  private readonly undo: Array<{ what: string; run: () => Promise<void> }> = [];
  /** Every read-back the journey made, with the status it got. */
  readonly reads: Array<{ method: string; path: string; status: number }> = [];
  /** Every "this should be stored" the journey asserted, pass or fail. */
  readonly stored: Array<{ path: string; status: number; ok: boolean }> = [];
  private cleaning = false;

  constructor(private readonly page: Page, private readonly api: ApiRecorder) {}

  private async send<T>(method: string, path: string, body?: unknown): Promise<Read<T>> {
    // Relative paths resolve against the page, so a journey reads from the
    // same API the app in front of it is talking to.
    const url = new URL(path, this.page.url()).toString();
    const res: APIResponse = await this.page.request.fetch(url, {
      method,
      headers: { accept: 'application/json', ...this.api.identityFor(new URL(url).origin) },
      ...(body !== undefined ? { data: body } : {}),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try { parsed = JSON.parse(text); } catch { /* not JSON: keep the text */ }
    // Teardown's own requests are housekeeping, not evidence.
    if (!this.cleaning) this.reads.push({ method, path, status: res.status() });
    return { status: res.status(), ok: res.ok(), body: parsed as T };
  }

  /** Read a record back through the API, independently of what the page drew. */
  get<T = unknown>(path: string): Promise<Read<T>> {
    return this.send<T>('GET', path);
  }

  /** Read it back and fail, naming the status, if it is not there. */
  async expectStored<T = unknown>(path: string): Promise<T> {
    const res = await this.get<T>(path);
    this.stored.push({ path, status: res.status, ok: res.status === 200 });
    expect(res.status, `data: ${path} is stored`).toBe(200);
    return res.body;
  }

  /** Create a record directly, for a journey that needs one without driving the UI. */
  post<T = unknown>(path: string, body: unknown): Promise<Read<T>> {
    return this.send<T>('POST', path, body);
  }

  delete(path: string): Promise<Read> {
    return this.send('DELETE', path);
  }

  /**
   * Say how to remove something this journey created. Runs at teardown,
   * newest first, whether or not the test passed.
   *
   * `gone` is the check that the removal worked. It is not optional in spirit:
   * a cleanup that deletes by the wrong id deletes nothing, raises nothing,
   * and leaves a row behind on every run while reporting success. Checking is
   * the only thing that distinguishes a clean sweep from a broken one.
   */
  track(what: string, remove: () => Promise<unknown>, gone?: () => Promise<boolean>): void {
    this.undo.push({
      what,
      run: async () => {
        await remove();
        if (gone && !(await gone())) throw new Error(`cleanup of ${what} ran but it is still there`);
      },
    });
  }

  /** Shorthand: DELETE this path at teardown, and confirm a GET of it then 404s. */
  trackDelete(path: string): void {
    this.track(path, () => this.delete(path), async () => (await this.get(path)).status === 404);
  }

  /** How many removals are waiting for teardown. */
  get pending(): number {
    return this.undo.length;
  }

  /** Run every tracked removal. Returns how many ran; throws naming any that failed. */
  async cleanup(): Promise<number> {
    const failed: string[] = [];
    let ran = 0;
    this.cleaning = true;
    while (this.undo.length) {
      const step = this.undo.pop()!;
      try { await step.run(); ran += 1; } catch (err) { failed.push(`${step.what}: ${(err as Error).message}`); }
    }
    this.cleaning = false;
    if (failed.length) throw new Error(`cleanup left ${failed.length} thing(s) behind — ${failed.join('; ')}`);
    return ran;
  }
}

// ──────────────────────────────────────────────────────────── the fixture

// The second fixture argument is named `provide`, not Playwright's
// conventional `use`. The parameter is positional so the name is free, and
// `use` trips react-hooks/rules-of-hooks in projects that lint their tests.
/**
 * The film: what the page looked like as the journey went.
 *
 * A final screenshot shows where a journey ended. It does not show the dialog
 * that opened and closed on the way, or what the page looked like at the step
 * that failed. So the browser is asked for a frame whenever the picture
 * changes, and each is kept with the time it arrived; hstack matches frames to
 * steps by those times, and its viewer shows the screen at any step.
 *
 * Watching costs the journey nothing it can see: the frames are pushed by the
 * browser's compositor, not asked for between actions. That is a Chromium
 * facility, so in other browsers there is no film and the final screen stands
 * alone. Nothing here can fail a test.
 */
class Film {
  readonly frames: { at: number; file: string }[] = [];
  private session: CDPSession | undefined;
  private gap = 0;
  private count = 0;

  constructor(private readonly dir: string) {}

  async start(page: Page): Promise<void> {
    try {
      const session = await page.context().newCDPSession(page);
      this.session = session;
      session.on('Page.screencastFrame', (frame) => {
        session.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
        this.keep(frame.data);
      });
      // At the page's own size: the frames are looked at in a browser, where
      // a small one scaled up is a blur.
      await session.send('Page.startScreencast', { format: 'jpeg', quality: 82, maxWidth: 1920, maxHeight: 1920, everyNthFrame: 1 });
    } catch { /* not Chromium, or no page yet */ }
  }

  private keep(data: string): void {
    const at = Date.now();
    const last = this.frames[this.frames.length - 1];
    if (last && at - last.at < this.gap) return;
    try {
      mkdirSync(this.dir, { recursive: true });
      const file = join(this.dir, `frame-${String((this.count += 1)).padStart(4, '0')}.jpg`);
      writeFileSync(file, Buffer.from(data, 'base64'));
      this.frames.push({ at, file });
      // Every frame is kept at first: a quick journey is over in a few of
      // them. A long one thins its own film rather than losing its ending: at
      // the limit, every other frame goes and the spacing doubles.
      if (this.frames.length > 120) {
        const dropped = this.frames.filter((_, i) => i % 2 === 1);
        for (const f of dropped) { try { unlinkSync(f.file); } catch { /* already gone */ } }
        const kept = this.frames.filter((_, i) => i % 2 === 0);
        this.frames.length = 0;
        this.frames.push(...kept);
        this.gap = Math.max(40, this.gap * 2);
      }
    } catch { /* a film is not worth a failed run */ }
  }

  async stop(): Promise<void> {
    try { await this.session?.send('Page.stopScreencast'); } catch { /* the page may be gone */ }
    try { await this.session?.detach(); } catch { /* likewise */ }
  }
}

export const test = base.extend<{ api: ApiRecorder; data: DataReader; proof: void }>({
  api: async ({ page }, provide) => {
    await provide(new ApiRecorder(page));
  },
  data: async ({ page, api }, provide) => {
    const data = new DataReader(page, api);
    await provide(data);
    // Named, so the report shows that cleanup happened and whether it worked.
    if (data.pending) await base.step('cleanup: remove what this journey created', () => data.cleanup());
  },
  // The record of the run: what the screen looked like at the end, and what
  // each channel saw and asserted. Attached to every test, pass or fail, so a
  // green journey can be looked at rather than taken on trust. It depends on
  // `api` and `data`, so it is torn down before them — the screenshot is taken
  // before cleanup removes what the journey made.
  proof: [async ({ page, api, data }, provide, testInfo) => {
    const film = new Film(testInfo.outputPath('hstack-film'));
    await film.start(page);
    await provide();
    await film.stop();
    try {
      const shot = testInfo.outputPath('hstack-screen.png');
      await base.step('ui: final screen captured', () => page.screenshot({ path: shot }));
      await testInfo.attach('hstack-screen', { path: shot, contentType: 'image/png' });
    } catch { /* the page may already be gone; the rest of the record still stands */ }
    if (film.frames.length) await testInfo.attach('hstack-film', { contentType: 'application/json', body: JSON.stringify(film.frames) });
    await testInfo.attach('hstack-proof', {
      contentType: 'application/json',
      body: JSON.stringify({
        api: {
          calls: api.calls.length,
          serverErrors: api.calls.filter((c) => c.status >= 500).length,
          noServerErrorsAsserted: api.noServerErrors,
          asserted: api.asserted.map((a) => ({ ...a, url: a.url ? pathOf(a.url) : undefined })),
        },
        data: { reads: data.reads, stored: data.stored },
      }),
    });
  }, { auto: true }],
});

export { expect };
