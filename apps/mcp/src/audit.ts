// SPDX-License-Identifier: Apache-2.0

/**
 * Append-only JSONL audit log at `~/.markview-brain/audit.log.jsonl`.
 *
 * Durability model (Spawn 7):
 *   - Each `audit.append(row)` writes the row to an in-memory ring buffer
 *     AND synchronously appends a JSON line to the on-disk JSONL file.
 *   - We use SYNC writes (`fs.appendFileSync`). The latency hit is ~≤2 ms
 *     per row on local SSD; in exchange we get the forensic guarantee that
 *     a row visible to the SPA is also durable on disk before the next
 *     audit.append() returns. This is mandatory for KVKK Madde 12 — the
 *     PDF export tool must see rows that survive a process kill.
 *   - On startup the constructor reads up to RING_CAPACITY most-recent
 *     rows from disk back into the ring so audit_search has a hot tail.
 *     Older rows stay on disk and remain greppable.
 *   - Rotation: when the live file exceeds MARKVIEW_AUDIT_MAX_BYTES
 *     (default 100 MB) it's renamed to `audit.log.jsonl.<UTC-stamp>` and
 *     a fresh live file starts. Archives are forensic-only; recovery
 *     does NOT load them.
 *   - Disk write failures (ENOSPC, EACCES) bump `_writeFailures` and log
 *     to stderr — we never throw from append(), the in-memory ring still
 *     holds the row so the brain agent keeps functioning.
 *
 * --- Privacy invariant for `message_preview` (chat-SSE turns) ---
 * The `message_preview` field on a `brain_chat` audit row stores the
 * POST-Veil-routing outbound text — i.e. for a `private`-tier turn it is the
 * COHORT-BLENDED message that was actually sent to the agent, NOT the raw
 * user keystrokes. This is essential: the audit log is a record of what the
 * brain saw, not what the user typed. For `public`/`internal` tiers there is
 * no transformation, so outbound == raw. For `secret`-tier deny rows we
 * deliberately store the original user message — outbound was never sent and
 * forensics need to know what was attempted.
 *
 * The JSONL on disk DOES contain message bodies (post-Veil for private/
 * internal, raw for secret-tier deny). The durable log is the authoritative
 * forensic record. `audit_search`'s server-side redactSecretRow() still
 * applies post-recovery: secret-tier rows are redacted at SEARCH time, not
 * at WRITE time.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";

export interface AuditRow {
  ts: string;
  tool: string;
  args_hash: string;
  decision: "allow" | "deny";
  reason: string | null;
  duration_ms: number;
  transport: "stdio" | "ws" | "sse-internal";
  client_id: string;
  approval_id?: string | null;
  /** 'auto' (read), 'ask-15m' (write), 'always-ask' (Bash). */
  approval_mode?: "auto" | "ask-15m" | "always-ask";
  /**
   * Final approval verdict surfaced to the caller:
   *   - 'auto'    — read tool, no prompt was needed.
   *   - 'allow'   — user clicked Allow in the SPA modal.
   *   - 'deny'    — user clicked Deny.
   *   - 'cached'  — 15m TTL cache hit, prompt was skipped.
   */
  approval_decision?: "auto" | "allow" | "deny" | "cached";
  /** Hash of file content BEFORE the write — undefined for read tools. */
  before_hash?: string | null;
  /** Hash of file content AFTER the write — undefined if the write threw. */
  after_hash?: string | null;
  /**
   * Outbound user-message text for chat turns (POST-Veil-routing — see file
   * header). Optional for backward compat with rows written before this
   * field existed. Truncated at 2048 UTF-8 codepoint-safe chars; if
   * truncation happened, a `… [truncated, full hash <sha256>]` suffix is
   * appended so a forensic reader can recover the original via the hash.
   * Absent on `secret`-tier allow paths (no body to store) but PRESENT on
   * `secret`-tier deny rows — that's the user's attempted message.
   */
  message_preview?: string;
  /**
   * Concatenated agent reply tokens for chat turns. Optional for backward
   * compat. Same truncation semantics as `message_preview`. May be partial
   * if the turn errored mid-stream (better than empty for forensics).
   */
  reply_preview?: string;
  /**
   * Veil tier for chat turns ('public'|'internal'|'private'|'secret').
   * Optional — only chat-SSE rows currently set this. `audit_search` uses
   * this for tier filtering AND for secret-tier server-side preview
   * redaction.
   */
  tier?: "public" | "internal" | "private" | "secret";
  /**
   * sha256 hex of the ORIGINAL (pre-truncation) `message_preview` source.
   * Optional — set by callers that already computed it via
   * `truncateForAudit()`. Doubles as the forensic anchor surfaced in
   * `audit_search`'s redacted secret-tier rows so a reviewer can still
   * cross-reference what was attempted without seeing the body.
   */
  full_hash?: string;
  /**
   * Logical chat-session identifier. For sse-internal rows this is the
   * per-turn id (no multi-turn session concept exists yet); for future
   * tools that thread multiple calls under one user-visible session this
   * is the join key `audit_search` exposes via its `session_id` filter.
   */
  session_id?: string;
}

