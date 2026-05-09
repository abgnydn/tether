// SPDX-License-Identifier: Apache-2.0

/**
 * list_sessions — proxy `claudectl --json`. Returns every Claude Code
 * session running on the user's machine with cost / context / burn metrics.
 *
 * Filters out the brain-agent's own claude-p subprocess (we don't list
 * ourselves; that PID is owned by the BrainAgentSupervisor and shouldn't
 * be killable from the agent's own toolbelt).
 *
 * Approval: auto. This is a metadata read — `claudectl --json` doesn't
 * mutate state and the user already has this data via the standalone
 * `claudectl` TUI. Showing it inside the brain doesn't widen the trust
 * surface.
 *
 * Failure modes:
 *   - claudectl missing → JSON-RPC error -32011 with install hint.
 *   - claudectl returns non-zero or non-JSON → return an empty array
 *     with a warning row in the audit log. The brain agent should
 *     notice "no sessions" rather than crash on a parse error.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import type { ToolRegistry } from "../registry.ts";
import { jsonResult } from "./_shared.ts";

const CLAUDECTL_BIN = "/opt/homebrew/bin/claudectl";

export function register(
  registry: ToolRegistry,
  _opts: { vaultPath: string }
) {
  registry.register(
    "list_sessions",
    {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    "List all running Claude Code sessions on this machine, with PID, cwd, project, status, cost-USD, context-percent, and burn-rate. Proxies `claudectl --json`. Filters out the brain agent's own subprocess.",
    async () => {
      if (!fs.existsSync(CLAUDECTL_BIN)) {
        const err = new Error(
          `claudectl not found at ${CLAUDECTL_BIN}. Install: brew install claudectl`
        ) as Error & { code?: number };
        err.code = -32011;
        throw err;
      }

      const result = spawnSync(CLAUDECTL_BIN, ["--json"], {
        encoding: "utf-8",
        timeout: 5000,
      });
      if (result.status !== 0 && !result.stdout) {
        return jsonResult({
          sessions: [],
          warning: `claudectl exited ${result.status}: ${(result.stderr ?? "").slice(0, 200)}`,
        });
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(result.stdout);
      } catch (e) {
        return jsonResult({
          sessions: [],
          warning: `claudectl output was not JSON: ${(e as Error).message}`,
        });
      }

      const arr = Array.isArray(parsed) ? parsed : [];
      const ourPid = process.pid;
      const filtered = arr.filter((s) => {
        if (typeof s !== "object" || s === null) return false;
        const sessionPid = (s as { pid?: number }).pid;
        return sessionPid !== ourPid;
      });

      // Trim each row to the high-signal fields. Full claudectl rows are huge
      // (file modification maps, telemetry, recent_errors). The brain agent
      // doesn't need all that; a compact view keeps the SSE token-budget
      // reasonable.
      const slim = filtered.map((s) => {
        const row = s as Record<string, unknown>;
        return {
          pid: row.pid,
          project: row.project,
          status: row.status,
          cost_usd: row.cost_usd,
          context_pct: row.context_pct,
          burn_rate_per_hr: row.burn_rate_per_hr,
          elapsed_secs: row.elapsed_secs,
          tokens_in: row.tokens_in,
          tokens_out: row.tokens_out,
          last_error: row.last_error,
          subagents: row.subagents,
        };
      });

      return jsonResult({ sessions: slim, count: slim.length });
    },
    { approval: "auto" }
  );
}
