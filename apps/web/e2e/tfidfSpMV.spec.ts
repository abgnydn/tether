// SPDX-License-Identifier: Apache-2.0

import { test, expect, type Page } from "@playwright/test";

// e2e for kernel 4 (tfidfSpMV) at /dev/search (was /search — moved to /dev/*
// on 2026-04-26 as it's an internal kernel diagnostic page).
// Exercises real WebGPU; auto-skips when no adapter is available.

const ROUTE = "/dev/search";

function attachBrowserLogs(page: Page) {
  page.on("console", (msg) => {
    const t = msg.type();
    if (t === "error" || t === "warning") {
      // eslint-disable-next-line no-console
      console.log(`[browser ${t}]`, msg.text());
    }
  });
  page.on("pageerror", (err) => {
    // eslint-disable-next-line no-console
    console.log("[page error]", err.message);
  });
}

async function skipIfNoWebGPU(page: Page) {
  await page.goto(ROUTE);
  const hasGpu = await page.evaluate(() => "gpu" in navigator);
  test.skip(!hasGpu, "WebGPU not available in this Chromium build");
  if (hasGpu) {
    const adapterOk = await page.evaluate(async () => {
      const a = await (navigator as Navigator & { gpu: GPU }).gpu.requestAdapter();
      return Boolean(a);
    });
    test.skip(!adapterOk, "WebGPU adapter could not be requested");
  }
}

test.describe("/dev/search — tfidfSpMV bench", () => {
  test.beforeEach(({ page }) => {
    attachBrowserLogs(page);
  });

  test("tfidf bench produces nonzero score spread + varying top-K indices", async ({ page }) => {
    await skipIfNoWebGPU(page);

    await page.getByTestId("tfidf-bench").click();

    const result = page.getByTestId("tfidf-result");
    await expect(result).toBeVisible();

    // No fatal error pre-block.
    const errorPre = page.locator("pre", { hasText: /WebGPU validation|compile errors|all-zero scores/i });
    await expect(errorPre).toHaveCount(0);

    // Score range row should have nonzero spread (min < max).
    const rangeText = await page.getByTestId("tfidf-score-range").innerText();
    const nums = rangeText.match(/-?\d+\.\d+/g) ?? [];
    expect(nums.length).toBeGreaterThanOrEqual(2);
    const [lo, hi] = nums.map(Number);
    expect(hi).toBeGreaterThan(lo);
    // True spread > a tiny epsilon (random query × random CSR will produce real spread).
    expect(hi - lo).toBeGreaterThan(0.0001);

    // Nonzero count must be > 0 (the kernel actually scattered).
    const nonzeroText = await page.getByTestId("tfidf-nonzero-count").innerText();
    const m = nonzeroText.match(/^([\d,]+)/);
    expect(m).not.toBeNull();
    const nonzero = m && m[1] ? parseInt(m[1].replace(/,/g, ""), 10) : 0;
    expect(nonzero).toBeGreaterThan(0);

    // Top-K list — indices must vary, no parse failures.
    const items = await page.getByTestId("tfidf-topk").locator("li code").allInnerTexts();
    expect(items.length).toBeGreaterThan(1);
    const idxs = items.map((s) => {
      const im = s.match(/doc ([\d,]+):/);
      return im && im[1] ? parseInt(im[1].replace(/,/g, ""), 10) : -1;
    });
    expect(idxs).not.toContain(-1);
    const unique = new Set(idxs);
    expect(unique.size).toBeGreaterThan(1);
  });
});
