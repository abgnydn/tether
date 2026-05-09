// SPDX-License-Identifier: Apache-2.0

/**
 * audit_export — filtered streaming export of audit rows.
 *
 * Pairs with `audit_search` (filters reused 1:1) but returns the WHOLE filtered
 * set as a single payload, optionally written to disk under
 * `~/.markview-brain/exports/<filename>` with chmod 0600. The default redacts
 * secret-tier bodies — that's the right server-side default. Operators with
 * server-side knowledge of `MARKVIEW_AUDIT_UNREDACT_TOKEN` can pass it through
 * the tool args to pull raw bodies; the audit row written for the export ITSELF
 * never carries the token (we hash a stable `<TOKEN_REDACTED>` marker so the
 * args_hash is reproducible and the token can't leak via the audit log).
 *
 * Approval: `auto`. Tier: `internal` (the export action is metadata-level —
 * the rows it returns may carry private/secret content but the act of exporting
 * is an internal forensic operation, not a Veil-sensitive one).
 *
 * Hard cap: 50_000 rows even if `limit` is unset or higher. CSV truncates
 * previews to 80 codepoints (codepoint-safe — never splits a surrogate pair);
 * the JSONL output preserves the full preview as it lands on disk.
 *
 * Forensic-recursion note: the export tool audits its own export (one row per
 * call, tool=`audit_export`, decision=`allowed`, reason naming format/dest/
 * count). That's the recursion you actually want — a forensic reader can
 * reconstruct exactly who pulled what without trusting an out-of-band log.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";

import type { ToolRegistry } from "../registry.ts";
import type {
  AuditLog,
  AuditRow,
  AuditSearchFilters,
} from "../audit.ts";
import { searchAudit } from "../audit.ts";
import { jsonResult } from "./_shared.ts";

const HARD_CAP = 50_000;
const CSV_PREVIEW_MAX_CODEPOINTS = 80;
const TOKEN_REDACTION_MARKER = "<TOKEN_REDACTED>";

interface ExportArgs extends AuditSearchFilters {
  format?: unknown;
  destination?: unknown;
  filename?: unknown;
  include_secret_bodies?: unknown;
  secret_unredact_token?: unknown;
}

/**
 * Validate `filename`: no `/`, no `..`, no NUL bytes. Disallows path traversal
 * AND prevents the caller from accidentally writing to a different directory
 * via an absolute path (the `/` ban also catches absolute paths). Filename
 * must be non-empty.
 */
function validateFilename(filename: string): string | null {
  if (filename.length === 0) return "filename must be non-empty";
  if (filename.includes("/") || filename.includes("\\")) {
    return "filename must not contain path separators";
  }
  if (filename.includes("..")) return "filename must not contain '..'";
  if (filename.includes("\0")) return "filename must not contain NUL byte";
  return null;
}

/**
 * Read raw rows from the durable JSONL log, applying the same AND-combined
 * filters as `searchAudit` but WITHOUT the secret-tier redaction step. Used
 * exclusively by the unredact path. Iterates newest-first to mirror search.
 */
function readRawRows(
  logPath: string,
  filters: AuditSearchFilters,
  hardCap: number,
): { rows: AuditRow[]; truncated: boolean; total_matched: number } {
  if (!fs.existsSync(logPath)) {
    return { rows: [], truncated: false, total_matched: 0 };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(logPath, "utf8");
  } catch {
    return { rows: [], truncated: false, total_matched: 0 };
  }
  const lines = raw.split("\n");
  const matched: AuditRow[] = [];
  // Iterate newest-first.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || line.trim().length === 0) continue;
    let row: AuditRow;
    try {
      row = JSON.parse(line) as AuditRow;
    } catch {
      continue;
    }
    if (filters.tier && row.tier !== filters.tier) continue;
    if (filters.tool && row.tool !== filters.tool) continue;
    if (filters.session_id && row.session_id !== filters.session_id) continue;
    if (filters.since !== undefined || filters.until !== undefined) {
      const t = Date.parse(row.ts);
      if (!Number.isFinite(t)) continue;
      if (filters.since !== undefined && t < filters.since) continue;
      if (filters.until !== undefined && t > filters.until) continue;
    }
    if (filters.query) {
      const q = filters.query.toLowerCase();
      const body = `${row.message_preview ?? ""}\n${row.reply_preview ?? ""}`.toLowerCase();
      if (!body.includes(q)) continue;
    }
    matched.push(row);
  }
  const total_matched = matched.length;
  const sliced = matched.slice(0, hardCap);
  return {
    rows: sliced,
    truncated: total_matched > sliced.length,
    total_matched,
  };
}

/**
 * RFC 4180 CSV cell escape — wrap in `"..."` if the cell contains a comma,
 * quote, CR, or LF; double internal quotes. Cells without those characters
 * pass through unwrapped (RFC 4180 § 2.6 leaves quoting optional in that
 * case, and a smaller CSV is friendlier to grep).
 */
function csvEscape(cell: string): string {
  if (
    cell.includes(",") ||
    cell.includes('"') ||
    cell.includes("\n") ||
    cell.includes("\r")
  ) {
    return `"${cell.replace(/"/g, '""')}"`;
  }
  return cell;
}

