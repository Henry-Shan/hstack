import { startServer } from '../src/server.mjs';
import { expect, test } from './prove';

let app: Awaited<ReturnType<typeof startServer>>;
test.beforeAll(async () => { app = await startServer(4173); });
test.afterAll(async () => { await app.close(); });

test('a saved item reaches the screen, the API and the store', async ({ page, api, data }) => {
  const name = 'Blue mug';
  await page.goto('/');
  await page.getByLabel('Name').fill(name);
  await page.getByRole('button', { name: 'Save' }).click();

  await expect(page.getByText(name)).toBeVisible();          // ui
  await api.expectCall('POST', /\/api\/items$/, 201);        // api
  await data.expectStored('/api/items/1');                   // data: the first item of a shop just started

  data.trackDelete('/api/items/1');
});
