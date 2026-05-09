// SPDX-License-Identifier: Apache-2.0

/**
 * slack.test.ts — exercises the SlackIntegration wrapper end-to-end against a
 * mocked stdio child. The fake child speaks the same JSON-RPC framing as a
 * real korotovsky/slack-mcp-server child would (initialize → tools/list →
 * tools/call), so we verify:
 *
 *   1. `tools/list` from the child gets prefixed onto the registry as `slack.*`
 *      with the renames Iris specified.
 *   2. Send-actions register with `always-ask` approval (cache:never).
 *   3. The `include` whitelist drops noisy long-tail tools.
 *   4. tools/call dispatches with the CHILD-side name, not the surface name.
 *   5. Child exit fires `IntegrationOfflineError` on the next dispatch and
 *      schedules a respawn.
 *
 * NB: we never spawn `npx` for real. The `MockChild` below is the entire
 * subprocess.
 */
import { describe, expect, it, beforeEach, afterEach } from "bun:test";

import { ToolRegistry } from "../../registry.ts";
import { AuditLog } from "../../audit.ts";
import {
  IntegrationOrchestrator,
  IntegrationOfflineError,
  type ChildLike,
  type SpawnFn,
} from "../_orchestrator.ts";
import { SlackIntegration } from "../slack.ts";
import * as path from "node:path";
import * as os from "node:os";
import * as fs from "node:fs";

// ---------------------------------------------------------------------------
// MockChild — a ChildLike that speaks JSON-RPC over an in-memory stream.
// Drive replies via `mock.respond(id, result)` or `mock.error(id, msg)`.
// Inbound writes (from the orchestrator) are parsed and exposed through
// `mock.lastFrame()` / `mock.frames`.
// ---------------------------------------------------------------------------
interface InboundFrame {
  jsonrpc: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

class MockChild implements ChildLike {
  pid = 9999;
  killed = false;
  killSignal: NodeJS.Signals | number | null = null;

  private stdoutCb: ((chunk: string) => void) | null = null;
  private stderrCb: ((chunk: string) => void) | null = null;
  private exitCb: ((code: number | null) => void) | null = null;
  private errorCb: ((err: Error) => void) | null = null;

  frames: InboundFrame[] = [];
  /** Replies the test wants the mock to emit on each inbound method. */
  autoRespond: Record<string, (frame: InboundFrame) => unknown | undefined> = {};

  stdin = {
    write: (chunk: string): boolean => {
      const trimmed = chunk.trim();
      if (!trimmed) return true;
      try {
        const f = JSON.parse(trimmed) as InboundFrame;
        this.frames.push(f);
        // Auto-respond if the test set up a handler.
        const handler = f.method ? this.autoRespond[f.method] : undefined;
        if (handler && f.id !== undefined && f.id !== null) {
          const result = handler(f);
          if (result !== undefined) {
            queueMicrotask(() => this.respond(f.id as number | string, result));
          }
        }
      } catch {
        // ignore non-JSON
      }
      return true;
    },
  };

  stdout = {
    on: (event: "data", cb: (chunk: Buffer | string) => void): void => {
      if (event === "data") this.stdoutCb = cb as (chunk: string) => void;
    },
  };

  stderr = {
    on: (event: "data", cb: (chunk: Buffer | string) => void): void => {
      if (event === "data") this.stderrCb = cb as (chunk: string) => void;
    },
  };

  on(event: "exit" | "error", cb: (...args: unknown[]) => void): void {
    if (event === "exit") this.exitCb = cb as (code: number | null) => void;
    else if (event === "error") this.errorCb = cb as (err: Error) => void;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignal = signal ?? "SIGTERM";
    return true;
  }

  // -- test helpers ----------------------------------------------------------

  respond(id: number | string, result: unknown): void {
    const frame = JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n";
    this.stdoutCb?.(frame);
  }

  emitError(id: number | string, code: number, message: string): void {
    const frame =
      JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n";
    this.stdoutCb?.(frame);
  }

  emitStderr(text: string): void {
    this.stderrCb?.(text);
  }

  triggerExit(code: number | null): void {
    this.exitCb?.(code);
  }

  triggerError(err: Error): void {
    this.errorCb?.(err);
  }

