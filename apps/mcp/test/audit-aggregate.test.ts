// SPDX-License-Identifier: Apache-2.0

/**
 * audit_aggregate — group-by + percentile metrics over the durable JSONL.
 *
 * Tests cover:
 *   1. group_by=tool buckets rows by tool name, count is correct
 *   2. group_by=tier / decision / session_id route to the right field
 *   3. group_by=day buckets by UTC YYYY-MM-DD
 *   4. group_by=hour buckets by UTC YYYY-MM-DD HH
 *   5. since/until time-window filter is inclusive on row.ts
 *   6. tool/tier/decision pre-filters AND-combine
 *   7. percentile correctness on a known [1..100] dataset → p50=50, p95=95, p99=99
 *   8. redacted_pct math (3 redacted out of 5 rows = 60.0)
 *   9. empty input returns empty groups + total_rows=0
 *  10. single record yields p50/p95/p99/max all equal, count=1
 *  11. malformed JSON line is skipped silently
 *  12. group order stable: count desc, group-key asc tiebreak
 *  13. limit caps groups returned and sets truncated=true
 *  14. invalid group_by value returns ok:false error envelope
 *  15. tool integrates via the registry (round-trip dispatch)
 *
 * Run via: bun test apps/mcp/test/audit-aggregate.test.ts
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  AuditLog,
  aggregateAudit,
  type AuditRow,
} from "../src/audit.ts";
import { ToolRegistry } from "../src/registry.ts";
import { register as registerAuditAggregate } from "../src/tools/audit_aggregate.ts";

let tmpDir: string;
let logPath: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "markview-audit-aggregate-"));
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

interface ToolResultText {
  content: Array<{ type: "text"; text: string }>;
}

function parseToolResult(raw: unknown): Record<string, unknown> {
  const r = raw as ToolResultText;
  return JSON.parse(r.content[0]!.text) as Record<string, unknown>;
}

describe("aggregateAudit / audit_aggregate", () => {
  it("group_by=tool buckets rows by tool name with correct counts", async () => {
    const audit = new AuditLog(logPath);
    audit.append(baseRow({ tool: "brain_chat" }));
    audit.append(baseRow({ tool: "brain_chat" }));
    audit.append(baseRow({ tool: "search_docs" }));
    audit.append(baseRow({ tool: "search_docs" }));
    audit.append(baseRow({ tool: "search_docs" }));

    const result = await aggregateAudit(logPath, { group_by: "tool" });
    expect(result.total_rows).toBe(5);
    expect(result.total_groups).toBe(2);
    // Sort: count desc — search_docs (3) before brain_chat (2).
    expect(result.groups[0]!.group).toBe("search_docs");
    expect(result.groups[0]!.count).toBe(3);
    expect(result.groups[1]!.group).toBe("brain_chat");
    expect(result.groups[1]!.count).toBe(2);
  });

  it("group_by=tier / decision / session_id all route correctly", async () => {
    const audit = new AuditLog(logPath);
    audit.append(baseRow({ tier: "public", decision: "allow", session_id: "s1" }));
    audit.append(baseRow({ tier: "private", decision: "allow", session_id: "s1" }));
    audit.append(baseRow({ tier: "private", decision: "deny", session_id: "s2" }));

    const byTier = await aggregateAudit(logPath, { group_by: "tier" });
    expect(byTier.total_groups).toBe(2);
    const tierGroups = Object.fromEntries(
      byTier.groups.map((g) => [g.group, g.count]),
    );
    expect(tierGroups["private"]).toBe(2);
    expect(tierGroups["public"]).toBe(1);

    const byDecision = await aggregateAudit(logPath, { group_by: "decision" });
    const decGroups = Object.fromEntries(
      byDecision.groups.map((g) => [g.group, g.count]),
    );
    expect(decGroups["allow"]).toBe(2);
    expect(decGroups["deny"]).toBe(1);

    const bySession = await aggregateAudit(logPath, { group_by: "session_id" });
    const sGroups = Object.fromEntries(
      bySession.groups.map((g) => [g.group, g.count]),
    );
    expect(sGroups["s1"]).toBe(2);
    expect(sGroups["s2"]).toBe(1);
  });

  it("group_by=day buckets by UTC YYYY-MM-DD", async () => {
    const audit = new AuditLog(logPath);
    audit.append(baseRow({ ts: "2026-04-26T01:00:00.000Z" }));
    audit.append(baseRow({ ts: "2026-04-26T23:59:59.000Z" }));
    audit.append(baseRow({ ts: "2026-04-27T00:00:00.000Z" }));

    const result = await aggregateAudit(logPath, { group_by: "day" });
    expect(result.total_groups).toBe(2);
    const map = Object.fromEntries(
      result.groups.map((g) => [g.group, g.count]),
    );
    expect(map["2026-04-26"]).toBe(2);
    expect(map["2026-04-27"]).toBe(1);
  });

  it("group_by=hour buckets by UTC YYYY-MM-DD HH", async () => {
    const audit = new AuditLog(logPath);
    audit.append(baseRow({ ts: "2026-04-26T10:15:00.000Z" }));
    audit.append(baseRow({ ts: "2026-04-26T10:45:00.000Z" }));
    audit.append(baseRow({ ts: "2026-04-26T11:00:00.000Z" }));

    const result = await aggregateAudit(logPath, { group_by: "hour" });
    expect(result.total_groups).toBe(2);
    const map = Object.fromEntries(
      result.groups.map((g) => [g.group, g.count]),
    );
    expect(map["2026-04-26 10"]).toBe(2);
    expect(map["2026-04-26 11"]).toBe(1);
  });

  it("since/until time-window filter is inclusive on row.ts", async () => {
    const audit = new AuditLog(logPath);
    audit.append(baseRow({ ts: "2026-04-26T09:00:00.000Z", tool: "a" }));
    audit.append(baseRow({ ts: "2026-04-26T10:00:00.000Z", tool: "b" }));
    audit.append(baseRow({ ts: "2026-04-26T11:00:00.000Z", tool: "c" }));
    audit.append(baseRow({ ts: "2026-04-26T12:00:00.000Z", tool: "d" }));

    const since = Date.parse("2026-04-26T10:00:00.000Z");
    const until = Date.parse("2026-04-26T11:00:00.000Z");
    const result = await aggregateAudit(logPath, {
      group_by: "tool",
      since,
      until,
    });
    expect(result.total_rows).toBe(2);
    const tools = result.groups.map((g) => g.group).sort();
    expect(tools).toEqual(["b", "c"]);
  });

  it("tool/tier/decision pre-filters AND-combine", async () => {
    const audit = new AuditLog(logPath);
    audit.append(baseRow({ tool: "brain_chat", tier: "public", decision: "allow" }));
    audit.append(baseRow({ tool: "brain_chat", tier: "private", decision: "allow" }));
    audit.append(baseRow({ tool: "brain_chat", tier: "private", decision: "deny" }));
    audit.append(baseRow({ tool: "search_docs", tier: "private", decision: "allow" }));

    const result = await aggregateAudit(logPath, {
      group_by: "tool",
      tier: "private",
      decision: "allow",
    });
    // Two rows match: brain_chat private allow + search_docs private allow.
    expect(result.total_rows).toBe(2);
    expect(result.total_groups).toBe(2);
  });

  it("percentile correctness on a known [1..100] dataset", async () => {
    const audit = new AuditLog(logPath);
    for (let i = 1; i <= 100; i++) {
      audit.append(
        baseRow({
          tool: "brain_chat",
          duration_ms: i,
          ts: new Date(
            Date.parse("2026-04-26T10:00:00.000Z") + i * 1000,
          ).toISOString(),
        }),
      );
    }
    const result = await aggregateAudit(logPath, { group_by: "tool" });
    expect(result.groups).toHaveLength(1);
    const g = result.groups[0]!;
    expect(g.count).toBe(100);
    // nearest-rank: ceil(p/100 * n), 1-indexed. n=100 → rank=p.
    expect(g.p50).toBe(50);
    expect(g.p95).toBe(95);
    expect(g.p99).toBe(99);
    expect(g.max).toBe(100);
    // avg of 1..100 = 50.5
    expect(g.avg).toBe(50.5);
  });

  it("redacted_pct counts rows whose disk preview bears the redaction marker", async () => {
    const audit = new AuditLog(logPath);
    // 3 of 5 rows already-redacted on disk.
    audit.append(
      baseRow({
        message_preview:
          "[redacted — secret tier; sha256: aaa]",
        tier: "secret",
      }),
    );
    audit.append(
      baseRow({
        message_preview:
          "[redacted — secret tier; sha256: bbb]",
        tier: "secret",
      }),
    );
    audit.append(
      baseRow({
        reply_preview:
          "[redacted — secret tier; sha256: ccc]",
        tier: "secret",
      }),
    );
    audit.append(baseRow({ message_preview: "regular", tier: "internal" }));
    audit.append(baseRow({ message_preview: "another regular", tier: "internal" }));

    const result = await aggregateAudit(logPath, { group_by: "tool" });
    expect(result.groups).toHaveLength(1);
    const g = result.groups[0]!;
    expect(g.count).toBe(5);
    // 3/5 = 60.0%
    expect(g.redacted_pct).toBe(60);
  });

  it("empty input → empty groups, total_rows=0", async () => {
    // Don't even create the file — aggregate should return an empty result.
    const result = await aggregateAudit(logPath, { group_by: "tool" });
    expect(result.total_rows).toBe(0);
    expect(result.total_groups).toBe(0);
    expect(result.groups).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  it("single record yields p50/p95/p99/max all equal, count=1", async () => {
    const audit = new AuditLog(logPath);
    audit.append(baseRow({ duration_ms: 42 }));
    const result = await aggregateAudit(logPath, { group_by: "tool" });
    expect(result.groups).toHaveLength(1);
    const g = result.groups[0]!;
    expect(g.count).toBe(1);
    expect(g.p50).toBe(42);
    expect(g.p95).toBe(42);
    expect(g.p99).toBe(42);
    expect(g.max).toBe(42);
    expect(g.avg).toBe(42);
  });

  it("malformed JSON lines are skipped silently", async () => {
    const audit = new AuditLog(logPath);
    audit.append(baseRow({ tool: "brain_chat" }));
    // Append a torn-write line directly to the JSONL file.
    fs.appendFileSync(logPath, '{"this is not valid json\n', "utf8");
    audit.append(baseRow({ tool: "search_docs" }));
    fs.appendFileSync(logPath, "\n\n", "utf8"); // blank lines too

    const result = await aggregateAudit(logPath, { group_by: "tool" });
    expect(result.total_rows).toBe(2);
    expect(result.total_groups).toBe(2);
  });

  it("group order is stable: count desc, group-key asc tiebreak", async () => {
    const audit = new AuditLog(logPath);
    // Build counts: c=3, a=2, b=2, d=1. Expected order: c, a, b, d
    // (c first by count; a before b alphabetically as a count-tiebreak; d last).
    audit.append(baseRow({ tool: "c" }));
    audit.append(baseRow({ tool: "c" }));
    audit.append(baseRow({ tool: "c" }));
    audit.append(baseRow({ tool: "a" }));
    audit.append(baseRow({ tool: "a" }));
    audit.append(baseRow({ tool: "b" }));
    audit.append(baseRow({ tool: "b" }));
    audit.append(baseRow({ tool: "d" }));

    const result = await aggregateAudit(logPath, { group_by: "tool" });
    expect(result.groups.map((g) => g.group)).toEqual(["c", "a", "b", "d"]);
  });

  it("limit caps groups returned and sets truncated=true", async () => {
    const audit = new AuditLog(logPath);
    for (let i = 0; i < 5; i++) {
      audit.append(baseRow({ tool: `tool_${i}` }));
    }
    const result = await aggregateAudit(logPath, {
      group_by: "tool",
      limit: 2,
    });
    expect(result.groups).toHaveLength(2);
    expect(result.total_groups).toBe(5);
    expect(result.truncated).toBe(true);
  });

  it("tool dispatch via registry returns ok envelope with grouped metrics", async () => {
    const audit = new AuditLog(logPath);
    audit.append(baseRow({ tool: "brain_chat", duration_ms: 5 }));
    audit.append(baseRow({ tool: "brain_chat", duration_ms: 15 }));

    const registry = new ToolRegistry();
    registerAuditAggregate(registry, { audit });
    const out = await registry.dispatch(
      "audit_aggregate",
      { group_by: "tool" },
      {
        transport: "sse-internal",
        clientId: "test",
        requestId: null,
        audit,
        vaultPath: tmpDir,
      },
    );
    const parsed = parseToolResult(out);
    expect(parsed.ok).toBe(true);
    expect(parsed.group_by).toBe("tool");
    const groups = parsed.groups as Array<{ group: string; count: number }>;
    expect(groups[0]!.group).toBe("brain_chat");
    expect(groups[0]!.count).toBe(2);
  });

  it("invalid group_by value returns ok:false error envelope", async () => {
    const audit = new AuditLog(logPath);
    audit.append(baseRow());
    const registry = new ToolRegistry();
    registerAuditAggregate(registry, { audit });
    const out = await registry.dispatch(
      "audit_aggregate",
      { group_by: "wibble" },
      {
        transport: "sse-internal",
        clientId: "test",
        requestId: null,
        audit,
        vaultPath: tmpDir,
      },
    );
    const parsed = parseToolResult(out);
    expect(parsed.ok).toBe(false);
    expect(typeof parsed.error).toBe("string");
    expect(parsed.error as string).toContain("group_by");
  });

  it("missing group_by → registry validation error", async () => {
    const audit = new AuditLog(logPath);
    audit.append(baseRow());
    const registry = new ToolRegistry();
    registerAuditAggregate(registry, { audit });
    await expect(
      registry.dispatch(
        "audit_aggregate",
        {},
        {
          transport: "sse-internal",
          clientId: "test",
          requestId: null,
          audit,
          vaultPath: tmpDir,
        },
      ),
    ).rejects.toThrow(/group_by/);
  });
});
