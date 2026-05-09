// SPDX-License-Identifier: Apache-2.0

/**
 * audit_aggregate — group-by + percentile metrics over the durable JSONL
 * audit log.
 *
 * Pairs with `audit_search` (forensic row-level lookup) and `audit_export`
 * (filtered raw dump) but answers the third common forensic question:
 * "what's the shape of activity?". Group rows by tool / tier / decision /
 * session_id / day / hour and emit count + p50/p95/p99/avg/max latency +
 * redacted_pct per group.
 *
 * Approval: `auto` (read-only). Tier: `internal` (returns audit metadata,
 * never row bodies). Bodies are not exposed at all by this tool — only
 * counts and statistics. The redacted_pct metric counts rows whose disk
 * preview already bears the server-side redaction marker, so an operator
 * can see "what fraction of secret-tier turns landed in this window"
 * without ever seeing the redacted body.
 *
 * Disk-streaming via `aggregateAudit()` in `audit.ts` — never loads the
 * whole JSONL into memory. The 100 MB rotation cap on the durable log
 * makes any single scan bounded; archives are not scanned (mirrors
 * recovery's contract — archives are forensic-only).
 */
import type { ToolRegistry } from "../registry.ts";
import type {
  AuditLog,
  AuditAggregateFilters,
  AuditAggregateGroupBy,
} from "../audit.ts";
import { aggregateAudit } from "../audit.ts";
import { jsonResult } from "./_shared.ts";

const VALID_GROUP_BY: readonly AuditAggregateGroupBy[] = [
  "tool",
  "tier",
  "decision",
  "session_id",
  "day",
  "hour",
];

function isValidGroupBy(v: unknown): v is AuditAggregateGroupBy {
  return (
    typeof v === "string" &&
    (VALID_GROUP_BY as readonly string[]).includes(v)
  );
}

export function register(
  registry: ToolRegistry,
  opts: { audit: AuditLog },
) {
  registry.register(
    "audit_aggregate",
    {
      type: "object",
      properties: {
        group_by: {
          type: "string",
          enum: ["tool", "tier", "decision", "session_id", "day", "hour"],
          description:
            'Axis to group rows by. "day"/"hour" derive UTC YYYY-MM-DD[HH] from row.ts; the others are exact-match field values. Required.',
        },
        tool: {
          type: "string",
          description: "Optional pre-filter — exact-match tool name.",
        },
        tier: {
          type: "string",
          enum: ["public", "internal", "private", "secret"],
          description: "Optional pre-filter — exact-match Veil tier.",
        },
        decision: {
          type: "string",
          enum: ["allow", "deny"],
          description: "Optional pre-filter — exact-match decision verdict.",
        },
        since: {
          type: "number",
          description: "Optional unix-ms inclusive lower bound on row.ts.",
        },
        until: {
          type: "number",
          description: "Optional unix-ms inclusive upper bound on row.ts.",
        },
        limit: {
          type: "number",
          description:
            "Max groups to return (default 100, hard cap 1000). Groups are sorted by count desc, then group-key asc; truncated:true is set if total_groups > limit.",
        },
      },
      required: ["group_by"],
    },
    "Aggregate audit rows by tool / tier / decision / session_id / day / hour and return per-group count + p50/p95/p99/avg/max latency_ms + redacted_pct. Read-only, body-free (only counts + stats are returned, never preview text). Disk-streams the durable JSONL — bounded by the 100 MB rotation cap.",
    async (args) => {
      // Validate required group_by up front. The registry's `required`
      // check ensures presence; we additionally enum-validate here so an
      // out-of-set value returns a friendly error rather than producing an
      // empty groups array (which would look like "no data" instead of
      // "you typed it wrong").
      const groupByRaw = args.group_by;
      if (!isValidGroupBy(groupByRaw)) {
        return jsonResult({
          ok: false,
          error: `group_by must be one of: ${VALID_GROUP_BY.join(", ")}`,
        });
      }

      const filters: AuditAggregateFilters = { group_by: groupByRaw };
      if (typeof args.tool === "string") filters.tool = args.tool;
      if (
        args.tier === "public" ||
        args.tier === "internal" ||
        args.tier === "private" ||
        args.tier === "secret"
      ) {
        filters.tier = args.tier;
      }
      if (args.decision === "allow" || args.decision === "deny") {
        filters.decision = args.decision;
      }
      if (typeof args.since === "number") filters.since = args.since;
      if (typeof args.until === "number") filters.until = args.until;
      if (typeof args.limit === "number") filters.limit = args.limit;

      const result = await aggregateAudit(opts.audit.logPath, filters);
      return jsonResult({ ok: true, ...result });
    },
  );
}