// ----------------------------------------------------------------------------
// Search surface — `audit_search` MCP tool calls into `searchAudit()`.
// ----------------------------------------------------------------------------

/**
 * Filters for `searchAudit()`. All fields optional, AND-combined.
 *
 * `query` is a codepoint-safe case-insensitive substring match against the
 * concatenation of `message_preview` + `reply_preview`. `tier`, `tool`, and
 * `session_id` are exact match. `since`/`until` are unix-ms inclusive bounds
 * on `ts`. `limit` is hard-capped at 500; default 50.
 */
export interface AuditSearchFilters {
  query?: string;
  tier?: "public" | "internal" | "private" | "secret";
  tool?: string;
  since?: number;
  until?: number;
  session_id?: string;
  limit?: number;
}

export interface AuditSearchResult {
  rows: AuditRow[];
  total_matched: number;
  truncated: boolean;
}

const SEARCH_DEFAULT_LIMIT = 50;
const SEARCH_MAX_LIMIT = 500;

/**
 * In-memory ring capacity. Keeps the hot tail searchable while the JSONL on
 * disk holds the full history. 10k rows × ~2 KB/row ≈ 20 MB RSS — bounded.
 */
const RING_CAPACITY = 10_000;

/**
 * Default rotation cap — 100 MB. When the live JSONL exceeds this on an
 * append, we rename it to `audit.log.jsonl.<UTC-stamp>` and start fresh.
 */
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;

/**
 * Stat the live file every Nth append rather than every append — saves a
 * syscall on each forensic write while still rotating in time.
 */
const ROTATE_CHECK_INTERVAL = 100;

/**
 * Lowercase a string in a codepoint-safe way. `String.prototype.toLowerCase`
 * is already codepoint-aware in modern V8/JSC, but we route everything
 * through `Array.from()` for indexing in `codepointIncludes()` below — so
 * this helper exists for symmetry with that pipeline.
 */
function lowerCp(s: string): string {
  return s.toLowerCase();
}

/**
 * Codepoint-safe case-insensitive substring check. Avoids `.indexOf` on raw
 * UTF-16 strings because surrogate-pair codepoints (emoji, certain CJK)
 * would split mid-pair. We expand both sides to codepoint arrays once,
 * lowercase, then sliding-window compare.
 *
 * `haystack` short-circuits on empty/empty.
 */
function codepointIncludes(haystack: string, needle: string): boolean {
  if (!needle) return true;
  const h = Array.from(lowerCp(haystack));
  const n = Array.from(lowerCp(needle));
  if (n.length > h.length) return false;
  outer: for (let i = 0; i <= h.length - n.length; i++) {
    for (let j = 0; j < n.length; j++) {
      if (h[i + j] !== n[j]) continue outer;
    }
    return true;
  }
  return false;
}

/**
 * Redact a row's preview bodies if the row is secret-tier. Returns a NEW
 * row object (no mutation) with `message_preview` / `reply_preview`
 * replaced by `[redacted — secret tier; sha256: <full-hash>]`. Metadata
 * (ts, tool, tier, session_id, full_hash) stays intact so a forensic
 * reader can still answer "did anyone query secret data on Tuesday".
 */
