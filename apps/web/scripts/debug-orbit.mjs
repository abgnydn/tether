// SPDX-License-Identifier: Apache-2.0
// debug-orbit.mjs — playwright headless console + pageerror capture

import { chromium } from '@playwright/test';

const target = process.argv[2] || 'http://localhost:5173';
const routes = process.argv.slice(3).length
  ? process.argv.slice(3)
  : ['/vault'];

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await ctx.newPage();

const results = [];
for (const r of routes) {
  const errors = [];
  const onPageError = (e) => errors.push({ kind: 'pageerror', msg: e.message, stack: e.stack });
  const onConsole = (m) => {
    if (m.type() === 'error') errors.push({ kind: 'console.error', msg: m.text() });
  };
  const onResponse = (resp) => {
    if (resp.status() >= 400 && resp.status() < 600) {
      errors.push({ kind: `http.${resp.status()}`, url: resp.url() });
    }
  };
  const onRequestFailed = (req) => {
    errors.push({ kind: 'request.failed', url: req.url(), failure: req.failure()?.errorText });
  };
  page.on('pageerror', onPageError);
  page.on('console', onConsole);
  page.on('response', onResponse);
  page.on('requestfailed', onRequestFailed);

  try {
    await page.goto(`${target}${r}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
  } catch (e) {
    errors.push({ kind: 'goto', msg: String(e) });
  }
  // wait for three.js paints + worker syncs
  await page.waitForTimeout(3500);

  page.off('pageerror', onPageError);
  page.off('console', onConsole);
  page.off('response', onResponse);
  page.off('requestfailed', onRequestFailed);

  results.push({ route: r, errorCount: errors.length, errors });
}

console.log(JSON.stringify(results, null, 2));
await browser.close();
