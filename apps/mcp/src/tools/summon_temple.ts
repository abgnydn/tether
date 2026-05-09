// SPDX-License-Identifier: Apache-2.0

/**
 * summon_temple — bring up the temple subprocess pair (relay + loop).
 *
 * Idempotent: if both are already running (lsof / pid-file check), no
 * double-spawn — just report status as "ready". If only one is up we
 * spawn the missing half. The supervisor owns the PID files at
 * `~/.markview-brain/run/temple-{relay,loop}.pid`.
 *
 * Returns:
 *   { harnessUrl, relayPort, status: "starting" | "ready", relayPid, loopPid }
 *
 * Approval: ask-15m. Spawning the temple starts a persistent `claude -p`
 * subprocess that will burn tokens on every visitor utterance. Cache is
 * fine: `summon_temple` has no args, so the cache effectively means
 * "auto-allow re-summons within 15 min" which matches user intent.
 *
 * Status semantics:
 *   - "ready"    : both PID files point at live processes RIGHT NOW.
 *   - "starting" : we just spawned at least one — caller should poll
 *                  again in ~1s before pointing the harness at the URL.
 *   - "down"     : something failed; check logs at
 *                  ~/.markview-brain/logs/temple-{relay,loop}.log.
 */
import * as fs from "node:fs";
import type { ToolRegistry } from "../registry.ts";
import { jsonResult, errorResult } from "./_shared.ts";
import { SessionsSupervisor } from "../sessions-supervisor.ts";
import * as os from "node:os";
import * as path from "node:path";

const HARNESS_URL = "http://localhost:8000/eval/harness-temple.html";
const RELAY_PORT = 8788;

export function register(
  registry: ToolRegistry,
  opts: { supervisor: SessionsSupervisor }
) {
  registry.register(
    "summon_temple",
    {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    "Idempotently start the temple subprocesses (ora-relay on port 8788 + claude-temple-loop). Returns the harness URL, relay port, and status. Safe to call repeatedly.",
    async () => {
      const home = os.homedir();
      const relayScript = path.join(
        home,
        "Downloads",
        "html-in-canvas",
        "server",
        "ora-relay.mjs"
      );
      const loopScript = path.join(
        home,
        "Downloads",
        "html-in-canvas",
        "server",
        "claude-temple-loop.mjs"
      );
      const missing: string[] = [];
      if (!fs.existsSync(relayScript)) missing.push(relayScript);
      if (!fs.existsSync(loopScript)) missing.push(loopScript);
      if (missing.length > 0) {
        return errorResult(
          `Temple scripts missing: ${missing.join(", ")}. Clone html-in-canvas to ~/Downloads first.`
        );
      }

      const before = opts.supervisor.templeStatus();
      const wasReady = before.relayUp && before.loopUp;

      const after = await opts.supervisor.summonTemple();

      const status: "ready" | "starting" | "down" = wasReady
        ? "ready"
        : after.relayUp && after.loopUp
          ? "ready"
          : after.relayPid !== null || after.loopPid !== null
            ? "starting"
            : "down";

      return jsonResult({
        harnessUrl: HARNESS_URL,
        relayPort: RELAY_PORT,
        status,
        relayPid: after.relayPid,
        loopPid: after.loopPid,
        relayUp: after.relayUp,
        loopUp: after.loopUp,
        ...(wasReady ? { idempotent: true } : {}),
      });
    },
    { approval: "ask-15m" }
  );
}
