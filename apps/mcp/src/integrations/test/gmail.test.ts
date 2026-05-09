// SPDX-License-Identifier: Apache-2.0

/**
 * gmail.test.ts — exercises the GmailIntegration wrapper end-to-end against a
 * mocked stdio child. Same shape as slack.test.ts. We assert:
 *
 *   1. tools/list from the child gets prefixed onto the registry as `mail.*`
 *      with Iris's renames applied.
 *   2. mail.send is `always-ask`; mail.draft + label edits are `ask-15m`.
 *   3. tools/call routes to the CHILD-side name (`send_email`, not `send`).
 *   4. Two integrations spawned together stay isolated — Slack crashing
 *      doesn't take Gmail down.
 *   5. stopAll() sends SIGTERM to every registered child.
 *
 * NB: we never spawn `npx` for real. `MockChild` below is the entire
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
import { GmailIntegration } from "../gmail.ts";
import { SlackIntegration } from "../slack.ts";
import * as path from "node:path";
import * as os from "node:os";
import * as fs from "node:fs";

// ---------------------------------------------------------------------------
// MockChild — local copy of the same fake subprocess used in slack.test.ts.
// ---------------------------------------------------------------------------
interface InboundFrame {
  jsonrpc: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

class MockChild implements ChildLike {
  pid = 8888;
  killed = false;
  killSignal: NodeJS.Signals | number | null = null;

  private stdoutCb: ((chunk: string) => void) | null = null;
  private stderrCb: ((chunk: string) => void) | null = null;
  private exitCb: ((code: number | null) => void) | null = null;
  private errorCb: ((err: Error) => void) | null = null;

  frames: InboundFrame[] = [];
  autoRespond: Record<string, (frame: InboundFrame) => unknown | undefined> = {};

  stdin = {
    write: (chunk: string): boolean => {
      const trimmed = chunk.trim();
      if (!trimmed) return true;
      try {
        const f = JSON.parse(trimmed) as InboundFrame;
        this.frames.push(f);
        const handler = f.method ? this.autoRespond[f.method] : undefined;
        if (handler && f.id !== undefined && f.id !== null) {
          const result = handler(f);
          if (result !== undefined) {
            queueMicrotask(() => this.respond(f.id as number | string, result));
          }
        }
      } catch {
        /* ignore non-JSON */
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
}

// GongRzhe Gmail-MCP-Server tools (subset) — what tools/list returns.
const GMAIL_TOOLS = [
  { name: "search_emails", description: "Search Gmail using full query syntax." },
  { name: "read_email", description: "Read a single email by id." },
  { name: "send_email", description: "Send an email immediately." },
  { name: "draft_email", description: "Create a draft (does not send)." },
  { name: "list_email_labels", description: "List Gmail labels." },
  { name: "modify_email", description: "Add or remove labels on an email." },
  { name: "delete_email", description: "Permanently delete an email." },
  { name: "download_attachment", description: "Download an attachment by id." },
  { name: "batch_modify_emails", description: "Batch label edits." },
  { name: "batch_delete_emails", description: "Batch delete emails." },
  // Long tail dropped by include filter:
  { name: "create_filter", description: "Create a Gmail filter." },
  { name: "list_filters", description: "List Gmail filters." },
];

function makeSpawnFn(child: MockChild): SpawnFn {
  return () => child;
}

function setupHandshakeHandlers(child: MockChild, tools = GMAIL_TOOLS): void {
  child.autoRespond["initialize"] = () => ({
    protocolVersion: "2024-11-05",
    capabilities: { tools: {} },
    serverInfo: { name: "gmail-mcp-server", version: "1.1.11" },
  });
  child.autoRespond["tools/list"] = () => ({ tools });
}

let auditLog: AuditLog;
let tmpAudit: string;
let registry: ToolRegistry;