  lastFrame(): InboundFrame | undefined {
    return this.frames[this.frames.length - 1];
  }
}

// korotovsky's tool surface (subset) — what tools/list returns from a real child.
const KOROTOVSKY_TOOLS = [
  { name: "conversations_search_messages", description: "Search messages." },
  { name: "conversations_history", description: "Read channel/DM history with pagination." },
  { name: "conversations_replies", description: "Read a thread by ts." },
  { name: "conversations_list_dms", description: "List DM channels." },
  { name: "conversations_add_message", description: "Send or reply with a message." },
  { name: "conversations_mark", description: "Mark conversation as read up to ts." },
  { name: "reactions_add", description: "Add an emoji reaction." },
  { name: "reactions_remove", description: "Remove a reaction." },
  { name: "channels_list", description: "List channels in the workspace." },
  { name: "users_search", description: "Search users by name or email." },
  // Long tail that should be dropped by the include filter:
  { name: "usergroups_list", description: "List user groups." },
  { name: "usergroups_users_list", description: "List members of a user group." },
];

function makeSpawnFn(child: MockChild): SpawnFn {
  return () => child;
}

function setupHandshakeHandlers(child: MockChild, tools = KOROTOVSKY_TOOLS): void {
  child.autoRespond["initialize"] = () => ({
    protocolVersion: "2024-11-05",
    capabilities: { tools: {} },
    serverInfo: { name: "slack-mcp-server", version: "1.2.3" },
  });
  child.autoRespond["tools/list"] = () => ({ tools });
}

let auditLog: AuditLog;
let tmpAudit: string;
let registry: ToolRegistry;

beforeEach(() => {
  tmpAudit = path.join(
    os.tmpdir(),
    `iris-slack-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`
  );
  auditLog = new AuditLog(tmpAudit);
  registry = new ToolRegistry();
});

afterEach(() => {
  try {
    if (fs.existsSync(tmpAudit)) fs.unlinkSync(tmpAudit);
  } catch {
    /* best-effort */
  }
});

// ---------------------------------------------------------------------------

describe("SlackIntegration", () => {
  it("registers child tools under the slack.* namespace with renames", async () => {
    const child = new MockChild();
    setupHandshakeHandlers(child);
    const orch = new IntegrationOrchestrator({ spawnFn: makeSpawnFn(child) });
    const slack = new SlackIntegration({ command: ["mock-slack"] });
    orch.register(slack);
    await orch.startAll(registry);

    const names = registry.list().map((t) => t.name).sort();
    // Whitelisted, renamed surface names — verbatim.
    expect(names).toContain("slack.search_messages");
    expect(names).toContain("slack.read_channel");
    expect(names).toContain("slack.read_thread");
    expect(names).toContain("slack.list_dms");
    expect(names).toContain("slack.send_message");
    expect(names).toContain("slack.mark_read");
    expect(names).toContain("slack.add_reaction");
    expect(names).toContain("slack.remove_reaction");
    expect(names).toContain("slack.list_channels");
    expect(names).toContain("slack.list_users");
    // Whitelist drops the long tail.
    expect(names.find((n) => n.startsWith("slack.usergroups"))).toBeUndefined();
    await orch.stopAll();
  });

  it("marks send_message as always-ask and reactions as ask-15m", async () => {
    const child = new MockChild();
    setupHandshakeHandlers(child);
    const orch = new IntegrationOrchestrator({ spawnFn: makeSpawnFn(child) });
    orch.register(new SlackIntegration({ command: ["mock-slack"] }));
    await orch.startAll(registry);

    expect(registry.approvalFor("slack.send_message")).toBe("always-ask");
    expect(registry.approvalFor("slack.add_reaction")).toBe("ask-15m");
    expect(registry.approvalFor("slack.remove_reaction")).toBe("ask-15m");
    expect(registry.approvalFor("slack.mark_read")).toBe("ask-15m");
    // Reads stay auto.
    expect(registry.approvalFor("slack.search_messages")).toBe("auto");
    expect(registry.approvalFor("slack.read_channel")).toBe("auto");
    await orch.stopAll();
  });

  it("dispatches tools/call to the child using the CHILD-side name", async () => {
    const child = new MockChild();
    setupHandshakeHandlers(child);
    // After handshake, respond to tools/call by echoing the args back.
    child.autoRespond["tools/call"] = (frame) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            received: frame.params,
          }),
        },
      ],
    });
    const orch = new IntegrationOrchestrator({ spawnFn: makeSpawnFn(child) });
    orch.register(new SlackIntegration({ command: ["mock-slack"] }));
    await orch.startAll(registry);

    const result = (await registry.dispatch(
      "slack.search_messages",
      { query: "deploy", channel: "#engineering" },
      {
        transport: "stdio",
        clientId: "test:slack",
        requestId: 1,
        audit: auditLog,
        vaultPath: "/tmp/vault-not-used",
      }
    )) as { content: Array<{ text: string }> };

    // The frame the orchestrator wrote to stdin should target the CHILD name.
    const callFrame = child.frames.find((f) => f.method === "tools/call");
    expect(callFrame).toBeDefined();
    const params = callFrame!.params as { name: string; arguments: Record<string, unknown> };
    expect(params.name).toBe("conversations_search_messages");
    expect(params.arguments).toEqual({ query: "deploy", channel: "#engineering" });

    const decoded = JSON.parse(result.content[0]!.text) as {
      received: { name: string; arguments: Record<string, unknown> };
    };
    expect(decoded.received.name).toBe("conversations_search_messages");
    await orch.stopAll();
  });

  it("throws IntegrationOfflineError after the child exits", async () => {
    const child = new MockChild();
    setupHandshakeHandlers(child);
    child.autoRespond["tools/call"] = () => ({ content: [] });
    const orch = new IntegrationOrchestrator({ spawnFn: makeSpawnFn(child) });
    orch.register(new SlackIntegration({ command: ["mock-slack"] }));
    await orch.startAll(registry);

    // Confirm a healthy call works first.
    await registry.dispatch(
      "slack.list_channels",
      {},
      {
        transport: "stdio",
        clientId: "test:slack",
        requestId: 2,
        audit: auditLog,
        vaultPath: "/tmp/vault-not-used",
      }
    );

    // Child crashes.
    child.triggerExit(1);

    // Next dispatch must raise IntegrationOfflineError — Slack tools dead, but
    // markview-brain itself stays up. Other namespaces are unaffected (proven
    // separately in gmail.test.ts).
    await expect(
      registry.dispatch(
        "slack.list_channels",
        {},
        {
          transport: "stdio",
          clientId: "test:slack",
          requestId: 3,
          audit: auditLog,
          vaultPath: "/tmp/vault-not-used",
        }
      )
    ).rejects.toBeInstanceOf(IntegrationOfflineError);

    await orch.stopAll();
  });

  it("forwards JSON-RPC errors from the child as rejected dispatches", async () => {
    const child = new MockChild();
    setupHandshakeHandlers(child);
    // Override tools/call: emit an error frame instead of a result.
    child.autoRespond["tools/call"] = () => undefined; // disable auto result
    const orch = new IntegrationOrchestrator({ spawnFn: makeSpawnFn(child) });
    orch.register(new SlackIntegration({ command: ["mock-slack"] }));
    await orch.startAll(registry);

    // Fire a dispatch and immediately surface a child-side error.
    const dispatchPromise = registry.dispatch(
      "slack.read_channel",
      { channel_id: "C123" },
      {
        transport: "stdio",
        clientId: "test:slack",
        requestId: 4,
        audit: auditLog,
        vaultPath: "/tmp/vault-not-used",
      }
    );
    // Yield until the orchestrator has written its tools/call frame to stdin.
    let callFrame: InboundFrame | undefined;
    for (let i = 0; i < 20 && !callFrame; i++) {
      await new Promise((r) => setTimeout(r, 0));
      callFrame = child.frames.find((f) => f.method === "tools/call");
    }
    expect(callFrame).toBeDefined();
    child.emitError(callFrame!.id as number, -32000, "ratelimited by Slack tier-3");

    await expect(dispatchPromise).rejects.toThrow(/ratelimited/);
    await orch.stopAll();
  });

  it("uses SLACK_MCP_PATH override when provided via env", () => {
    const original = process.env.SLACK_MCP_PATH;
    process.env.SLACK_MCP_PATH = "/opt/slack-mcp-server";
    try {
      const slack = new SlackIntegration();
      // We can't read .config (private); instead, prove the integration can
      // be constructed without the npx fallback by using a recorded spawnFn.
      const recorded: string[][] = [];
      const orch = new IntegrationOrchestrator({
        spawnFn: (cmd) => {
          recorded.push(cmd);
          return new MockChild();
        },
      });
      orch.register(slack);
      // Don't await startAll — handshake never completes. We just check spawn args.
      void orch.startAll(new ToolRegistry());
      // Yield once for the spawn to be invoked.
      return Promise.resolve().then(() => {
        expect(recorded[0]).toEqual(["/opt/slack-mcp-server"]);
        return orch.stopAll();
      });
    } finally {
      if (original === undefined) delete process.env.SLACK_MCP_PATH;
      else process.env.SLACK_MCP_PATH = original;
    }
  });
});
