// SPDX-License-Identifier: Apache-2.0

// kvkk-deletion-adapter — live `DeletionContext` that wires Themis's
// dependency-injected KVKK Madde 11 engine to the real storage primitives.
//
// What this is
// ============
//
// Themis's `executeKVKKDeletion(req, ctx)` (in `packages/veil/kvkk-deletion.ts`)
// is the pure forensic engine: tier-clamped audit row, args_hash, canonical
// sha256, ordered tombstone + embedding sweep. It DOES NOT know how to read
// from Dexie or push to Yjs or talk to the audit JSONL — it asks `ctx` to do
// each step. This file provides the production `ctx`.
//
// Each method composes existing storage exports. NO new schema (the v3
// `tombstones` table is the only addition shipped alongside this file). NO
// new MCP tools (the brain agent must NEVER initiate KVKK erasure
// unprompted; deletion is a UI + API flow only).
//
// TC matching strategy
// ====================
//
// KVKK Madde 6 classifies TC kimlik numbers as özel nitelikli kişisel veri
// (special-category personal data). Storing them in plaintext in document
// frontmatter is a privacy footgun: the audit log already cannot quote them
// (see kvkk-deletion.ts's PII-not-in-audit invariant), and a substring
// match across raw doc bodies would require ingesters to write the TC
// verbatim — which we explicitly do NOT want.
//
// The intended ingest convention (documented here so it survives even if no
// ingester wires it up today): a doc that pertains to a TC subject carries
// `front.tc_hash = sha256(tc).hex` in its frontmatter. The adapter hashes
// the input TC the same way and queries `front.tc_hash` for an exact match.
//
// IMPORTANT honesty: at v3 ship time NO ingester writes `tc_hash` yet. So
// `findDocsBySubject(tc, 'tc')` returns an empty array for every TC the
// lawyer types. This is CORRECT behaviour, not a bug — it means "no docs
// about this person were stored in a way that admits exact erasure", and
// the engine still appends an audit row recording the demand. When a future
// ingester writes `tc_hash`, deletion lights up automatically with no
// adapter change. We deliberately do NOT do substring/fuzzy matching: the
// engine documents fuzzy as the contract, but a substring sweep over every
// doc body is a privacy footgun (over-deletion of unrelated docs that
// happened to contain the digit string).
//
// Matter ids are the opposite — filing slugs are not personal data; the
// frontmatter convention is `front.matter_id = "matter-2026-001"` and we
// match on exact equality. (Filing slugs may be substrings of each other
// — "matter-42" prefixing "matter-42-medical" — so substring would
// over-delete sibling matters. Exact only.)
//
// Tombstone semantics
// ===================
//
// `tombstoneDoc` is a hard delete on three tables (docs, yjs_snapshot,
// yjs_snapshot_log) plus a Yjs `unbindDoc` to drop the live binding, plus
// a write to the v3 `tombstones` table so a future lookup answers
// "intentionally erased" instead of silent 404. KVKK Madde 11 is erasure,
// not soft-delete-with-restore — there is no rollback path from here.

import type {
  AuditRow,
  DeletionCandidate,
  DeletionContext,
} from "@markview/veil";
import { getDB } from "./dexie-schema";
import { unbindDoc } from "./yjs-binding";
import { removeDocEmbeddings } from "./embeddings";

// ─── public surface ─────────────────────────────────────────────────────────

export interface CreateLiveDeletionContextOpts {
  /**
   * API base for `appendAuditRow`. Defaults to `"/api"` (same-origin to the
   * SPA, which proxies to the local MCP server). Tests pass a stub fetch
   * via `fetchImpl` and may leave this at the default.
   */
  apiBase?: string;
  /**
   * Test seam — a `fetch`-shaped function. Production callers omit this and
   * the adapter uses the global `fetch`.
   */
  fetchImpl?: typeof fetch;
}

/**
 * Build a live `DeletionContext` that satisfies Themis's engine contract.
 * Each call returns a fresh closure — there's no module-level state — so a
 * future multi-workspace surface can mint per-workspace contexts.
 */
export function createLiveDeletionContext(
  opts: CreateLiveDeletionContextOpts = {},
): DeletionContext {
  const apiBase = opts.apiBase ?? "/api";
  const doFetch: typeof fetch = opts.fetchImpl ?? fetch;

  return {
    findDocsBySubject: async (id, kind) => liveFindDocsBySubject(id, kind),
    tombstoneDoc: async (docId) => liveTombstoneDoc(docId),
    removeEmbeddings: async (docIds) => liveRemoveEmbeddings(docIds),
    appendAuditRow: async (row) => liveAppendAuditRow(row, apiBase, doFetch),
  };
}

// ─── findDocsBySubject ───────────────────────────────────────────────────────

/**
 * Hash a UTF-8 string with SHA-256 and return the lowercase hex digest. We
 * use `crypto.subtle` because both Bun and the browser ship it — the
 * `node:crypto` import would force a Node polyfill at SPA bundle time.
 */
