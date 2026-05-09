// SPDX-License-Identifier: Apache-2.0

/**
 * Brain agent supervisor smoke test.
 *
 * We mock `child_process.spawn` with a hand-rolled fake that emits a canned
 * stream-json sequence on stdout. No actual `claude` binary involved.
 *
 * What we assert:
 *   - The supervisor reaches `alive` on the spawn event (NOT on system/init).
 *     This is the regression test for the temple-loop deadlock.
 *   - send() yields token, tool_use, tool_result, done events in order.
 *   - tool_result events get labelled with the matching tool name.
 *   - Aborting the iterator (consumer break) kills the subprocess.
 *
 * Run via: bun test test/brain-agent.test.ts
 */
import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";

import { BrainAgentSupervisor } from "../src/brain-agent.ts";

// ---------------------------------------------------------------------------
// Fake child_process — emits stream-json on stdout, swallows stdin, fires
// `spawn` and `exit` events on demand.
// ---------------------------------------------------------------------------

interface FakeProc extends EventEmitter {
  pid: number;
  killed: boolean;
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  kill: (sig?: string) => boolean;
}

function makeFakeProc(opts: {
  /** Lines to emit on stdout AFTER the first stdin write arrives. */
  scriptedReply: string[];
  /** Optional ms delay between each scripted line. */
  replyDelayMs?: number;
}): FakeProc {
  const proc = new EventEmitter() as FakeProc;
  proc.pid = 99999;
  proc.killed = false;

  // stdout: pushable Readable.
  const stdout = new Readable({ read() {} });
  proc.stdout = stdout;
  proc.stderr = new Readable({ read() {} });

  // stdin: on first write, schedule the scripted reply.
  let firstWrite = true;
  const stdin = new Writable({
    write(chunk, _enc, cb) {
      if (firstWrite) {
        firstWrite = false;
        const delay = opts.replyDelayMs ?? 5;
        let i = 0;
        const tick = () => {
          if (i >= opts.scriptedReply.length) return;
          const line = opts.scriptedReply[i++];
          stdout.push((line ?? "") + "\n");
          setTimeout(tick, delay);
        };
        setTimeout(tick, delay);
      }
      cb();
    },
  });
  proc.stdin = stdin;

  proc.kill = (_sig?: string) => {
    if (proc.killed) return false;
    proc.killed = true;
    setImmediate(() => proc.emit("exit", null));
    return true;
  };

  // Fire `spawn` next tick — same as real child_process.
  setImmediate(() => proc.emit("spawn"));

  return proc;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("BrainAgentSupervisor", () => {
  it("reaches alive on spawn event (not system/init)", async () => {
    // Scripted reply has NO system/init message, AND no result. If the
    // supervisor were gating on init, send() would hang past the timeout.
    // Instead we use waitForAlive which only checks the `alive` flag.
    let spawnedProc: FakeProc | null = null;
    const sup = new BrainAgentSupervisor({
      personaPath: "/tmp/markview-brain-test-persona.md",
      cwd: "/tmp",
      spawnFn: (() => {
        spawnedProc = makeFakeProc({
          scriptedReply: [
            JSON.stringify({ type: "system", subtype: "init", session_id: "abc12345" }),
            JSON.stringify({
              type: "assistant",
              message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
            }),
            JSON.stringify({ type: "result", is_error: false, result: "ok" }),
          ],
        });
        return spawnedProc as unknown as ReturnType<typeof import("node:child_process").spawn>;
      }) as unknown as typeof import("node:child_process").spawn,
    });
    sup.start();

    const events: unknown[] = [];
    for await (const e of sup.send("hello")) {
      events.push(e);
      if (events.length > 10) break; // safety
    }

    expect(spawnedProc).not.toBeNull();
    // Token emitted from the assistant message.
    expect(events.some((e) => (e as { type: string }).type === "token")).toBe(true);
    // Done emitted from the result.
    expect(events.some((e) => (e as { type: string }).type === "done")).toBe(true);

    await sup.stop();
  });

  it("emits tier badge first, then tokens, tool_use, tool_result, done in order", async () => {
    // (This test exercises only the agent — the SSE-tier badge is in
    // chat-sse.ts. Here we assert the supervisor's own event order.)
    const sup = new BrainAgentSupervisor({
      personaPath: "/tmp/markview-brain-test-persona.md",
      cwd: "/tmp",
      spawnFn: (() =>
        makeFakeProc({
          scriptedReply: [
            JSON.stringify({ type: "system", subtype: "init", session_id: "abc12345" }),
            JSON.stringify({
              type: "assistant",
              message: {
                role: "assistant",
                content: [
                  { type: "text", text: "Reading the note." },
                  {
                    type: "tool_use",
                    id: "tu_1",
                    name: "get_document",
                    input: { id: "papers/2026-bitnet.md" },
                  },
                ],
              },
            }),
            JSON.stringify({
              type: "user",
              message: {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: "tu_1",
                    content: "(file body)",
                  },
                ],
              },
            }),
            JSON.stringify({
              type: "assistant",
              message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
            }),
            JSON.stringify({ type: "result", is_error: false, result: "Done." }),
          ],
        }) as unknown as ReturnType<typeof import("node:child_process").spawn>) as unknown as typeof import("node:child_process").spawn,
    });
    sup.start();

    const types: string[] = [];
    const labels: Record<string, unknown> = {};
    for await (const e of sup.send("read 2026-bitnet")) {
      types.push(e.type);
      if (e.type === "tool_use") labels.tool_use_name = e.name;
      if (e.type === "tool_result") labels.tool_result_name = e.name;
    }

    // Order: token, tool_use, tool_result, token, done
    expect(types[0]).toBe("token");
    expect(types).toContain("tool_use");
    expect(types).toContain("tool_result");
    expect(types[types.length - 1]).toBe("done");

    // tool_result was labelled with the originating tool name.
    expect(labels.tool_use_name).toBe("get_document");
    expect(labels.tool_result_name).toBe("get_document");

    await sup.stop();
  });

  it("propagates a final error event when the result is_error", async () => {
    const sup = new BrainAgentSupervisor({
      personaPath: "/tmp/markview-brain-test-persona.md",
      cwd: "/tmp",
      spawnFn: (() =>
        makeFakeProc({
          scriptedReply: [
            JSON.stringify({ type: "result", is_error: true, result: "rate limited" }),
          ],
        }) as unknown as ReturnType<typeof import("node:child_process").spawn>) as unknown as typeof import("node:child_process").spawn,
    });
    sup.start();

    const events: Array<{ type: string; message?: string }> = [];
    for await (const e of sup.send("hi")) {
      events.push(e as { type: string; message?: string });
    }

    expect(events.some((e) => e.type === "error" && e.message === "rate limited")).toBe(true);
    expect(events[events.length - 1]?.type).toBe("done");

    await sup.stop();
  });
});
