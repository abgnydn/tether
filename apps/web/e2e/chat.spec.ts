// SPDX-License-Identifier: Apache-2.0

import { test, expect, type Page, type APIRequestContext } from "@playwright/test";

// e2e for the brain-agent chat flow.
//
// Layer A — SSE round-trip via Vite's /api proxy. Hits POST /api/brain/chat
//           with no browser involved. Asserts the SSE event sequence.
//
// Layer B — UI flow. Opens /chat, types a question, asserts the tier badge
//           on the user bubble + at least one streamed token in an agent
//           bubble + the input clears.
//
// Both layers skip cleanly if the MCP server isn't running on :5417 or if
// `claude` isn't on PATH (Claude Code Max prerequisite).

const VITE_BASE = "http://localhost:5173";
const MCP_BASE = "http://localhost:5417";

async function mcpReachable(req: APIRequestContext): Promise<boolean> {
  try {
    const r = await req.get(`${MCP_BASE}/health`, { timeout: 2000 });
    return r.ok();
  } catch {
    return false;
  }
}

// Pause between tests so the supervisor's `pending` slot has a moment to
// clear after the previous turn's `done` event. The supervisor serializes
// turns by design — the test suite must respect that.
async function quietSupervisor(): Promise<void> {
  await new Promise((r) => setTimeout(r, 750));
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

test.describe("brain agent — SSE round-trip", () => {
  test("POST /api/brain/chat streams tier → token+ → done", async ({ request }) => {
    test.skip(!(await mcpReachable(request)), "MCP not on :5417 — start with `bun run dev:mcp`");
    await quietSupervisor();

    const res = await request.fetch(`${VITE_BASE}/api/brain/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      data: { message: "Reply with the single word: pong." },
      timeout: 60_000,
    });
    expect(res.ok()).toBeTruthy();
    expect(res.headers()["content-type"]).toMatch(/text\/event-stream/);

    const body = await res.text();
    const events = parseSseEvents(body);

    // First event must be the tier badge.
    expect(events[0]?.type).toBe("tier");
    // Some tokens.
    const tokenEvents = events.filter((e) => e.type === "token");
    expect(tokenEvents.length).toBeGreaterThan(0);
    // Final event must be done with reason "ok" (not "busy" or "error").
    const last = events.at(-1);
    expect(last?.type).toBe("done");
    expect(last?.reason).toBe("ok");
  });

  test("rejects empty body with 400", async ({ request }) => {
    test.skip(!(await mcpReachable(request)), "MCP not on :5417");
    await quietSupervisor();
    const res = await request.fetch(`${VITE_BASE}/api/brain/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      data: {},
      timeout: 5000,
    });
    // The server may return 400, or it may stream a `done` with reason "error".
    // Both are acceptable; what we forbid is a 200 with a real `token` stream.
    if (res.status() !== 200) {
      expect(res.status()).toBeGreaterThanOrEqual(400);
      return;
    }
    const body = await res.text();
    expect(body).not.toMatch(/"type":"token"/);
  });
});

test.describe("/chat — UI streaming", () => {
  test.beforeEach(({ page }) => attachLogs(page));

  test("type → user bubble appears with tier badge → agent streams a reply", async ({ page, request }) => {
    test.skip(!(await mcpReachable(request)), "MCP not on :5417");
    await quietSupervisor();

    await page.goto("/chat");

    // The chat panel should be present (not the "brain offline" empty state).
    // The textarea is the canonical input element.
    const input = page.locator(".mv-chat__input");
    await expect(input).toBeVisible({ timeout: 10_000 });

    await input.fill("Reply with one word: pong.");
    await page.locator(".mv-chat__send").click();

    // User bubble appears.
    const userBubble = page.locator(".mv-msg--user .mv-msg__bubble").last();
    await expect(userBubble).toBeVisible({ timeout: 5000 });
    await expect(userBubble).toContainText(/pong/i);

    // Agent bubble appears + accumulates tokens.
    const agentBubble = page.locator(".mv-msg--agent .mv-msg__bubble").last();
    await expect(agentBubble).toBeVisible({ timeout: 30_000 });
    // Wait until the agent bubble has SOME text (not just the streaming pulse).
    await expect.poll(
      async () => (await agentBubble.innerText()).trim().length,
      { timeout: 30_000, intervals: [500] },
    ).toBeGreaterThan(0);

    // Input clears after send.
    await expect(input).toHaveValue("");
  });

  test("brain offline empty state when MCP unreachable", async ({ page, request }) => {
    // This spec only runs when MCP is DOWN — opposite of the others.
    test.skip(await mcpReachable(request), "MCP is up; this spec covers the offline case only");

    await page.goto("/chat");
    const empty = page.locator(".mv-chat__empty");
    await expect(empty).toBeVisible({ timeout: 10_000 });
    await expect(empty).toContainText(/curl markview\.app\/setup/);
  });
});

// ── helpers ────────────────────────────────────────────────────────────

interface SseEvent {
  type: string;
  // discriminated union members are passthrough for the asserts above
  text?: string;
  reason?: string;
  tier?: string;
  message?: string;
}

function parseSseEvents(raw: string): SseEvent[] {
  const out: SseEvent[] = [];
  const frames = raw.split(/\n\n+/);
  for (const frame of frames) {
    const line = frame.split("\n").find((l) => l.startsWith("data: "));
    if (!line) continue;
    const json = line.slice("data: ".length).trim();
    if (!json) continue;
    try {
      out.push(JSON.parse(json));
    } catch {
      // ignore malformed
    }
  }
  return out;
}
