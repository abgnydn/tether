// SPDX-License-Identifier: Apache-2.0

/**
 * Hono route — `GET /api/audit/health`.
 *
 * Argos's forensic-observability primitive. The SPA's audit viewer (and any
 * Operator-style "is the brain healthy?" panel) polls this to learn whether
 * the durable JSONL log is keeping up with what the in-memory ring thinks
 * happened. Same shape every time: no auth beyond same-origin, mirroring
 * Iris's `/api/integrations/setup` pattern (loopback-only MCP server, single
 * trusted user, `Origin` header gates cross-origin browsers).
 *
 * Returns:
 *   {
 *     status: 'ok' | 'degraded',
 *     rows_in_memory, ring_capacity,
 *     live_log_path, live_log_bytes, live_log_age_ms,
 *     rotated_archives,
 *     write_failures, last_write_ts,
 *     last_recovery: { loaded, skipped_malformed, elapsed_ms }
 *   }
 *
 * `status: 'degraded'` when ANY of:
 *   - `_writeFailures > 0` — at least one disk-write threw since boot
 *   - `live_log_bytes > maxBytes * 0.95` — close to rotation, surface early
 *   - process is hot (rows_in_memory > 0) AND last write is > 24 h old —
 *     audit ring is appending in-memory but the disk path is wedged
 */
import type { Context } from "hono";
import * as fs from "node:fs";

import type { AuditLog } from "./audit.ts";

export interface AuditHealthOptions {
  audit: AuditLog;
  /**
   * Ring capacity for display — the AuditLog doesn't expose `maxRows`
   * publicly so we surface the same constant that was passed at construction
   * (or the default 10_000). Lets `/health` answer "how full is the ring?".
   */
  ringCapacity: number;
}

const ALLOWED_ORIGINS = new Set([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

const ROTATION_PROXIMITY = 0.95;
const STALE_WRITE_MS = 24 * 60 * 60 * 1000;

function isAllowedOrigin(c: Context): boolean {
  const origin = c.req.header("Origin");
  if (!origin) return false;
  return ALLOWED_ORIGINS.has(origin);
}

function denyOrigin(c: Context): Response {
  return c.json(
    { ok: false, error: "same-origin required (markview MCP is local-only)" },
    403,
  );
}

/**
 * Hono GET handler. Bind:
 *   app.get('/api/audit/health', createAuditHealthHandler({ audit, ringCapacity }));
 */
export function createAuditHealthHandler(opts: AuditHealthOptions) {
  return (c: Context): Response => {
    if (!isAllowedOrigin(c)) return denyOrigin(c);

    const { audit, ringCapacity } = opts;

    let liveBytes = 0;
    let liveAgeMs = 0;
    try {
      const stat = fs.statSync(audit.logPath);
      liveBytes = stat.size;
      liveAgeMs = Math.max(0, Date.now() - stat.mtimeMs);
    } catch {
      // Live file doesn't exist yet — fresh process, nothing has been
      // appended. Keep zeros; `degraded` logic below will not trip on
      // them because `_writeFailures` is 0 and rows_in_memory is 0.
      liveBytes = 0;
      liveAgeMs = 0;
    }

    const rowsInMemory = audit.getRows().length;
    const rotatedArchives = audit.rotatedCount();
    const writeFailures = audit._writeFailures;
    const lastWriteTs = audit._lastWriteTs;

    const closeToRotation =
      audit.maxBytes > 0 && liveBytes > audit.maxBytes * ROTATION_PROXIMITY;
    const staleWriteHotRing =
      lastWriteTs !== null &&
      rowsInMemory > 0 &&
      Date.now() - lastWriteTs > STALE_WRITE_MS;

    const degraded =
      writeFailures > 0 || closeToRotation || staleWriteHotRing;

    return c.json({
      status: degraded ? "degraded" : "ok",
      rows_in_memory: rowsInMemory,
      ring_capacity: ringCapacity,
      live_log_path: audit.logPath,
      live_log_bytes: liveBytes,
      live_log_age_ms: liveAgeMs,
      rotated_archives: rotatedArchives,
      write_failures: writeFailures,
      last_write_ts: lastWriteTs,
      last_recovery: audit._lastRecovery,
    });
  };
}
