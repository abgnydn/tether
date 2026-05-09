// SPDX-License-Identifier: Apache-2.0

/**
 * /api/brain/docs    — same-origin GET, returns the brain-agent's known
 *                      doc-summary registry.
 * /api/brain/events  — same-origin GET, SSE stream of pulse events whenever
 *                      the brain-agent supervisor emits a `tool_use`.
 *
 * Both endpoints are loopback-only by design (the MCP server is local), and
 * gated by an `Origin` header allowlist mirroring `/api/audit/append` and
 * `/api/audit/aggregate`. Anyone reaching this server already won the
 * implicit "is on this machine" race; the `Origin` check is a final guard
 * against drive-by browser fetches from a hostile tab.
 *
 * `/api/brain/docs` ships with EMPTY BODY in v1 — the supervisor doesn't
 * yet maintain a per-doc registry. Glaucus's hook (`use-brain-docs.ts`)
 * already degrades gracefully on `{ docs: [] }`. Wiring up a real registry
 * is a follow-up: the supervisor would need to track `tool_use` payloads
 * over time and roll them up by doc id, with cost / context-pct sourced
 * from the Claude session metadata.
 *
 * `/api/brain/events` IS LIVE — it subscribes to the supervisor's
 * `onToolUse(...)` bus and forwards each pulse as one SSE frame:
 *
 *     data: {"type":"pulse","docIds":["papers/2026-bitnet.md"],
 *            "pids":["99999"],"tool":"get_document","ts":1714229430000}\n\n
 *
 * Keepalive: `: keepalive\n\n` every 30s so corporate proxies and Bun's
 * 255s idle-timeout cap don't drop the connection on a quiet supervisor.
 */
import { Hono } from "hono";
import type { Context } from "hono";

import type {
  BrainAgentSupervisor,
  DocSummary,
  ToolUsePulse,
} from "./brain-agent.ts";

const ALLOWED_ORIGINS: ReadonlySet<string> = new Set([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

function isAllowedOrigin(c: Context): boolean {
  const origin = c.req.header("Origin");
  if (!origin) return false;
  return ALLOWED_ORIGINS.has(origin);
}

function denyOrigin(c: Context): Response {
  return c.json(
    { error: "same-origin required (markview MCP is local-only)" },
    403,
  );
}

/**
 * Re-export the supervisor's doc-summary shape under the route's old public
 * name so existing imports (e.g. SPA hook) keep compiling. The route is the
 * SSOT for the wire shape; the supervisor provides the data.
 */
export type BrainDocSummary = DocSummary;

export interface BrainDocsRouterOptions {
  supervisor: BrainAgentSupervisor;
  /**
   * SSE keepalive cadence in ms. Tests override to 0 (disabled). Production
   * default is 30s — well below Bun's 255s idle cap and any reasonable
   * corporate-proxy timeout. Keepalive frames are SSE COMMENTS (`: keepalive`),
   * NOT data events, so EventSource consumers don't see them.
   */
  keepaliveIntervalMs?: number;
  /**
   * Idle heartbeat cadence in ms. Tests override to a small value (e.g.
   * 100ms) to verify cadence; production default is 5s. Heartbeats ARE
   * data events (`type: 'heartbeat'`) carrying the current session list, so
   * the orbit can render satellite avatars even before the first tool_use
   * pulse arrives — without it the orbit shows zero satellites until the
   * first tool fires, which is bad UX.
   */
  heartbeatIntervalMs?: number;
}

const DEFAULT_KEEPALIVE_MS = 30_000;
const DEFAULT_HEARTBEAT_MS = 5_000;

/**
 * Factory returning a Hono sub-app exposing both endpoints. Mount via
 * `app.route("/api/brain", createBrainDocsRouter({ supervisor }))`.
 */
export function createBrainDocsRouter(opts: BrainDocsRouterOptions): Hono {
  const app = new Hono();
  const supervisor = opts.supervisor;
  const keepaliveMs = opts.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_MS;
  const heartbeatMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;

  // --- GET /docs ---------------------------------------------------------
  app.get("/docs", (c) => {
    if (!isAllowedOrigin(c)) return denyOrigin(c);
    // The supervisor maintains a per-doc registry populated on every parsed
    // tool_use; see brain-agent.ts `recordToolUse()`. Empty until the first
    // tool_use fires, which the SPA hook handles gracefully.
    const docs = supervisor.listKnownDocs();
    return c.json({ docs });
  });

  // --- GET /events (SSE) -------------------------------------------------
  app.get("/events", (c) => {
    if (!isAllowedOrigin(c)) return denyOrigin(c);

    const encoder = new TextEncoder();
    let detach: (() => void) | null = null;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Initial comment so the browser knows the connection is open even
        // before any tool_use fires — mirrors EventSource conventions.
        try {
          controller.enqueue(encoder.encode(": connected\n\n"));
        } catch {
          /* already closed */
        }

        const onPulse = (pulse: ToolUsePulse) => {
          const payload = {
            type: "pulse",
            docIds: pulse.docIds,
            // String-stringify pid for parity with v1 hub which used hex
            // session ids; the SPA's hook accepts both shapes. Empty array
            // when no live child (impossible in practice — pulse only
            // fires from inside the stream-json handler — but defensive).
            pids: pulse.pid !== undefined ? [String(pulse.pid)] : undefined,
            tool: pulse.tool,
            ts: pulse.ts,
          };
          try {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
            );
          } catch {
            /* stream closed by client; cleanup runs from cancel() */
          }
        };
        detach = supervisor.onToolUse(onPulse);

        if (keepaliveMs > 0) {
          keepaliveTimer = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(": keepalive\n\n"));
            } catch {
              /* already closed */
            }
          }, keepaliveMs);
          // Don't keep the event loop alive purely for keepalive frames.
          keepaliveTimer.unref?.();
        }

        if (heartbeatMs > 0) {
          // Idle heartbeat. Distinct from `: keepalive` (a comment) — this is
          // a DATA event the orbit's satellite layer reads to render session
          // avatars before any tool_use has fired.
          heartbeatTimer = setInterval(() => {
            try {
              const payload = {
                type: "heartbeat",
                sessions: supervisor.currentSessions(),
                ts: Date.now(),
              };
              controller.enqueue(
                encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
              );
            } catch {
              /* already closed */
            }
          }, heartbeatMs);
          heartbeatTimer.unref?.();
        }
      },
      cancel() {
        // Client went away (browser closed tab, AbortController fired, etc).
        // Detach from the bus and stop the timers cleanly so we don't leak
        // listeners or intervals on long-running servers.
        if (detach) {
          try {
            detach();
          } catch {
            /* ignore */
          }
          detach = null;
        }
        if (keepaliveTimer) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  });

  return app;
}