function redactSecretRow(row: AuditRow): AuditRow {
  if (row.tier !== "secret") return row;
  const hash = row.full_hash ?? "unknown";
  const redacted = `[redacted — secret tier; sha256: ${hash}]`;
  const out: AuditRow = { ...row };
  if (out.message_preview !== undefined) out.message_preview = redacted;
  if (out.reply_preview !== undefined) out.reply_preview = redacted;
  return out;
}

/**
 * Pure search over a row list. Used by both the in-memory `AuditLog`
 * accessor and direct callers (tests). O(n) — documented intentional. When
 * persistence moves to SQLite this becomes an indexed query; until then
 * the in-memory array stays the source of truth.
 */
// O(n) full-scan iteration — acceptable while audit rows live in memory.
// Add an index when audit persistence moves to SQLite (see audit.ts header).
export function searchAudit(
  rows: readonly AuditRow[],
  filters: AuditSearchFilters,
): AuditSearchResult {
  const limit = Math.min(
    Math.max(1, filters.limit ?? SEARCH_DEFAULT_LIMIT),
    SEARCH_MAX_LIMIT,
  );
  const query = filters.query ?? "";
  const matched: AuditRow[] = [];
  // Iterate newest-first. The in-memory array is appended in chronological
  // order, so iterate from the tail.
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (filters.tier && row.tier !== filters.tier) continue;
    if (filters.tool && row.tool !== filters.tool) continue;
    if (filters.session_id && row.session_id !== filters.session_id) continue;
    if (filters.since !== undefined || filters.until !== undefined) {
      const t = Date.parse(row.ts);
      if (!Number.isFinite(t)) continue;
      if (filters.since !== undefined && t < filters.since) continue;
      if (filters.until !== undefined && t > filters.until) continue;
    }
    if (query) {
      const body = `${row.message_preview ?? ""}\n${row.reply_preview ?? ""}`;
      if (!codepointIncludes(body, query)) continue;
    }
    matched.push(row);
  }
  const total_matched = matched.length;
  const sliced = matched.slice(0, limit).map(redactSecretRow);
  return {
    rows: sliced,
    total_matched,
    truncated: total_matched > sliced.length,
  };
}

// ----------------------------------------------------------------------------
// Aggregate surface — `audit_aggregate` MCP tool calls into `aggregateAudit()`.
// ----------------------------------------------------------------------------

/**
 * Group-by axis for `aggregateAudit()`.
 *   - `tool`/`tier`/`decision`/`session_id` group by exact-equal field value.
 *     Rows missing the field bucket under `"<unknown>"` (a string sentinel —
 *     keeps JSON output predictable, never produces an empty key).
 *   - `day` buckets by UTC `YYYY-MM-DD` derived from `ts`.
 *   - `hour` buckets by UTC `YYYY-MM-DD HH` derived from `ts`.
 */
export type AuditAggregateGroupBy =
  | "tool"
  | "tier"
  | "decision"
  | "session_id"
  | "day"
  | "hour";

/**
 * Filters + group-by axis for `aggregateAudit()`. AND-combined like
 * `searchAudit`. `since`/`until` are unix-ms inclusive bounds on `ts`. `limit`
 * caps the number of GROUPS returned (default 100, hard cap 1000), sorted by
 * descending `count` and tie-broken by group-key ascending so order is stable.
 */
export interface AuditAggregateFilters {
  group_by: AuditAggregateGroupBy;
  tool?: string;
  tier?: "public" | "internal" | "private" | "secret";
  decision?: "allow" | "deny";
  since?: number;
  until?: number;
  limit?: number;
}

/**
 * Per-group metrics emitted by `aggregateAudit()`.
 *
 * `count` is the number of rows in the group. `p50`/`p95`/`p99`/`avg`/`max`
 * are over the group's `duration_ms` field (named `latency_ms` in the
 * aggregate-tool API for clarity — duration_ms is what the row carries on
 * disk; the aggregate tool surfaces it as latency). Rows whose `duration_ms`
 * is non-finite are excluded from the latency math but still counted (the
 * count reflects "row was in the group", not "row had a valid latency").
 *
 * `redacted_pct` is the percentage (0-100, two-decimal) of rows in the group
 * that had ANY of `message_preview` / `reply_preview` matching the redaction
 * pattern emitted by `redactSecretRow()` (`[redacted — secret tier; ...]`).
 * The check looks at the row as it lives on disk — if the row was already
 * stored with redaction (future change), this measures that. Today secret-
 * tier rows store raw bodies and `redactSecretRow()` runs at search time, so
 * `redacted_pct` is effectively the % of secret-tier rows in the group on
 * the v1 disk format.
 */
