// SPDX-License-Identifier: Apache-2.0

// e2e — Iris integrations setup wizard happy paths.
//
// Walks both Slack and Gmail flows end-to-end with mocked
// /api/integrations/* responses (Playwright route()). Complementary to
// comms-setup.spec.ts which covers the error/edge paths.
//
// Specs:
//   1. Slack happy path — paste cookies, validate ok, save ok, success row.
//   2. Gmail happy path — upload OAuth JSON, authorize, poll-complete, step 4.

import { test, expect, type Page } from "@playwright/test";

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

test.describe("Iris integrations wizard — happy paths", () => {
  test.beforeEach(async ({ page }) => {
    page.on("pageerror", (err) => {
      // eslint-disable-next-line no-console
      console.log("[page error]", err.message);
    });
    // Reset wizard progress so each test starts at step 1.
    await page.addInitScript(() => {
      try {
        localStorage.removeItem("markview:setup-progress");
      } catch {
        /* ignore */
      }
    });
  });

  test("Slack: paste → validate → save → success", async ({ page }) => {
    await stubStatus(page);
    await page.context().route(
      "**/api/integrations/slack/test",
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            team: "Mock Workspace",
            user: "iris-test",
          }),
        });
      }
    );
    await page.context().route(
      "**/api/integrations/slack/configure",
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            tool_count: 10,
            team: "Mock Workspace",
          }),
        });
      }
    );

    await page.goto("/settings");
    await page.getByRole("tab", { name: "comms" }).click();
    await page.getByTestId("iris-comms-setup-slack").click();

    await expect(page.getByTestId("comms-wizard")).toBeVisible();
    await expect(
      page.getByTestId("comms-wizard-tab-slack")
    ).toHaveAttribute("aria-selected", "true");

    // Step 1 — paste valid tokens.
    await page.getByTestId("slack-xoxc-input").fill("xoxc-iris-fake-token");
    await page.getByTestId("slack-xoxd-input").fill("xoxd-iris-fake-cookie");
    await expect(page.getByTestId("slack-step1-next")).toBeEnabled();
    await page.getByTestId("slack-step1-next").click();

    // Step 2 — validate.
    const validateBtn = page.getByTestId("slack-validate-btn");
    await expect(validateBtn).toBeVisible();
    await validateBtn.click();
    await expect(page.getByTestId("slack-validate-ok")).toBeVisible({
      timeout: 5_000,
    });
    await expect(page.getByTestId("slack-validate-ok")).toContainText(
      /Mock Workspace/
    );
    await page.getByTestId("slack-step2-next").click();

    // Step 3 — save.
    await page.getByTestId("slack-save-btn").click();
    const okBox = page.getByTestId("slack-save-ok");
    await expect(okBox).toBeVisible({ timeout: 5_000 });
    await expect(okBox).toContainText(/10 slack/);
  });

  test("Gmail: upload → authorize → poll complete → step 4", async ({ page }) => {
    await stubStatus(page);
    await page.context().route(
      "**/api/integrations/gmail/upload-client-secret",
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true }),
        });
      }
    );
    await page.context().route(
      "**/api/integrations/gmail/start-auth",
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            auth_url: "https://accounts.google.com/o/oauth2/auth?client_id=stub",
          }),
        });
      }
    );

    let statusHits = 0;
    await page.context().route(
      "**/api/integrations/gmail/auth-status",
      async (route) => {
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
              state: "complete",
              email: "iris@markview.app",
            }),
          });
        }
      }
    );

    await page.goto("/settings");
    await page.getByRole("tab", { name: "comms" }).click();
    await page.getByTestId("iris-comms-setup-gmail").click();

    await expect(
      page.getByTestId("comms-wizard-tab-gmail")
    ).toHaveAttribute("aria-selected", "true");

    // Step 1 — through.
    await page.getByTestId("gmail-step1-next").click();

    // Step 2 — upload a fake desktop OAuth JSON via the file input.
    const fakeKeysJson = JSON.stringify({
      installed: {
        client_id: "stub.apps.googleusercontent.com",
        client_secret: "stub-secret",
        redirect_uris: ["http://localhost"],
      },
    });
    await page.getByTestId("gmail-file-input").setInputFiles({
      name: "client_secret_test.json",
      mimeType: "application/json",
      buffer: Buffer.from(fakeKeysJson),
    });
    await expect(
      page.getByTestId("gmail-file-dropzone")
    ).toContainText(/uploaded/, { timeout: 5_000 });
    await page.getByTestId("gmail-step2-next").click();

    // Step 3 — authorize + poll.
    await page.getByTestId("gmail-authorize-btn").click();
    await expect(page.getByTestId("gmail-poll-status")).toBeVisible({
      timeout: 5_000,
    });
    await expect(page.getByTestId("gmail-auth-link")).toBeVisible();

    // Within ~3s the second poll lands as 'complete' → step 4.
    await expect(page.getByTestId("gmail-confirm-ok")).toBeVisible({
      timeout: 6_000,
    });
    await expect(page.getByTestId("gmail-confirm-ok")).toContainText(
      /10 mail/
    );
  });
});

// ---------------------------------------------------------------------------
// TestConnectionButton — re-validation surface mounted on configured cards.
//
// The button only appears when `integrationsStatus().<which>.configured` is
// true, so we stub /status to return a configured shape and then assert the
// /test-connection POST resolves to a green "ok" dot.

const STATUS_CONFIGURED = {
  slack: {
    configured: true,
    tool_count: 10,
    team: "Mock Workspace",
  },
  gmail: {
    configured: true,
    tool_count: 10,
    email: "iris@markview.app",
  },
  next_steps: [],
};

test.describe("Iris test-connection — happy paths", () => {
  test.beforeEach(async ({ page }) => {
    page.on("pageerror", (err) => {
      // eslint-disable-next-line no-console
      console.log("[page error]", err.message);
    });
  });

  test("Slack: test connection returns ok with team", async ({ page }) => {
    await stubStatus(page, STATUS_CONFIGURED);
    await page.context().route(
      "**/api/integrations/test-connection?which=slack",
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            team: "Mock Workspace",
            user: "iris-test",
          }),
        });
      }
    );

    await page.goto("/settings");
    await page.getByRole("tab", { name: "comms" }).click();

    const btn = page.getByTestId("iris-test-connection-btn-slack");
    await expect(btn).toBeVisible();
    await btn.click();

    await expect(
      page.getByTestId("iris-test-connection-ok-slack")
    ).toBeVisible({ timeout: 5_000 });
    await expect(
      page.getByTestId("iris-test-connection-ok-slack")
    ).toContainText(/Mock Workspace/);
  });

  test("Gmail: test connection returns ok with email", async ({ page }) => {
    await stubStatus(page, STATUS_CONFIGURED);
    await page.context().route(
      "**/api/integrations/test-connection?which=gmail",
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            email: "iris@markview.app",
          }),
        });
      }
    );

    await page.goto("/settings");
    await page.getByRole("tab", { name: "comms" }).click();

    const btn = page.getByTestId("iris-test-connection-btn-gmail");
    await expect(btn).toBeVisible();
    await btn.click();

    await expect(
      page.getByTestId("iris-test-connection-ok-gmail")
    ).toBeVisible({ timeout: 5_000 });
    await expect(
      page.getByTestId("iris-test-connection-ok-gmail")
    ).toContainText(/iris@markview\.app/);
  });
});
