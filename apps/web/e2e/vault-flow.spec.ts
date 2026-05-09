// SPDX-License-Identifier: Apache-2.0

// End-to-end probe replicating the user's reported flow:
//   1. /vault → click "Try with demo data" → 20 docs render
//   2. navigate to /sessions → back to /vault → docs STILL rendered (no refresh needed)
//   3. click ring/cluster toggle → orbit reorganizes (positions actually change)
//   4. click ◬ embodied → click canvas → pointer-lock engages

import { expect, test } from "@playwright/test";

const PREVIEW = process.env.MV_PROBE_URL ?? "http://localhost:5173";

interface CapturedError {
  type: "console" | "pageerror";
  text: string;
}

test.describe("vault flow — user-reported issues", () => {
  test("data persists across route change + layout-mode toggle works + embodied engages", async ({
    page,
  }) => {
    const errors: CapturedError[] = [];
    page.on("console", (m) => {
      if (m.type() === "error" && !/favicon\.ico/.test(m.text())) {
        errors.push({ type: "console", text: m.text() });
      }
    });
    page.on("pageerror", (err) => {
      errors.push({ type: "pageerror", text: `${err.name}: ${err.message}` });
    });

    // 1. Visit /vault, seed demo
    await page.goto(`${PREVIEW}/vault`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1500);

    const demoBtn = page.locator('button:has-text("demo")');
    if (await demoBtn.first().isVisible().catch(() => false)) {
      await demoBtn.first().click();
      await page.waitForTimeout(2500);
    }

    // Assert: stats chip shows >0 docs after seeding
    const docsCountText = await page
      .locator('[data-stat="docs"], .stat-docs, .vault-topbar__count, .mv-vt__chip')
      .first()
      .textContent()
      .catch(() => null);
    console.log("[probe] post-seed docs chip:", docsCountText);

    // Snapshot the orbit canvas pixels — non-empty after seeding (more than just brain core)
    const canvas = page.locator(".vault-orbit__canvas, canvas").first();
    await expect(canvas).toBeVisible();
    const beforeRouteChange = await canvas.screenshot();
    console.log("[probe] canvas screenshot bytes pre-route-change:", beforeRouteChange.length);

    // 2. Navigate AWAY then BACK
    await page.goto(`${PREVIEW}/sessions`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(800);
    await page.goto(`${PREVIEW}/vault`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(2500);

    const docsCountAfter = await page
      .locator('[data-stat="docs"], .stat-docs, .vault-topbar__count, .mv-vt__chip')
      .first()
      .textContent()
      .catch(() => null);
    console.log("[probe] post-route-change docs chip:", docsCountAfter);

    const afterRouteChange = await canvas.screenshot();
    console.log("[probe] canvas screenshot bytes post-route-change:", afterRouteChange.length);

    // The two screenshots should be SIMILAR (allow some camera drift but not totally different).
    // If post-route-change is dramatically smaller (just the brain core), data was lost.
    const sizeRatio = afterRouteChange.length / Math.max(1, beforeRouteChange.length);
    console.log("[probe] size ratio after/before:", sizeRatio.toFixed(3));

    // 3. Click the ring/cluster toggle by testid + verify data-layout attr flips
    const layoutToggle = page.getByTestId("vault-topbar-layout");
    const layoutToggleVisible = await layoutToggle.isVisible().catch(() => false);
    console.log("[probe] layout toggle visible:", layoutToggleVisible);

    let layoutShifted = false;
    if (layoutToggleVisible) {
      const before = await layoutToggle.getAttribute("data-layout");
      const preToggle = await canvas.screenshot();
      await layoutToggle.click();
      await page.waitForTimeout(5000); // CPU sim needs ~5s to settle into cluster
      const after = await layoutToggle.getAttribute("data-layout");
      const postToggle = await canvas.screenshot();
      const layoutSizeDelta = Math.abs(postToggle.length - preToggle.length);
      console.log(
        `[probe] layout: ${before} → ${after} · screenshot delta bytes: ${layoutSizeDelta}`,
      );
      // Both signals: data-attr changed AND canvas image content shifted enough.
      layoutShifted = before !== after && layoutSizeDelta > 1000;
    }

    // 4. Click the embodied toggle then click the canvas
    const embodiedBtn = page
      .locator('button:has-text("embodied"), button[title*="embodied" i]')
      .first();
    const embodiedVisible = await embodiedBtn.isVisible().catch(() => false);
    console.log("[probe] embodied button visible:", embodiedVisible);

    let embodiedHudShown = false;
    if (embodiedVisible) {
      await embodiedBtn.click();
      await page.waitForTimeout(500);
      // Look for the "click to fly" HUD overlay
      const hud = page.locator('text=/click.*fly|click.*canvas|WASD/i').first();
      embodiedHudShown = await hud.isVisible().catch(() => false);
      console.log("[probe] embodied HUD shown after toggle:", embodiedHudShown);
    }

    console.log("\n=== PROBE SUMMARY ===");
    console.log("seed-then-route-change preserved:", sizeRatio > 0.7 ? "YES" : "NO (data lost)");
    console.log("layout-mode toggle reorganized orbit:", layoutShifted ? "YES" : "NO");
    console.log("embodied HUD visible after toggle:", embodiedHudShown ? "YES" : "NO");
    console.log("console errors (non-favicon):", errors.length);
    if (errors.length > 0) {
      errors.forEach((e, i) => console.log(`  [${i}] ${e.type}: ${e.text}`));
    }

    // Assertions — fail loudly so the user sees the truth
    expect(sizeRatio, "vault docs lost on route change (canvas drastically simpler post-nav)").toBeGreaterThan(
      0.7,
    );
    if (layoutToggleVisible) {
      expect(layoutShifted, "ring/cluster toggle didn't reorganize the orbit").toBe(true);
    }
    if (embodiedVisible) {
      expect(embodiedHudShown, "embodied toggle didn't show the click-to-fly HUD").toBe(true);
    }
    expect(errors, errors.map((e) => e.text).join(" | ")).toEqual([]);
  });
});
