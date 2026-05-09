// SPDX-License-Identifier: Apache-2.0

/**
 * audit_search — query the in-memory audit row buffer.
 *
 * Lets the brain agent (and the user via /history) answer questions like
 * "what did I ask about X last Tuesday" or "which sessions used the bash
 * tool" without scrolling. Filters AND-combine; secret-tier rows are
 * server-side redacted before the row leaves this handler.
 *
 * Approval: `auto` (read-only, no side effects). Tier: `internal`
 * (returns audit metadata).
 *
 * Backed by `AuditLog.getRows()` — an in-memory ring capped at 50k rows.
 * O(n) full-scan; documented intentional. When persistence moves to
 * SQLite, swap this handler for an indexed query.
 */
import type { ToolRegistry } from "../registry.ts";
import type { AuditLog, AuditSearchFilters } from "../audit.ts";
import { searchAudit } from "../audit.ts";
import { jsonResult } from "./_shared.ts";

export function register(
  registry: ToolRegistry,
  opts: { audit: AuditLog },
) {
  registry.register(
    "audit_search",
    {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Codepoint-safe case-insensitive substring match against message_preview + reply_preview.",
        },
        tier: {
          type: "string",
          enum: ["public", "internal", "private", "secret"],
          description:
            "Exact-match Veil tier. Secret-tier rows return with previews redacted.",
        },
        tool: {
          type: "string",
          description: 'Exact-match tool name (e.g. "brain_chat", "search_docs").',
        },
        since: {
          type: "number",
          description: "Unix-ms inclusive lower bound on row.ts.",
        },
        until: {
          type: "number",
          description: "Unix-ms inclusive upper bound on row.ts.",
        },
        session_id: {
          type: "string",
          description: "Exact-match logical session id.",
        },
        limit: {
          type: "number",
          description: "Max rows to return (default 50, hard cap 500).",
        },
      },
    },
    "Search the audit log by query, tier, tool, time window, or session. Secret-tier preview bodies are redacted server-side; the row metadata (ts, tool, tier, session_id, full_hash) stays visible for forensic answerability.",
    async (args) => {
      const filters: AuditSearchFilters = {};
      if (typeof args.query === "string") filters.query = args.query;
      if (
        args.tier === "public" ||
        args.tier === "internal" ||
        args.tier === "private" ||
        args.tier === "secret"
      ) {
        filters.tier = args.tier;
      }
      if (typeof args.tool === "string") filters.tool = args.tool;
      if (typeof args.since === "number") filters.since = args.since;
      if (typeof args.until === "number") filters.until = args.until;
      if (typeof args.session_id === "string") {
        filters.session_id = args.session_id;
      }
      if (typeof args.limit === "number") filters.limit = args.limit;

      const result = searchAudit(opts.audit.getRows(), filters);
      return jsonResult(result);
    },
  );
}
