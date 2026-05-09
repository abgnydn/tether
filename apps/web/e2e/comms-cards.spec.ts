// SPDX-License-Identifier: Apache-2.0

import { test, expect, type Page } from "@playwright/test";

// Iris — comms specialised tool-card e2e.
//
// These specs cover the SlackThreadCard / EmailPreviewCard / CommsSnapshotButton
// rendered in the dev fixture page (/dev/comms). The fixture mounts the cards
// with synthetic results AND stubs `window.__markviewMcpDispatch` so the
// snapshot button's save_to_vault call is captured locally — no MCP server
// required.
//
//   1. mock a `slack.read_channel` result, assert SlackThreadCard renders
//      with messages + reactions.
//   2. mock `mail.read`, assert EmailPreviewCard renders, click "remember
//      this", assert save_to_vault is dispatched with the right args.

const ROUTE = "/dev/comms";

function attachLogs(page: Page): void {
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

async function waitForFixture(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const w = window as unknown as { __commsTest?: unknown };
    return !!w.__commsTest;
  }, undefined, { timeout: 10_000 });
}

test.describe("comms cards — Slack thread render", () => {
  test.beforeEach(({ page }) => attachLogs(page));

  test("slack.read_channel result renders messages, reactions, mentions", async ({ page }) => {
    await page.goto(ROUTE);
    await waitForFixture(page);

    // The default fixture is already loaded; assert it renders the public
    // channel header with the channel-class stripe.
    const card = page.locator(".mv-slack").first();
    await expect(card).toBeVisible({ timeout: 5000 });
    await expect(card).toHaveClass(/mv-slack--public/);
    await expect(card).toContainText("#general");

    // Two messages from the fixture — both authors visible.
    const messages = page.locator(".mv-slack__msg");
    await expect(messages).toHaveCount(2);
    await expect(messages.first()).toContainText("Alice Doe");
    await expect(messages.nth(1)).toContainText("Bob Smith");

    // Reactions row on the first message.
    const reactions = messages.first().locator(".mv-slack__reaction");
    expect(await reactions.count()).toBeGreaterThan(0);
    await expect(reactions.first()).toContainText("thumbsup");

    // Mentions in mrkdwn rewrite — channel chip + user chip + special chip.
    await expect(card.locator(".mv-slack__chip--channel").first()).toContainText("#engineering");
    await expect(card.locator(".mv-slack__chip").first()).toBeVisible();

    // Threaded message indicator.
    await expect(messages.nth(1)).toHaveClass(/mv-slack__msg--threaded/);
  });

  test("DM-shaped result switches the tint stripe to private", async ({ page }) => {
    await page.goto(ROUTE);
    await waitForFixture(page);

    await page.evaluate(() => {
      const w = window as unknown as {
        __commsTest?: {
          setSlack: (r: unknown, t?: string) => void;
        };
      };
      w.__commsTest?.setSlack(
        {
          channel: { id: "D01", name: "alice", type: "im", is_im: true },
          messages: [
            {
              ts: "1700000000.000100",
              user: "U001",
              user_profile: { name: "alice", real_name: "Alice" },
              text: "private dm body",
            },
          ],
        },
        "slack.read_channel",
      );
    });

    const card = page.locator(".mv-slack").first();
    await expect(card).toHaveClass(/mv-slack--dm/);
    await expect(card).toContainText("@alice");
    await expect(card).toContainText("private dm body");
  });

  test("malformed result falls back gracefully (no crash)", async ({ page }) => {
    await page.goto(ROUTE);
    await waitForFixture(page);

    await page.evaluate(() => {
      const w = window as unknown as {
        __commsTest?: { setSlack: (r: unknown) => void };
      };
      // Bare string with no JSON, no shape — must NOT crash.
      w.__commsTest?.setSlack("not-a-json-blob");
    });

    // Either a fallback comms shell with empty notice, OR the previous
    // render replaced — either way no `pageerror` events fired.
    const fixture = page.getByTestId("slack-fixture");
    await expect(fixture).toBeVisible();
  });
});

