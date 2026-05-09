// SPDX-License-Identifier: Apache-2.0

import { test, expect, type APIRequestContext, type Page } from "@playwright/test";

// Asclepius — crash-resume e2e for the brain-agent chat path.
//
// Covers the failure mode where the supervisor recovers on the SERVER but the
// BROWSER's UI is left frozen at a half-streamed bubble. The fix:
//   - server emits {type:'agent_recovered', message, lostAt} mid-turn
//   - SPA shows a restoration banner with [Resume] / [Dismiss] buttons
//   - Resume re-issues the saved prompt; Dismiss POSTs to clear server state
//
// Both specs mock the SSE endpoint so the test doesn't require a live claude
// subprocess. They DO require MCP on :5417 for the GET /last-message route
// in the dismiss path — but neither of these specs uses that path; they only
// exercise the SSE-driven banner. We auto-skip if MCP is unreachable.

const MCP_BASE = "http://localhost:5417";

async function mcpReachable(req: APIRequestContext): Promise<boolean> {
  try {
    const r = await req.get(`${MCP_BASE}/health`, { timeout: 2000 });
    return r.ok();
  } catch {
    return false;
  }
}

function attachLogs(page: Page) {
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

test.describe("brain agent — crash resume", () => {
  test.beforeEach(({ page }) => attachLogs(page));

  test("agent_recovered SSE event renders restoration banner with message text", async ({
    page,
    request,
  }) => {
    test.skip(!(await mcpReachable(request)), "MCP not on :5417");

    // Stub /api/brain/last-message so the onMount fetch doesn't surface a
    // pre-existing lost message and confuse the assertion. We want the
    // banner to come from the SSE event, not the mount fetch.
    await page.route("**/api/brain/last-message", async (route) => {
      await route.fulfill({
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: null, lostAt: null }),
      });
    });

    const lostText = "what is the meaning of veil cohort blending?";
    const lostAt = new Date().toISOString();

    // Mock the SSE endpoint to emit a tier badge, then an `agent_recovered`
    // event, then `done`. This is the wire shape the supervisor produces
    // when it crashes mid-turn AND auto-respawns.
    //
    // We only intercept POSTs — the SPA's onMount probeBrain fires an OPTIONS
    // request to the same path, and intercepting that would either bump our
    // call counter or short-circuit the brain-reachable check.
    await page.route("**/api/brain/chat", async (route, req) => {
      if (req.method() !== "POST") {
        await route.continue();
        return;
      }
      const sseBody = [
        `data: ${JSON.stringify({ type: "tier", tier: "internal", escalated: false })}\n\n`,
        `data: ${JSON.stringify({ type: "agent_recovered", message: lostText, lostAt })}\n\n`,
        `data: ${JSON.stringify({ type: "done", reason: "agent-error" })}\n\n`,
      ].join("");
      await route.fulfill({
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        },
        body: sseBody,
      });
    });

    await page.goto("/chat");
    const input = page.locator(".mv-chat__input");
    await expect(input).toBeVisible({ timeout: 10_000 });

    await input.fill(lostText);
    await page.locator(".mv-chat__send").click();

    // The restoration banner appears with the message preview AND the
    // [Resume] / [Dismiss] buttons.
    const banner = page.locator(".mv-chat__resume-banner");
    await expect(banner).toBeVisible({ timeout: 5000 });
    await expect(banner).toContainText(lostText);
    await expect(banner.locator(".mv-chat__resume-btn--primary")).toHaveText(
      /resume/i,
    );
    await expect(
      banner.locator(".mv-chat__resume-btn:not(.mv-chat__resume-btn--primary)"),
    ).toHaveText(/dismiss/i);
  });

  test("clicking Resume re-issues the same message body to /api/brain/chat", async ({
    page,
    request,
  }) => {
    test.skip(!(await mcpReachable(request)), "MCP not on :5417");

    // Same: silence the mount-time fetch so the banner only comes from SSE.
    await page.route("**/api/brain/last-message", async (route) => {
      await route.fulfill({
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: null, lostAt: null }),
      });
    });

    const lostText = "explain the temple permission flow";
    const lostAt = new Date().toISOString();

    // Track only POSTs to the chat endpoint and what bodies they sent. The
    // SPA's onMount probes /api/brain/chat with OPTIONS; we let those pass
    // through to the real endpoint so they don't bump our POST counter.
    const sentBodies: string[] = [];
    let postCount = 0;
    await page.route("**/api/brain/chat", async (route, req) => {
      // Only intercept POSTs. Continue OPTIONS (probeBrain) and others.
      if (req.method() !== "POST") {
        await route.continue();
        return;
      }
      postCount += 1;
      sentBodies.push(req.postData() ?? "");
      // First POST: emit `agent_recovered` so the banner appears.
      // Second POST (the Resume): reply with a normal stream so the test
      // confirms the resend reached the same endpoint.
      const isFirst = postCount === 1;
      const sseBody = isFirst
        ? [
            `data: ${JSON.stringify({ type: "tier", tier: "internal", escalated: false })}\n\n`,
            `data: ${JSON.stringify({ type: "agent_recovered", message: lostText, lostAt })}\n\n`,
            `data: ${JSON.stringify({ type: "done", reason: "agent-error" })}\n\n`,
          ].join("")
        : [
            `data: ${JSON.stringify({ type: "tier", tier: "internal", escalated: false })}\n\n`,
            `data: ${JSON.stringify({ type: "token", text: "resumed-ok" })}\n\n`,
            `data: ${JSON.stringify({ type: "done", reason: "ok" })}\n\n`,
          ].join("");
      await route.fulfill({
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        },
        body: sseBody,
      });
    });

    await page.goto("/chat");
    const input = page.locator(".mv-chat__input");
    await expect(input).toBeVisible({ timeout: 10_000 });

    await input.fill(lostText);
    await page.locator(".mv-chat__send").click();

    const banner = page.locator(".mv-chat__resume-banner");
    await expect(banner).toBeVisible({ timeout: 5000 });

    // Click Resume — this should fire a second POST /api/brain/chat with
    // the same message body.
    await banner.locator(".mv-chat__resume-btn--primary").click();

    await expect.poll(() => postCount, { timeout: 5000 }).toBeGreaterThanOrEqual(2);
    // Both bodies must contain the lost message text.
    expect(sentBodies.length).toBeGreaterThanOrEqual(2);
    for (const body of sentBodies) {
      expect(body).toContain(lostText);
    }
    // Verify the resumed turn actually streamed back.
    const lastAgent = page.locator(".mv-msg--agent .mv-msg__bubble").last();
    await expect(lastAgent).toContainText(/resumed-ok/, { timeout: 5000 });
    // And the banner should be gone (Resume clears it before the resend).
    await expect(banner).toBeHidden();
  });
});