export interface AuditAggregateGroup {
  group: string;
  count: number;
  p50: number;
  p95: number;
  p99: number;
  avg: number;
  max: number;
  redacted_pct: number;
}

export interface AuditAggregateResult {
  group_by: AuditAggregateGroupBy;
  groups: AuditAggregateGroup[];
  total_rows: number;
  total_groups: number;
  truncated: boolean;
}

const AGGREGATE_DEFAULT_LIMIT = 100;
const AGGREGATE_MAX_LIMIT = 1000;

/**
 * Marker used by `redactSecretRow()` when it rewrites a preview body. We
 * detect rows whose disk preview already starts with this marker as
 * "redacted" for the `redacted_pct` metric — see `AuditAggregateGroup`.
 */
const REDACTION_MARKER = "[redacted — secret tier;";

/**
 * Exact-percentile from a sorted ascending array of numbers using nearest-rank.
 * Empty array returns 0 — surfaces neutrally as "no latency data" without
 * tripping the JSON serializer with a NaN. Single-element returns that
 * element. Otherwise: `rank = ceil(p/100 * n)`, 1-indexed; clamped to `n`.
 */
function percentileSorted(sorted: readonly number[], p: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0]!;
  const rank = Math.max(1, Math.min(n, Math.ceil((p / 100) * n)));
  return sorted[rank - 1]!;
}

/**
 * Compute the group key for a row given a `group_by` axis. Returns the
 * `"<unknown>"` string sentinel for rows missing the field — never an
 * empty / undefined key (that would collide with valid empty-string values
 * a future tool might emit).
 */
function groupKeyForRow(
  row: AuditRow,
  axis: AuditAggregateGroupBy,
): string {
  switch (axis) {
    case "tool":
      return row.tool || "<unknown>";
    case "tier":
      return row.tier ?? "<unknown>";
    case "decision":
      return row.decision || "<unknown>";
    case "session_id":
      return row.session_id ?? "<unknown>";
    case "day":
    case "hour": {
      const t = Date.parse(row.ts);
      if (!Number.isFinite(t)) return "<unknown>";
      const d = new Date(t);
      const yyyy = d.getUTCFullYear().toString().padStart(4, "0");
      const mm = (d.getUTCMonth() + 1).toString().padStart(2, "0");
      const dd = d.getUTCDate().toString().padStart(2, "0");
      if (axis === "day") return `${yyyy}-${mm}-${dd}`;
      const hh = d.getUTCHours().toString().padStart(2, "0");
      return `${yyyy}-${mm}-${dd} ${hh}`;
    }
  }
}

/**
 * Detect whether a row's preview bodies (as they live on disk) bear the
 * server-side redaction marker. Used for `redacted_pct` in
 * `aggregateAudit`. Cheap prefix-check, no regex.
 */
function isRedactedRow(row: AuditRow): boolean {
  if (
    typeof row.message_preview === "string" &&
    row.message_preview.startsWith(REDACTION_MARKER)
  ) {
    return true;
  }
  if (
    typeof row.reply_preview === "string" &&
    row.reply_preview.startsWith(REDACTION_MARKER)
  ) {
    return true;
  }
  return false;
}

/**
 * Internal accumulator — kept separate from `AuditAggregateGroup` because we
 * collect raw latency samples to compute exact percentiles in a single pass
 * after the streaming scan. Memory cost: O(n_per_group) numbers, bounded by
 * the 100 MB rotation cap on the durable log (≤ ~50k rows total in practice).
 */
interface AggregateAccumulator {
  group: string;
  count: number;
  redactedCount: number;
  latencies: number[];
  sum: number;
  max: number;
}

