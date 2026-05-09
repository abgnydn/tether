// SPDX-License-Identifier: Apache-2.0

import { test, expect, type Page } from "@playwright/test";

// e2e for kernel 5 (kHopBFS) at /dev/search (was /search — moved to /dev/* on
// 2026-04-26 as it's an internal kernel diagnostic page).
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

test.describe("/dev/search — kHopBFS bench", () => {
  test.beforeEach(({ page }) => {
    attachBrowserLogs(page);
  });

  test("BFS produces nonzero counts at hops 0/1/2 with no NaN", async ({ page }) => {
    await skipIfNoWebGPU(page);

    await page.getByTestId("bfs-bench").click();

    const result = page.getByTestId("bfs-result");
    await expect(result).toBeVisible();

    // No fatal error pre-block.
    const errorPre = page.locator("pre", { hasText: /WebGPU validation|compile errors|zero visited/i });
    await expect(errorPre).toHaveCount(0);

    // Visited count > 0 (at minimum, the source node).
    const visitedText = await page.getByTestId("bfs-visited-count").innerText();
    const vm = visitedText.match(/^([\d,]+)/);
    expect(vm).not.toBeNull();
    const visited = vm && vm[1] ? parseInt(vm[1].replace(/,/g, ""), 10) : 0;
    expect(visited).toBeGreaterThan(1); // source + at least one reached neighbor

    // Levels array (frontier sizes per level) — k=2, so 3 entries (level 0/1/2).
    const levelsText = await page.getByTestId("bfs-levels").innerText();
    const levelNums = (levelsText.match(/\d+/g) ?? []).map(Number);
    expect(levelNums.length).toBeGreaterThanOrEqual(3);
    expect(levelNums[0]).toBe(1); // source
    expect(levelNums[1] ?? 0).toBeGreaterThan(0); // some level-1 neighbors
    expect(levelNums[2] ?? 0).toBeGreaterThan(0); // some level-2 neighbors

    // Hop histogram — ensure hops 0, 1, 2 each have >0 nodes.
    const hopItems = await page.getByTestId("bfs-hop-counts").locator("li code").allInnerTexts();
    const seen = new Map<number, number>();
    for (const s of hopItems) {
      const m = s.match(/hop (\d+): ([\d,]+) nodes?/);
      if (m && m[1] && m[2]) {
        seen.set(parseInt(m[1], 10), parseInt(m[2].replace(/,/g, ""), 10));
      }
    }
    expect(seen.get(0) ?? 0).toBeGreaterThan(0);
    expect(seen.get(1) ?? 0).toBeGreaterThan(0);
    expect(seen.get(2) ?? 0).toBeGreaterThan(0);

    // No NaN check: the rendered table should have no "NaN" tokens.
    const allText = await result.innerText();
    expect(allText).not.toMatch(/NaN/);
  });
});
