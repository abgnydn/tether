// SPDX-License-Identifier: Apache-2.0

// e2e — KVKK consent-log PDF export.
//
// Themis's bar-association rule: a regulator may demand a printable
// consent record on 24-hour notice. This test asserts the user-visible
// happy path: navigate to /davakasasi, locate the consent-export section
// (between the banner and the embedded audit log), pick "last 7 days",
// click the export button, and observe a download fire whose filename
// matches `markview-kvkk-consents-YYYY-MM-DD.pdf`.
//
// MCP unreachable -> we still want this to pass; we stub `/api/audit`
// via Playwright's request routing so the test is independent of the
// brain server's availability. (The real-deployment smoke test happens
// at the Athena merge step, not here.)

import { test, expect } from "@playwright/test";

const SAMPLE_AUDIT_RESPONSE = {
  rows: [
    {
      ts: new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString(),
      tool: "brain_chat",
      args_hash: "sha256:" + "a".repeat(64),
      decision: "allow",
      reason: null,
      duration_ms: 240,
      transport: "ws",
      client_id: "client-test",
      message_preview: "Mahkeme dosyasini ozetler misin?",
      reply_preview: "Onayli ozet...",
    },
    {
      ts: new Date(Date.now() - 1 * 24 * 3600 * 1000).toISOString(),
      tool: "share_document",
      args_hash: "sha256:" + "b".repeat(64),
      decision: "deny",
      reason: "kvkk-locked-tool",
      duration_ms: 12,
      transport: "ws",
      client_id: "client-test",
    },
  ],
  total: 2,
  hasMore: false,
};

test.describe("KVKK consent-log PDF export", () => {
  test("pick last-7-days, click export, download fires with correct filename", async ({
    page,
    context,
  }) => {
    // Stub the audit API so the test does not depend on a running MCP.
    await context.route("**/api/audit?**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(SAMPLE_AUDIT_RESPONSE),
      });
    });
    // Stub the audit head poll (the banner). limit=1 query.
    await context.route("**/api/audit?limit=1*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ rows: SAMPLE_AUDIT_RESPONSE.rows.slice(0, 1), total: 2, hasMore: true }),
      });
    });

    await page.goto("/davakasasi");

    // Find the consent-export section. It sits between the banner and the
    // embedded audit log; scroll it into view.
    const section = page.getByTestId("kvkk-consent-export");
    await expect(section).toBeVisible({ timeout: 10_000 });
    await section.scrollIntoViewIfNeeded();

    // The "Last 7 days" preset is the default selection — we still click
    // it explicitly to verify the radio behaviour.
    const last7 = section.getByRole("radio", { name: /Last 7 days/i });
    await last7.click();
    await expect(last7).toHaveAttribute("aria-checked", "true");

    // Click the export button + wait for a download event.
    const button = page.getByTestId("kvkk-consent-export-button");
    await expect(button).toBeEnabled();

    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 30_000 }),
      button.click(),
    ]);

    // Filename must match the canonical pattern.
    const name = download.suggestedFilename();
    expect(name).toMatch(/^markview-kvkk-consents-\d{4}-\d{2}-\d{2}\.pdf$/);
  });
});
