// SPDX-License-Identifier: Apache-2.0

import { test, expect, type Page } from "@playwright/test";

// e2e tests for the WGSL kernel chain at /dev/notes (was /notes — moved to
// /dev/* on 2026-04-26 as it's an internal kernel diagnostic page).
// These exercise REAL WebGPU — they require a Chromium with a working adapter.
// On macOS Apple Silicon, Playwright's bundled Chromium (Chrome 122+) has it.
// On Linux CI, you may need swiftshader or a self-hosted runner with a GPU.

const ROUTE = "/dev/notes";

// Helper: every spec attaches console + pageerror listeners so silent WebGPU
// validation messages bubble up into the Playwright report.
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

// Helper: skip if WebGPU isn't available in this run.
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

test.describe("/dev/notes — WGSL kernel chain", () => {
  test.beforeEach(({ page }) => {
    attachBrowserLogs(page);
  });

  test("cosineSim diag at 10k produces nonzero sims", async ({ page }) => {
    await skipIfNoWebGPU(page);

    await page.getByRole("button", { name: /diag \(cosineSim only @ 10k\)/i }).click();

    const heading = page.getByRole("heading", { name: /cosineSim-only diag/ });
    await expect(heading).toBeVisible();

    // No error pre-block.
    const errorPre = page.locator("pre", { hasText: /error|Error/i });
    await expect(errorPre).toHaveCount(0);

    // Pull min·max·mean numbers from the diag table.
    const minMaxText = await page
      .getByText(/^min · mean · max$/)
      .locator("xpath=ancestor::tr[1]")
      .innerText();
    const numbers = minMaxText.match(/-?\d+\.\d+/g) ?? [];
    expect(numbers.length).toBeGreaterThanOrEqual(3);
    const [min, _mean, max] = numbers.map(Number);
    // min and max should differ — otherwise sims are all the same value (likely zero).
    expect(max - min).toBeGreaterThan(0.001);

    // count zero / NaN row should NOT show "32 zero" (would mean kernel didn't write).
    const zeroNanText = await page
      .getByText(/^count zero \/ NaN$/)
      .locator("xpath=ancestor::tr[1]")
      .innerText();
    expect(zeroNanText).not.toMatch(/3[0-9]+ zero/);
    expect(zeroNanText).toMatch(/0 NaN/);
  });

  test("chained search at 10k returns varying top-K indices", async ({ page }) => {
    await skipIfNoWebGPU(page);

    await page.getByRole("button", { name: "10k docs", exact: true }).click();

    await expect(page.getByRole("heading", { name: /10,000 docs × 384 dim · top-10/ })).toBeVisible();

    // No error pre-block.
    const errorPre = page.locator("pre", { hasText: /partials look uninitialized|validation error|compile errors/i });
    await expect(errorPre).toHaveCount(0);

    // sim range row should have nonzero spread.
    const simRangeText = await page
      .getByText(/^sim range across partials$/)
      .locator("xpath=ancestor::tr[1]")
      .innerText();
    const nums = simRangeText.match(/-?\d+\.\d+/g) ?? [];
    expect(nums.length).toBeGreaterThanOrEqual(2);
    const [lo, hi] = nums.map(Number);
    expect(hi - lo).toBeGreaterThan(0.001);

    // Top-K list should have 10 entries, with varying doc indices.
    const topItems = await page.locator("ul li code").allInnerTexts();
    expect(topItems.length).toBe(10);
    const idxs = topItems.map((s) => {
      const m = s.match(/doc ([\d,]+):/);
      return m && m[1] ? parseInt(m[1].replace(/,/g, ""), 10) : -1;
    });
    const unique = new Set(idxs);
    expect(unique.size).toBeGreaterThan(1);
    // No -1s (parse failures).
    expect(idxs).not.toContain(-1);
  });

  test("chained search at 100k completes under 100ms wall (post-warmup)", async ({ page }) => {
    await skipIfNoWebGPU(page);

    await page.getByRole("button", { name: "100k docs", exact: true }).click();
    await expect(page.getByRole("heading", { name: /100,000 docs × 384 dim · top-10/ })).toBeVisible();

    const searchRow = await page
      .getByText(/^search \[GPU \+ readback \+ CPU merge\]$/)
      .locator("xpath=ancestor::tr[1]")
      .innerText();
    const m = searchRow.match(/(\d+\.\d+)\s*ms/);
    expect(m).not.toBeNull();
    if (m && m[1]) {
      const ms = Number(m[1]);
      // Generous bound — software-rendered swiftshader can be much slower.
      // On real M-class hardware this typically lands under 5ms.
      expect(ms).toBeLessThan(100);
    }
  });
});
