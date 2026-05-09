// SPDX-License-Identifier: Apache-2.0

/**
 * Asclepius — `/api/health/system` self-test endpoint.
 *
 * A battery of probes that surface "is this install actually healthy" to the
 * SPA so a missing claude binary, a non-writable audit log, or a missing
 * embedding model becomes a banner — not a silent failure deep in the chat
 * pipeline.
 *
 * Wire shape:
 *   GET /api/health/system
 *     → { ok, checks: HealthCheck[], elapsed_ms_total, ts }
 *
 * Each probe is wrapped in a 2s individual timeout via Promise.race, and the
 * whole battery runs through Promise.allSettled with a 5s outer budget. A
 * single probe blocking or throwing CANNOT brick the others — that's the
 * resilience invariant of this endpoint.
 *
 * Same-origin guard: every request must carry `Origin: http://localhost:5173`
 * (or `127.0.0.1`) — same model as the integrations setup wizard. The MCP
 * server is local-only by design; an Origin check is the only AuthN we need.
 *
 * v1 deliberate omissions:
 *   - claude version-NEGOTIATION (e.g. "this version is too old"). We capture
 *     the version string but do not gate on it.
 *   - server-side WGSL kernel compile (wgpu doesn't run in node easily, and
 *     a server-side compile tells you nothing about the user's GPU). The
 *     `wgsl_kernels_compile` probe is `warn` with a pointer to /dev/kernels.
 *
 * Threat model: same as `/api/integrations/*` — loopback only, single
 * trusted user. Never expose this endpoint on a non-loopback transport
 * without per-session token auth bolted on first.
 */
import type { Context } from "hono";
import { Hono } from "hono";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  execFile,
  type ExecFileException,
  execFileSync,
} from "node:child_process";

import type { AuditLog } from "./audit.ts";
import type { BrainAgentSupervisor } from "./brain-agent.ts";

// ---------------------------------------------------------------------------
// Wire types

export type HealthStatus = "ok" | "warn" | "error" | "none";

export interface HealthCheck {
  name: string;
  status: HealthStatus;
  /** Probe-specific value — pid, path, version, byte count, etc. Never PII. */
  value?: unknown;
  /** Captured version string when relevant (claude_binary). */
  version?: string | null;
  /** Wall-clock ms the probe spent. */
  elapsed_ms: number;
  /** Operator-readable note. Plain English, not stack traces. */
  message?: string | null;
}

export interface HealthResponse {
  ok: boolean;
  checks: HealthCheck[];
  elapsed_ms_total: number;
  ts: number;
}

// ---------------------------------------------------------------------------
// Same-origin guard — match the integrations/setup.ts contract.

const ALLOWED_ORIGINS = new Set([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

function isAllowedOrigin(c: Context): boolean {
  const origin = c.req.header("Origin");
  if (!origin) return false;
  return ALLOWED_ORIGINS.has(origin);
}

// ---------------------------------------------------------------------------
// Probe helpers

const PROBE_TIMEOUT_MS = 2_000;
const TOTAL_BUDGET_MS = 5_000;

/**
 * Wrap a probe Promise in a per-probe 2s timeout. The race-loser does NOT
 * cancel the underlying work (we have no AbortController on synchronous
 * filesystem calls); we just stop waiting. The outer Promise.allSettled
 * is what guarantees we don't lose other probes' results.
 */
function withTimeout<T>(
  name: string,
  start: number,
  fn: () => Promise<T>,
): Promise<HealthCheck> {
  return new Promise<HealthCheck>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({
        name,
        status: "error",
        elapsed_ms: Date.now() - start,
        message: "timeout",
      });
    }, PROBE_TIMEOUT_MS);
    fn()
      .then((res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res as unknown as HealthCheck);
      })
      .catch((err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          name,
          status: "error",
          elapsed_ms: Date.now() - start,
          message:
            err instanceof Error ? err.message : `probe threw: ${String(err)}`,
        });
      });
  });
}

// ---------------------------------------------------------------------------
// Probe 1 — claude_binary
//
// `which claude` (1s timeout) then `claude --version` (1.5s timeout). Fixed
// argv only; we never shell-expand untrusted strings — `which` and the
// resolved binary path are the entire surface.

