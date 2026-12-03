---
name: prove
description: Prove a feature works end to end — the click reached the screen, the request went over the wire, and the record was stored — with a Playwright journey that asserts on all three. Use when asked to "prove", "verify end to end" or "test the flow", when adding a user-facing feature, or to set up the three-channel fixture in a project.
---

# prove

A passing browser assertion does not show that a feature works. The screen can draw a row before a save that then fails; an API can answer 201 and store nothing; a record can land and never be shown. Each is invisible to two observers and obvious to the third, so a journey asserts on three channels:

| channel | what it sees | how |
|---|---|---|
| `page` | what the user sees | Playwright |
| `api` | what went over the wire | every response, with method and status |
| `data` | what was stored | read back through the API, not through the page |

## When

After a medium or hard task that changed what a user can do or see — a screen, a form, an endpoint a screen calls — and after `hstack check` passes: run the journey that covers the change. It is your judgement whether the change was big enough to be worth a browser; a renamed variable is not, a new form is. Nobody else knows which journey covers what you just did. Either way, say in your report whether a browser checked it. Where the project sets `"proof": "required"`, it is not a judgement: `hstack check` says when a journey is owed.

1. Find the journey that covers what you changed (search the Playwright test directory for the screen or route).
2. Run it: `hstack prove <journey file>` — exactly that, with nothing appended. It runs the file in the suite it belongs to, one worker, and prints each step; it needs no permission.
3. If none covers it, write one — below — and run that. It is an ordinary Playwright test in the project's own test directory: it stays, and runs with the rest of the suite from then on.
4. If it fails, the failure is yours until shown otherwise: read the failing step and the screenshot, fix the code, run it again.
5. Run `hstack check` once more: it exits 0 when the checks pass and a journey has passed since your last edit.

## Setting it up in a project

1. The project needs Playwright (`@playwright/test`). If it has none, say so and ask before adding it.
2. Copy `${CLAUDE_PLUGIN_ROOT}/templates/prove.ts` into the project's Playwright test directory, for example `tests/e2e/fixtures/prove.ts`. It is the project's file from then on.
3. Optionally copy `${CLAUDE_PLUGIN_ROOT}/templates/selftest/` beside it and run it once: nine checks, against a tiny built-in app, that each channel objects when its layer lies. It needs no credentials.

The fixture signs in as nobody. `data` reuses the browser's cookies and the `Authorization` header of the app's own most recent call. If the API needs other headers (a tenant id, say), name them in `PROVE_FORWARD_HEADERS`, comma-separated.

## Writing a journey

Read the real component and the real route first. Do not guess selectors, endpoints or status codes: find the handler and check what it returns.

```ts
import { disposable, expect, test } from './fixtures/prove';

test('a saved item reaches the screen, the API and the store', async ({ page, api, data }) => {
  const name = disposable('item');                       // recognisable as test data
  await page.goto('/inventory');
  await page.getByRole('button', { name: 'Add item' }).click();
  await page.getByLabel('Name').fill(name);
  await page.getByRole('button', { name: 'Save' }).click();

  await expect(page.getByText(name)).toBeVisible();              // ui
  const call = await api.expectCall('POST', /\/items$/, 201);    // api — waits for the call to land
  const id = new URL(call.url).pathname.split('/').pop();
  await data.expectStored(`/api/items/${id}`);                   // data
  api.expectNoServerErrors();

  data.trackDelete(`/api/items/${id}`);                          // removed, and checked, at teardown
});
```

Rules that matter:

- Every record a journey creates is named with `disposable()` and registered with `data.track…` in the same test. Teardown removes it and verifies it is gone; a removal that silently deletes nothing fails the test.
- Assert the status the handler really returns (a create is often 201, not 200).
- `api.expectCall` is awaited: it waits up to five seconds for the request to come back, so it can be written straight after the click that causes it.
- Run journeys serially (`--workers=1`) when they share one backend and one account.
- If the only backend is production, say so before running anything that writes, and write only to an account or tenant made for testing.

## Running

```bash
hstack prove path/to/journey.spec.ts
```

The fixture also films the journey — a frame whenever the page changes — and the person can open it in their browser from the pane, every step with its screen. Nothing to do for it; it is Chromium only and cannot fail a test.

Run it exactly like that. It reports to the pane as it goes (a plain `npx playwright test` usually does too, but `hstack prove` always does): each test with the journey's own lines as steps, the failing step with what was expected and received, and — from this fixture — what the screen, the wire and the store each showed, with a screenshot of the final screen. `hstack journeys` prints the same record as text, including the screenshot's path; read the screenshot when a failure is not explained by its step.

`hstack check --kind e2e` runs every Playwright suite hstack found, which is rarely what a task needs. To have chosen journeys run with the checks every time, add them to `.hstack.json` as a check, or name the suite under `runAtGate` (see the verify skill).
