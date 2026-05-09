// SPDX-License-Identifier: Apache-2.0

/**
 * /api/brain/events — same-origin SSE stream forwarding supervisor
 * `tool_use` pulses.
 *
 * Tests cover:
 *   1. 200 + content-type `text/event-stream` on a valid request
 *   2. Same-origin guard rejects missing / cross-origin requests
 *   3. Pulse event lands on the SSE stream when the supervisor stub fires
 *      a synthetic tool_use
 *   4. Cancelling the response detaches the listener (no leak)
 *   5. extractDocIdsFromToolInput() shallow-walks the args correctly
 *
 * Run via: bun test apps/mcp/test/brain-events-route.test.ts
 */
import { afterEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { Hono } from "hono";

import type {
  BrainAgentSupervisor,
  DocSummary,
  SessionSummary,
  ToolUsePulse,
} from "../src/brain-agent.ts";
import { extractDocIdsFromToolInput } from "../src/brain-agent.ts";
import { createBrainDocsRouter } from "../src/brain-docs-route.ts";

/**
 * Hand-rolled supervisor stub exposing only the slice the events route
 * uses (`onToolUse`, `currentSessions`, `listKnownDocs`). The internal
 * EventEmitter lets the test fire synthetic pulses from outside without
 * spinning up a real claude-p subprocess.
 */
class StubSupervisor {
  private bus = new EventEmitter();
  private sessions: SessionSummary[] = [];
  onToolUse(listener: (pulse: ToolUsePulse) => void): () => void {
    this.bus.on("tool_use", listener);
    return () => this.bus.off("tool_use", listener);
  }
  currentSessions(): SessionSummary[] {
    return this.sessions.slice();
  }
  listKnownDocs(): DocSummary[] {
    return [];
  }
  setSessions(sessions: SessionSummary[]) {
    this.sessions = sessions.slice();
  }
  fire(pulse: ToolUsePulse) {
    this.bus.emit("tool_use", pulse);
  }
  listenerCount(): number {
    return this.bus.listenerCount("tool_use");
  }
}

function buildApp(
  supervisor: StubSupervisor,
  opts?: { heartbeatIntervalMs?: number },
) {
  const app = new Hono();
  app.route(
    "/api/brain",
    createBrainDocsRouter({
      supervisor: supervisor as unknown as BrainAgentSupervisor,
      // Disable keepalive in tests so we can read deterministic frames.
      keepaliveIntervalMs: 0,
      // Disable heartbeat by default in tests so the pulse spec reads a
      // deterministic frame; the heartbeat spec opts in explicitly.
      heartbeatIntervalMs: opts?.heartbeatIntervalMs ?? 0,
    }),
  );
  return app;
}

const ALLOW_HEADERS = { Origin: "http://localhost:5173" };

let openControllers: AbortController[] = [];

afterEach(() => {
  for (const ac of openControllers) {
    try {
      ac.abort();
    } catch {
      /* ok */
    }
  }
  openControllers = [];
});

async function readOnePulse(
  res: Response,
  timeoutMs = 1500,
): Promise<{ raw: string; parsed: unknown }> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let buffer = "";
  while (Date.now() < deadline) {
    const { value, done } = await Promise.race([
      reader.read(),
      new Promise<{ value: undefined; done: true }>((resolve) =>
        setTimeout(() => resolve({ value: undefined, done: true }), 200),
      ),
    ]);
    if (done) break;
    if (value) buffer += decoder.decode(value, { stream: true });
    // Look for a `data:` frame (skip `:` comment frames).
    const lines = buffer.split("\n\n");
    for (const block of lines) {
      const m = block.match(/^data: (.*)$/m);
      if (m && m[1]) {
        try {
          await reader.cancel();
        } catch {
          /* ok */
        }
        return { raw: block, parsed: JSON.parse(m[1]) };
      }
    }
  }
  try {
    await reader.cancel();
  } catch {
    /* ok */
  }
  throw new Error(`no data frame within ${timeoutMs}ms; got: ${buffer}`);
}