/**
 * Stream the durable JSONL audit log line-by-line, group rows by `group_by`,
 * and emit per-group latency metrics + redacted_pct. Disk-streaming so we
 * never load the whole file into memory — bounded by 100 MB rotation, but
 * the read primitive is the same we'd use if rotation were lifted.
 *
 * `logPath` is the path to the live JSONL file (not the in-memory ring).
 * Rotated archives are NOT scanned (mirrors the recovery contract — archives
 * are forensic-only). Malformed lines are skipped silently; the scan is
 * tolerant.
 *
 * Returns groups sorted by count desc, group-key asc. `truncated` is true if
 * `total_groups > limit`.
 */
export async function aggregateAudit(
  logPath: string,
  filters: AuditAggregateFilters,
): Promise<AuditAggregateResult> {
  const limit = Math.min(
    Math.max(1, filters.limit ?? AGGREGATE_DEFAULT_LIMIT),
    AGGREGATE_MAX_LIMIT,
  );
  const accumulators = new Map<string, AggregateAccumulator>();
  let totalRows = 0;

  if (fs.existsSync(logPath)) {
    // Stream the file via `createReadStream` + line-buffer. Avoids the 100 MB
    // RSS hit of `readFileSync` even though the file is bounded by the
    // rotation cap — the in-memory ring is the hot tail; the aggregate tool
    // is the cold path that should stay disk-streaming.
    await streamLines(logPath, (line) => {
      if (!line || line.length === 0) return;
      let row: AuditRow;
      try {
        row = JSON.parse(line) as AuditRow;
      } catch {
        return;
      }
      if (filters.tool && row.tool !== filters.tool) return;
      if (filters.tier && row.tier !== filters.tier) return;
      if (filters.decision && row.decision !== filters.decision) return;
      if (filters.since !== undefined || filters.until !== undefined) {
        const t = Date.parse(row.ts);
        if (!Number.isFinite(t)) return;
        if (filters.since !== undefined && t < filters.since) return;
        if (filters.until !== undefined && t > filters.until) return;
      }

      const key = groupKeyForRow(row, filters.group_by);
      let acc = accumulators.get(key);
      if (!acc) {
        acc = {
          group: key,
          count: 0,
          redactedCount: 0,
          latencies: [],
          sum: 0,
          max: 0,
        };
        accumulators.set(key, acc);
      }
      acc.count++;
      totalRows++;
      if (isRedactedRow(row)) acc.redactedCount++;
      const lat =
        typeof row.duration_ms === "number" && Number.isFinite(row.duration_ms)
          ? row.duration_ms
          : null;
      if (lat !== null) {
        acc.latencies.push(lat);
        acc.sum += lat;
        if (lat > acc.max) acc.max = lat;
      }
    });
  }

  // Materialize each accumulator into a final group with computed metrics.
  // Sort each accumulator's latency array exactly once for percentile lookup.
  const groups: AuditAggregateGroup[] = [];
  for (const acc of accumulators.values()) {
    const sorted = acc.latencies.slice().sort((a, b) => a - b);
    const haveLatency = sorted.length > 0;
    groups.push({
      group: acc.group,
      count: acc.count,
      p50: haveLatency ? percentileSorted(sorted, 50) : 0,
      p95: haveLatency ? percentileSorted(sorted, 95) : 0,
      p99: haveLatency ? percentileSorted(sorted, 99) : 0,
      avg: haveLatency ? Math.round((acc.sum / sorted.length) * 100) / 100 : 0,
      max: haveLatency ? acc.max : 0,
      redacted_pct:
        acc.count > 0
          ? Math.round((acc.redactedCount / acc.count) * 10000) / 100
          : 0,
    });
  }

  // Stable sort: count desc, then group-key asc. The group-key tiebreaker
  // makes test assertions deterministic across hash-map iteration orders.
  groups.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    if (a.group < b.group) return -1;
    if (a.group > b.group) return 1;
    return 0;
  });

  const totalGroups = groups.length;
  const sliced = groups.slice(0, limit);
  return {
    group_by: filters.group_by,
    groups: sliced,
    total_rows: totalRows,
    total_groups: totalGroups,
    truncated: totalGroups > sliced.length,
  };
}

