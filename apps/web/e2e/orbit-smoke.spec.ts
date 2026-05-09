// SPDX-License-Identifier: Apache-2.0

// Headless smoke probe for /vault — captures every console error + page error
// and asserts a clean session through demo-seed + click-around. Used to find
// the "Cannot read properties of undefined (reading 'count')" runtime regression.

import { expect, test } from "@playwright/test";

interface CapturedError {
  type: "console" | "pageerror";
  text: string;
  url?: string;
  line?: number;
}

test("orbit /vault renders without runtime errors after demo seed + click-around", async ({ page }) => {
  const errors: CapturedError[] = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const loc = msg.location();
      errors.push({
        type: "console",
        text: msg.text(),
        url: loc?.url,
        line: loc?.lineNumber,
      });
    }
  });
  page.on("pageerror", (err) => {
    errors.push({ type: "pageerror", text: `${err.name}: ${err.message}\n${err.stack ?? ""}` });
  });

  await page.goto("https://preview.markview-brain.pages.dev/vault", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);

  // Click "Try with demo data" if the empty-state CTA is visible.
  const demoBtn = page.locator('button:has-text("demo")');
  if (await demoBtn.first().isVisible().catch(() => false)) {
    await demoBtn.first().click();
    await page.waitForTimeout(2500);
  }

  // Hover over the orbit canvas to trigger raycast.
  const canvas = page.locator(".vault-orbit__canvas, canvas").first();
  if (await canvas.isVisible().catch(() => false)) {
    const box = await canvas.boundingBox();
    if (box) {
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForTimeout(500);
      await page.mouse.move(box.x + box.width / 3, box.y + box.height / 3);
      await page.waitForTimeout(500);
      // Click center to try select a node.
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForTimeout(800);
    }
  }

  if (errors.length > 0) {
    const summary = errors
      .map((e, i) => `[${i}] (${e.type}) ${e.text}${e.url ? ` @ ${e.url}:${e.line}` : ""}`)
      .join("\n\n");
    console.log("=== CAPTURED ERRORS ===\n" + summary);
  }

  // Filter favicon 404 noise.
  const real = errors.filter((e) => !/favicon\.ico/.test(e.text));
  expect(real, real.map((e) => e.text).join(" | ")).toEqual([]);
});
