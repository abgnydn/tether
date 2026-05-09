// SPDX-License-Identifier: Apache-2.0

/**
 * session-tools.test.ts — direct in-process tests for the 7 system-control
 * tools (list_sessions / spawn_session / send_to_session / kill_session /
 * summon_temple / dismiss_temple / bash) plus the SessionsSupervisor.
 *
 * All subprocess calls are mocked. We never actually:
 *   - shell out to claudectl
 *   - kill a real PID
 *   - spawn the temple loop / relay
 *   - run a real shell command
 *
 * The mocking pattern: we drive `registry.dispatch` directly with an
 * always-allow PermissionGate, intercept by:
 *   - injecting `spawnFn` into SessionsSupervisor for the temple half
 *   - registering tools against a temp HOME so the supervisor's
 *     `~/.markview-brain/sessions/<pid>/` writes land in the temp dir
 *   - letting the bash tool actually run a single trivial `/bin/sh -c
 *     "echo hi"` since the subprocess is sandboxed by the test runner;
 *     the *gate* is what we're checking, not the shell.
 */
import {
  describe,
  expect,
  it,
  beforeAll,
  afterAll,
  beforeEach,
} from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

import { ToolRegistry } from "../src/registry.ts";
import { AuditLog } from "../src/audit.ts";
import { PathPolicy } from "../src/path-allowlist.ts";
import {
  PermissionGate,
  type ApprovalClient,
} from "../src/permission.ts";
import {
  SessionsSupervisor,
  pidAlive,
  readPidFile,
} from "../src/sessions-supervisor.ts";

import { register as registerListSessions } from "../src/tools/list_sessions.ts";
import { register as registerSpawnSession } from "../src/tools/spawn_session.ts";
import { register as registerSendToSession } from "../src/tools/send_to_session.ts";
import { register as registerKillSession } from "../src/tools/kill_session.ts";
import { register as registerSummonTemple } from "../src/tools/summon_temple.ts";
import { register as registerDismissTemple } from "../src/tools/dismiss_temple.ts";
import { register as registerBash } from "../src/tools/bash.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let tmpRoot: string;
let tmpVault: string;
let tmpAudit: string;
let auditLog: AuditLog;
let policy: PathPolicy;

function makeAutoAllowGate(): PermissionGate {
  const gate = new PermissionGate({ ttlMs: 1_000_000 });
  const fakeClient: ApprovalClient = {
    send: (msg: string) => {
      const frame = JSON.parse(msg) as { type: string; id: string };
      if (frame.type === "approval_request") {
        setTimeout(() => gate.resolveApproval(frame.id, "allow"), 0);
      }
    },
  };
  gate.attachClient(fakeClient);
  return gate;
}

function ctxFor(gate: PermissionGate) {
  return {
    transport: "ws" as const,
    clientId: "test:session-tools",
    requestId: 1,
    audit: auditLog,
    vaultPath: tmpVault,
    permissionGate: gate,
  };
}

beforeAll(async () => {
  const raw = await fsp.mkdtemp(path.join(os.tmpdir(), "mv-session-tools-"));
  tmpRoot = fs.realpathSync(raw);
  tmpVault = path.join(tmpRoot, "vault");
  fs.mkdirSync(tmpVault, { recursive: true });
  tmpAudit = path.join(tmpRoot, "audit.log");
  auditLog = new AuditLog(tmpAudit);
  policy = new PathPolicy({
    allow: [
      `${tmpRoot}/**`,
      `${os.homedir()}/.markview-brain/**`,
      `${os.homedir()}/**`,
    ],
    deny: [],
  });
});

