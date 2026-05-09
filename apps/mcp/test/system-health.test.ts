// SPDX-License-Identifier: Apache-2.0

/**
 * Asclepius — `/api/health/system` self-test endpoint tests.
 *
 * Coverage (8+ specs):
 *  1. All ok with mocked probes → ok: true
 *  2. Any error → ok: false
 *  3. Probe timeout at 2s → that check is status: "error" with message "timeout";
 *     others continue
 *  4. Promise.allSettled semantics — one probe throwing doesn't kill the others
 *  5. Origin missing → 403
 *  6. Wrong Origin → 403
 *  7. claude not on PATH (mock `which` to fail by inspecting probe directly)
 *     → check has status: "error" with install hint
 *  8. audit_log_writable mirrors _writeFailures — set the counter, assert response
 *
 * Run via: bun test apps/mcp/test/system-health.test.ts
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { AuditLog } from "../src/audit.ts";
import { BrainAgentSupervisor } from "../src/brain-agent.ts";
import {
  createSystemHealthRouter,
  probeAuditLogWritable,
  probeClaudeBinary,
  probeSupervisorAlive,
  runSystemHealth,
  type HealthCheck,
  type HealthResponse,
} from "../src/system-health.ts";

let tmpDir: string;
let logPath: string;
let audit: AuditLog;
let supervisor: BrainAgentSupervisor;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mv-sysh-test-"));
  logPath = path.join(tmpDir, "audit.log.jsonl");
  audit = new AuditLog(logPath);
  // Construct a supervisor but DO NOT start it — none of these tests need a
  // real claude subprocess. getSupervisorStatus() will return pid=null.
  supervisor = new BrainAgentSupervisor({
    personaPath: path.join(tmpDir, "persona.md"),
    cwd: tmpDir,
  });
});

afterEach(async () => {
  try {
    await supervisor.stop();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

const okCheck = (name: string): HealthCheck => ({
  name,
  status: "ok",
  elapsed_ms: 1,
  message: null,
});

describe("system-health — runSystemHealth() composition", () => {
  it("all probes ok → ok: true", async () => {
    const report = await runSystemHealth({
      audit,
      supervisor,
      vaultPath: tmpDir,
      probes: [
        async () => okCheck("p1"),
        async () => okCheck("p2"),
        async () => okCheck("p3"),
      ],
    });
    expect(report.ok).toBe(true);
    expect(report.checks.length).toBe(3);
    expect(report.checks.every((c) => c.status === "ok")).toBe(true);
    expect(typeof report.elapsed_ms_total).toBe("number");
    expect(typeof report.ts).toBe("number");
  });

  it("any error → ok: false (warn alone does NOT trip ok)", async () => {
    const errReport = await runSystemHealth({
      audit,
      supervisor,
      vaultPath: tmpDir,
      probes: [
        async () => okCheck("p1"),
        async () => ({
          name: "p2",
          status: "error",
          elapsed_ms: 2,
          message: "boom",
        }),
        async () => okCheck("p3"),
      ],
    });
    expect(errReport.ok).toBe(false);
    expect(errReport.checks.find((c) => c.name === "p2")?.status).toBe("error");

    // Sanity — `warn` alone should NOT flip ok to false.
    const warnReport = await runSystemHealth({
      audit,
      supervisor,
      vaultPath: tmpDir,
      probes: [
        async () => okCheck("p1"),
        async () => ({ name: "p2", status: "warn", elapsed_ms: 1 }),
      ],
    });
    expect(warnReport.ok).toBe(true);
  });

  it("probe timeout at 2s → that check is status: 'error' with message 'timeout'; others continue", async () => {
    const report = await runSystemHealth({
      audit,
      supervisor,
      vaultPath: tmpDir,
      probes: [
        async () => okCheck("fast_one"),
        // Hangs forever. The per-probe 2s timer in withTimeout fires first.
        () => new Promise<HealthCheck>(() => {}),
        async () => okCheck("fast_two"),
      ],
    });
    // The hung probe MUST resolve as error/timeout.
    const stuck = report.checks[1];
    expect(stuck?.status).toBe("error");
    expect(stuck?.message).toBe("timeout");
    // Others made it through.
    expect(report.checks[0]?.status).toBe("ok");
    expect(report.checks[2]?.status).toBe("ok");
    // Whole run flips ok=false because one probe errored.
    expect(report.ok).toBe(false);
  }, 8_000);

  it("Promise.allSettled semantics — one probe throwing doesn't kill the others", async () => {
    const report = await runSystemHealth({
      audit,
      supervisor,
      vaultPath: tmpDir,
      probes: [
        async () => okCheck("a"),
        async () => {
          throw new Error("synthetic blowup");
        },
        async () => okCheck("c"),
      ],
    });
    expect(report.checks.length).toBe(3);
    // The thrower is captured as an error check, not a missing entry.
    const blew = report.checks.find((c) => c.message?.includes("synthetic"));
    expect(blew?.status).toBe("error");
    // Siblings unaffected.
    expect(report.checks[0]?.status).toBe("ok");
    expect(report.checks[2]?.status).toBe("ok");
  });
});

describe("system-health — Hono router", () => {
  it("Origin missing → 403", async () => {
    const router = createSystemHealthRouter({
      audit,
      supervisor,
      vaultPath: tmpDir,
      probes: [async () => okCheck("p1")],
    });
    const res = await router.request("/", { method: "GET" });
    expect(res.status).toBe(403);
  });

  it("wrong Origin → 403", async () => {
    const router = createSystemHealthRouter({
      audit,
      supervisor,
      vaultPath: tmpDir,
      probes: [async () => okCheck("p1")],
    });
    const res = await router.request("/", {
      method: "GET",
      headers: { Origin: "https://evil.example.com" },
    });
    expect(res.status).toBe(403);
  });

  it("allowed Origin (localhost:5173) → 200 with the probe report", async () => {
    const router = createSystemHealthRouter({
      audit,
      supervisor,
      vaultPath: tmpDir,
      probes: [async () => okCheck("p1"), async () => okCheck("p2")],
    });
    const res = await router.request("/", {
      method: "GET",
      headers: { Origin: "http://localhost:5173" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as HealthResponse;
    expect(body.ok).toBe(true);
    expect(body.checks.length).toBe(2);
  });
});

describe("system-health — claude_binary probe", () => {
  it("claude not on PATH → status: 'error' with install hint", async () => {
    // Override PATH to a directory that contains no `claude`. We don't try
    // to override `which`'s lookup table — emptying PATH is the cleanest
    // injection, and `which claude` returns non-zero immediately.
    const origPath = process.env.PATH;
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "mv-sysh-empty-"));
    try {
      process.env.PATH = emptyDir;
      const check = await probeClaudeBinary();
      expect(check.name).toBe("claude_binary");
      expect(check.status).toBe("error");
      expect(check.value).toBeNull();
      expect(check.version).toBeNull();
      expect(check.message).toContain("claude.ai/install.sh");
    } finally {
      process.env.PATH = origPath;
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});

describe("system-health — audit_log_writable probe", () => {
  it("mirrors _writeFailures — set the counter, assert response", async () => {
    // Fresh log, zero failures → ok.
    const okCheck = await probeAuditLogWritable({ audit });
    expect(okCheck.name).toBe("audit_log_writable");
    expect(okCheck.status).toBe("ok");
    expect(
      (okCheck.value as { failures: number } | undefined)?.failures,
    ).toBe(0);

    // Bump the counter — the field is intentionally public for this purpose.
    audit._writeFailures = 3;
    const errCheck = await probeAuditLogWritable({ audit });
    expect(errCheck.status).toBe("error");
    expect(errCheck.message).toContain("3");
    expect(
      (errCheck.value as { failures: number } | undefined)?.failures,
    ).toBe(3);
  });
});

describe("system-health — supervisor_alive probe", () => {
  it("pid null on a non-started supervisor → status: 'error'", async () => {
    // Brand-new supervisor: not started, no proc spawned. pid must be null.
    const check = await probeSupervisorAlive({ supervisor });
    expect(check.status).toBe("error");
    expect(
      (check.value as { pid: number | null } | undefined)?.pid,
    ).toBeNull();
    expect(check.message).toMatch(/not alive/);
  });
});