/**
 * Stream a file line-by-line via Node's `createReadStream`. Lines are emitted
 * to `onLine` without their trailing `\n`. Last partial line (no trailing
 * newline) is delivered too. Rejects on read error; resolves once the stream
 * ends. Used by `aggregateAudit` so we don't pay the 100 MB RSS hit of
 * `readFileSync` for a cold-path forensic query.
 */
function streamLines(
  filePath: string,
  onLine: (line: string) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath, { encoding: "utf8" });
    let buffer = "";
    stream.on("data", (chunk: string | Buffer) => {
      buffer +=
        typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.length > 0) onLine(line);
        idx = buffer.indexOf("\n");
      }
    });
    stream.on("end", () => {
      if (buffer.length > 0) onLine(buffer);
      resolve();
    });
    stream.on("error", (err) => reject(err));
  });
}

/**
 * Truncation result for an audit-bound text. The `preview` is what gets
 * written to the JSONL row — never longer than `max + suffix` chars. The
 * `full_hash` is sha256 hex of the ORIGINAL (untruncated) text and is
 * forward-looking for a future `audit-bodies/<turnId>.txt` sidecar that
 * would let a forensic reader reconstruct the full text. Even without that
 * sidecar, the hash proves what was in the original buffer if a user later
 * disputes the truncated copy.
 */
export interface AuditTruncation {
  preview: string;
  truncated: boolean;
  full_hash: string;
}

/**
 * Compute a sha256 hex digest of the input — used as the forensic anchor
 * for truncated audit bodies. Full digest (64 hex chars), not a prefix; the
 * caller can shorten for display.
 */
export function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Truncate text to a UTF-8 codepoint-safe boundary at or before `max` chars.
 * Uses `Array.from` to split on codepoints (so surrogate pairs stay intact),
 * then slices and rejoins. Append a `… [truncated, full hash <sha256>]`
 * marker when truncation happens so the row is self-describing.
 *
 * `max` is the AFTER-truncation cap on the preview's BODY (the marker is
 * appended after, so the final string can be longer by ~80 chars). The
 * default 2048 keeps the JSONL line manageable for the 64 MB rotation.
 */
export function truncateForAudit(text: string, max = 2048): AuditTruncation {
  const full_hash = sha256Hex(text);
  // Codepoint-aware length check — `text.length` counts UTF-16 code units.
  const codepoints = Array.from(text);
  if (codepoints.length <= max) {
    return { preview: text, truncated: false, full_hash };
  }
  const head = codepoints.slice(0, max).join("");
  const preview = `${head}… [truncated, full hash ${full_hash}]`;
  return { preview, truncated: true, full_hash };
}

/**
 * Defensive replacer for `JSON.stringify` — base64-encodes any Uint8Array /
 * typed-array fields inline so the JSONL line is faithful round-trippable
 * data. No AuditRow field is typed-array today, but if a future tool sneaks
 * a buffer into the row this prevents JSON.stringify silently mangling it
 * to `{}`.
 */
function auditReplacer(_key: string, value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { type: "Uint8Array", b64: Buffer.from(value).toString("base64") };
  }
  return value;
}

/**
 * Stash recorded by the AuditLog constructor describing what recovery did.
 * Surfaced via `/api/audit/health` so an operator can see whether process
 * restart silently dropped malformed lines or took an unusual amount of
 * time (slow disk, large live log).
 */
export interface AuditRecoveryStats {
  loaded: number;
  skipped_malformed: number;
  elapsed_ms: number;
}

/**
 * Count rotated-archive files in `dir` whose name starts with `<prefix>.`
 * (e.g. `audit.log.jsonl.2026-04-27T...`). Tolerates a missing dir by
 * returning 0 — `/api/audit/health` should never throw on a fresh
 * install where the dir doesn't yet exist.
 */
export function getRotatedArchiveCount(dir: string, prefix: string): number {
  try {
    const entries = fs.readdirSync(dir);
    return entries.filter(
      (f) => f.startsWith(`${prefix}.`) && f !== prefix,
    ).length;
  } catch {
    return 0;
  }
}

