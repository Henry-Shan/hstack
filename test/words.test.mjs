import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describe, plain } from '../lib/words.mjs';

test('what the browser was made to do, in the words a person would use', () => {
  const said = [
    ["await page.goto('/');", 'go to /'],
    ['await page.goto(`/items/${id}`)', 'go to /items/{id}'],
    ["await page.getByLabel('Name').fill(name);", 'fill "Name"'],
    ["await page.getByLabel('Name').fill('Ethanol')", 'fill "Name" with "Ethanol"'],
    ["await page.getByRole('button', { name: 'Save' }).click();", 'click "Save"'],
    ["await page.getByRole('dialog').waitFor()", 'wait for the dialog'],
    ["await page.getByRole('row', { name: 'Ethanol' }).getByRole('button', { name: 'Delete' }).click()", 'click "Delete" in "Ethanol"'],
    ["await page.getByText('Delete').first().click()", 'click the first "Delete"'],
    ["await page.getByTestId('unit').selectOption('mL')", 'choose "mL" in [unit]'],
    ["await page.locator('#save').hover()", 'hover over #save'],
    ["await page.getByPlaceholder('Search').press('Enter')", 'press Enter in "Search"'],
    ["await page.keyboard.press('Escape')", 'press Escape'],
    ['await page.reload()', 'reload the page'],
    ['await page.evaluate(() => window.scrollTo(0, 0))', 'run a script in the page'],
    ["await page.click('#save')", 'click #save'],
    ["const res = await page.request.post('/api/items', { data })", 'POST /api/items'],
  ];
  for (const [code, words] of said) assert.equal(plain(code), words, code);
});

test('what it was expected to show', () => {
  const said = [
    ['await expect(page.getByText(name)).toBeVisible();', 'see name'],
    ["await expect(page.getByText('Saved')).toBeVisible()", 'see "Saved"'],
    ["await expect(page.getByText('Saved')).not.toBeVisible()", '"Saved" is not shown'],
    ["await expect(page.getByRole('alert')).toBeHidden()", 'the alert is gone'],
    ["await expect(page.getByLabel('Name')).toHaveValue('')", '"Name" holds ""'],
    ["await expect(page.getByRole('heading', { name: 'Inventory' })).toContainText('Inventory')", '"Inventory" contains "Inventory"'],
    ["await expect(page.locator('li')).toHaveCount(3)", '3 × li'],
    ["await expect(page.locator('li')).toHaveCount(0)", 'no li'],
    ["await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled()", '"Save" is disabled'],
    ["await expect(page).toHaveURL('/inventory')", 'the address is /inventory'],
    ['expect(response.status()).toBe(201)', 'response.status() is 201'],
    ['expect(items).toHaveLength(1)', 'items has 1 item'],
    ['expect(saved).toMatchObject({ name })', 'saved matches { name }'],
    ['expect(body.name).not.toEqual(old)', 'body.name is not old'],
  ];
  for (const [code, words] of said) assert.equal(plain(code), words, code);
});

test('a line it cannot be sure of is left as it was written', () => {
  for (const code of [
    'api: POST /api/items → 201',
    'await inventory.addItem(name)',
    'await page.mouse.move(10, 20)',
    'const [a, b] = await Promise.all([one(), two()])',
    "await expect(page.getByText('x')).toHaveScreenshot()",
    'await expect(async () => { await go() }).toPass()',
    "page.getByText('it's broken').click()",
    'save the item',
    '',
  ]) assert.equal(plain(code), null, code);
});

test('a channel claim loses its tag; plumbing is marked quiet', () => {
  assert.deepEqual(describe('api: POST /api/items → 201'), { words: 'POST /api/items → 201' });
  assert.deepEqual(describe('data: /api/items/1 is stored'), { words: '/api/items/1 is stored' });
  assert.deepEqual(describe('api: no call answered with a server error'), { words: 'no call answered with a server error' });
  assert.deepEqual(describe('api: a POST matching /\\/api\\/items/ was sent'), { words: 'a POST matching /\\/api\\/items/ was sent', quiet: true });
  assert.deepEqual(describe('ui: final screen captured'), { words: 'final screen captured', quiet: true });
  assert.deepEqual(describe('cleanup: remove what this journey created'), { words: 'clean up: remove what this journey created', quiet: true });
  assert.deepEqual(describe("await page.getByRole('button', { name: 'Save' }).click()"), { words: 'click "Save"' });
  assert.deepEqual(describe('something a test.step was called'), {});
});
