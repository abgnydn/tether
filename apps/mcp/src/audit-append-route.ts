// SPDX-License-Identifier: Apache-2.0

/**
 * /api/audit/append — Themis KVKK Madde 11 deletion-row sink.
 *
 * Extracted as a factory so the unit test can mount it on a bare Hono app
 * with a stub `AuditLog` and exercise the validation + Origin guard
 * without spinning up the full MCP server.
 *
 * Same-origin guarded: a remote actor must not be able to forge KVKK audit
 * rows even on a misconfigured firewall. We accept Origin: localhost:5173
 * or 127.0.0.1:5173 (the SPA dev server) — mirroring Iris's pattern.
 *
 * Shape contract: the body is Themis's `AuditRow` from
 * `@markview/veil/kvkk-deletion`, which is WIDER than the audit log's
 * internal AuditRow (decision: 'allowed' | 'error' vs 'allow' | 'deny';
 * no transport / duration_ms / approval_decision). We map at the boundary:
 *   - decision: 'allowed' -> 'allow'; 'error' -> 'deny' (the engine names
 *     partial-failure rows 'error' but the durable log uses 'deny' for
 *     anything non-allow).
 *   - transport: 'sse-internal' (the adapter is an in-process call from
 *     the SPA via the local API; the brain agent stdio surface is not in
 *     play here).
 *   - duration_ms: 0 (the engine pre-computed durations across its four
 *     phases; a single number on the audit row would lose detail.
 *     Forensic readers correlate via args_hash to the engine's record).
 *   - reason carries the engine's bilingual / error-decorated reason
 *     verbatim (it's already PII-safe — Themis's engine guarantees it).
 */
import type { Context, Handler } from "hono";
import type { AuditLog } from "./audit.ts";

/** Origins permitted to POST to `/api/audit/append`. The MCP server is
 *  loopback-only by design; only the SPA on the same host can hit this. */
export const KVKK_AUDIT_ALLOWED_ORIGINS: ReadonlySet<string> = new Set([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

export interface CreateAuditAppendHandlerOpts {
  audit: AuditLog;
  /** Test seam — production callers omit this and the handler uses
   *  `Date.now()` + `Math.random()` to mint the audit row id. */
  idMinter?: () => string;
}

function defaultIdMinter(): string {
  return `kvkk-delete-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const REQUIRED_STRING_FIELDS = [
  "ts",
  "tool",
  "args_hash",
  "decision",
  "reason",
  "tier",
  "message_preview",
  "reply_preview",
  "client_id",
] as const;

export function createAuditAppendHandler(
  opts: CreateAuditAppendHandlerOpts,
): Handler {
  const mintId = opts.idMinter ?? defaultIdMinter;
  return async (c: Context) => {
    const origin = c.req.header("Origin");
    if (!origin || !KVKK_AUDIT_ALLOWED_ORIGINS.has(origin)) {
      return c.json(
        { error: "same-origin required (markview MCP is local-only)" },
        403,
      );
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    if (!body || typeof body !== "object") {
      return c.json({ error: "expected AuditRow object" }, 400);
    }
    const row = body as Record<string, unknown>;

    for (const f of REQUIRED_STRING_FIELDS) {
      if (typeof row[f] !== "string" || (row[f] as string).length === 0) {
        return c.json({ error: `missing or empty field: ${f}` }, 400);
      }
    }
    if (typeof row.documents_deleted_count !== "number") {
      return c.json(
        { error: "missing or non-numeric: documents_deleted_count" },
        400,
      );
    }
    // Tool gate — only KVKK-deletion rows accepted on this endpoint. Other
    // audit subsystems use audit.append directly via in-process calls.
    if (row.tool !== "kvkk_delete") {
      return c.json(
        { error: `unsupported tool on this endpoint: ${String(row.tool)}` },
        400,
      );
    }
    const decisionRaw = String(row.decision);
    if (decisionRaw !== "allowed" && decisionRaw !== "error") {
      return c.json(
        { error: `invalid decision: ${decisionRaw} (expected allowed|error)` },
        400,
      );
    }
    const decisionForLog: "allow" | "deny" =
      decisionRaw === "allowed" ? "allow" : "deny";

    const auditId = mintId();
    opts.audit.append({
      ts: String(row.ts),
      tool: "kvkk_delete",
      args_hash: String(row.args_hash),
      decision: decisionForLog,
      reason: String(row.reason),
      duration_ms: 0,
      transport: "sse-internal",
      client_id: String(row.client_id),
      message_preview: String(row.message_preview),
      reply_preview: String(row.reply_preview),
      tier: row.tier as "internal",
      session_id: auditId,
    });
    return c.json({ id: auditId });
  };
}
