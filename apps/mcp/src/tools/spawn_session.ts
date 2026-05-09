// SPDX-License-Identifier: Apache-2.0

/**
 * spawn_session — start a fresh detached Claude Code session in a directory.
 *
 * Args: { cwd, initialPrompt? }
 * Returns: { pid, cwd, fifo_path, started_at }
 *
 * Behaviour:
 *   - The cwd must be readable (we stat it) and inside the path allowlist.
 *   - We spawn `claudectl --new --cwd <cwd>` (with `--prompt <initialPrompt>`
 *     when provided), detached + unref'd. The detached child survives this
 *     MCP process — that's the point: the user wants a new terminal-like
 *     session they can see in `list_sessions` later.
 *   - The returned PID is registered with the SessionsSupervisor under
 *     `~/.markview-brain/sessions/<pid>/` along with a meta.json + a FIFO
 *     for `send_to_session`.
 *
 * Approval: ask-15m. Spawning a new Claude session has cost and tool-use
 * implications, so it goes through the modal. Cache lifetime is 15 min
 * keyed by `(cwd, initialPrompt)` so the brain can reasonably "spawn one
 * in claw-code" three times in a row without re-prompting.
 *
 * Race condition note: claudectl forks its own subprocess; the PID we get
 * from `child.pid` is the wrapper's, which exits quickly. The user's
 * actual session PID surfaces via `list_sessions`. We document this in
 * the response so the brain agent doesn't think the PID is stale.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import { jsonResult, errorResult } from "./_shared.ts";
import { SessionsSupervisor } from "../sessions-supervisor.ts";

const CLAUDECTL_BIN = "/opt/homebrew/bin/claudectl";

export function register(
  registry: ToolRegistry,
  opts: { vaultPath: string; policy: PathPolicy; supervisor: SessionsSupervisor }
) {
  registry.register(
    "spawn_session",
    {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description:
            "Absolute path to the directory where the new Claude Code session should run. Must be readable.",
        },
        initialPrompt: {
          type: "string",
          description:
            "Optional first message to deliver to the new session. If omitted, the session starts idle.",
        },
      },
      required: ["cwd"],
      additionalProperties: false,
    },
    "Spawn a new detached Claude Code session in the given directory. Returns its PID. Use list_sessions to see the live PID after the wrapper hands off, and send_to_session to push messages later.",
    async (args) => {
      const cwd = String(args.cwd);
      const initialPrompt =
        typeof args.initialPrompt === "string" ? args.initialPrompt : undefined;

      // Path allowlist check on the cwd. We don't write inside it, but
      // we're going to spawn a Claude that gets full filesystem read/write
      // access from there — same trust gate applies.
      let safeCwd: string;
      try {
        safeCwd = opts.policy.resolveSafe(cwd, opts.vaultPath, { mustExist: true });
      } catch (e) {
        if (e instanceof PathDeniedError) return errorResult(e.message);
        throw e;
      }
      try {
        const stat = fs.statSync(safeCwd);
        if (!stat.isDirectory()) return errorResult(`cwd is not a directory: ${safeCwd}`);
      } catch {
        return errorResult(`cwd not found: ${safeCwd}`);
      }
      if (!fs.existsSync(CLAUDECTL_BIN)) {
        return errorResult(
          `claudectl not found at ${CLAUDECTL_BIN}. Install: brew install claudectl`
        );
      }

      const cliArgs = ["--new", "--cwd", safeCwd];
      if (initialPrompt) {
        cliArgs.push("--prompt", initialPrompt);
      }

      let child;
      try {
        child = spawn(CLAUDECTL_BIN, cliArgs, {
          detached: true,
          stdio: "ignore",
          cwd: safeCwd,
        });
        child.unref();
      } catch (e) {
        return errorResult(`failed to spawn claudectl: ${(e as Error).message}`);
      }

      const pid = child.pid;
      if (typeof pid !== "number") {
        return errorResult("spawn returned no PID");
      }

      const meta = opts.supervisor.registerSession({
        pid,
        cwd: safeCwd,
        initialPrompt,
      });

      return jsonResult({
        pid: meta.pid,
        cwd: meta.cwd,
        fifo_path: meta.fifo_path,
        started_at: meta.started_at,
        // Surface the wrapper-vs-child caveat so the agent knows to call
        // list_sessions for the live PID if needed.
        note:
          "PID is the claudectl wrapper. The real session PID may differ — call list_sessions to see live sessions.",
      });
    },
    { approval: "ask-15m" }
  );
}
