// SPDX-License-Identifier: Apache-2.0

/**
 * /api/brain/docs — same-origin GET returning the brain-agent's known
 * doc-summary registry.
 *
 * Tests cover:
 *   1. 200 + empty list before any tool_use has fired
 *   2. populated list after a simulated tool_use via the supervisor's
 *      `_emitToolUseForTests()` seam
 *   3. JSON content-type
 *   4. Same-origin guard rejects missing / cross-origin requests
 *   5. 127.0.0.1 origin allowed
 *
 * Run via: bun test apps/mcp/test/brain-docs-route.test.ts
 */
import { describe, expect, it } from "bun:test";
import { Hono } from "hono";

import type {
  BrainAgentSupervisor,
  DocSummary,
  SessionSummary,
  ToolUsePulse,
} from "../src/brain-agent.ts";
import { createBrainDocsRouter } from "../src/brain-docs-route.ts";

/**
 * Hand-rolled supervisor stub. The docs route reads `listKnownDocs()`; the
 * events route reads `onToolUse()` + `currentSessions()`. We expose all of
 * them plus an `emit()` test seam mirroring the real `_emitToolUseForTests()`
 * so the populated-docs spec doesn't need a real supervisor.
 */
function stubSupervisor(): BrainAgentSupervisor & {
  __seed: (pulse: ToolUsePulse, title?: string) => void;
} {
  const docs = new Map<string, DocSummary>();
  const titles = new Map<string, string>();
  return {
    onToolUse: () => () => undefined,
    listKnownDocs(): DocSummary[] {
      return [...docs.values()].sort((a, b) => b.lastTouched - a.lastTouched);
    },
    currentSessions(): SessionSummary[] {
      return [];
    },
    __seed(pulse: ToolUsePulse, title?: string): void {
      const pidStr = pulse.pid !== undefined ? String(pulse.pid) : null;
      for (const id of pulse.docIds) {
        if (title && !titles.has(id)) titles.set(id, title);
        const existing = docs.get(id);
        const sessions = (() => {
          if (pidStr === null) return existing?.sessions ?? [];
          const prev = existing?.sessions ?? [];
          return [pidStr, ...prev.filter((p) => p !== pidStr)].slice(0, 8);
        })();
        docs.set(id, {
          id,
          title: titles.get(id) ?? existing?.title ?? id,
          lastTouched: pulse.ts,
          sessions,
        });
      }
    },
  } as unknown as BrainAgentSupervisor & {
    __seed: (pulse: ToolUsePulse, title?: string) => void;
  };
}

function buildApp(supervisor: BrainAgentSupervisor) {
  const app = new Hono();
  app.route("/api/brain", createBrainDocsRouter({ supervisor }));
  return app;
}

const ALLOW_HEADERS = { Origin: "http://localhost:5173" };

describe("/api/brain/docs", () => {
  it("returns empty when no tool_use has fired yet", async () => {
    const app = buildApp(stubSupervisor());
    const res = await app.fetch(
      new Request("http://localhost:5417/api/brain/docs", {
        headers: ALLOW_HEADERS,
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Array.isArray(body.docs)).toBe(true);
    expect((body.docs as unknown[]).length).toBe(0);
  });

  it("returns populated list after a simulated tool_use", async () => {
    const sup = stubSupervisor();
    sup.__seed(
      {
        tool: "get_document",
        docIds: ["papers/2026-bitnet.md"],
        pid: 91234,
        ts: 1714229430000,
      },
      "BitNet 2026",
    );
    sup.__seed({
      tool: "search_docs",
      docIds: ["papers/2025-attention.md", "papers/2026-bitnet.md"],
      pid: 91234,
      ts: 1714229440000,
    });

    const app = buildApp(sup);
    const res = await app.fetch(
      new Request("http://localhost:5417/api/brain/docs", {
        headers: ALLOW_HEADERS,
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { docs: DocSummary[] };
    expect(body.docs.length).toBe(2);
    // Sorted by lastTouched desc — both got touched at ts=...440000 in the
    // second seed. The `bitnet` doc carries the cached title from the first.
    const byId = new Map(body.docs.map((d) => [d.id, d]));
    const bitnet = byId.get("papers/2026-bitnet.md");
    const attention = byId.get("papers/2025-attention.md");
    expect(bitnet).toBeDefined();
    expect(bitnet?.title).toBe("BitNet 2026");
    expect(bitnet?.sessions).toEqual(["91234"]);
    expect(bitnet?.lastTouched).toBe(1714229440000);
    expect(attention).toBeDefined();
    expect(attention?.title).toBe("papers/2025-attention.md");
    expect(attention?.sessions).toEqual(["91234"]);
  });

  it("returns application/json content-type", async () => {
    const app = buildApp(stubSupervisor());
    const res = await app.fetch(
      new Request("http://localhost:5417/api/brain/docs", {
        headers: ALLOW_HEADERS,
      }),
    );
    expect(res.status).toBe(200);
    const ct = res.headers.get("content-type") ?? "";
    expect(ct.toLowerCase()).toContain("application/json");
  });

  it("same-origin guard rejects missing / cross-origin requests", async () => {
    const app = buildApp(stubSupervisor());

    // Missing Origin header → 403.
    const noOrigin = await app.fetch(
      new Request("http://localhost:5417/api/brain/docs"),
    );
    expect(noOrigin.status).toBe(403);
    const noBody = (await noOrigin.json()) as Record<string, unknown>;
    expect(typeof noBody.error).toBe("string");

    // Cross-origin → 403.
    const evil = await app.fetch(
      new Request("http://localhost:5417/api/brain/docs", {
        headers: { Origin: "https://evil.example.com" },
      }),
    );
    expect(evil.status).toBe(403);
  });

  it("127.0.0.1 origin allowed (mirrors audit-health pattern)", async () => {
    const app = buildApp(stubSupervisor());
    const res = await app.fetch(
      new Request("http://localhost:5417/api/brain/docs", {
        headers: { Origin: "http://127.0.0.1:5173" },
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Array.isArray(body.docs)).toBe(true);
  });

  it("response shape — { docs: [] } with no extra noise", async () => {
    const app = buildApp(stubSupervisor());
    const res = await app.fetch(
      new Request("http://localhost:5417/api/brain/docs", {
        headers: ALLOW_HEADERS,
      }),
    );
    const body = (await res.json()) as Record<string, unknown>;
    // Only `docs` key — keeps wire shape stable for the SPA hook contract.
    expect(Object.keys(body).sort()).toEqual(["docs"]);
  });
});