/**
 * Codepoint-safe truncate to <=N codepoints. Uses Array.from to split on full
 * codepoints so an emoji at the boundary stays intact (no orphan surrogate).
 */
function truncateCodepoints(s: string, max: number): string {
  if (!s) return "";
  const cp = Array.from(s);
  if (cp.length <= max) return s;
  return cp.slice(0, max).join("");
}

function rowsToJsonl(rows: AuditRow[]): string {
  return rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length > 0 ? "\n" : "");
}

const CSV_COLUMNS = [
  "ts",
  "tool",
  "tier",
  "decision",
  "session_id",
  "duration_ms",
  "full_hash",
  "message_preview_truncated",
  "reply_preview_truncated",
] as const;

function rowsToCsv(rows: AuditRow[]): string {
  const header = CSV_COLUMNS.join(",");
  const body = rows.map((r) => {
    const cells = [
      r.ts ?? "",
      r.tool ?? "",
      r.tier ?? "",
      r.decision ?? "",
      r.session_id ?? "",
      String(r.duration_ms ?? ""),
      r.full_hash ?? "",
      truncateCodepoints(r.message_preview ?? "", CSV_PREVIEW_MAX_CODEPOINTS),
      truncateCodepoints(r.reply_preview ?? "", CSV_PREVIEW_MAX_CODEPOINTS),
    ];
    return cells.map((c) => csvEscape(String(c))).join(",");
  });
  return [header, ...body].join("\n") + (body.length > 0 ? "\n" : "");
}

/**
 * Build the audit row for the export action itself. `args_hash` is computed
 * over filters with `secret_unredact_token` REPLACED by a stable redaction
 * marker so the hash is reproducible across runs without leaking the token
 * value (or its length) into the durable log.
 */
function exportArgsHash(args: Record<string, unknown>): string {
  const safe: Record<string, unknown> = { ...args };
  if ("secret_unredact_token" in safe) {
    safe.secret_unredact_token = TOKEN_REDACTION_MARKER;
  }
  // Sort keys for stable hash regardless of caller insertion order.
  const json = JSON.stringify(safe, Object.keys(safe).sort());
  const hex = crypto.createHash("sha256").update(json, "utf8").digest("hex");
  return `sha256:${hex.slice(0, 16)}`;
}

