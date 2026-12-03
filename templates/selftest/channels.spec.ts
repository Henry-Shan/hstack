// The fixture checking itself. Each test makes one layer lie and asserts that
// the channel watching that layer objects while the others are fooled — a
// recorder that only ever agrees has not been shown to work.

import { disposable, expect, test } from '../prove';
import { startServer } from './server.mjs';

let app: Awaited<ReturnType<typeof startServer>>;
test.beforeAll(async () => { app = await startServer(); });
test.afterAll(async () => { await app.close(); });

async function save(page: import('@playwright/test').Page, query = '') {
  const name = disposable('item');
  await page.goto(`${app.url}/${query}`);
  await page.getByLabel('Name').fill(name);
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/api/items'));
  await page.getByRole('button', { name: 'Save' }).click();
  await posted;
  const id = await page.evaluate(() => (window as unknown as { __lastId: string | null }).__lastId);
  return { name, id, path: `/api/items/${id}` };
}

test('a save that worked: the screen, the wire and the store all agree', async ({ page, api, data }) => {
  const { name, path } = await save(page);
  await expect(page.getByText(name)).toBeVisible();                       // ui
  await api.expectCall('POST', /\/api\/items/, 201);                      // api
  expect(await data.expectStored<{ name: string }>(path)).toMatchObject({ name });   // data
  api.expectNoServerErrors();
  data.trackDelete(path);
});

test('teardown removed what the previous journey created', async () => {
  expect(app.count()).toBe(0);
});

test('the screen says saved, the wire says 500: only the api channel objects', async ({ page, api }) => {
  const { name } = await save(page, '?ui=optimistic&server=fail');
  // The failure named is the status, not "nothing was sent": the assertion
  // waits for the call to land before judging it.
  await expect(page.getByText(name)).toBeVisible();                       // the screen is fooled
  await expect(api.expectCall('POST', /\/api\/items/, 201)).rejects.toThrow(/→ 201/);
  expect(() => api.expectNoServerErrors()).toThrow();
});

test('the wire says 201, nothing was stored: only the data channel objects', async ({ page, api, data }) => {
  const { name, path } = await save(page, '?server=drop');
  await expect(page.getByText(name)).toBeVisible();                       // fooled
  await api.expectCall('POST', /\/api\/items/, 201);                      // fooled
  await expect(data.expectStored(path)).rejects.toThrow(/data: \/api\/items\/\d+ is stored/);
});

test('sent and stored, never shown: only the ui channel objects', async ({ page, api, data }) => {
  const { name, path } = await save(page, '?ui=silent');
  await api.expectCall('POST', /\/api\/items/, 201);
  await data.expectStored(path);
  await expect(expect(page.getByText(name)).toBeVisible({ timeout: 500 })).rejects.toThrow();
  data.trackDelete(path);
});

test('the data channel reads as the app does, not as nobody', async ({ page, data }) => {
  const { path } = await save(page);
  const anonymous = await page.request.get(`${app.url}${path}`);
  expect(anonymous.status()).toBe(401);                                   // the API does require identity
  expect((await data.get(path)).status).toBe(200);                        // and the reader borrowed the app's
  data.trackDelete(path);
});

test('a call that never happened is objected to, by name', async ({ page, api }) => {
  await page.goto(app.url);
  await expect(api.expectCall('DELETE', /\/api\/items/, 200, { timeout: 300 })).rejects.toThrow(/api: a DELETE matching .* was sent/);
});

test('a cleanup that deletes nothing is caught, not reported as clean', async ({ page, data }) => {
  const { path } = await save(page);
  data.track('the stuck item', () => data.delete(`${path}?stuck=1`), async () => (await data.get(path)).status === 404);
  await expect(data.cleanup()).rejects.toThrow(/cleanup left 1 thing\(s\) behind — the stuck item: cleanup of the stuck item ran but it is still there/);
  data.trackDelete(path);
  expect(await data.cleanup()).toBe(1);
  expect((await data.get(path)).status).toBe(404);
});

test('an assertion made straight after the click waits for the call to land', async ({ page, api }) => {
  await page.goto(app.url);
  await page.getByLabel('Name').fill(disposable('item'));
  await page.getByRole('button', { name: 'Save' }).click();
  // No waitForResponse: the POST is still in flight when this line runs.
  const call = await api.expectCall('POST', /\/api\/items/, 201);
  expect(call.status).toBe(201);
});