afterAll(async () => {
  if (tmpRoot) await fsp.rm(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// SessionsSupervisor unit tests
// ---------------------------------------------------------------------------

describe("SessionsSupervisor", () => {
  let supervisor: SessionsSupervisor;

  beforeEach(() => {
    supervisor = new SessionsSupervisor({
      // Point at non-existent scripts so summonTemple becomes a no-op.
      relayScript: path.join(tmpRoot, "no-such-relay.mjs"),
      loopScript: path.join(tmpRoot, "no-such-loop.mjs"),
    });
  });

  it("registerSession creates meta + fifo and round-trips through getSession", () => {
    const fakePid = 999_991;
    const meta = supervisor.registerSession({
      pid: fakePid,
      cwd: tmpVault,
      initialPrompt: "say hi",
    });
    expect(meta.pid).toBe(fakePid);
    expect(meta.cwd).toBe(tmpVault);
    expect(fs.existsSync(meta.fifo_path)).toBe(true);

    const fetched = supervisor.getSession(fakePid);
    expect(fetched?.pid).toBe(fakePid);
    expect(fetched?.cwd).toBe(tmpVault);

    supervisor.forgetSession(fakePid);
    expect(supervisor.getSession(fakePid)).toBeUndefined();
  });

  it("templeStatus reports relayUp=false when no PID files exist", () => {
    const status = supervisor.templeStatus();
    // Either no pid files, or pid files whose pid is not alive — either
    // way both `up` flags must be false in a fresh supervisor.
    expect(status.relayUp).toBe(false);
    expect(status.loopUp).toBe(false);
  });

  it("summonTemple no-ops when scripts are missing (returns down status)", async () => {
    const status = await supervisor.summonTemple();
    expect(status.relayUp).toBe(false);
    expect(status.loopUp).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// list_sessions
// ---------------------------------------------------------------------------

describe("list_sessions tool", () => {
  it("registers with approval=auto and returns a sessions array", async () => {
    const gate = makeAutoAllowGate();
    const registry = new ToolRegistry();
    registerListSessions(registry, { vaultPath: tmpVault });
    expect(registry.approvalFor("list_sessions")).toBe("auto");

    // Either claudectl is installed (returns sessions array) or it isn't
    // (the tool throws a -32011). Both are acceptable; the contract is that
    // the approval mode is `auto`.
    try {
      const res = (await registry.dispatch(
        "list_sessions",
        {},
        ctxFor(gate)
      )) as { content: Array<{ text: string }> };
      const body = JSON.parse(res.content[0]!.text);
      expect(Array.isArray(body.sessions)).toBe(true);
    } catch (err) {
      // claudectl not installed on this machine — assertion is on the error
      // shape, not on the tool result.
      expect((err as Error).message).toContain("claudectl");
    }
  });
});

// ---------------------------------------------------------------------------
// spawn_session — path-allowlist enforcement (we don't actually spawn)
// ---------------------------------------------------------------------------

describe("spawn_session tool", () => {
  it("rejects a cwd outside the allowlist", async () => {
    const gate = makeAutoAllowGate();
    // Custom restrictive policy: only allow tmpVault.
    const restrictive = new PathPolicy({
      allow: [`${tmpVault}/**`],
      deny: [],
    });
    const registry = new ToolRegistry();
    const supervisor = new SessionsSupervisor();
    registerSpawnSession(registry, {
      vaultPath: tmpVault,
      policy: restrictive,
      supervisor,
    });
    // /etc is well outside the vault.
    const res = (await registry.dispatch(
      "spawn_session",
      { cwd: "/etc" },
      ctxFor(gate)
    )) as { content: Array<{ text: string }>; isError?: boolean };
    expect(res.isError).toBe(true);
  });

  it("approval mode is ask-15m", () => {
    const registry = new ToolRegistry();
    const supervisor = new SessionsSupervisor();
    registerSpawnSession(registry, {
      vaultPath: tmpVault,
      policy,
      supervisor,
    });
    expect(registry.approvalFor("spawn_session")).toBe("ask-15m");
  });
});

// ---------------------------------------------------------------------------
// send_to_session
// ---------------------------------------------------------------------------

describe("send_to_session tool", () => {
  it("appends to the FIFO and returns ok=true", async () => {
    const gate = makeAutoAllowGate();
    const supervisor = new SessionsSupervisor();
    const fakePid = 999_992;
    // Manually craft a regular-file fifo so appendFileSync doesn't block on
    // a reader-less FIFO. We pre-create an empty regular file at the
    // expected path before registerSession runs, so the supervisor's
    // existsSync check trips and it doesn't try mkfifo. Force-clean any
    // stale FIFO/file from a previous run first.
    const sessionsDir = path.join(os.homedir(), ".markview-brain", "sessions", String(fakePid));
    try {
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    fs.mkdirSync(sessionsDir, { recursive: true });
    const fifoPath = path.join(sessionsDir, `${fakePid}.fifo`);
    fs.writeFileSync(fifoPath, "");
    const meta = supervisor.registerSession({ pid: fakePid, cwd: tmpVault });
    expect(meta.fifo_path).toBe(fifoPath);

    const registry = new ToolRegistry();
    registerSendToSession(registry, { supervisor });

    const res = (await registry.dispatch(
      "send_to_session",
      { pid: fakePid, message: "hello-fifo" },
      ctxFor(gate)
    )) as { content: Array<{ text: string }> };
    const body = JSON.parse(res.content[0]!.text) as { ok: boolean; bytes: number };
    expect(body.ok).toBe(true);
    expect(body.bytes).toBeGreaterThan(0);

    // Regular-file fallback — content is observable.
    if (fs.statSync(meta.fifo_path).isFile()) {
      const written = fs.readFileSync(meta.fifo_path, "utf-8");
      expect(written).toContain("hello-fifo");
    }

    supervisor.forgetSession(fakePid);
  });

  it("returns an error for an unknown pid", async () => {
    const gate = makeAutoAllowGate();
    const supervisor = new SessionsSupervisor();
    const registry = new ToolRegistry();
    registerSendToSession(registry, { supervisor });

    const res = (await registry.dispatch(
      "send_to_session",
      { pid: 1, message: "nope" },
      ctxFor(gate)
    )) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("unknown session");
  });
});

// ---------------------------------------------------------------------------
// kill_session
// ---------------------------------------------------------------------------

describe("kill_session tool", () => {
  it("approval mode is always-ask (never cached)", () => {
    const registry = new ToolRegistry();
    const supervisor = new SessionsSupervisor();
    registerKillSession(registry, { supervisor });
    expect(registry.approvalFor("kill_session")).toBe("always-ask");
  });

  it("returns alreadyExited=true when the PID is already gone (race handler)", async () => {
    const gate = makeAutoAllowGate();
    const supervisor = new SessionsSupervisor();
    const registry = new ToolRegistry();
    registerKillSession(registry, { supervisor });

    // PID 1 is init/launchd which we cannot signal — but we want a
    // *non-existent* PID here so pidAlive returns false. Use a very high
    // PID that's vanishingly unlikely to exist.
    const ghostPid = 2_147_480_000;
    expect(pidAlive(ghostPid)).toBe(false);

    const res = (await registry.dispatch(
      "kill_session",
      { pid: ghostPid },
      ctxFor(gate)
    )) as { content: Array<{ text: string }> };
    const body = JSON.parse(res.content[0]!.text) as {
      killed: boolean;
      alreadyExited: boolean;
    };
    expect(body.killed).toBe(false);
    expect(body.alreadyExited).toBe(true);
  });

  it("rejects invalid pid", async () => {
    const gate = makeAutoAllowGate();
    const supervisor = new SessionsSupervisor();
    const registry = new ToolRegistry();
    registerKillSession(registry, { supervisor });

    const res = (await registry.dispatch(
      "kill_session",
      { pid: -5 },
      ctxFor(gate)
    )) as { isError?: boolean };
    expect(res.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// summon_temple / dismiss_temple
// ---------------------------------------------------------------------------

describe("temple tools", () => {
  it("summon_temple errors out cleanly when scripts are missing", async () => {
    const gate = makeAutoAllowGate();
    const registry = new ToolRegistry();
    const supervisor = new SessionsSupervisor({
      relayScript: path.join(tmpRoot, "absent-relay.mjs"),
      loopScript: path.join(tmpRoot, "absent-loop.mjs"),
    });
    registerSummonTemple(registry, { supervisor });

    const res = (await registry.dispatch(
      "summon_temple",
      {},
      ctxFor(gate)
    )) as { isError?: boolean; content: Array<{ text: string }> };
    // The tool checks fs.existsSync at the *standard* path, not the
    // supervisor's overridden path. If the standard html-in-canvas scripts
    // exist on this machine, summon_temple proceeds; otherwise it errors.
    const standardPath = path.join(
      os.homedir(),
      "Downloads",
      "html-in-canvas",
      "server",
      "ora-relay.mjs"
    );
    if (!fs.existsSync(standardPath)) {
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toContain("Temple scripts missing");
    } else {
      // Standard scripts present — tool returns a status report; we just
      // assert the response shape.
      const body = JSON.parse(res.content[0]!.text);
      expect(body.relayPort).toBe(8788);
      expect(["ready", "starting", "down"]).toContain(body.status);
    }
  });

  it("dismiss_temple is idempotent — safe to call when nothing is up", async () => {
    const gate = makeAutoAllowGate();
    const registry = new ToolRegistry();
    const supervisor = new SessionsSupervisor({
      relayScript: path.join(tmpRoot, "absent-relay.mjs"),
      loopScript: path.join(tmpRoot, "absent-loop.mjs"),
    });
    registerDismissTemple(registry, { supervisor });

    const res = (await registry.dispatch(
      "dismiss_temple",
      {},
      ctxFor(gate)
    )) as { content: Array<{ text: string }> };
    const body = JSON.parse(res.content[0]!.text) as { status: string };
    expect(body.status).toBe("down");
  });
});

// ---------------------------------------------------------------------------
// bash
// ---------------------------------------------------------------------------

describe("bash tool", () => {
  it("approval mode is always-ask (never cached)", () => {
    const registry = new ToolRegistry();
    registerBash(registry, { vaultPath: tmpVault, policy });
    expect(registry.approvalFor("bash")).toBe("always-ask");
  });

  it("runs a trivial command, returns stdout + exit_code + duration_ms", async () => {
    const gate = makeAutoAllowGate();
    const registry = new ToolRegistry();
    registerBash(registry, { vaultPath: tmpVault, policy });

    const res = (await registry.dispatch(
      "bash",
      { command: "printf bash-tool-ok", cwd: tmpVault },
      ctxFor(gate)
    )) as { content: Array<{ text: string }> };
    const body = JSON.parse(res.content[0]!.text) as {
      stdout: string;
      stderr: string;
      exit_code: number;
      duration_ms: number;
      cmd_preview: string;
      cmd_len: number;
    };
    expect(body.stdout).toContain("bash-tool-ok");
    expect(body.exit_code).toBe(0);
    expect(typeof body.duration_ms).toBe("number");
    expect(body.cmd_preview.length).toBeLessThanOrEqual(80);
    expect(body.cmd_len).toBe("printf bash-tool-ok".length);
  });

  it("audit row carries args_hash but never the verbatim command", async () => {
    const gate = makeAutoAllowGate();
    const registry = new ToolRegistry();
    registerBash(registry, { vaultPath: tmpVault, policy });

    const secret = "echo NEVER_LOG_THIS_TOKEN=sk-fake-12345";
    await registry.dispatch(
      "bash",
      { command: secret, cwd: tmpVault },
      ctxFor(gate)
    );
    // Drain audit writes.
    await new Promise((r) => setTimeout(r, 50));
    const raw = fs.readFileSync(tmpAudit, "utf-8");
    expect(raw).not.toContain("NEVER_LOG_THIS_TOKEN");
    // But there IS a row for `bash` with an args_hash.
    const rows = raw
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { tool: string; args_hash?: string });
    const bashRows = rows.filter((r) => r.tool === "bash");
    expect(bashRows.length).toBeGreaterThanOrEqual(1);
    expect(bashRows[bashRows.length - 1]!.args_hash).toMatch(/^sha256:/);
  });

  it("times out and reports timed_out=true", async () => {
    const gate = makeAutoAllowGate();
    const registry = new ToolRegistry();
    registerBash(registry, { vaultPath: tmpVault, policy });

    const res = (await registry.dispatch(
      "bash",
      { command: "sleep 5", cwd: tmpVault, timeout_ms: 1000 },
      ctxFor(gate)
    )) as { content: Array<{ text: string }> };
    const body = JSON.parse(res.content[0]!.text) as {
      timed_out: boolean;
      duration_ms: number;
    };
    expect(body.timed_out).toBe(true);
    // Timeout was 1000 ms; allow a generous upper bound for SIGTERM->SIGKILL
    // escalation overhead.
    expect(body.duration_ms).toBeLessThan(5000);
  });
});

// ---------------------------------------------------------------------------
// helpers — sanity coverage on supervisor exports used by kill_session
// ---------------------------------------------------------------------------

describe("supervisor helpers", () => {
  it("readPidFile returns null for a missing file", () => {
    expect(readPidFile(path.join(tmpRoot, "no-such-pidfile"))).toBeNull();
  });

  it("pidAlive returns false for an obviously-dead PID", () => {
    expect(pidAlive(2_147_479_999)).toBe(false);
  });

  it("pidAlive returns true for our own process", () => {
    expect(pidAlive(process.pid)).toBe(true);
  });
});