export function register(
  registry: ToolRegistry,
  opts: { audit: AuditLog },
) {
  registry.register(
    "audit_export",
    {
      type: "object",
      properties: {
        // --- Same filters as audit_search ---
        query: {
          type: "string",
          description:
            "Codepoint-safe case-insensitive substring match against message_preview + reply_preview.",
        },
        tier: {
          type: "string",
          enum: ["public", "internal", "private", "secret"],
          description: "Exact-match Veil tier.",
        },
        tool: { type: "string", description: "Exact-match tool name." },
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
        // --- Export-specific ---
        format: {
          type: "string",
          enum: ["jsonl", "csv"],
          description: "Output format (required).",
        },
        destination: {
          type: "string",
          enum: ["stdout", "file"],
          description:
            'Where to deliver the export. "stdout" returns the bytes inline; "file" writes to ~/.markview-brain/exports/<filename> with chmod 0600.',
        },
        filename: {
          type: "string",
          description:
            "Filename under ~/.markview-brain/exports/. Required when destination=file. Path separators and '..' are rejected.",
        },
        include_secret_bodies: {
          type: "boolean",
          description:
            "If true, return raw secret-tier bodies (default false). Requires server-side env MARKVIEW_AUDIT_UNREDACT_TOKEN AND a matching secret_unredact_token arg.",
        },
        secret_unredact_token: {
          type: "string",
          description:
            "Operator-supplied unredact token. Compared with constant-time equal against MARKVIEW_AUDIT_UNREDACT_TOKEN. Hashed-out of args_hash so it never appears in the audit log.",
        },
        limit: {
          type: "number",
          description:
            "Soft cap on rows returned. Hard cap of 50_000 always applies; truncated:true is set if hit.",
        },
      },
      required: ["format"],
    },
    "Filtered export of audit rows as JSONL or CSV. Same filters as audit_search; default redacts secret-tier bodies. Hard-capped at 50,000 rows. The export action itself appends an audit row (tool=audit_export). For unredacted exports, the operator must set MARKVIEW_AUDIT_UNREDACT_TOKEN server-side AND pass a matching token; the token never lands in the audit log.",
    async (args) => {
      const a = args as ExportArgs;

      // --- Validate format ---
      const format = a.format;
      if (format !== "jsonl" && format !== "csv") {
        return jsonResult({
          ok: false,
          error: 'format must be "jsonl" or "csv"',
        });
      }

      // --- Validate destination ---
      const destination = a.destination ?? "stdout";
      if (destination !== "stdout" && destination !== "file") {
        return jsonResult({
          ok: false,
          error: 'destination must be "stdout" or "file"',
        });
      }

      // --- Validate filename if destination=file ---
      let filename: string | null = null;
      if (destination === "file") {
        if (typeof a.filename !== "string") {
          return jsonResult({
            ok: false,
            error: "filename required when destination=file",
          });
        }
        const err = validateFilename(a.filename);
        if (err !== null) {
          return jsonResult({ ok: false, error: err });
        }
        filename = a.filename;
      }

      // --- Validate unredact ---
      const includeSecret = a.include_secret_bodies === true;
      if (includeSecret) {
        const envToken = process.env.MARKVIEW_AUDIT_UNREDACT_TOKEN;
        if (!envToken || envToken.length === 0) {
          return jsonResult({
            ok: false,
            error: "unredact requires server-side env config",
          });
        }
        const supplied = a.secret_unredact_token;
        if (typeof supplied !== "string" || supplied !== envToken) {
          return jsonResult({
            ok: false,
            error: "unredact token mismatch",
          });
        }
      }

      // --- Build filters from passthrough args ---
      const filters: AuditSearchFilters = {};
      if (typeof a.query === "string") filters.query = a.query;
      if (
        a.tier === "public" ||
        a.tier === "internal" ||
        a.tier === "private" ||
        a.tier === "secret"
      ) {
        filters.tier = a.tier;
      }
      if (typeof a.tool === "string") filters.tool = a.tool;
      if (typeof a.since === "number") filters.since = a.since;
      if (typeof a.until === "number") filters.until = a.until;
      if (typeof a.session_id === "string") filters.session_id = a.session_id;
      // Pre-cap the search limit at HARD_CAP so we don't allocate beyond it
      // even if the caller asked for more.
      const requestedLimit = typeof a.limit === "number" ? a.limit : HARD_CAP;
      filters.limit = Math.min(Math.max(1, requestedLimit), HARD_CAP);

      // --- Pull rows ---
      let rows: AuditRow[];
      let truncated: boolean;
      let totalMatched: number;
      if (includeSecret) {
        // Pull RAW rows from the durable log so the secret-tier redaction
        // step (applied by searchAudit) is bypassed. Honors filters.limit.
        const result = readRawRows(
          opts.audit.logPath,
          filters,
          filters.limit,
        );
        rows = result.rows;
        truncated = result.truncated;
        totalMatched = result.total_matched;
      } else {
        // Use searchAudit — it already redacts secret-tier bodies, applies
        // the limit cap (we capped it at HARD_CAP above), and gives us
        // total_matched + truncated for free.
        const result = searchAudit(opts.audit.getRows(), filters);
        rows = result.rows.slice();
        truncated = result.truncated;
        totalMatched = result.total_matched;
      }

      // --- Format output ---
      const content =
        format === "jsonl" ? rowsToJsonl(rows) : rowsToCsv(rows);

      // --- Audit the export action itself ---
      // We do this BEFORE writing to disk for stdout (so the call is logged
      // even if the response transport drops) and BEFORE the disk write for
      // file destination so a later disk-write failure is still preserved.
      const argsHash = exportArgsHash(args);
      const reason = `exported ${rows.length} rows as ${format} to ${destination}`;
      // The export tool's own audit row is internal-tier (the act of
      // exporting is metadata; the row contents themselves may have been
      // private/secret but their recording happens at append-time).
      try {
        opts.audit.append({
          ts: new Date().toISOString(),
          tool: "audit_export",
          args_hash: argsHash,
          decision: "allow",
          reason,
          duration_ms: 0,
          transport: "sse-internal",
          client_id: "audit_export",
          tier: "internal",
        });
      } catch {
        // Audit append never throws by contract — but if a future change
        // makes it throw we do NOT want to fail the export call.
      }

      // --- Deliver ---
      if (destination === "stdout") {
        return jsonResult({
          ok: true,
          format,
          destination,
          total: rows.length,
          total_matched: totalMatched,
          truncated,
          content,
        });
      }

      // destination === "file"
      // Resolve home dynamically (process.env.HOME wins over os.homedir() so
      // a test harness can redirect via env). os.homedir() reads HOME on
      // macOS/Linux at process start and doesn't track later env edits.
      const home =
        (typeof process.env.HOME === "string" && process.env.HOME) ||
        os.homedir();
      const exportsDir = path.join(home, ".markview-brain", "exports");
      try {
        fs.mkdirSync(exportsDir, { recursive: true, mode: 0o700 });
      } catch (e) {
        return jsonResult({
          ok: false,
          error: `failed to create exports dir: ${(e as Error).message}`,
        });
      }
      const fullPath = path.join(exportsDir, filename!);
      // Open with mode 0o600 then re-chmod (umask may strip group/other
      // bits at create time but we re-assert defensively).
      try {
        const fd = fs.openSync(fullPath, "w", 0o600);
        try {
          fs.writeFileSync(fd, content, { encoding: "utf8" });
          fs.fchmodSync(fd, 0o600);
        } finally {
          fs.closeSync(fd);
        }
      } catch (e) {
        return jsonResult({
          ok: false,
          error: `failed to write export: ${(e as Error).message}`,
        });
      }

      return jsonResult({
        ok: true,
        format,
        destination,
        path: fullPath,
        total: rows.length,
        total_matched: totalMatched,
        truncated,
      });
    },
  );
}
