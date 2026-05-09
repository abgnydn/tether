// SPDX-License-Identifier: Apache-2.0

import { test, expect, type Page } from "@playwright/test";

// e2e for /dev/orbit (was /orbit — moved to /dev/* on 2026-04-26 as it's an
// internal kernel diagnostic page) — kernel 3 (forceLayoutStep) integrated
// with three.js render.
// Verifies:
//   1. Canvas renders (non-default pixel content after warmup).
//   2. FPS counter reads >30 after 2s warmup.

const ROUTE = "/dev/orbit";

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

test.describe("/dev/orbit — forceLayoutStep", () => {
  test.beforeEach(({ page }) => {
    attachBrowserLogs(page);
  });

  test("renders 5k constellation and holds >30 fps after 2s warmup", async ({ page }) => {
    await skipIfNoWebGPU(page);

    // Wait for the orbit canvas to mount.
    const canvas = page.locator("canvas[data-orbit-canvas]");
    await expect(canvas).toBeVisible({ timeout: 10_000 });

    // No fatal error pre-block from forceLayout setup.
    const errorPre = page.locator("pre", { hasText: /compile errors|validation error|first-step diag/i });
    await expect(errorPre).toHaveCount(0);

    // Warmup: ride 2 full seconds before measuring fps so the GPU has time to
    // settle, the readback ring fills, and the InstancedMesh has been written
    // through at least 60+ matrices.
    await page.waitForTimeout(2_500);

    // Verify the canvas has actually rendered something (not still all 0x07070c bg).
    const hasNonBgPixels = await page.evaluate(() => {
      const c = document.querySelector("canvas[data-orbit-canvas]") as HTMLCanvasElement | null;
      if (!c) return false;
      // Use a 2D copy to read back: webgl/webgpu canvases let drawImage onto a 2d ctx.
      const off = document.createElement("canvas");
      off.width = Math.min(c.width || 256, 256);
      off.height = Math.min(c.height || 256, 256);
      const ctx = off.getContext("2d");
      if (!ctx) return false;
      try {
        ctx.drawImage(c, 0, 0, off.width, off.height);
      } catch {
        return false;
      }
      const data = ctx.getImageData(0, 0, off.width, off.height).data;
      // Looking for *any* pixel not roughly the page bg (#07070c → r≈7,g≈7,b≈12).
      let nonBg = 0;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i] ?? 0;
        const g = data[i + 1] ?? 0;
        const b = data[i + 2] ?? 0;
        if (r > 30 || g > 30 || b > 40) nonBg += 1;
      }
      // Need a meaningful fraction of non-bg pixels — otherwise the canvas is
      // essentially blank.
      return nonBg > 100;
    });
    expect(hasNonBgPixels, "orbit canvas appears blank — instanced mesh not rendering").toBe(true);

    // Read the FPS counter. It updates roughly once per second.
    const fpsLocator = page.locator("[data-orbit-fps]");
    await expect(fpsLocator).toBeVisible({ timeout: 5_000 });

    // Give the FPS window one more cycle to flip to a steady-state number.
    await page.waitForTimeout(1_500);
    const fpsText = (await fpsLocator.innerText()).trim();
    const fps = Number(fpsText);
    expect(Number.isFinite(fps), `fps text "${fpsText}" did not parse`).toBe(true);
    // 30 is the per-spec threshold. Real M-class hits 60 even at 25k.
    expect(fps).toBeGreaterThan(30);
  });
});