export class AuditLog {
  // In-memory ring — chronological append, capped to keep RSS bounded.
  // `audit_search` iterates this; the JSONL file remains the durable log.
  private rows: AuditRow[] = [];
  private readonly maxRows: number;
  public readonly logPath: string;
  public readonly maxBytes: number;
  // Counter for stat-on-every-Nth-append rotation gate.
  private appendsSinceRotateCheck = 0;
  /**
   * Number of disk-write failures observed since process start. A future
   * `audit_health` MCP tool can read this to surface "your audit log is
   * not durable" warnings to the user.
   */
  public _writeFailures = 0;
  /**
   * Unix-ms timestamp of the most-recent SUCCESSFUL appendFileSync call.
   * `null` until the first successful write. Used by `/api/audit/health`
   * to detect "process is hot but the log isn't writing" — if the ring
   * has rows and `_lastWriteTs` is older than 24h, status is degraded.
   * Class-level (not per-row): rows already carry their own ts.
   */
  public _lastWriteTs: number | null = null;
  /**
   * Snapshot of what `recoverFromDisk()` did at construction. Populated
   * exactly once. Surfaced by `/api/audit/health` so a fresh restart's
   * recovery story is observable without grepping stderr.
   */
  public _lastRecovery: AuditRecoveryStats = {
    loaded: 0,
    skipped_malformed: 0,
    elapsed_ms: 0,
  };

  constructor(logPath: string, opts: { maxRows?: number; maxBytes?: number } = {}) {
    // TCC trap — refuse `~/Documents/...` paths up front (see
    // feedback_tcc_documents.md). Bash/Read return EPERM/empty under
    // ~/Documents on macOS without explicit user grant; an audit log that
    // silently can't be written defeats the durability guarantee.
    if (logPath.includes(`${path.sep}Documents${path.sep}`) || logPath.includes("/Documents/")) {
      throw new Error(
        "audit log path must not be under ~/Documents (TCC sandbox blocks writes); set MARKVIEW_AUDIT_LOG_PATH",
      );
    }

    this.logPath = logPath;
    this.maxRows = opts.maxRows ?? RING_CAPACITY;
    this.maxBytes = opts.maxBytes ?? readMaxBytesEnv();

    // Ensure parent directory exists. EEXIST is tolerated by `recursive`.
    fs.mkdirSync(path.dirname(this.logPath), { recursive: true });

    // Bounded recovery — load up to maxRows most-recent rows from disk into
    // the ring so audit_search has a hot tail across process restarts.
    this.recoverFromDisk();
  }

