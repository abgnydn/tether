// SPDX-License-Identifier: Apache-2.0

/**
 * bash — gated shell command execution.
 *
 * Args: { command, cwd?, timeout_ms? }
 * Returns: { stdout, stderr, exit_code, duration_ms }
 *
 * APPROVAL: always-ask, never-cache. Even if the brain agent calls bash
 * recursively (via mcp__markview-brain__bash → its own MCP), every call
 * surfaces the FULL command in the modal. No truncation. The
 * PermissionGate honours `cache: 'never'` for `always-ask` mode — see
 * registry.ts dispatch path.
 *
 * Privacy in the audit log:
 *   The full command often contains tokens (`AWS_ACCESS_KEY=…`, ssh keys
 *   piped through, etc). We MUST NOT write the verbatim command to the
 *   audit log. Instead:
 *     - Modal: full command (the user is signing off on it).
 *     - Audit row: SHA-256 of the command + 80-char preview + length.
 *
 *   The modal is shown via the existing PermissionGate mechanism —
 *   `args` is passed verbatim through the WS frame, so the SPA renders
 *   `args.command` in full. The audit row is built inside the registry
 *   from the args hash, NOT the args themselves, so we don't need a
 *   special case there.
 *
 *   For tool-level forensics we tuck a `cmd_preview` and `cmd_len` into
 *   the returned payload (visible in tool_result events) but not into
 *   the audit row beyond the args_hash. If someone needs to forensically
 *   reconstruct what ran, they replay from the SPA's local approval
 *   history — which only the user has.
 *
 * Path allowlist:
 *   - cwd is checked via PathPolicy.resolveSafe().
 *   - cwd defaults to $HOME (unrestricted by the allowlist policy in v2;
 *     the allowlist is for filesystem-touching tools, not the cwd of a
 *     shell where the user has already approved the command).
 *
 * Execution:
 *   - We run via Bun.spawn(['/bin/sh', '-c', command]) so the user can
 *     use pipes, redirects, env-var expansion. We do NOT parse or
 *     "sanitise" — that's the modal's job.
 *   - timeout_ms defaults to 30_000, max 600_000 (10 min). On timeout,
 *     we SIGTERM, then SIGKILL after 1s.
 */
import { spawn } from "node:child_process";
import * as os from "node:os";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import { jsonResult, errorResult } from "./_shared.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 600_000;
const PREVIEW_LEN = 80;

export function register(
  registry: ToolRegistry,
  opts: { vaultPath: string; policy: PathPolicy }
) {
  registry.register(
    "bash",
    {
      type: "object",
      properties: {
        command: {
          type: "string",
          description:
            "Shell command to run via /bin/sh -c. The full command is shown verbatim in the approval modal — no truncation.",
        },
        cwd: {
          type: "string",
          description:
            "Working directory for the command. Defaults to $HOME. Path-allowlist applies.",
        },
        timeout_ms: {
          type: "number",
          description:
            "Hard timeout in milliseconds. Default 30000, max 600000.",
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
    "Execute a shell command. ALWAYS prompts for approval — never cached. Returns stdout/stderr/exit_code/duration_ms.",
    async (args) => {
      const command = String(args.command);
      const cwdInput =
        typeof args.cwd === "string" && args.cwd.length > 0 ? args.cwd : os.homedir();
      const timeoutRaw = Number(args.timeout_ms ?? DEFAULT_TIMEOUT_MS);
      const timeout_ms = Math.min(
        Math.max(1000, Number.isFinite(timeoutRaw) ? timeoutRaw : DEFAULT_TIMEOUT_MS),
        MAX_TIMEOUT_MS
      );

      let safeCwd: string;
      try {
        safeCwd = opts.policy.resolveSafe(cwdInput, opts.vaultPath, { mustExist: true });
      } catch (e) {
        if (e instanceof PathDeniedError) {
          // Allow $HOME regardless of allowlist — bash cwd defaults there.
          // resolveSafe rejects ~/ paths outside the explicit allow list,
          // but the user has already approved the command, so $HOME is
          // implicit. We retry once with $HOME if cwdInput equals $HOME.
          if (cwdInput === os.homedir()) {
            safeCwd = os.homedir();
          } else {
            return errorResult(e.message);
          }
        } else {
          throw e;
        }
      }

      const start = performance.now();
      const result = await runShell(command, safeCwd, timeout_ms);
      const duration_ms = Math.round(performance.now() - start);

      const cmd_preview = command.slice(0, PREVIEW_LEN);
      return jsonResult({
        stdout: result.stdout,
        stderr: result.stderr,
        exit_code: result.code,
        duration_ms,
        timed_out: result.timedOut,
        cmd_preview,
        cmd_len: command.length,
        cwd: safeCwd,
      });
    },
    { approval: "always-ask" }
  );
}

interface ShellResult {
  stdout: string;
  stderr: string;
  code: number;
  timedOut: boolean;
}

function runShell(command: string, cwd: string, timeout_ms: number): Promise<ShellResult> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout?.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    const killTimer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      // Escalate after 1s
      setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }, 1000);
    }, timeout_ms);
    child.on("close", (code) => {
      clearTimeout(killTimer);
      resolve({
        stdout,
        stderr,
        code: typeof code === "number" ? code : -1,
        timedOut,
      });
    });
    child.on("error", (err) => {
      clearTimeout(killTimer);
      resolve({
        stdout,
        stderr: stderr + `\nspawn error: ${err.message}`,
        code: -1,
        timedOut,
      });
    });
  });
}
