// SPDX-License-Identifier: Apache-2.0

/**
 * kill_session — SIGTERM, then SIGKILL after 5s, on a Claude Code session.
 *
 * Args: { pid }
 *
 * Approval: always-ask, never-cache. Kills are forensically meaningful —
 * they end an in-flight tool-use chain and may leave files half-written.
 * Even if the brain agent calls this twice in a row, both calls go
 * through the modal. (PermissionGate honours `cache: 'never'` for the
 * always-ask mode.)
 *
 * Race condition (handled gracefully):
 *   The user clicks Allow on the modal AFTER the process has already
 *   exited on its own. `process.kill(pid, 'SIGTERM')` then throws ESRCH.
 *   We swallow ESRCH and return `{ killed: false, alreadyExited: true }`
 *   — the audit log still records the approval as "allow" but the
 *   reason field annotates the no-op. Same handling for the SIGKILL
 *   escalation path: if it's already gone, we don't escalate, and the
 *   tool returns a happy idempotent success.
 *
 * We deliberately use raw `process.kill()` rather than shelling out to
 * `claudectl kill <pid>` — it's one syscall, no PATH dependency, and it
 * gives us precise errno semantics for the race-condition handling
 * above.
 */
import type { ToolRegistry } from "../registry.ts";
import { jsonResult, errorResult } from "./_shared.ts";
import { SessionsSupervisor, pidAlive } from "../sessions-supervisor.ts";

const ESCALATION_MS = 5000;

export function register(
  registry: ToolRegistry,
  opts: { supervisor: SessionsSupervisor }
) {
  registry.register(
    "kill_session",
    {
      type: "object",
      properties: {
        pid: {
          type: "number",
          description: "PID of the session to terminate.",
        },
      },
      required: ["pid"],
      additionalProperties: false,
    },
    "Send SIGTERM to a Claude Code session, then SIGKILL after 5s if it hasn't exited. ALWAYS prompts for approval — kills are not cached. Idempotent: returns alreadyExited=true if the process is already gone.",
    async (args) => {
      const pid = Number(args.pid);
      if (!Number.isFinite(pid) || pid <= 0) {
        return errorResult(`invalid pid: ${args.pid}`);
      }

      // Race: process may already be dead by the time the user approved.
      // pidAlive() uses signal 0 — cheap probe.
      if (!pidAlive(pid)) {
        opts.supervisor.forgetSession(pid);
        return jsonResult({
          killed: false,
          alreadyExited: true,
          pid,
          note: "Process was already gone before the kill landed.",
        });
      }

      // SIGTERM — graceful. Most Claude sessions handle this and flush
      // their state.
      let termSent = true;
      try {
        process.kill(pid, "SIGTERM");
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "ESRCH") {
          opts.supervisor.forgetSession(pid);
          return jsonResult({
            killed: false,
            alreadyExited: true,
            pid,
            note: "Process exited between approval and SIGTERM.",
          });
        }
        if (code === "EPERM") {
          return errorResult(
            `EPERM: cannot signal pid ${pid}. The process exists but is owned by another user.`
          );
        }
        termSent = false;
        return errorResult(`kill SIGTERM failed: ${(e as Error).message}`);
      }

      // 5s grace, then SIGKILL if still alive.
      await sleep(ESCALATION_MS);
      let escalated = false;
      if (pidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
          escalated = true;
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          // ESRCH between probe and kill → already gone, that's fine.
          if (code !== "ESRCH") {
            return errorResult(`kill SIGKILL failed: ${(e as Error).message}`);
          }
        }
      }

      opts.supervisor.forgetSession(pid);
      return jsonResult({
        killed: termSent,
        escalated,
        alreadyExited: false,
        pid,
      });
    },
    { approval: "always-ask" }
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
