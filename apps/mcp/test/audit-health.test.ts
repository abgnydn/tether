// SPDX-License-Identifier: Apache-2.0

/**
 * /api/audit/health — same-origin Hono route exposing durable-log health.
 *
 * Tests cover:
 *   1. Healthy state — status 'ok' + accurate counts (rows, bytes, archives)
 *   2. write_failures > 0 → degraded
 *   3. live_log_bytes > 95% of cap → degraded
 *   4. Stale write_ts (>24h) with hot ring → degraded
 *   5. Missing Origin header → 403
 *   6. Wrong Origin header → 403
 *   7. last_recovery is populated from constructor
 *
 * Run via: bun test apps/mcp/test/audit-health.test.ts
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { AuditLog, type AuditRow } from "../src/audit.ts";
import { createAuditHealthHandler } from "../src/audit-health.ts";

let tmpDir: string;
let logPath: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "markview-audit-health-"));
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
  ts: new Date().toISOString(),
  tool: "brain_chat",
  args_hash: "sha256:t",
  decision: "allow",
  reason: null,
  duration_ms: 10,
  transport: "sse-internal",
  client_id: "sse_x",
  ...overrides,
});

function buildApp(audit: AuditLog, ringCapacity = 10_000) {
  const app = new Hono();
  app.get(
    "/api/audit/health",
    createAuditHealthHandler({ audit, ringCapacity }),
  );
  return app;
}

const ALLOW_HEADERS = { Origin: "http://localhost:5173" };

describe("/api/audit/health", () => {
  it("healthy state — returns status='ok' and accurate counts", async () => {
    const audit = new AuditLog(logPath);
    audit.append(baseRow({ message_preview: "hello" }));
    audit.append(baseRow({ message_preview: "world" }));

    const app = buildApp(audit, 10_000);
    const res = await app.fetch(
      new Request("http://localhost:5417/api/audit/health", {
        headers: ALLOW_HEADERS,
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.rows_in_memory).toBe(2);
    expect(body.ring_capacity).toBe(10_000);
    expect(body.live_log_path).toBe(logPath);
    expect((body.live_log_bytes as number) > 0).toBe(true);
    expect((body.live_log_age_ms as number) >= 0).toBe(true);
    expect(body.rotated_archives).toBe(0);
    expect(body.write_failures).toBe(0);
    expect(typeof body.last_write_ts).toBe("number");
    expect(body.last_recovery).toEqual({
      loaded: 0,
      skipped_malformed: 0,
      elapsed_ms: expect.any(Number),
    });
  });

  it("write_failures > 0 → status='degraded'", async () => {
    const audit = new AuditLog(logPath);
    // Force a write failure by chmod 0o444 then append.
    fs.writeFileSync(logPath, "");
    fs.chmodSync(logPath, 0o444);
    audit.append(baseRow({ message_preview: "boom" }));
    fs.chmodSync(logPath, 0o644);
    expect(audit._writeFailures).toBeGreaterThan(0);

    const app = buildApp(audit);
    const res = await app.fetch(
      new Request("http://localhost:5417/api/audit/health", {
        headers: ALLOW_HEADERS,
      }),
    );
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("degraded");
    expect((body.write_failures as number) > 0).toBe(true);
  });

  it("live_log_bytes > 95% of cap → status='degraded'", async () => {
    // Tiny 200 B cap so a few rows push us > 95%.
    const audit = new AuditLog(logPath, { maxBytes: 200 });
    // Append a row whose serialization is well over 190 bytes BUT we don't
    // trigger rotation (which happens every 100 appends). A single append
    // gets us > 190 B without rotating.
    audit.append(
      baseRow({
        message_preview: "x".repeat(300), // big payload
      }),
    );
    const stat = fs.statSync(logPath);
    expect(stat.size).toBeGreaterThan(200 * 0.95);

    const app = buildApp(audit);
    const res = await app.fetch(
      new Request("http://localhost:5417/api/audit/health", {
        headers: ALLOW_HEADERS,
      }),
    );
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("degraded");
  });

  it("stale write_ts (>24h) with hot ring → status='degraded'", async () => {
    const audit = new AuditLog(logPath);
    audit.append(baseRow({ message_preview: "stale-test" }));
    // Backdate _lastWriteTs to 25 hours ago.
    audit._lastWriteTs = Date.now() - 25 * 60 * 60 * 1000;

    const app = buildApp(audit);
    const res = await app.fetch(
      new Request("http://localhost:5417/api/audit/health", {
        headers: ALLOW_HEADERS,
      }),
    );
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("degraded");
  });

  it("missing Origin header → 403", async () => {
    const audit = new AuditLog(logPath);
    const app = buildApp(audit);
    const res = await app.fetch(
      new Request("http://localhost:5417/api/audit/health"),
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(typeof body.error).toBe("string");
  });

  it("wrong Origin header → 403", async () => {
    const audit = new AuditLog(logPath);
    const app = buildApp(audit);
    const res = await app.fetch(
      new Request("http://localhost:5417/api/audit/health", {
        headers: { Origin: "https://evil.example.com" },
      }),
    );
    expect(res.status).toBe(403);
    // 127.0.0.1 is also allowed (mirror of Iris's setup.ts ALLOWED_ORIGINS).
    const ok = await app.fetch(
      new Request("http://localhost:5417/api/audit/health", {
        headers: { Origin: "http://127.0.0.1:5173" },
      }),
    );
    expect(ok.status).toBe(200);
  });

  it("last_recovery reflects what the constructor parsed (incl. malformed)", async () => {
    // Pre-seed disk with one valid and one malformed line.
    fs.writeFileSync(
      logPath,
      `${JSON.stringify(baseRow({ message_preview: "valid" }))}\n` +
        `garbage not json\n` +
        `${JSON.stringify(baseRow({ message_preview: "valid-2" }))}\n`,
      "utf8",
    );
    const audit = new AuditLog(logPath);
    expect(audit._lastRecovery.loaded).toBe(2);
    expect(audit._lastRecovery.skipped_malformed).toBe(1);

    const app = buildApp(audit);
    const res = await app.fetch(
      new Request("http://localhost:5417/api/audit/health", {
        headers: ALLOW_HEADERS,
      }),
    );
    const body = (await res.json()) as Record<string, unknown>;
    const lr = body.last_recovery as Record<string, number>;
    expect(lr.loaded).toBe(2);
    expect(lr.skipped_malformed).toBe(1);
    expect(lr.elapsed_ms).toBeGreaterThanOrEqual(0);
  });

  it("rotated_archives counts files matching <prefix>.*", async () => {
    const audit = new AuditLog(logPath, { maxBytes: 256 });
    // Force rotation by appending many rows.
    for (let i = 0; i < 250; i++) {
      audit.append(
        baseRow({
          ts: new Date(Date.parse("2026-04-26T10:00:00.000Z") + i * 1000).toISOString(),
          message_preview: `r-${i}`,
        }),
      );
    }
    expect(audit.rotatedCount()).toBeGreaterThanOrEqual(1);

    const app = buildApp(audit);
    const res = await app.fetch(
      new Request("http://localhost:5417/api/audit/health", {
        headers: ALLOW_HEADERS,
      }),
    );
    const body = (await res.json()) as Record<string, unknown>;
    expect((body.rotated_archives as number) >= 1).toBe(true);
  });
});
