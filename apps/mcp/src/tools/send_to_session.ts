// SPDX-License-Identifier: Apache-2.0

/**
 * send_to_session — push a message into a previously-spawned session.
 *
 * Args: { pid, message }
 *
 * Mechanism:
 *   1. Look up the meta we stored at `~/.markview-brain/sessions/<pid>/meta.json`.
 *   2. Open the FIFO at `meta.fifo_path` for write, push `message + "\n"`.
 *      The session wrapper polls or reads that FIFO and forwards into the
 *      running Claude.
 *   3. If FIFOs are unavailable on this OS (Windows w/o WSL), the supervisor
 *      created a regular file in step 1 and we append to it — the wrapper
 *      polls. ~100 ms latency penalty, documented in MCP_SERVER.md §6.5.
 *
 * Approval: ask-15m. Sending a message to a Claude is meaningful — it
 * costs tokens and may trigger tool use in that session. Caching for
 * 15 min keyed by (pid, message-hash) is fine; bursty same-message sends
 * get coalesced.
 *
 * Note: we deliberately do NOT validate that pid is a live process here.
 * If the session died, the FIFO write may fail; we surface the OS error
 * verbatim. That lets the brain agent decide whether to call list_sessions
 * to find a fresh PID.
 */
import * as fs from "node:fs";
import type { ToolRegistry } from "../registry.ts";
import { jsonResult, errorResult } from "./_shared.ts";
import { SessionsSupervisor } from "../sessions-supervisor.ts";

export function register(
  registry: ToolRegistry,
  opts: { supervisor: SessionsSupervisor }
) {
  registry.register(
    "send_to_session",
    {
      type: "object",
      properties: {
        pid: {
          type: "number",
          description: "PID of the session as returned by spawn_session.",
        },
        message: {
          type: "string",
          description: "Message to deliver to the session. A trailing newline is added.",
        },
      },
      required: ["pid", "message"],
      additionalProperties: false,
    },
    "Send a message to a previously-spawned Claude Code session via its FIFO. Returns ok=true on successful write. Does NOT validate the session is alive — call list_sessions if you need to confirm.",
    async (args) => {
      const pid = Number(args.pid);
      const message = String(args.message);
      if (!Number.isFinite(pid) || pid <= 0) {
        return errorResult(`invalid pid: ${args.pid}`);
      }

      const meta = opts.supervisor.getSession(pid);
      if (!meta) {
        return errorResult(
          `unknown session pid ${pid}. The brain only tracks sessions it spawned. Call list_sessions for the full machine view.`
        );
      }

      const fifoPath = meta.fifo_path;
      if (!fs.existsSync(fifoPath)) {
        return errorResult(
          `FIFO missing for pid ${pid} at ${fifoPath}. The session may have been killed externally.`
        );
      }

      // Append + newline. Open with `a` so it works for both FIFOs and the
      // regular-file fallback. If the FIFO has no reader the write blocks;
      // we set a small timeout via a write deadline pattern by using the
      // O_NONBLOCK fd flag — which Node doesn't expose cleanly, so we
      // accept a brief stall as the documented ~100 ms cost.
      try {
        fs.appendFileSync(fifoPath, message + "\n");
      } catch (e) {
        return errorResult(`fifo write failed: ${(e as Error).message}`);
      }

      return jsonResult({
        ok: true,
        pid,
        bytes: Buffer.byteLength(message, "utf-8") + 1,
        fifo_path: fifoPath,
      });
    },
    { approval: "ask-15m" }
  );
}
