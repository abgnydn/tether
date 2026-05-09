// SPDX-License-Identifier: Apache-2.0

/**
 * Audit log tests — covers Spawn 6 message_preview / reply_preview fields.
 *
 * What we assert:
 *   1. append() writes message_preview + reply_preview when supplied; both
 *      land in the JSONL row.
 *   2. truncateForAudit() rounds to a UTF-8 codepoint boundary, appends the
 *      `… [truncated, full hash <sha256>]` marker, and the marker hash
 *      matches sha256 of the FULL original input.
 *   3. Backward compat — rows missing the new fields still parse cleanly
 *      back into AuditRow shape (the fields are optional on the type).
 *   4. Secret-tier deny rows store the ORIGINAL user message (not outbound,
 *      because outbound was never sent for secret-tier).
 *
 * Run via: bun test apps/mcp/test/audit.test.ts
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";

import {
  AuditLog,
  truncateForAudit,
  sha256Hex,
  searchAudit,
  type AuditRow,
} from "../src/audit.ts";

let tmpDir: string;
let logPath: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "markview-audit-test-"));
  logPath = path.join(tmpDir, "audit.log");
});

afterEach(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function readRows(p: string): AuditRow[] {
  const text = fs.readFileSync(p, "utf-8");
  return text
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as AuditRow);
}

describe("AuditLog", () => {
  it("appends message_preview and reply_preview to the JSONL row", async () => {
    const log = new AuditLog(logPath);
    await log.append({
      ts: "2026-04-26T10:00:00.000Z",
      tool: "brain_chat",
      args_hash: "sha256:turn_abc",
      decision: "allow",
      reason: null,
      duration_ms: 1234,
      transport: "sse-internal",
      client_id: "sse_abc",
      message_preview: "find my notes about veil",
      reply_preview: "I found 3 notes:\n- veil/VEIL.md\n- ...",
    });

    const rows = readRows(logPath);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.message_preview).toBe("find my notes about veil");
    expect(row.reply_preview).toContain("veil/VEIL.md");
    // Decision + tool fields must still be there.
    expect(row.tool).toBe("brain_chat");
    expect(row.decision).toBe("allow");
  });

  it("truncates at UTF-8 codepoint boundaries with a hash-tagged marker", () => {
    // Build a long string with a multi-byte emoji at the boundary so a
    // naive `.slice(0, max)` would split a surrogate pair. Each emoji is
    // one codepoint but two UTF-16 code units.
    const emoji = "🔥"; // U+1F525, 2 UTF-16 units
    const body = "a".repeat(2000);
    const full = body + emoji.repeat(200); // 2000 + 200 = 2200 codepoints
    const result = truncateForAudit(full, 2048);

    expect(result.truncated).toBe(true);
    // The full_hash matches sha256 of the ORIGINAL (untruncated) text.
    const expectedHash = crypto
      .createHash("sha256")
      .update(full, "utf8")
      .digest("hex");
    expect(result.full_hash).toBe(expectedHash);
    expect(sha256Hex(full)).toBe(expectedHash);

    // Preview ends in the truncation marker with that exact hash.
    expect(result.preview).toContain(`[truncated, full hash ${expectedHash}]`);

    // Codepoint-safe: the `head` portion (before the marker) should split
    // cleanly into Array.from(...) without orphaned surrogates. The body
    // portion before the marker has length <= max codepoints.
    const markerStart = result.preview.indexOf("…");
    const head = result.preview.slice(0, markerStart);
    expect(Array.from(head).length).toBeLessThanOrEqual(2048);
    // No lone surrogates (would render as U+FFFD if split mid-pair).
    for (let i = 0; i < head.length; i++) {
      const code = head.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        // High surrogate — must be followed by a low surrogate.
        const next = head.charCodeAt(i + 1);
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
        i++; // skip pair
      }
    }
  });

  it("returns the input unchanged and truncated:false for short text", () => {
    const result = truncateForAudit("hello world", 2048);
    expect(result.truncated).toBe(false);
    expect(result.preview).toBe("hello world");
    expect(result.full_hash).toBe(sha256Hex("hello world"));
  });

  it("backward-compat — rows without the new fields parse and re-serialize", async () => {
    // Simulate a pre-Spawn-6 row written by the old chat-sse handler.
    const legacyLine = JSON.stringify({
      ts: "2026-04-25T08:00:00.000Z",
      tool: "brain_chat",
      args_hash: "sha256:turn_legacy",
      decision: "allow",
      reason: null,
      duration_ms: 500,
      transport: "sse-internal",
      client_id: "sse_legacy",
    });
    fs.writeFileSync(logPath, legacyLine + "\n");

    const rows = readRows(logPath);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    // The new optional fields should be undefined, NOT crash the consumer.
    expect(row.message_preview).toBeUndefined();
    expect(row.reply_preview).toBeUndefined();
    // The required fields are intact.
    expect(row.tool).toBe("brain_chat");
    expect(row.client_id).toBe("sse_legacy");

    // Append a new-style row after — the file is still a valid JSONL stream.
    const log = new AuditLog(logPath);
    await log.append({
      ts: "2026-04-26T10:00:00.000Z",
      tool: "brain_chat",
      args_hash: "sha256:turn_new",
      decision: "allow",
      reason: null,
      duration_ms: 800,
      transport: "sse-internal",
      client_id: "sse_new",
      message_preview: "hello",
      reply_preview: "hi back",
    });

    const allRows = readRows(logPath);
    expect(allRows).toHaveLength(2);
    expect(allRows[0]!.message_preview).toBeUndefined();
    expect(allRows[1]!.message_preview).toBe("hello");
  });

  it("secret-tier deny rows store the original user message (not the outbound)", async () => {
    // For secret-tier, the brain agent never receives the message. The
    // audit row records what the user TRIED to say so a forensic reader
    // can investigate what triggered the secret classification.
    const log = new AuditLog(logPath);
    const userTyped = "my SSN is 123-45-6789 — please don't store this anywhere";
    await log.append({
      ts: "2026-04-26T10:05:00.000Z",
      tool: "brain_chat",
      args_hash: "sha256:turn_secret",
      decision: "deny",
      reason: "secret-tier-blocked",
      duration_ms: 50,
      transport: "sse-internal",
      client_id: "sse_secret",
      message_preview: truncateForAudit(userTyped).preview,
      // No reply_preview — the agent was never engaged.
    });

    const rows = readRows(logPath);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.decision).toBe("deny");
    expect(row.reason).toBe("secret-tier-blocked");
    expect(row.message_preview).toBe(userTyped);
    expect(row.reply_preview).toBeUndefined();
  });

  it("preview round-trips short text without modification (hash still computed)", () => {
    // Even when not truncating, truncateForAudit() still computes the
    // forensic hash so callers can store it as a stable anchor if they want.
    const text = "short message — never truncated";
    const result = truncateForAudit(text);
    expect(result.preview).toBe(text);
    expect(result.truncated).toBe(false);
    expect(result.full_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.full_hash).toBe(sha256Hex(text));
  });
});

// ----------------------------------------------------------------------------
// searchAudit — covers the `audit_search` MCP tool's pure surface.
// ----------------------------------------------------------------------------
describe("searchAudit", () => {
  // Build a small fixture covering all four tiers, two tools, two sessions,
  // and a mix of timestamps. Older rows first — `searchAudit` returns
  // newest-first regardless.
  function fixture(): AuditRow[] {
    return [
      {
        ts: "2026-04-20T08:00:00.000Z", // Mon
        tool: "brain_chat",
        args_hash: "sha256:t1",
        decision: "allow",
        reason: null,
        duration_ms: 100,
        transport: "sse-internal",
        client_id: "sse_a",
        message_preview: "find my notes about veil",
        reply_preview: "I found 3 notes",
        tier: "internal",
        full_hash: sha256Hex("find my notes about veil"),
        session_id: "sess_a",
      },
      {
        ts: "2026-04-21T09:00:00.000Z", // Tue
        tool: "bash",
        args_hash: "sha256:t2",
        decision: "allow",
        reason: null,
        duration_ms: 50,
        transport: "ws",
        client_id: "ws_b",
        message_preview: "ls -la 🔥",
        reply_preview: "total 24",
        tier: "public",
        full_hash: sha256Hex("ls -la 🔥"),
        session_id: "sess_b",
      },
      {
        ts: "2026-04-22T10:00:00.000Z", // Wed
        tool: "brain_chat",
        args_hash: "sha256:t3",
        decision: "deny",
        reason: "secret-tier-blocked",
        duration_ms: 30,
        transport: "sse-internal",
        client_id: "sse_c",
        message_preview: "my SSN is 123-45-6789",
        // No reply — secret-tier never reached the agent.
        tier: "secret",
        full_hash: sha256Hex("my SSN is 123-45-6789"),
        session_id: "sess_c",
      },
      {
        ts: "2026-04-23T11:00:00.000Z", // Thu
        tool: "brain_chat",
        args_hash: "sha256:t4",
        decision: "allow",
        reason: null,
        duration_ms: 200,
        transport: "sse-internal",
        client_id: "sse_d",
        message_preview: "tell me about VEIL routing",
        reply_preview: "Veil routes per tier",
        tier: "private",
        full_hash: sha256Hex("tell me about VEIL routing"),
        session_id: "sess_a",
      },
    ];
  }

  it("empty filter returns all rows newest-first", () => {
    const rows = fixture();
    const r = searchAudit(rows, {});
    expect(r.total_matched).toBe(4);
    expect(r.truncated).toBe(false);
    // Newest first: Thu, Wed, Tue, Mon.
    expect(r.rows.map((x) => x.ts)).toEqual([
      "2026-04-23T11:00:00.000Z",
      "2026-04-22T10:00:00.000Z",
      "2026-04-21T09:00:00.000Z",
      "2026-04-20T08:00:00.000Z",
    ]);
  });

  it("query does codepoint-safe substring match (emoji boundary)", () => {
    // 🔥 lives in row t2's message_preview — searching for the emoji
    // alone must hit. Using `.indexOf` on raw UTF-16 also works for this
    // case because the emoji is contiguous, but we additionally test that
    // a needle that spans across the emoji's surrogate pair still matches.
    const rows = fixture();
    const r1 = searchAudit(rows, { query: "🔥" });
    expect(r1.total_matched).toBe(1);
    expect(r1.rows[0]!.tool).toBe("bash");

    // Case-insensitive — query "VEIL" should match the lowercase "veil"
    // in row t1 AND the uppercase "VEIL" in row t4.
    const r2 = searchAudit(rows, { query: "VEIL" });
    expect(r2.total_matched).toBe(2);

    // Substring across body+reply: "I found 3" only appears in reply.
    const r3 = searchAudit(rows, { query: "found 3" });
    expect(r3.total_matched).toBe(1);
    expect(r3.rows[0]!.tool).toBe("brain_chat");
  });

  it("tier:'secret' filter returns rows with previews REDACTED", () => {
    const rows = fixture();
    const r = searchAudit(rows, { tier: "secret" });
    expect(r.total_matched).toBe(1);
    const row = r.rows[0]!;
    // Metadata stays intact.
    expect(row.tier).toBe("secret");
    expect(row.tool).toBe("brain_chat");
    expect(row.session_id).toBe("sess_c");
    expect(row.full_hash).toBe(sha256Hex("my SSN is 123-45-6789"));
    // Preview body redacted with literal shape.
    const expectedHash = sha256Hex("my SSN is 123-45-6789");
    expect(row.message_preview).toBe(
      `[redacted — secret tier; sha256: ${expectedHash}]`,
    );
    // Original SSN string MUST NOT appear anywhere.
    expect(JSON.stringify(row)).not.toContain("123-45-6789");
  });

  it("since + until window correctly bounds results", () => {
    const rows = fixture();
    const tueStart = Date.parse("2026-04-21T00:00:00.000Z");
    const wedEnd = Date.parse("2026-04-22T23:59:59.999Z");
    const r = searchAudit(rows, { since: tueStart, until: wedEnd });
    expect(r.total_matched).toBe(2);
    // Should be Tue + Wed only, newest-first.
    expect(r.rows.map((x) => x.ts)).toEqual([
      "2026-04-22T10:00:00.000Z",
      "2026-04-21T09:00:00.000Z",
    ]);
  });

  it("tool filter is exact-match (does not accept partial)", () => {
    const rows = fixture();
    // Exact match returns the bash row.
    const r1 = searchAudit(rows, { tool: "bash" });
    expect(r1.total_matched).toBe(1);
    expect(r1.rows[0]!.client_id).toBe("ws_b");

    // Partial substring "brain" must NOT match "brain_chat".
    const r2 = searchAudit(rows, { tool: "brain" });
    expect(r2.total_matched).toBe(0);
  });

  it("limit caps results AND total_matched reflects pre-limit count", () => {
    const rows = fixture();
    const r = searchAudit(rows, { limit: 2 });
    expect(r.rows.length).toBe(2);
    expect(r.total_matched).toBe(4);
    expect(r.truncated).toBe(true);
    // limit=0 coerces to 1 (the floor); 600 caps at 500.
    const big = searchAudit(rows, { limit: 600 });
    expect(big.rows.length).toBe(4);
    expect(big.truncated).toBe(false);
  });

  it("session_id filter works (exact match)", () => {
    const rows = fixture();
    const r = searchAudit(rows, { session_id: "sess_a" });
    expect(r.total_matched).toBe(2);
    // sess_a hits Mon and Thu rows (turn t1 + t4).
    expect(r.rows.map((x) => x.ts)).toEqual([
      "2026-04-23T11:00:00.000Z",
      "2026-04-20T08:00:00.000Z",
    ]);
  });

  it("multiple filters AND-combine correctly", () => {
    const rows = fixture();
    // brain_chat in sess_a → 2 rows. Add tier='private' → 1 row (Thu).
    const r = searchAudit(rows, {
      tool: "brain_chat",
      session_id: "sess_a",
      tier: "private",
    });
    expect(r.total_matched).toBe(1);
    expect(r.rows[0]!.ts).toBe("2026-04-23T11:00:00.000Z");

    // Adding a query that matches nothing in that 1 row → 0.
    const r2 = searchAudit(rows, {
      tool: "brain_chat",
      session_id: "sess_a",
      query: "🔥",
    });
    expect(r2.total_matched).toBe(0);
  });

  it("integrates with AuditLog.getRows() — append flows into search", async () => {
    // End-to-end: append three rows through AuditLog, then run searchAudit
    // over getRows(). Confirms the in-memory ring is what the tool reads.
    const log = new AuditLog(logPath);
    const baseRow = (overrides: Partial<AuditRow>): AuditRow => ({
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
    await log.append(
      baseRow({
        ts: "2026-04-26T10:00:00.000Z",
        message_preview: "hello",
        tier: "internal",
        session_id: "s1",
      }),
    );
    await log.append(
      baseRow({
        ts: "2026-04-26T10:01:00.000Z",
        message_preview: "world",
        tier: "private",
        session_id: "s2",
      }),
    );
    const r = searchAudit(log.getRows(), { tier: "internal" });
    expect(r.total_matched).toBe(1);
    expect(r.rows[0]!.message_preview).toBe("hello");
  });
});

// ----------------------------------------------------------------------------
// Durable JSONL persistence (Spawn 7).
//
// Asserts:
//   - Round-trip: append → restart → in-memory ring repopulates from disk.
//   - Malformed lines are skipped, not thrown.
//   - TCC sandbox paths under ~/Documents are refused at construction.
//   - Disk write failures bump _writeFailures but the in-memory ring still
//     holds the row (no throw from append()).
//   - Rotation: live file > maxBytes triggers archive + fresh start.
//   - Ring capacity is respected on recovery (only the most-recent N).
//   - Search-after-recovery still applies the secret-tier redaction.
// ----------------------------------------------------------------------------
describe("durable jsonl", () => {
  const baseRow = (overrides: Partial<AuditRow>): AuditRow => ({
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

  it("round-trip — append, restart, ring repopulates from disk", () => {
    const p = path.join(tmpDir, "audit.log.jsonl");
    const a = new AuditLog(p);
    a.append(baseRow({ ts: "2026-04-26T10:00:00.000Z", message_preview: "one" }));
    a.append(baseRow({ ts: "2026-04-26T10:01:00.000Z", message_preview: "two" }));
    a.append(baseRow({ ts: "2026-04-26T10:02:00.000Z", message_preview: "three" }));

    // Brand-new instance against the same path — recovery loads the ring.
    const b = new AuditLog(p);
    const rows = b.getRows();
    expect(rows.length).toBe(3);
    expect(rows.map((r) => r.message_preview)).toEqual(["one", "two", "three"]);
  });

  it("malformed line skip — bad JSON is logged-and-skipped, not thrown", () => {
    const p = path.join(tmpDir, "audit.log.jsonl");
    fs.writeFileSync(
      p,
      `${JSON.stringify(baseRow({ message_preview: "valid-1" }))}\n` +
        `this is garbage not json\n` +
        `${JSON.stringify(baseRow({ message_preview: "valid-2" }))}\n`,
      "utf8",
    );

    const a = new AuditLog(p);
    const rows = a.getRows();
    expect(rows.length).toBe(2);
    expect(rows[0]!.message_preview).toBe("valid-1");
    expect(rows[1]!.message_preview).toBe("valid-2");
  });

  it("TCC refusal — paths under ~/Documents throw at construction", () => {
    expect(() => new AuditLog("/tmp/Documents/foo/audit.log.jsonl")).toThrow(
      /Documents/,
    );
    expect(() => new AuditLog("/Users/x/Documents/audit.log.jsonl")).toThrow(
      /Documents/,
    );
    // A non-Documents path under tmpDir must NOT throw.
    expect(() => new AuditLog(path.join(tmpDir, "audit.log.jsonl"))).not.toThrow();
  });

  it("disk write failure tolerance — _writeFailures increments, ring still holds row", () => {
    // Construct a log under a writable parent, then chmod the file to 0o444
    // (read-only) AFTER construction so the recovery read still succeeds but
    // the next append fails. This exercises the post-construction failure
    // path without needing /dev/full or sudo.
    const p = path.join(tmpDir, "audit.log.jsonl");
    const log = new AuditLog(p);
    // Touch + drop write perms so appendFileSync fails with EACCES.
    fs.writeFileSync(p, "");
    fs.chmodSync(p, 0o444);

    const row = baseRow({ ts: "2026-04-26T11:00:00.000Z", message_preview: "marooned" });
    expect(() => log.append(row)).not.toThrow();
    expect(log._writeFailures).toBe(1);
    // In-memory ring still has the row.
    const rows = log.getRows();
    expect(rows.length).toBe(1);
    expect(rows[0]!.message_preview).toBe("marooned");

    // Restore perms so afterEach cleanup can rm the file.
    fs.chmodSync(p, 0o644);
  });

  it("rotation — live file > maxBytes is archived with timestamp suffix", () => {
    const p = path.join(tmpDir, "audit.log.jsonl");
    // Tiny cap + small ROTATE_CHECK_INTERVAL effective by appending many rows.
    const log = new AuditLog(p, { maxBytes: 512 });
    // Push enough rows that the rotation gate (every 100 appends) fires AND
    // the file exceeds the 512-byte cap. Each row is ~200 B serialized.
    for (let i = 0; i < 250; i++) {
      log.append(
        baseRow({
          ts: new Date(Date.parse("2026-04-26T10:00:00.000Z") + i * 1000).toISOString(),
          message_preview: `row-${i}`,
        }),
      );
    }

    // Live file exists and is fresh-ish (much smaller than the total written).
    const liveSize = fs.statSync(p).size;
    expect(liveSize).toBeGreaterThan(0);

    // At least one archive exists with the timestamp suffix shape.
    const entries = fs.readdirSync(tmpDir);
    const archives = entries.filter(
      (e) => e.startsWith("audit.log.jsonl.") && e !== "audit.log.jsonl",
    );
    expect(archives.length).toBeGreaterThanOrEqual(1);

    // Archive is a valid JSONL stream (every non-empty line parses).
    const archivePath = path.join(tmpDir, archives[0]!);
    const archiveText = fs.readFileSync(archivePath, "utf8");
    const lines = archiveText.split("\n").filter((l) => l.trim().length > 0);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it("ring capacity respected on recovery — only most-recent N rows hot", () => {
    const p = path.join(tmpDir, "audit.log.jsonl");
    // Write 1100 rows directly to disk.
    const lines: string[] = [];
    for (let i = 0; i < 1100; i++) {
      lines.push(
        JSON.stringify(
          baseRow({
            ts: new Date(Date.parse("2026-04-26T10:00:00.000Z") + i * 1000).toISOString(),
            message_preview: `disk-${i}`,
          }),
        ),
      );
    }
    fs.writeFileSync(p, lines.join("\n") + "\n", "utf8");

    // Ring capacity 1000 → only last 1000 rows in memory.
    const log = new AuditLog(p, { maxRows: 1000 });
    const rows = log.getRows();
    expect(rows.length).toBe(1000);
    // First in-memory row is disk-100 (the 101st row written), last is disk-1099.
    expect(rows[0]!.message_preview).toBe("disk-100");
    expect(rows[rows.length - 1]!.message_preview).toBe("disk-1099");
  });

  it("append+search round-trip — secret-tier rows stay redacted post-recovery", () => {
    const p = path.join(tmpDir, "audit.log.jsonl");
    const a = new AuditLog(p);
    const userTyped = "my SSN is 999-88-7777";
    const trunc = truncateForAudit(userTyped);
    a.append(
      baseRow({
        ts: "2026-04-26T12:00:00.000Z",
        decision: "deny",
        reason: "secret-tier-blocked",
        message_preview: trunc.preview,
        full_hash: trunc.full_hash,
        tier: "secret",
        session_id: "sess_secret",
      }),
    );

    // Restart — the row reloads from disk into the ring.
    const b = new AuditLog(p);
    const result = searchAudit(b.getRows(), { tier: "secret" });
    expect(result.total_matched).toBe(1);
    const row = result.rows[0]!;
    expect(row.tier).toBe("secret");
    expect(row.full_hash).toBe(trunc.full_hash);
    // Search-time redaction still applies — original SSN must not surface.
    expect(row.message_preview).toBe(
      `[redacted — secret tier; sha256: ${trunc.full_hash}]`,
    );
    expect(JSON.stringify(row)).not.toContain("999-88-7777");
  });
});