describe("/api/brain/events", () => {
  it("200 + content-type text/event-stream", async () => {
    const sup = new StubSupervisor();
    const app = buildApp(sup);
    const res = await app.fetch(
      new Request("http://localhost:5417/api/brain/events", {
        headers: ALLOW_HEADERS,
      }),
    );
    expect(res.status).toBe(200);
    const ct = res.headers.get("content-type") ?? "";
    expect(ct.toLowerCase()).toContain("text/event-stream");
    // Cleanup: drain so the controller doesn't leak.
    try {
      await res.body?.cancel();
    } catch {
      /* ok */
    }
  });

  it("same-origin guard rejects missing / cross-origin requests", async () => {
    const sup = new StubSupervisor();
    const app = buildApp(sup);

    const noOrigin = await app.fetch(
      new Request("http://localhost:5417/api/brain/events"),
    );
    expect(noOrigin.status).toBe(403);

    const evil = await app.fetch(
      new Request("http://localhost:5417/api/brain/events", {
        headers: { Origin: "https://evil.example.com" },
      }),
    );
    expect(evil.status).toBe(403);
  });

  it("emits a pulse event when the supervisor fires tool_use", async () => {
    const sup = new StubSupervisor();
    const app = buildApp(sup);

    const res = await app.fetch(
      new Request("http://localhost:5417/api/brain/events", {
        headers: ALLOW_HEADERS,
      }),
    );
    expect(res.status).toBe(200);

    // Fire on the next tick so the SSE start() callback has wired the
    // listener before we publish.
    setTimeout(() => {
      sup.fire({
        tool: "get_document",
        docIds: ["papers/2026-bitnet.md"],
        pid: 12345,
        ts: 1714229430000,
      });
    }, 30);

    const { parsed } = await readOnePulse(res);
    const evt = parsed as Record<string, unknown>;
    expect(evt.type).toBe("pulse");
    expect(Array.isArray(evt.docIds)).toBe(true);
    expect((evt.docIds as string[])[0]).toBe("papers/2026-bitnet.md");
    expect(Array.isArray(evt.pids)).toBe(true);
    expect((evt.pids as string[])[0]).toBe("12345");
    expect(evt.tool).toBe("get_document");
    expect(typeof evt.ts).toBe("number");
  });

  it("emits heartbeat events at ~5s cadence (overridable)", async () => {
    const sup = new StubSupervisor();
    sup.setSessions([
      { id: "12345", title: "claude-2345", lastTouched: 1714229430000 },
    ]);
    // Use a 60ms cadence so two heartbeats arrive comfortably under the
    // readOnePulse 1500ms timeout. Pulse listener is unused — we expect a
    // heartbeat to be the first data frame.
    const app = buildApp(sup, { heartbeatIntervalMs: 60 });

    const res = await app.fetch(
      new Request("http://localhost:5417/api/brain/events", {
        headers: ALLOW_HEADERS,
      }),
    );
    expect(res.status).toBe(200);

    // Read the first data frame; should be a heartbeat (no tool_use was fired).
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let firstHeartbeatTs = 0;
    let secondHeartbeatTs = 0;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && secondHeartbeatTs === 0) {
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise<{ value: undefined; done: true }>((resolve) =>
          setTimeout(() => resolve({ value: undefined, done: true }), 200),
        ),
      ]);
      if (done) break;
      if (value) buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        const m = block.match(/^data: (.*)$/m);
        if (m && m[1]) {
          const evt = JSON.parse(m[1]) as Record<string, unknown>;
          if (evt.type === "heartbeat") {
            if (firstHeartbeatTs === 0) {
              firstHeartbeatTs = evt.ts as number;
              expect(Array.isArray(evt.sessions)).toBe(true);
              expect((evt.sessions as SessionSummary[])[0]?.id).toBe("12345");
            } else {
              secondHeartbeatTs = evt.ts as number;
            }
          }
        }
      }
    }
    try {
      await reader.cancel();
    } catch {
      /* ok */
    }
    expect(firstHeartbeatTs).toBeGreaterThan(0);
    expect(secondHeartbeatTs).toBeGreaterThan(0);
    // Two consecutive heartbeats should be ~60ms apart but allow generous
    // slack for runner jitter (10ms minimum, 600ms maximum).
    const delta = secondHeartbeatTs - firstHeartbeatTs;
    expect(delta).toBeGreaterThanOrEqual(10);
    expect(delta).toBeLessThanOrEqual(600);
  });

  it("detaches the listener when the client cancels (no leak)", async () => {
    const sup = new StubSupervisor();
    const app = buildApp(sup);
    expect(sup.listenerCount()).toBe(0);

    const res = await app.fetch(
      new Request("http://localhost:5417/api/brain/events", {
        headers: ALLOW_HEADERS,
      }),
    );
    expect(res.status).toBe(200);
    // Allow the start() callback time to attach.
    await new Promise((r) => setTimeout(r, 30));
    expect(sup.listenerCount()).toBe(1);

    // Client disconnect → cancel the body stream.
    await res.body?.cancel();
    // Give the runtime a tick to flush the cancel callback.
    await new Promise((r) => setTimeout(r, 30));
    expect(sup.listenerCount()).toBe(0);
  });
});

describe("extractDocIdsFromToolInput", () => {
  it("walks the scalar field allowlist", () => {
    expect(
      extractDocIdsFromToolInput({ id: "papers/foo.md" }),
    ).toEqual(["papers/foo.md"]);
    expect(
      extractDocIdsFromToolInput({ doc_id: "x", path: "y", from: "z" }).sort(),
    ).toEqual(["x", "y", "z"]);
  });

  it("walks array fields", () => {
    expect(
      extractDocIdsFromToolInput({ ids: ["a", "b"], doc_ids: ["c"] }).sort(),
    ).toEqual(["a", "b", "c"]);
  });

  it("returns [] for non-objects / unknown shapes", () => {
    expect(extractDocIdsFromToolInput(null)).toEqual([]);
    expect(extractDocIdsFromToolInput(undefined)).toEqual([]);
    expect(extractDocIdsFromToolInput(42)).toEqual([]);
    expect(extractDocIdsFromToolInput("hi")).toEqual([]);
    expect(extractDocIdsFromToolInput({ unrelated: "field" })).toEqual([]);
  });

  it("dedupes overlapping fields", () => {
    expect(
      extractDocIdsFromToolInput({
        id: "x",
        doc_id: "x",
        ids: ["x", "y"],
      }).sort(),
    ).toEqual(["x", "y"]);
  });
});
