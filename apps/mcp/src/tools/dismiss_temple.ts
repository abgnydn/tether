// SPDX-License-Identifier: Apache-2.0

/**
 * dismiss_temple — kill the temple subprocesses (relay + loop) and free
 * port 8788. Idempotent: no-op if already down.
 *
 * Returns: { status: "down", relayKilled, loopKilled }
 *
 * Approval: ask-15m. The dismiss is the inverse of summon — same trust
 * tier. The 15-minute cache means the brain can dismiss-then-summon-
 * then-dismiss inside a single train of thought without spamming the
 * user.
 *
 * Mechanism: SIGTERM both PIDs (read from the pid files), wait 2s,
 * SIGKILL any survivors. PID files are deleted regardless. If a PID was
 * already dead the supervisor skips it. Port 8788 frees as soon as the
 * relay's listening socket is closed by the OS — there's no extra step.
 */
import type { ToolRegistry } from "../registry.ts";
import { jsonResult } from "./_shared.ts";
import { SessionsSupervisor } from "../sessions-supervisor.ts";

export function register(
  registry: ToolRegistry,
  opts: { supervisor: SessionsSupervisor }
) {
  registry.register(
    "dismiss_temple",
    {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    "Stop the temple subprocesses (relay + loop). Idempotent — returns status=down if they were already gone.",
    async () => {
      const before = opts.supervisor.templeStatus();
      const after = await opts.supervisor.dismissTemple();

      return jsonResult({
        status: "down",
        relayKilled: before.relayUp,
        loopKilled: before.loopUp,
        before: {
          relayPid: before.relayPid,
          loopPid: before.loopPid,
        },
        after: {
          relayPid: after.relayPid,
          loopPid: after.loopPid,
        },
      });
    },
    { approval: "ask-15m" }
  );
}
