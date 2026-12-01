const {test, expect} = require('@playwright/test');
const fs = require('node:fs/promises');

test('a seller can reproduce the WooCommerce reference CSV from the walkthrough downloads', async ({page, context}) => {
  await context.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  await page.goto('/guides/puckator-to-woocommerce');
  const header = await page.locator('pre code').innerText();
  const sources = await page.locator('.mapping-table tbody tr td:first-of-type').allTextContents();
  const samples = {};
  for (const link of await page.locator('.practice-pack a[download]').all()) {
    const pending = page.waitForEvent('download');
    await link.click();
    const file = await pending;
    samples[file.suggestedFilename()] = await file.path();
  }

  async function checkStructure(file, columns) {
    await page.goto('/tools/csv-import-checker/?test-mode=1');
    await page.locator('#file').setInputFiles(file);
    await expect(page.locator('#source')).toHaveValue(/0012/);
    await page.locator('#check').click();
    await expect(page.locator('#summary')).toContainText(columns + ' columns and 3 data rows');
    await expect(page.locator('#reportStatus')).toContainText('Passed');
  }
  await checkStructure(samples['incoming.csv'], 4);

  await page.goto('/utilities/supplier-csv-compare/?test-mode=1');
  await page.locator('#previousFile').setInputFiles(samples['previous.csv']);
  for (const file of ['incoming.csv', 'reviewed.csv']) {
    await page.locator('#currentFile').setInputFiles(samples[file]);
    await expect(page.locator('#current')).toHaveValue(/0012/);
    await page.locator('#readHeaders').click();
    for (const side of ['previous', 'current']) {
      await page.locator('#' + side + 'Sku').selectOption('0');
      await page.locator('#' + side + 'Price').selectOption('2');
      await page.locator('#' + side + 'Stock').selectOption('3');
    }
    await page.locator('#compare').click();
    if (file === 'incoming.csv') await expect(page.locator('#status')).toContainText('line 4: Duplicate SKU already on line 3');
    else await expect(page.locator('#summary')).toHaveText('0 added · 0 missing · 2 changed · 1 unchanged');
  }

  await page.goto('/utilities/csv-column-mapper/?test-mode=1');
  await page.locator('#file').setInputFiles(samples['reviewed.csv']);
  await expect(page.locator('#source')).toHaveValue(/Shop price/);
  await page.locator('#target').fill(header);
  await page.locator('#prepare').click();
  for (const [index, name] of sources.entries()) {
    const select = page.locator('#source-' + index);
    const option = select.locator('option').filter({hasText: new RegExp('^\\d+\\. ' + name + '$')});
    await select.selectOption(await option.getAttribute('value'));
    await page.locator('#required-' + index).check();
  }
  await page.locator('#unique-0').check();
  await page.locator('#numeric-2').selectOption('price');
  await page.locator('#numeric-3').selectOption('stock');
  await page.locator('#generate').click();
  for (const id of ['requiredSummary', 'duplicateSummary', 'numericSummary']) {
    await expect(page.locator('#' + id)).toContainText('Passed');
  }
  const pendingExport = page.waitForEvent('download');
  await page.locator('#download').click();
  const exported = await (await pendingExport).path();
  const content = async file => (await fs.readFile(file, 'utf8')).replaceAll('\r\n', '\n').trimEnd();
  expect(await content(exported)).toBe(await content(samples['woocommerce-drafts.csv']));
  await checkStructure(exported, 5);
  await page.goto('/utilities/csv-formula-checker/?test-mode=1');
  await page.locator('#file').setInputFiles(exported);
  await expect(page.locator('#source')).toHaveValue(/Published/);
  await page.locator('#scan').click();
  await expect(page.locator('#summary')).toContainText('3 fields to review out of 20 checked');
  await expect(page.locator('#issues li').filter({hasText: 'column 5'})).toHaveCount(3);
});