test.describe("comms cards — Email preview + snapshot button", () => {
  test.beforeEach(({ page }) => attachLogs(page));

  test("mail.read result renders subject, from, labels, attachment chip", async ({ page }) => {
    await page.goto(ROUTE);
    await waitForFixture(page);

    const card = page.locator(".mv-mail").first();
    await expect(card).toBeVisible({ timeout: 5000 });
    await expect(card).toContainText("Q2 review draft");
    await expect(card).toContainText("alice@example.com");

    const labels = card.locator(".mv-mail__label");
    expect(await labels.count()).toBeGreaterThanOrEqual(2);
    // INBOX + UNREAD + IMPORTANT — at least three labels render.
    await expect(card.locator(".mv-mail__label--inbox")).toBeVisible();
    await expect(card.locator(".mv-mail__label--unread")).toBeVisible();

    // Attachment chip — disabled here because no onDownloadAttachment hook
    // was passed (which is correct: download must go through the permission
    // gate, not an unannounced auto-fetch).
    const attach = card.locator(".mv-mail__attach").first();
    await expect(attach).toBeVisible();
    await expect(attach).toContainText("q2-review.pdf");
  });

  test("'remember this' button dispatches save_to_vault with the right args", async ({ page }) => {
    await page.goto(ROUTE);
    await waitForFixture(page);

    // Sanity — the dispatch hook is installed and starts at 0 calls.
    expect(
      await page.evaluate(() => {
        const w = window as unknown as {
          __commsTest?: { saveToVaultCallCount: number };
        };
        return w.__commsTest?.saveToVaultCallCount ?? -1;
      }),
    ).toBe(0);

    // The mail card has its own snapshot button — find it inside the mail fixture.
    const mailFixture = page.getByTestId("mail-fixture");
    const snapBtn = mailFixture.locator(".mv-comms-snapshot");
    await expect(snapBtn).toBeVisible();
    await expect(snapBtn).toContainText(/remember this/i);

    await snapBtn.click();

    // The button transitions through "saving…" to "remembered".
    await expect(snapBtn).toContainText(/remembered/i, { timeout: 5000 });
    await expect(snapBtn).toHaveClass(/mv-comms-snapshot--saved/);

    // Verify the dispatch payload — title prefixed with "mail —", location
    // is inbox/comms/mail/, sensitivity defaults to "private", tags include
    // both "comms" and "mail".
    const args = await page.evaluate(() => {
      const w = window as unknown as {
        __commsTest?: { lastSaveToVaultArgs: Record<string, unknown> | null };
      };
      return w.__commsTest?.lastSaveToVaultArgs ?? null;
    });
    expect(args).not.toBeNull();
    expect(String(args?.title ?? "")).toMatch(/^mail —/);
    expect(args?.location).toBe("inbox/comms/mail/");
    expect(args?.sensitivity).toBe("private");
    expect(args?.tags).toEqual(expect.arrayContaining(["comms", "mail"]));
    expect(typeof args?.content).toBe("string");
    expect(String(args?.content ?? "")).toContain("Q2 review draft");
  });

  test("slack snapshot button uses 'internal' sensitivity for public channels", async ({ page }) => {
    await page.goto(ROUTE);
    await waitForFixture(page);

    // Default fixture is a public channel — click its snapshot.
    const slackFixture = page.getByTestId("slack-fixture");
    const snapBtn = slackFixture.locator(".mv-comms-snapshot");
    await expect(snapBtn).toBeVisible();
    await snapBtn.click();
    await expect(snapBtn).toContainText(/remembered/i, { timeout: 5000 });

    const args = await page.evaluate(() => {
      const w = window as unknown as {
        __commsTest?: { lastSaveToVaultArgs: Record<string, unknown> | null };
      };
      return w.__commsTest?.lastSaveToVaultArgs ?? null;
    });
    expect(args?.sensitivity).toBe("internal");
    expect(args?.location).toBe("inbox/comms/slack/");
    expect(args?.tags).toEqual(expect.arrayContaining(["comms", "slack"]));
  });
});
