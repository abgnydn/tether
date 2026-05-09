// SPDX-License-Identifier: Apache-2.0

/**
 * /api/audit/aggregate — same-origin Hono route exposing the durable-log
 * group-by + percentile aggregator over plain HTTP.
 *
 * Sibling of `/api/audit/health` (Argos) and `/api/audit/append` (Themis).
 * The MCP `audit_aggregate` tool already wraps `aggregateAudit()` for
 * Claude-side callers; this thin proxy lets the SPA's audit-charts UI talk
 * directly to the same backend without paying the JSON-RPC envelope cost.
 *
 * Read-only. Never writes to the audit log. Same-origin gated mirroring
 * Iris's `/api/integrations/*` and Argos's `/api/audit/health` — the MCP
 * server is loopback-only by design, single trusted user, `Origin` header
 * gates cross-origin browsers.
 *
 * Wire shape:
 *   GET /api/audit/aggregate?group_by=tool[&since=ISO8601][&until=ISO8601]
 *                          [&tool=...][&tier=...][&decision=...][&limit=N]
 *   200 → { ok: true, group_by, groups, total_rows, total_groups, truncated }
 *   400 → { ok: false, error } — missing/invalid `group_by`, bad `limit`,
 *                                bad enum value for `tier`/`decision`
 *   422 → { ok: false, error } — malformed `since`/`until` timestamp
 *   403 → { ok: false, error } — Origin header missing or not on allowlist
 *
 * `since`/`until` accept ISO-8601 (preferred) OR plain unix-ms numbers — the
 * SPA emits ISO; manual `curl` users can pass the raw ms. Anything else is
 * 422.
 */
import { Hono } from "hono";
import type { Context } from "hono";

import {
  aggregateAudit,
  type AuditAggregateFilters,
  type AuditAggregateGroupBy,
  type AuditLog,
} from "./audit.ts";

const ALLOWED_ORIGINS: ReadonlySet<string> = new Set([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

const VALID_GROUP_BY: readonly AuditAggregateGroupBy[] = [
  "tool",
  "tier",
  "decision",
  "session_id",
  "day",
  "hour",
];

const VALID_TIER = ["public", "internal", "private", "secret"] as const;
const VALID_DECISION = ["allow", "deny"] as const;

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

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
 * Parse a query-string timestamp. Accepts ISO-8601 (preferred) or a raw
 * unix-ms number. Returns null on malformed input so the caller can emit a
 * 422. Returns undefined if the param is absent (caller treats as "no
 * bound").
 */
function parseTimestamp(raw: string | undefined): number | null | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  // Numeric? If it parses as a finite number, take it as unix-ms.
  if (/^-?\d+(\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
    return null;
  }
  const t = Date.parse(raw);
  if (!Number.isFinite(t)) return null;
  return t;
}

export interface AuditAggregateRouterOptions {
  audit: AuditLog;
}

/**
 * Factory returning a Hono sub-app with the single `GET /` handler. Mount
 * via `app.route("/api/audit/aggregate", createAuditAggregateRouter({ audit }))`.
 */
export function createAuditAggregateRouter(
  opts: AuditAggregateRouterOptions,
): Hono {
  const app = new Hono();

  app.get("/", async (c) => {
    if (!isAllowedOrigin(c)) return denyOrigin(c);

    const groupByRaw = c.req.query("group_by");
    if (!groupByRaw) {
      return c.json(
        { ok: false, error: "group_by is required" },
        400,
      );
    }
    if (!(VALID_GROUP_BY as readonly string[]).includes(groupByRaw)) {
      return c.json(
        {
          ok: false,
          error: `group_by must be one of: ${VALID_GROUP_BY.join(", ")}`,
        },
        400,
      );
    }
    const group_by = groupByRaw as AuditAggregateGroupBy;

    const filters: AuditAggregateFilters = { group_by };

    const tool = c.req.query("tool");
    if (tool !== undefined && tool !== "") filters.tool = tool;

    const tierRaw = c.req.query("tier");
    if (tierRaw !== undefined && tierRaw !== "") {
      if (!(VALID_TIER as readonly string[]).includes(tierRaw)) {
        return c.json(
          {
            ok: false,
            error: `tier must be one of: ${VALID_TIER.join(", ")}`,
          },
          400,
        );
      }
      filters.tier = tierRaw as (typeof VALID_TIER)[number];
    }

    const decisionRaw = c.req.query("decision");
    if (decisionRaw !== undefined && decisionRaw !== "") {
      if (!(VALID_DECISION as readonly string[]).includes(decisionRaw)) {
        return c.json(
          {
            ok: false,
            error: `decision must be one of: ${VALID_DECISION.join(", ")}`,
          },
          400,
        );
      }
      filters.decision = decisionRaw as (typeof VALID_DECISION)[number];
    }

    const sinceParsed = parseTimestamp(c.req.query("since"));
    if (sinceParsed === null) {
      return c.json(
        {
          ok: false,
          error:
            "since must be ISO-8601 (e.g. 2026-04-26T00:00:00Z) or unix-ms number",
        },
        422,
      );
    }
    if (sinceParsed !== undefined) filters.since = sinceParsed;

    const untilParsed = parseTimestamp(c.req.query("until"));
    if (untilParsed === null) {
      return c.json(
        {
          ok: false,
          error:
            "until must be ISO-8601 (e.g. 2026-04-26T00:00:00Z) or unix-ms number",
        },
        422,
      );
    }
    if (untilParsed !== undefined) filters.until = untilParsed;

    const limitRaw = c.req.query("limit");
    if (limitRaw !== undefined && limitRaw !== "") {
      const n = Number(limitRaw);
      if (!Number.isFinite(n) || n <= 0) {
        return c.json(
          { ok: false, error: "limit must be a positive number" },
          400,
        );
      }
      // Hard cap mirrors AGGREGATE_MAX_LIMIT in audit.ts. Default of 100 is
      // applied inside aggregateAudit when the field is omitted.
      filters.limit = Math.min(Math.floor(n), MAX_LIMIT);
    } else {
      filters.limit = DEFAULT_LIMIT;
    }

    const result = await aggregateAudit(opts.audit.logPath, filters);
    return c.json({ ok: true, ...result });
  });

  return app;
}
