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

import { test as base, expect, type APIResponse, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

/** Every record a journey creates carries this, so strays are recognisable. */
export const DISPOSABLE_PREFIX = '__e2e_disposable_';
export const disposable = (label: string) => `${DISPOSABLE_PREFIX}${label}_${randomUUID().slice(0, 8)}`;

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

export class ApiRecorder {
  readonly calls: SeenCall[] = [];

  constructor(page: Page) {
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

  /** Assert at least one matching call, and that the last one had this status. */
  expectCall(method: string, pattern: RegExp, status = 200): SeenCall {
    const hits = this.matching(method, pattern);
    expect(hits, `no ${method} matching ${pattern} was sent`).not.toHaveLength(0);
    const last = hits[hits.length - 1];
    expect(last.status, `${method} ${last.url}`).toBe(status);
    return last;
  }

  /**
   * No server error fired during the journey. Worth asserting on its own: a
   * screen can look right while a background call fails, and that failure is
   * the one that bites the next user.
   */
  expectNoServerErrors(): void {
    const bad = this.calls.filter((c) => c.status >= 500);
    expect(bad.map((c) => `${c.status} ${c.method} ${c.url}`)).toEqual([]);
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
    return { status: res.status(), ok: res.ok(), body: parsed as T };
  }

  /** Read a record back through the API, independently of what the page drew. */
  get<T = unknown>(path: string): Promise<Read<T>> {
    return this.send<T>('GET', path);
  }

  /** Read it back and fail, naming the status, if it is not there. */
  async expectStored<T = unknown>(path: string): Promise<T> {
    const res = await this.get<T>(path);
    expect(res.status, `GET ${path} — the record should have been stored`).toBe(200);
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

  /** Run every tracked removal. Returns how many ran; throws naming any that failed. */
  async cleanup(): Promise<number> {
    const failed: string[] = [];
    let ran = 0;
    while (this.undo.length) {
      const step = this.undo.pop()!;
      try { await step.run(); ran += 1; } catch (err) { failed.push(`${step.what}: ${(err as Error).message}`); }
    }
    if (failed.length) throw new Error(`cleanup left ${failed.length} thing(s) behind — ${failed.join('; ')}`);
    return ran;
  }
}

// ──────────────────────────────────────────────────────────── the fixture

// The second fixture argument is named `provide`, not Playwright's
// conventional `use`. The parameter is positional so the name is free, and
// `use` trips react-hooks/rules-of-hooks in projects that lint their tests.
export const test = base.extend<{ api: ApiRecorder; data: DataReader }>({
  api: async ({ page }, provide) => {
    await provide(new ApiRecorder(page));
  },
  data: async ({ page, api }, provide) => {
    const data = new DataReader(page, api);
    await provide(data);
    await data.cleanup();
  },
});

export { expect };