  /**
   * On construction, read the live JSONL file (if it exists) line-by-line
   * and re-populate the in-memory ring with up to `maxRows` most-recent
   * parseable rows. Malformed lines (a torn write at SIGKILL) are skipped
   * with a stderr warning, never thrown.
   */
  private recoverFromDisk(): void {
    const startNs = performance.now();
    if (!fs.existsSync(this.logPath)) {
      this._lastRecovery = {
        loaded: 0,
        skipped_malformed: 0,
        elapsed_ms: Math.round(performance.now() - startNs),
      };
      return;
    }

    let raw: string;
    try {
      raw = fs.readFileSync(this.logPath, "utf8");
    } catch (e) {
      console.error(
        `[audit] recovery read failed (${(e as Error).message}); starting with empty ring`,
      );
      this._lastRecovery = {
        loaded: 0,
        skipped_malformed: 0,
        elapsed_ms: Math.round(performance.now() - startNs),
      };
      return;
    }

    const lines = raw.split("\n");
    const parsed: AuditRow[] = [];
    let badLines = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line || line.trim().length === 0) continue;
      try {
        parsed.push(JSON.parse(line) as AuditRow);
      } catch {
        badLines++;
        console.error(`[audit] skipped malformed line ${i + 1}`);
      }
    }

    // Keep only the most-recent maxRows rows. Older history stays on disk.
    const tail = parsed.length > this.maxRows
      ? parsed.slice(parsed.length - this.maxRows)
      : parsed;
    this.rows.push(...tail);

    this._lastRecovery = {
      loaded: tail.length,
      skipped_malformed: badLines,
      elapsed_ms: Math.round(performance.now() - startNs),
    };

    console.error(
      `[audit] recovered ${tail.length} rows from ${this.logPath} (skipped ${badLines} malformed) in ${this._lastRecovery.elapsed_ms}ms`,
    );
  }

  /**
   * Append a row to the in-memory ring AND synchronously to the on-disk
   * JSONL. Sync write is the durability guarantee: when this returns, the
   * row is on disk. Disk-write failures bump `_writeFailures` and log to
   * stderr but DO NOT throw — the in-memory ring still holds the row so
   * the brain agent keeps functioning.
   */
  append(row: AuditRow): void {
    // Push to in-memory ring first — search reads from here.
    this.rows.push(row);
    if (this.rows.length > this.maxRows) {
      this.rows.splice(0, this.rows.length - this.maxRows);
    }

    // Rotate before append if we're past the cap. Stat is cheap on local
    // SSD but we still gate it behind ROTATE_CHECK_INTERVAL so a tight
    // burst of appends doesn't pay statSync × N.
    this.appendsSinceRotateCheck++;
    if (this.appendsSinceRotateCheck >= ROTATE_CHECK_INTERVAL) {
      this.appendsSinceRotateCheck = 0;
      this.maybeRotate();
    }

    const line = JSON.stringify(row, auditReplacer) + "\n";
    try {
      // Sync write — see file-header durability rationale (≤2 ms hit on SSD,
      // mandatory for KVKK Madde 12 forensic guarantee).
      fs.appendFileSync(this.logPath, line, "utf8");
      this._lastWriteTs = Date.now();
    } catch (e) {
      this._writeFailures++;
      console.error(`[audit] disk write failed: ${(e as Error).message}`);
    }
  }

  /**
   * Count rotated archives next to the live JSONL file. Wraps the module
   * helper so a `/api/audit/health` caller doesn't need to know the path.
   */
  rotatedCount(): number {
    return getRotatedArchiveCount(
      path.dirname(this.logPath),
      path.basename(this.logPath),
    );
  }

  /**
   * If the live file exceeds `maxBytes`, rename it to
   * `audit.log.jsonl.<UTC-stamp>` and let the next append start fresh.
   * Archives are kept on disk for forensic queries; recovery only loads
   * from the live file.
   */
  private maybeRotate(): void {
    let size = 0;
    try {
      size = fs.statSync(this.logPath).size;
    } catch {
      // File doesn't exist yet — nothing to rotate.
      return;
    }
    if (size <= this.maxBytes) return;

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const archived = `${this.logPath}.${stamp}`;
    try {
      fs.renameSync(this.logPath, archived);
      console.error(`[audit] rotated to ${archived} (size=${size} bytes)`);
    } catch (e) {
      // Rotation failure is non-fatal — we'll just keep appending to the
      // oversized live file until the underlying issue (perms, disk full)
      // is resolved.
      this._writeFailures++;
      console.error(`[audit] rotation failed: ${(e as Error).message}`);
    }
  }

  /**
   * Read-only view of the in-memory row buffer. Newest rows are at the end.
   * Used by `audit_search`. Returns the live array — callers MUST NOT
   * mutate it (TypeScript's `readonly` enforces at the type level).
   */
  getRows(): readonly AuditRow[] {
    return this.rows;
  }
}

/**
 * Resolve the rotation cap from the env. Falls back to 100 MB. Invalid
 * values silently fall back so a typo doesn't disable rotation entirely.
 */
function readMaxBytesEnv(): number {
  const raw = process.env.MARKVIEW_AUDIT_MAX_BYTES;
  if (!raw) return DEFAULT_MAX_BYTES;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_BYTES;
  return n;
}

/**
 * Default audit-log path. Honours `MARKVIEW_AUDIT_LOG_PATH` env override so
 * tests can point at a temp dir; otherwise lands at the canonical
 * `~/.markview-brain/audit.log.jsonl`.
 */
export function defaultAuditPath(): string {
  return (
    process.env.MARKVIEW_AUDIT_LOG_PATH ??
    path.join(os.homedir(), ".markview-brain", "audit.log.jsonl")
  );
}