beforeEach(() => {
  tmpAudit = path.join(
    os.tmpdir(),
    `iris-gmail-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`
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

describe("GmailIntegration", () => {
  it("registers child tools under the mail.* namespace with renames", async () => {
    const child = new MockChild();
    setupHandshakeHandlers(child);
    const orch = new IntegrationOrchestrator({ spawnFn: makeSpawnFn(child) });
    const gmail = new GmailIntegration({ command: ["mock-gmail"] });
    orch.register(gmail);
    await orch.startAll(registry);

    const names = registry.list().map((t) => t.name).sort();
    expect(names).toContain("mail.search");
    expect(names).toContain("mail.read");
    expect(names).toContain("mail.send");
    expect(names).toContain("mail.draft");
    expect(names).toContain("mail.list_labels");
    expect(names).toContain("mail.modify_labels");
    expect(names).toContain("mail.delete");
    expect(names).toContain("mail.download_attachment");
    expect(names).toContain("mail.batch_modify_labels");
    expect(names).toContain("mail.batch_delete");
    // Filter long-tail dropped.
    expect(names.find((n) => n.startsWith("mail.create_filter"))).toBeUndefined();
    expect(names.find((n) => n.startsWith("mail.list_filters"))).toBeUndefined();
    await orch.stopAll();
  });

  it("marks send + delete as always-ask and draft + label edits as ask-15m", async () => {
    const child = new MockChild();
    setupHandshakeHandlers(child);
    const orch = new IntegrationOrchestrator({ spawnFn: makeSpawnFn(child) });
    orch.register(new GmailIntegration({ command: ["mock-gmail"] }));
    await orch.startAll(registry);

    // Publish-class actions never cache.
    expect(registry.approvalFor("mail.send")).toBe("always-ask");
    expect(registry.approvalFor("mail.delete")).toBe("always-ask");
    expect(registry.approvalFor("mail.batch_delete")).toBe("always-ask");
    // Lower-blast-radius edits cache for 15m.
    expect(registry.approvalFor("mail.draft")).toBe("ask-15m");
    expect(registry.approvalFor("mail.modify_labels")).toBe("ask-15m");
    expect(registry.approvalFor("mail.batch_modify_labels")).toBe("ask-15m");
    // Reads stay auto.
    expect(registry.approvalFor("mail.search")).toBe("auto");
    expect(registry.approvalFor("mail.read")).toBe("auto");
    expect(registry.approvalFor("mail.list_labels")).toBe("auto");
    await orch.stopAll();
  });

  it("dispatches mail.send to the child as send_email with the args verbatim", async () => {
    const child = new MockChild();
    setupHandshakeHandlers(child);
    child.autoRespond["tools/call"] = (frame) => ({
      content: [
        { type: "text", text: JSON.stringify({ ack: frame.params }) },
      ],
    });
    const orch = new IntegrationOrchestrator({ spawnFn: makeSpawnFn(child) });
    orch.register(new GmailIntegration({ command: ["mock-gmail"] }));
    await orch.startAll(registry);

    // mail.send is `always-ask` — but registry.dispatch hands the call straight
    // through when the ctx has no permissionGate AND approval !== auto, so we
    // expect the dispatch to throw PermissionDeniedError. That's actually the
    // desired behaviour: send-actions REQUIRE a UI. We bypass by going
    // directly through the integration's child handler via a permission gate
    // stub that always allows.
    const allowAll = {
      requestApproval: async () => ({ decision: "allow" as const, cached: false }),
    } as unknown as import("../../permission.ts").PermissionGate;
    const result = (await registry.dispatch(
      "mail.send",
      { to: "x@y.com", subject: "hi", body: "yo" },
      {
        transport: "stdio",
        clientId: "test:gmail",
        requestId: 1,
        audit: auditLog,
        vaultPath: "/tmp/vault-not-used",
        permissionGate: allowAll,
      }
    )) as { content: Array<{ text: string }> };

    const callFrame = child.frames.find((f) => f.method === "tools/call");
    expect(callFrame).toBeDefined();
    const params = callFrame!.params as {
      name: string;
      arguments: Record<string, unknown>;
    };
    // CHILD-side name — `send_email`, NOT `send`.
    expect(params.name).toBe("send_email");
    expect(params.arguments).toEqual({
      to: "x@y.com",
      subject: "hi",
      body: "yo",
    });
    expect(result.content[0]).toBeDefined();
    await orch.stopAll();
  });

  it("isolates crashes — Gmail offline does not take Slack down", async () => {
    const slackChild = new MockChild();
    const gmailChild = new MockChild();
    setupHandshakeHandlers(slackChild, [
      { name: "channels_list", description: "List channels." },
    ]);
    setupHandshakeHandlers(gmailChild, [
      { name: "search_emails", description: "Search Gmail." },
    ]);
    slackChild.autoRespond["tools/call"] = () => ({
      content: [{ type: "text", text: '{"ok":true}' }],
    });

    // Two children, two integrations. The orchestrator's spawnFn picks based
    // on a counter — Slack first, then Gmail.
    let callCount = 0;
    const orch = new IntegrationOrchestrator({
      spawnFn: () => {
        const c = callCount === 0 ? slackChild : gmailChild;
        callCount += 1;
        return c;
      },
    });
    orch.register(new SlackIntegration({ command: ["mock-slack"] }));
    orch.register(new GmailIntegration({ command: ["mock-gmail"] }));
    await orch.startAll(registry);

    // Both integrations registered tools.
    const names = registry.list().map((t) => t.name);
    expect(names).toContain("slack.list_channels");
    expect(names).toContain("mail.search");

    // Crash Gmail.
    gmailChild.triggerExit(1);

    // Gmail dispatch raises offline.
    await expect(
      registry.dispatch(
        "mail.search",
        { query: "anything" },
        {
          transport: "stdio",
          clientId: "test:gmail",
          requestId: 2,
          audit: auditLog,
          vaultPath: "/tmp/vault-not-used",
        }
      )
    ).rejects.toBeInstanceOf(IntegrationOfflineError);

    // Slack STILL works.
    const slackResult = (await registry.dispatch(
      "slack.list_channels",
      {},
      {
        transport: "stdio",
        clientId: "test:slack",
        requestId: 3,
        audit: auditLog,
        vaultPath: "/tmp/vault-not-used",
      }
    )) as { content: Array<{ text: string }> };
    expect(slackResult.content[0]).toBeDefined();

    await orch.stopAll();
  });

  it("stopAll() kills every registered child with SIGTERM", async () => {
    const slackChild = new MockChild();
    const gmailChild = new MockChild();
    setupHandshakeHandlers(slackChild, [{ name: "channels_list", description: "x" }]);
    setupHandshakeHandlers(gmailChild, [{ name: "search_emails", description: "y" }]);

    let calls = 0;
    const orch = new IntegrationOrchestrator({
      spawnFn: () => {
        const c = calls === 0 ? slackChild : gmailChild;
        calls += 1;
        return c;
      },
    });
    orch.register(new SlackIntegration({ command: ["mock-slack"] }));
    orch.register(new GmailIntegration({ command: ["mock-gmail"] }));
    await orch.startAll(registry);

    expect(slackChild.killed).toBe(false);
    expect(gmailChild.killed).toBe(false);

    await orch.stopAll();

    expect(slackChild.killed).toBe(true);
    expect(slackChild.killSignal).toBe("SIGTERM");
    expect(gmailChild.killed).toBe(true);
    expect(gmailChild.killSignal).toBe("SIGTERM");
  });

  it("tolerates stderr noise from the child without crashing the parent", async () => {
    const child = new MockChild();
    setupHandshakeHandlers(child);
    const orch = new IntegrationOrchestrator({ spawnFn: makeSpawnFn(child) });
    orch.register(new GmailIntegration({ command: ["mock-gmail"] }));
    await orch.startAll(registry);

    // Real Gmail-MCP-Server logs OAuth refresh diagnostics to stderr; the
    // parent must not parse those as JSON-RPC frames.
    child.emitStderr("[gmail] refreshed access token (exp=2026-04-26T18:00Z)\n");
    child.emitStderr("[gmail] WARN: rate-limit window 80% used\n");

    // Registry should still respond — no global crash.
    expect(registry.list().length).toBeGreaterThan(0);
    await orch.stopAll();
  });
});