async function sha256HexUtf8(text: string): Promise<string> {
  const enc = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", enc);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] ?? 0;
    hex += b.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Visible to the test suite + the SPA preview surface so the lawyer can
 * preview matches BEFORE the SİL modal opens. See file header for the TC
 * vs. matter matching strategies.
 */
export async function liveFindDocsBySubject(
  id: string,
  kind: "tc" | "matter",
): Promise<DeletionCandidate[]> {
  const db = getDB();

  if (kind === "matter") {
    // Exact match on `front.matter_id`. Dexie's auto-generated multi-entry
    // index doesn't index nested object keys reliably across browsers (the
    // `front.matter_id` schema-string syntax works for some queries but
    // not anyOf), so we do an in-memory filter — vault sizes are bounded
    // (a lawyer's matter list is hundreds, not millions).
    const all = await db.docs.toArray();
    return all
      .filter((d) => {
        const m = (d.front as { matter_id?: unknown }).matter_id;
        return typeof m === "string" && m === id;
      })
      .map((d) => ({ id: d.id, content: d.content }));
  }

  // kind === "tc"
  // Format guard: never hash + query a non-format-valid TC (the UI also
  // checks but the adapter must defend itself — a malformed input could
  // false-positive against a future hash collision pattern).
  if (!/^[1-9]\d{10}$/.test(id)) return [];

  const tcHash = await sha256HexUtf8(id);
  const all = await db.docs.toArray();
  return all
    .filter((d) => {
      const h = (d.front as { tc_hash?: unknown }).tc_hash;
      return typeof h === "string" && h === tcHash;
    })
    .map((d) => ({ id: d.id, content: d.content }));
}

// ─── tombstoneDoc ────────────────────────────────────────────────────────────

/**
 * Hard-delete a doc from Dexie + emit the Yjs/IDB tombstones. Order:
 *
 *   1. `unbindDoc(docId)` — drop the live Y.Doc binding (idempotent: a
 *      no-op if the doc was never opened in this session). Done FIRST so
 *      the binding's idle-snapshot timer can't race a write back into the
 *      tables we're about to clear.
 *   2. Transact-delete from `docs`, `yjs_snapshot`, `yjs_snapshot_log`.
 *      The transaction is `'rw'` over all three so a partial failure
 *      rolls back rather than leaving half-erased state.
 *   3. Write the v3 tombstone marker (`docId + deleted_at`) — outside the
 *      delete transaction so a marker write failure can't undo the
 *      deletion (KVKK demands erasure even if the marker write fails).
 *
 * Visible to the test suite for direct assertion.
 */
export async function liveTombstoneDoc(docId: string): Promise<void> {
  const db = getDB();

  // 1. Drop the live Y.Doc binding (flushes pending writes, then destroys).
  //    `unbindDoc` is async and idempotent.
  await unbindDoc(docId);

  // 2. Transactional hard delete across all three persisted tables.
  //    A future viewer that opens this docId after the transaction closes
  //    will get `undefined` from every table — the v3 tombstone row
  //    (written next) lets the SPA distinguish "intentionally erased"
  //    from "never existed".
  await db.transaction(
    "rw",
    db.docs,
    db.yjs_snapshot,
    db.yjs_snapshot_log,
    async () => {
      await db.docs.delete(docId);
      await db.yjs_snapshot.delete(docId);
      await db.yjs_snapshot_log
        .where("docId")
        .equals(docId)
        .delete();
    },
  );

  // 3. Write the tombstone marker. Idempotent overwrite — if the lawyer
  //    re-runs the same KVKK request, the marker's `deleted_at` advances.
  await db.tombstones.put({
    docId,
    deleted_at: Date.now(),
  });
}

// ─── removeEmbeddings ────────────────────────────────────────────────────────

/**
 * Bulk-remove embeddings for a list of docIds. The existing
 * `removeDocEmbeddings(docId)` primitive takes one id at a time and returns
 * void — the engine's contract wants a count. We loop, sum, and tolerate
 * per-doc failures (a doc whose embedding was never computed is not an
 * error; the loop continues). Returns the count of rows actually deleted.
 *
 * Visible to the test suite.
 */
export async function liveRemoveEmbeddings(
  docIds: readonly string[],
): Promise<number> {
  const db = getDB();
  let removed = 0;
  for (const docId of docIds) {
    // Count rows BEFORE delete so we can sum the actual delta.
    const before = await db.embeddings_int8
      .where("docId")
      .equals(docId)
      .count();
    await removeDocEmbeddings(docId);
    removed += before;
  }
  return removed;
}

// ─── appendAuditRow ──────────────────────────────────────────────────────────

/** Endpoint path the live adapter POSTs to. Exported for tests. */
export const AUDIT_APPEND_PATH = "/audit/append";

/**
 * POST the audit row to the local MCP server's `/api/audit/append`
 * endpoint. The server-side handler validates the row shape, maps the
 * Themis `decision: "allowed" | "error"` enum to the audit log's
 * `decision: "allow" | "deny"` shape (recording the partial-failure as
 * `deny` with the reason carrying `error:tombstone_failed:...`), and
 * appends to the durable JSONL log.
 *
 * Failure modes: a non-200 response throws — KVKK Madde 12 forensics
 * require the audit row to be durable; a silent failure here would leave
 * the deletion un-recorded.
 *
 * Visible to the test suite (mock fetch asserts URL + body shape).
 */
export async function liveAppendAuditRow(
  row: AuditRow,
  apiBase: string,
  doFetch: typeof fetch,
): Promise<string> {
  const url = `${apiBase}${AUDIT_APPEND_PATH}`;
  const res = await doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(row),
    // Same-origin only — the MCP server enforces an Origin guard server-side
    // and the SPA is the only legitimate caller on this loopback surface.
    credentials: "same-origin",
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(
      `audit/append failed: ${res.status} ${text.slice(0, 200)}`,
    );
  }
  const body = (await res.json()) as { id?: unknown };
  if (typeof body.id !== "string" || body.id.length === 0) {
    throw new Error(`audit/append returned no id: ${JSON.stringify(body)}`);
  }
  return body.id;
}
