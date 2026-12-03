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

## Setting it up in a project

1. The project needs Playwright (`@playwright/test`). If it has none, say so and ask before adding it.
2. Copy `${CLAUDE_PLUGIN_ROOT}/templates/prove.ts` into the project's Playwright test directory, for example `tests/e2e/fixtures/prove.ts`. It is the project's file from then on.
3. Optionally copy `${CLAUDE_PLUGIN_ROOT}/templates/selftest/` beside it and run it once: eight checks, against a tiny built-in app, that each channel objects when its layer lies. It needs no credentials.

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
  const call = api.expectCall('POST', /\/items$/, 201);          // api
  const id = new URL(call.url).pathname.split('/').pop();
  await data.expectStored(`/api/items/${id}`);                   // data
  api.expectNoServerErrors();

  data.trackDelete(`/api/items/${id}`);                          // removed, and checked, at teardown
});
```

Rules that matter:

- Every record a journey creates is named with `disposable()` and registered with `data.track…` in the same test. Teardown removes it and verifies it is gone; a removal that silently deletes nothing fails the test.
- Assert the status the handler really returns (a create is often 201, not 200).
- Run journeys serially (`--workers=1`) when they share one backend and one account.
- If the only backend is production, say so before running anything that writes, and write only to an account or tenant made for testing.

## Running

```bash
npx playwright test path/to/journey.spec.ts --workers=1
```

To have the gate run journeys with the other checks, add them to `.hstack.json` (see the verify skill); they are not derived, because they need a running app.