export async function probeClaudeBinary(): Promise<HealthCheck> {
  const start = Date.now();
  let claudePath: string;
  try {
    // Explicit env so PATH overrides at test/runtime propagate to the child.
    const out = execFileSync("which", ["claude"], {
      timeout: 1_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    });
    claudePath = out.toString("utf-8").trim();
    if (!claudePath) throw new Error("which returned empty");
  } catch (err) {
    return {
      name: "claude_binary",
      status: "error",
      elapsed_ms: Date.now() - start,
      value: null,
      version: null,
      message:
        "claude not found on PATH — install Claude CLI: " +
        "curl -fsSL https://claude.ai/install.sh | bash",
    };
  }

  // Capture --version. A non-zero exit OR an unparseable line both fall back
  // to `version: null` with status `error` — the binary is on PATH but doesn't
  // respond, which is functionally equivalent to "not installed" for the
  // brain-agent supervisor.
  return new Promise<HealthCheck>((resolve) => {
    execFile(
      claudePath,
      ["--version"],
      { timeout: 1_500 },
      (err: ExecFileException | null, stdout: string, _stderr: string) => {
        const elapsed = Date.now() - start;
        if (err) {
          resolve({
            name: "claude_binary",
            status: "error",
            elapsed_ms: elapsed,
            value: claudePath,
            version: null,
            message: `claude --version failed: ${err.message}`,
          });
          return;
        }
        // Match a semver-ish prefix at the start of the trimmed stdout.
        const trimmed = stdout.toString().trim();
        const m = trimmed.match(/(\d+\.\d+\.\d+(?:[-.\w]*)?)/);
        const version = m?.[1] ?? (trimmed.slice(0, 64) || null);
        resolve({
          name: "claude_binary",
          status: "ok",
          elapsed_ms: elapsed,
          value: claudePath,
          version,
          message: null,
        });
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Probe 2 — audit_log_writable
//
// Reads the AuditLog instance's `_writeFailures` counter (already public per
// Hephaestus-Backend) and stats the live JSONL file for size. >0 failures =
// error; 0 failures + readable file = ok.

export interface AuditProbeDeps {
  audit: AuditLog;
}

export async function probeAuditLogWritable(
  deps: AuditProbeDeps,
): Promise<HealthCheck> {
  const start = Date.now();
  const failures = deps.audit._writeFailures;
  const logPath = deps.audit.logPath;
  let bytes: number | null = null;
  try {
    bytes = fs.statSync(logPath).size;
  } catch {
    // File may not exist yet on a fresh install — that's NOT an error here;
    // append() will create it on first write. We just can't report bytes.
  }
  if (failures > 0) {
    return {
      name: "audit_log_writable",
      status: "error",
      elapsed_ms: Date.now() - start,
      value: { logPath, bytes, failures },
      message: `audit log write failures observed: ${failures} (durability compromised)`,
    };
  }
  return {
    name: "audit_log_writable",
    status: "ok",
    elapsed_ms: Date.now() - start,
    value: { logPath, bytes, failures: 0 },
    message: null,
  };
}

// ---------------------------------------------------------------------------
// Probe 3 — supervisor_alive
//
// Asks the BrainAgentSupervisor for its lifecycle snapshot. pid==null →
// error (the brain literally cannot serve turns); restartsLastHour>5 → warn
// (functional but flapping).

export interface SupervisorProbeDeps {
  supervisor: BrainAgentSupervisor;
}

const RESTART_WARN_THRESHOLD = 5;

export async function probeSupervisorAlive(
  deps: SupervisorProbeDeps,
): Promise<HealthCheck> {
  const start = Date.now();
  const status = deps.supervisor.getSupervisorStatus();
  if (status.pid === null) {
    return {
      name: "supervisor_alive",
      status: "error",
      elapsed_ms: Date.now() - start,
      value: status,
      message: "brain-agent subprocess not alive",
    };
  }
  if (status.restartsLastHour > RESTART_WARN_THRESHOLD) {
    return {
      name: "supervisor_alive",
      status: "warn",
      elapsed_ms: Date.now() - start,
      value: status,
      message: `supervisor restarted ${status.restartsLastHour}× in the last hour`,
    };
  }
  return {
    name: "supervisor_alive",
    status: "ok",
    elapsed_ms: Date.now() - start,
    value: status,
    message: null,
  };
}

// ---------------------------------------------------------------------------
// Probe 4 — vault_path_accessible
//
// Resolves the active vault path from the system-health probe deps (the
// route's caller passes the same realVaultPath that index.ts captured at
// boot). Asserts R_OK | W_OK + reports bytes-free.

export interface VaultProbeDeps {
  vaultPath: string;
}

const VAULT_FREE_WARN_BYTES = 1024 * 1024 * 1024; // 1 GB

export async function probeVaultPathAccessible(
  deps: VaultProbeDeps,
): Promise<HealthCheck> {
  const start = Date.now();
  let exists = false;
  try {
    fs.accessSync(deps.vaultPath, fs.constants.R_OK | fs.constants.W_OK);
    exists = true;
  } catch (err) {
    return {
      name: "vault_path_accessible",
      status: "error",
      elapsed_ms: Date.now() - start,
      value: { vaultPath: deps.vaultPath },
      message: `vault path not readable+writable: ${(err as Error).message}`,
    };
  }
  // bytes-free via `df -k`. Fixed argv. Failure to compute is NOT a hard
  // error — exists+RW is the load-bearing signal here, free-space is bonus.
  let freeBytes: number | null = null;
  try {
    const out = execFileSync("df", ["-k", deps.vaultPath], {
      timeout: 1_500,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const lines = out.toString("utf-8").trim().split("\n");
    // df -k second line, fourth column = free 1K-blocks. Schema-fragile but
    // df has been stable on macOS+Linux for decades; we tolerate failure.
    const cols = (lines[1] ?? "").trim().split(/\s+/);
    const free1k = Number(cols[3]);
    if (Number.isFinite(free1k)) freeBytes = free1k * 1024;
  } catch {
    /* freeBytes stays null */
  }
  if (freeBytes !== null && freeBytes < VAULT_FREE_WARN_BYTES) {
    return {
      name: "vault_path_accessible",
      status: "warn",
      elapsed_ms: Date.now() - start,
      value: { vaultPath: deps.vaultPath, freeBytes, exists },
      message: `vault disk has only ${Math.round(
        freeBytes / (1024 * 1024),
      )} MB free`,
    };
  }
  return {
    name: "vault_path_accessible",
    status: "ok",
    elapsed_ms: Date.now() - start,
    value: { vaultPath: deps.vaultPath, freeBytes, exists },
    message: null,
  };
}

// ---------------------------------------------------------------------------
// Probe 5 — wgsl_kernels_compile
//
// SERVER-SIDE WGSL TRADE-OFF: wgpu doesn't run in node easily, and a server-side
// WGSL compile tells you nothing about the user's GPU. We surface `warn` with
// a pointer to `/dev/kernels` (browser-side check) instead of pretending.

export async function probeWgslKernelsCompile(): Promise<HealthCheck> {
  const start = Date.now();
  return {
    name: "wgsl_kernels_compile",
    status: "warn",
    elapsed_ms: Date.now() - start,
    value: null,
    message:
      "kernel compilation can only be checked in-browser; visit /dev/kernels",
  };
}

// ---------------------------------------------------------------------------
// Probe 6 — embedding_model_loaded
//
// Checks whether transformers.js's local cache has the multilingual-e5-small
// model files. Empty cache → warn ("will download on first search"); cache
// present → ok with total cache size.
//
// We honour `HF_HOME` / `TRANSFORMERS_CACHE` env overrides used by
// transformers.js. Default lookup in priority order:
//   1. $TRANSFORMERS_CACHE
//   2. $HF_HOME/hub
//   3. ~/.cache/huggingface/hub  (the modern default)
//   4. ~/.cache/transformers      (legacy fallback per the brief)

export async function probeEmbeddingModelLoaded(): Promise<HealthCheck> {
  const start = Date.now();
  const candidates = [
    process.env.TRANSFORMERS_CACHE,
    process.env.HF_HOME ? path.join(process.env.HF_HOME, "hub") : undefined,
    path.join(os.homedir(), ".cache", "huggingface", "hub"),
    path.join(os.homedir(), ".cache", "transformers"),
  ].filter(Boolean) as string[];

  // We're looking for the e5-small multilingual model directory. transformers.js
  // names dirs like `models--intfloat--multilingual-e5-small` or stores under a
  // `Xenova/` prefix (the JS-friendly mirrors). Either pattern counts.
  const NAME_HINTS = [
    "multilingual-e5-small",
    "Xenova--multilingual-e5-small",
    "intfloat--multilingual-e5-small",
  ];

  for (const root of candidates) {
    let entries: string[];
    try {
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }
    const match = entries.find((e) => NAME_HINTS.some((h) => e.includes(h)));
    if (!match) continue;
    const modelDir = path.join(root, match);
    let totalBytes = 0;
    try {
      const stack: string[] = [modelDir];
      while (stack.length) {
        const cur = stack.pop()!;
        const sub = fs.readdirSync(cur, { withFileTypes: true });
        for (const e of sub) {
          const p = path.join(cur, e.name);
          if (e.isDirectory()) stack.push(p);
          else if (e.isFile()) {
            try {
              totalBytes += fs.statSync(p).size;
            } catch {
              /* skip */
            }
          }
        }
      }
    } catch {
      /* swallow — we already know the dir exists */
    }
    return {
      name: "embedding_model_loaded",
      status: "ok",
      elapsed_ms: Date.now() - start,
      value: { cacheDir: modelDir, bytes: totalBytes },
      message: null,
    };
  }

  return {
    name: "embedding_model_loaded",
    status: "warn",
    elapsed_ms: Date.now() - start,
    value: { searched: candidates },
    message: "model will download on first search (~120 MB)",
  };
}

// ---------------------------------------------------------------------------
// Probes 7 + 8 — integrations_slack / integrations_gmail
//
// Reads `~/.markview-brain/integrations.json`. Three states per integration:
//   - 'none' — not configured
//   - 'ok'   — configured AND last successful call <24h ago
//   - 'warn' — configured but stale (>=24h) or last error
//
// We don't make any network calls here — the brief says "last successful
// call" but the orchestrator doesn't yet record timestamps. v1 surfaces the
// presence-of-config bit and treats configured-but-unverified as warn.

const INTEGRATIONS_FILE = path.join(
  os.homedir(),
  ".markview-brain",
  "integrations.json",
);

interface IntegrationsFile {
  slack?: { xoxc?: string; xoxd?: string; team?: string; lastOkAt?: number };
  gmail?: { email?: string; lastOkAt?: number };
}

function readIntegrationsFile(): IntegrationsFile {
  try {
    const raw = fs.readFileSync(INTEGRATIONS_FILE, "utf-8");
    return JSON.parse(raw) as IntegrationsFile;
  } catch {
    return {};
  }
}

const STALE_MS = 24 * 60 * 60 * 1000;

export async function probeIntegrationsSlack(): Promise<HealthCheck> {
  const start = Date.now();
  const config = readIntegrationsFile();
  const slack = config.slack;
  if (!slack || (!slack.xoxc && !slack.xoxd)) {
    return {
      name: "integrations_slack",
      status: "none",
      elapsed_ms: Date.now() - start,
      value: { configured: false },
      message: "slack not configured",
    };
  }
  const lastOkAt = slack.lastOkAt ?? null;
  const stale = lastOkAt === null || Date.now() - lastOkAt > STALE_MS;
  return {
    name: "integrations_slack",
    status: stale ? "warn" : "ok",
    elapsed_ms: Date.now() - start,
    value: { configured: true, team: slack.team, lastOkAt },
    message: stale ? "slack configured but no recent successful call" : null,
  };
}

export async function probeIntegrationsGmail(): Promise<HealthCheck> {
  const start = Date.now();
  // Gmail's primary marker is ~/.gmail-mcp/credentials.json (where the auth
  // wizard's OAuth flow lands). The integrations.json file is Slack-only
  // today, so we look at the credentials file directly.
  const credsPath = path.join(os.homedir(), ".gmail-mcp", "credentials.json");
  let configured = false;
  let bytes = 0;
  try {
    const stat = fs.statSync(credsPath);
    configured = stat.isFile() && stat.size > 0;
    bytes = stat.size;
  } catch {
    /* configured stays false */
  }
  if (!configured) {
    return {
      name: "integrations_gmail",
      status: "none",
      elapsed_ms: Date.now() - start,
      value: { configured: false },
      message: "gmail not configured",
    };
  }
  const config = readIntegrationsFile();
  const lastOkAt = config.gmail?.lastOkAt ?? null;
  const stale = lastOkAt === null || Date.now() - lastOkAt > STALE_MS;
  return {
    name: "integrations_gmail",
    status: stale ? "warn" : "ok",
    elapsed_ms: Date.now() - start,
    value: {
      configured: true,
      bytes,
      email: config.gmail?.email,
      lastOkAt,
    },
    message: stale ? "gmail configured but no recent successful call" : null,
  };
}

// ---------------------------------------------------------------------------
// Compose all probes into a single response.

export interface SystemHealthOptions {
  audit: AuditLog;
  supervisor: BrainAgentSupervisor;
  vaultPath: string;
  /**
   * Optional probe overrides for tests. When supplied, REPLACES the default
   * probe entirely — we don't merge. Order is preserved.
   */
  probes?: Array<() => Promise<HealthCheck>>;
}

export async function runSystemHealth(
  opts: SystemHealthOptions,
): Promise<HealthResponse> {
  const start = Date.now();

  const probes: Array<() => Promise<HealthCheck>> = opts.probes ?? [
    probeClaudeBinary,
    () => probeAuditLogWritable({ audit: opts.audit }),
    () => probeSupervisorAlive({ supervisor: opts.supervisor }),
    () => probeVaultPathAccessible({ vaultPath: opts.vaultPath }),
    probeWgslKernelsCompile,
    probeEmbeddingModelLoaded,
    probeIntegrationsSlack,
    probeIntegrationsGmail,
  ];

  // Each probe goes through withTimeout (per-probe 2s) AND Promise.allSettled
  // (one rejection cannot kill the others). The total budget is 5s — if we
  // somehow exceed that, we still resolve with whatever we have.
  const timed = probes.map((fn, i) => {
    const probeStart = Date.now();
    return withTimeout(`probe_${i}`, probeStart, fn);
  });

  // Outer 5s cap. If any probe dawdles past 5s (shouldn't happen since each
  // is per-probe 2s capped), substitute a synthetic timeout result.
  const settled = await Promise.race([
    Promise.allSettled(timed),
    new Promise<PromiseSettledResult<HealthCheck>[]>((resolve) =>
      setTimeout(() => {
        resolve(
          probes.map(
            (_fn, i) =>
              ({
                status: "fulfilled" as const,
                value: {
                  name: `probe_${i}`,
                  status: "error" as HealthStatus,
                  elapsed_ms: TOTAL_BUDGET_MS,
                  message: "outer-budget timeout",
                },
              }) as PromiseSettledResult<HealthCheck>,
          ),
        );
      }, TOTAL_BUDGET_MS),
    ),
  ]);

  const checks: HealthCheck[] = settled.map((r) => {
    if (r.status === "fulfilled") return r.value;
    return {
      name: "unknown",
      status: "error" as HealthStatus,
      elapsed_ms: 0,
      message:
        r.reason instanceof Error
          ? r.reason.message
          : `probe rejected: ${String(r.reason)}`,
    };
  });

  // ok = no error in any probe. `warn` and `none` are operator-noted but do
  // not flip the boolean; the SPA banner reads individual statuses.
  const ok = checks.every((c) => c.status !== "error");

  return {
    ok,
    checks,
    elapsed_ms_total: Date.now() - start,
    ts: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Hono router factory.

export function createSystemHealthRouter(opts: SystemHealthOptions): Hono {
  const app = new Hono();
  app.get("/", async (c) => {
    if (!isAllowedOrigin(c)) {
      return c.json(
        { error: "same-origin required (markview MCP is local-only)" },
        403,
      );
    }
    const report = await runSystemHealth(opts);
    return c.json(report);
  });
  return app;
}
