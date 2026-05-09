// SPDX-License-Identifier: Apache-2.0

// e2e — Iris comms setup wizard.
//
// Specs:
//   1. Wizard opens from the Settings → Comms tab "setup" button.
//   2. Slack form gates the "continue" button on token-shape (xoxc-/xoxd-)
//      and surfaces a warning when shape is wrong.
//   3. Gmail OAuth poll handles the 'error' state — the wizard surfaces
//      the error message and stops polling.
//
// The MCP server isn't available in CI, so we stub /api/integrations/* via
// Playwright's request-routing layer.

import { test, expect, type Page } from "@playwright/test";

function attachLogs(page: Page): void {
  page.on("pageerror", (err) => {
    // eslint-disable-next-line no-console
    console.log("[page error]", err.message);
  });
}

const STATUS_UNCONFIGURED = {
  slack: { configured: false, tool_count: 0 },
  gmail: { configured: false, tool_count: 0 },
  next_steps: ["Configure Slack", "Configure Gmail"],
};

async function stubStatus(page: Page, body = STATUS_UNCONFIGURED): Promise<void> {
  await page.context().route("**/api/integrations/status", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  });
}

test.describe("Iris comms setup wizard", () => {
  test.beforeEach(({ page }) => attachLogs(page));

  test("opens from Settings → Comms → setup button", async ({ page }) => {
    await stubStatus(page);
    await page.goto("/settings");

    // Click the comms tab.
    const commsTab = page.getByRole("tab", { name: "comms" });
    await expect(commsTab).toBeVisible({ timeout: 10_000 });
    await commsTab.click();

    // The two integration cards are visible.
    await expect(page.getByTestId("iris-comms-card-slack")).toBeVisible();
    await expect(page.getByTestId("iris-comms-card-gmail")).toBeVisible();

    // "not configured" copy appears for both.
    await expect(
      page.getByTestId("iris-comms-card-slack")
    ).toContainText(/not configured/);

    // Click the Slack setup button — wizard pops.
    await page.getByTestId("iris-comms-setup-slack").click();
    const wizard = page.getByTestId("comms-wizard");
    await expect(wizard).toBeVisible();
    await expect(wizard).toContainText(/Plug in Slack and Gmail/);

    // The Slack tab is the default flow on this launch.
    const slackTab = page.getByTestId("comms-wizard-tab-slack");
    await expect(slackTab).toHaveAttribute("aria-selected", "true");

    // Step 1 is the cookies-extract panel — both inputs visible.
    await expect(page.getByTestId("slack-xoxc-input")).toBeVisible();
    await expect(page.getByTestId("slack-xoxd-input")).toBeVisible();

    // Close via the × button.
    await page.getByTestId("comms-wizard-close").click();
    await expect(wizard).toBeHidden();
  });

  test("Slack form validates token shape — gates continue button + surfaces warning", async ({
    page,
  }) => {
    await stubStatus(page);
    await page.goto("/settings");
    await page.getByRole("tab", { name: "comms" }).click();
    await page.getByTestId("iris-comms-setup-slack").click();

    const xoxc = page.getByTestId("slack-xoxc-input");
    const xoxd = page.getByTestId("slack-xoxd-input");
    const next = page.getByTestId("slack-step1-next");

    // Both empty → continue disabled.
    await expect(next).toBeDisabled();

    // Wrong prefix → continue still disabled, warn appears.
    await xoxc.fill("xoxp-wrong-prefix");
    await xoxd.fill("not-a-cookie");
    await expect(next).toBeDisabled();
    await expect(page.getByTestId("slack-shape-warn")).toBeVisible();

    // Right prefix → continue enabled, warn gone.
    await xoxc.fill("xoxc-real-token-123");
    await xoxd.fill("xoxd-real-cookie-456");
    await expect(next).toBeEnabled();
    await expect(page.getByTestId("slack-shape-warn")).toBeHidden();

    // Click continue → step 2 (validate panel).
    await next.click();
    await expect(page.getByTestId("slack-validate-btn")).toBeVisible();

    // Stub a failing /slack/test response.
    await page.context().route("**/api/integrations/slack/test", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: false, error: "invalid_auth" }),
      });
    });

    await page.getByTestId("slack-validate-btn").click();
    const errBox = page.getByTestId("slack-validate-err");
    await expect(errBox).toBeVisible();
    await expect(errBox).toContainText(/invalid_auth/);
  });

  test("Gmail OAuth poll surfaces error state and stops polling", async ({
    page,
  }) => {
    await stubStatus(page);
    await page.goto("/settings");
    await page.getByRole("tab", { name: "comms" }).click();
    await page.getByTestId("iris-comms-setup-gmail").click();

    // The wizard opens with the Gmail tab pre-selected.
    await expect(page.getByTestId("comms-wizard-tab-gmail")).toHaveAttribute(
      "aria-selected",
      "true"
    );

    // Force the wizard onto step 3 (authorize) by also pre-completing 1+2.
    // The wizard persists step in localStorage; set it directly so the poll
    // path is reachable without simulating a file upload.
    await page.evaluate(() => {
      localStorage.setItem(
        "markview:setup-progress",
        JSON.stringify({ slackStep: 1, gmailStep: 3 })
      );
    });
    // Re-open the wizard to pick up the new progress.
    await page.getByTestId("comms-wizard-close").click();
    await page.getByTestId("iris-comms-setup-gmail").click();

    const authBtn = page.getByTestId("gmail-authorize-btn");
    await expect(authBtn).toBeVisible();

    // Stub start-auth → returns an auth URL so poll begins.
    await page
      .context()
      .route("**/api/integrations/gmail/start-auth", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            auth_url: "https://accounts.google.com/o/oauth2/auth?client_id=stub",
          }),
        });
      });

    // Stub auth-status → first call pending, then error. Use a hit-counter.
    let statusHits = 0;
    await page
      .context()
      .route("**/api/integrations/gmail/auth-status", async (route) => {
        statusHits++;
        if (statusHits === 1) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ state: "pending" }),
          });
        } else {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              state: "error",
              error: "user_denied_consent",
            }),
          });
        }
      });

    await authBtn.click();

    // Pending hint appears immediately.
    await expect(page.getByTestId("gmail-poll-status")).toBeVisible({
      timeout: 5_000,
    });

    // The wizard polls every 2s — within 6s the error state should land.
    const errBox = page.getByTestId("gmail-auth-err");
    await expect(errBox).toBeVisible({ timeout: 8_000 });
    await expect(errBox).toContainText(/user_denied_consent/);

    // Once errored, the wizard stops polling — capture the hit count and
    // re-check after another beat to confirm it didn't keep going.
    const hitsAtError = statusHits;
    await page.waitForTimeout(2_500);
    expect(statusHits - hitsAtError).toBeLessThanOrEqual(1);
  });
});
