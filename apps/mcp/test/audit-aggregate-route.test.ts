// SPDX-License-Identifier: Apache-2.0

/**
 * /api/audit/aggregate — same-origin Hono route exposing aggregateAudit().
 *
 * Tests cover:
 *   1. 200 + correct shape on a valid request (group_by=tool)
 *   2. 400 on missing group_by
 *   3. 400 on invalid group_by
 *   4. 400 on invalid tier / decision enum
 *   5. 422 on malformed since
 *   6. 422 on malformed until
 *   7. since/until ISO-8601 + numeric ms both work; filters AND-combine
 *      with tool/tier/decision
 *   8. same-origin guard — missing Origin → 403, wrong Origin → 403,
 *      127.0.0.1 → 200
 *   9. limit cap honored — limit > MAX_LIMIT clamped to 1000
 *  10. limit=1 truncates and sets truncated=true
 *  11. empty audit log returns { groups: [], total_rows: 0, truncated: false }
 *  12. read-only — endpoint never appends to the audit log
 *
 * Run via: bun test apps/mcp/test/audit-aggregate-route.test.ts
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { AuditLog, type AuditRow } from "../src/audit.ts";
import { createAuditAggregateRouter } from "../src/audit-aggregate-route.ts";

let tmpDir: string;
let logPath: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "markview-audit-aggregate-route-"),
  );
  logPath = path.join(tmpDir, "audit.log.jsonl");
});

afterEach(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

const baseRow = (overrides: Partial<AuditRow> = {}): AuditRow => ({
  ts: "2026-04-26T10:00:00.000Z",
  tool: "brain_chat",
  args_hash: "sha256:t",
  decision: "allow",
  reason: null,
  duration_ms: 10,
  transport: "sse-internal",
  client_id: "sse_x",
  ...overrides,
});

function buildApp(audit: AuditLog) {
  const app = new Hono();
  app.route("/api/audit/aggregate", createAuditAggregateRouter({ audit }));
  return app;
}

const ALLOW_HEADERS = { Origin: "http://localhost:5173" };

describe("/api/audit/aggregate", () => {
  it("200 + correct shape on a valid group_by=tool request", async () => {
    const audit = new AuditLog(logPath);
    audit.append(baseRow({ tool: "brain_chat" }));
    audit.append(baseRow({ tool: "brain_chat" }));
    audit.append(baseRow({ tool: "search_docs" }));

    const app = buildApp(audit);
    const res = await app.fetch(
      new Request(
        "http://localhost:5417/api/audit/aggregate?group_by=tool",
        { headers: ALLOW_HEADERS },
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.group_by).toBe("tool");
    expect(body.total_rows).toBe(3);
    expect(body.total_groups).toBe(2);
    expect(body.truncated).toBe(false);
    const groups = body.groups as Array<Record<string, unknown>>;
    expect(Array.isArray(groups)).toBe(true);
    // Sort: count desc — brain_chat (2) before search_docs (1).
    expect(groups[0]!.group).toBe("brain_chat");
    expect(groups[0]!.count).toBe(2);
    expect(groups[1]!.group).toBe("search_docs");
    expect(groups[1]!.count).toBe(1);
    // Each group has the metric fields.
    for (const g of groups) {
      expect(typeof g.p50).toBe("number");
      expect(typeof g.p95).toBe("number");
      expect(typeof g.p99).toBe("number");
      expect(typeof g.avg).toBe("number");
      expect(typeof g.max).toBe("number");
      expect(typeof g.redacted_pct).toBe("number");
    }
  });

  it("400 on missing group_by", async () => {
    const audit = new AuditLog(logPath);
    const app = buildApp(audit);
    const res = await app.fetch(
      new Request("http://localhost:5417/api/audit/aggregate", {
        headers: ALLOW_HEADERS,
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(typeof body.error).toBe("string");
    expect(String(body.error)).toContain("group_by");
  });

  it("400 on invalid group_by value", async () => {
    const audit = new AuditLog(logPath);
    const app = buildApp(audit);
    const res = await app.fetch(
      new Request(
        "http://localhost:5417/api/audit/aggregate?group_by=banana",
        { headers: ALLOW_HEADERS },
      ),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(String(body.error)).toContain("group_by must be one of");
  });

  it("400 on invalid tier / decision enum value", async () => {
    const audit = new AuditLog(logPath);
    const app = buildApp(audit);

    const badTier = await app.fetch(
      new Request(
        "http://localhost:5417/api/audit/aggregate?group_by=tool&tier=cosmic",
        { headers: ALLOW_HEADERS },
      ),
    );
    expect(badTier.status).toBe(400);
    expect(String(((await badTier.json()) as { error: string }).error)).toContain(
      "tier",
    );

    const badDecision = await app.fetch(
      new Request(
        "http://localhost:5417/api/audit/aggregate?group_by=tool&decision=maybe",
        { headers: ALLOW_HEADERS },
      ),
    );
    expect(badDecision.status).toBe(400);
    expect(
      String(((await badDecision.json()) as { error: string }).error),
    ).toContain("decision");
  });

  it("422 on malformed since timestamp", async () => {
    const audit = new AuditLog(logPath);
    const app = buildApp(audit);
    const res = await app.fetch(
      new Request(
        "http://localhost:5417/api/audit/aggregate?group_by=tool&since=not-a-date",
        { headers: ALLOW_HEADERS },
      ),
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(String(body.error)).toContain("since");
  });

  it("422 on malformed until timestamp", async () => {
    const audit = new AuditLog(logPath);
    const app = buildApp(audit);
    const res = await app.fetch(
      new Request(
        "http://localhost:5417/api/audit/aggregate?group_by=tool&until=garbage",
        { headers: ALLOW_HEADERS },
      ),
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(String(body.error)).toContain("until");
  });

  it("filter combinations apply correctly (since/until ISO + tool + tier + decision)", async () => {
    const audit = new AuditLog(logPath);
    audit.append(
      baseRow({
        ts: "2026-04-26T09:00:00.000Z",
        tool: "brain_chat",
        tier: "public",
        decision: "allow",
      }),
    );
    audit.append(
      baseRow({
        ts: "2026-04-26T10:00:00.000Z",
        tool: "brain_chat",
        tier: "private",
        decision: "allow",
      }),
    );
    audit.append(
      baseRow({
        ts: "2026-04-26T11:00:00.000Z",
        tool: "brain_chat",
        tier: "private",
        decision: "deny",
      }),
    );
    audit.append(
      baseRow({
        ts: "2026-04-26T12:00:00.000Z",
        tool: "search_docs",
        tier: "private",
        decision: "allow",
      }),
    );

    const app = buildApp(audit);

    // ISO-8601 since/until — only the 10:00 + 11:00 rows fall in window.
    // Add tool + tier filter — only the 10:00 row qualifies.
    const url =
      "http://localhost:5417/api/audit/aggregate" +
      "?group_by=tier" +
      "&since=2026-04-26T10:00:00.000Z" +
      "&until=2026-04-26T11:00:00.000Z" +
      "&tool=brain_chat" +
      "&tier=private" +
      "&decision=allow";
    const res = await app.fetch(new Request(url, { headers: ALLOW_HEADERS }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.total_rows).toBe(1);
    const groups = body.groups as Array<{ group: string; count: number }>;
    expect(groups).toHaveLength(1);
    expect(groups[0]!.group).toBe("private");
    expect(groups[0]!.count).toBe(1);

    // Numeric unix-ms also accepted.
    const sinceMs = Date.parse("2026-04-26T10:00:00.000Z");
    const untilMs = Date.parse("2026-04-26T11:00:00.000Z");
    const res2 = await app.fetch(
      new Request(
        `http://localhost:5417/api/audit/aggregate?group_by=tool&since=${sinceMs}&until=${untilMs}`,
        { headers: ALLOW_HEADERS },
      ),
    );
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as Record<string, unknown>;
    // Two rows in [10:00, 11:00] window — both brain_chat.
    expect(body2.total_rows).toBe(2);
  });

  it("same-origin guard rejects missing / cross-origin requests; 127.0.0.1 allowed", async () => {
    const audit = new AuditLog(logPath);
    const app = buildApp(audit);

    // Missing Origin header → 403.
    const noOrigin = await app.fetch(
      new Request("http://localhost:5417/api/audit/aggregate?group_by=tool"),
    );
    expect(noOrigin.status).toBe(403);
    const noOriginBody = (await noOrigin.json()) as Record<string, unknown>;
    expect(noOriginBody.ok).toBe(false);

    // Cross-origin → 403.
    const evil = await app.fetch(
      new Request("http://localhost:5417/api/audit/aggregate?group_by=tool", {
        headers: { Origin: "https://evil.example.com" },
      }),
    );
    expect(evil.status).toBe(403);

    // 127.0.0.1 also allowed (mirrors audit-health).
    const ok = await app.fetch(
      new Request("http://localhost:5417/api/audit/aggregate?group_by=tool", {
        headers: { Origin: "http://127.0.0.1:5173" },
      }),
    );
    expect(ok.status).toBe(200);
  });

  it("limit cap honored — limit param above MAX_LIMIT clamped, limit=1 truncates", async () => {
    const audit = new AuditLog(logPath);
    // Three distinct tools so we have ≥ 2 groups for the limit=1 case.
    audit.append(baseRow({ tool: "a" }));
    audit.append(baseRow({ tool: "a" }));
    audit.append(baseRow({ tool: "b" }));
    audit.append(baseRow({ tool: "c" }));

    const app = buildApp(audit);

    // limit=1 → only 1 group returned, truncated:true (3 distinct groups).
    const small = await app.fetch(
      new Request(
        "http://localhost:5417/api/audit/aggregate?group_by=tool&limit=1",
        { headers: ALLOW_HEADERS },
      ),
    );
    expect(small.status).toBe(200);
    const smallBody = (await small.json()) as Record<string, unknown>;
    expect((smallBody.groups as unknown[]).length).toBe(1);
    expect(smallBody.truncated).toBe(true);
    expect(smallBody.total_groups).toBe(3);

    // limit=999999 → clamped to MAX_LIMIT (1000); doesn't 400.
    const big = await app.fetch(
      new Request(
        "http://localhost:5417/api/audit/aggregate?group_by=tool&limit=999999",
        { headers: ALLOW_HEADERS },
      ),
    );
    expect(big.status).toBe(200);
    const bigBody = (await big.json()) as Record<string, unknown>;
    // Only 3 distinct groups exist — clamp doesn't manufacture more, but the
    // request must not error.
    expect(bigBody.truncated).toBe(false);
    expect((bigBody.groups as unknown[]).length).toBe(3);

    // limit=0 / negative / non-numeric → 400.
    const zero = await app.fetch(
      new Request(
        "http://localhost:5417/api/audit/aggregate?group_by=tool&limit=0",
        { headers: ALLOW_HEADERS },
      ),
    );
    expect(zero.status).toBe(400);
    const nan = await app.fetch(
      new Request(
        "http://localhost:5417/api/audit/aggregate?group_by=tool&limit=abc",
        { headers: ALLOW_HEADERS },
      ),
    );
    expect(nan.status).toBe(400);
  });

  it("empty audit log returns { groups: [], total_rows: 0, truncated: false } 200", async () => {
    const audit = new AuditLog(logPath);
    // Don't append anything — file may not even exist yet.
    const app = buildApp(audit);
    const res = await app.fetch(
      new Request(
        "http://localhost:5417/api/audit/aggregate?group_by=tool",
        { headers: ALLOW_HEADERS },
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.groups).toEqual([]);
    expect(body.total_rows).toBe(0);
    expect(body.total_groups).toBe(0);
    expect(body.truncated).toBe(false);
  });

  it("read-only — endpoint never appends to the audit log", async () => {
    const audit = new AuditLog(logPath);
    audit.append(baseRow({ tool: "brain_chat" }));
    audit.append(baseRow({ tool: "search_docs" }));
    const rowsBefore = audit.getRows().length;
    const sizeBefore = fs.statSync(logPath).size;

    const app = buildApp(audit);
    // Fire several requests.
    for (const url of [
      "http://localhost:5417/api/audit/aggregate?group_by=tool",
      "http://localhost:5417/api/audit/aggregate?group_by=tier",
      "http://localhost:5417/api/audit/aggregate?group_by=day",
    ]) {
      const res = await app.fetch(new Request(url, { headers: ALLOW_HEADERS }));
      expect(res.status).toBe(200);
    }

    expect(audit.getRows().length).toBe(rowsBefore);
    expect(fs.statSync(logPath).size).toBe(sizeBefore);
  });
});
