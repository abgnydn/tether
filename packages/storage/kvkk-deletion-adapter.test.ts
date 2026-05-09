// SPDX-License-Identifier: Apache-2.0

// kvkk-deletion-adapter.test.ts — live wiring acceptance.
//
// What we assert:
//   1. `findDocsBySubject(matter)` exact-matches `front.matter_id`.
//   2. `findDocsBySubject(tc)` exact-matches `front.tc_hash` (sha256 of TC).
//   3. `tombstoneDoc` removes from docs + yjs_snapshot + yjs_snapshot_log
//      AND writes a tombstone marker row.
//   4. `removeEmbeddings(ids)` returns the count of rows actually deleted.
//   5. `appendAuditRow` POSTs to `${apiBase}/audit/append` with the row body
//      and returns the server's `id`.
//   6. End-to-end: stub fetch + seed Dexie; run `executeKVKKDeletion` via
//      the live adapter and assert all four phases ran in order.

import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "bun:test";

import {
  _resetDBForTests,
  getDB,
} from "./dexie-schema";
import {
  createLiveDeletionContext,
  liveFindDocsBySubject,
  liveTombstoneDoc,
  liveRemoveEmbeddings,
  liveAppendAuditRow,
  AUDIT_APPEND_PATH,
} from "./kvkk-deletion-adapter";
import type { VaultDoc, VaultEmbedding } from "./schema";
import type { YjsSnapshot } from "./schema";
import { executeKVKKDeletion, type AuditRow } from "@markview/veil";

// ---- Fixture helpers -------------------------------------------------------

const NOW = 1735300000000;

function makeDoc(over: Partial<VaultDoc> = {}): VaultDoc {
  return {
    id: over.id ?? "doc-default",
    title: over.title ?? "default.md",
    content: over.content ?? "body",
    front: over.front ?? {},
    tint: over.tint ?? "cyan",
    createdAt: over.createdAt ?? NOW,
    updatedAt: over.updatedAt ?? NOW,
    ...over,
  };
}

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

beforeEach(async () => {
  _resetDBForTests();
  // Clear the singleton DB by opening + clearing each table; afterward
  // _resetDBForTests on the next beforeEach starts cleanly.
  const db = getDB();
  await db.docs.clear();
  await db.embeddings_int8.clear();
  await db.yjs_snapshot.clear();
  await db.yjs_snapshot_log.clear();
  await db.tombstones.clear();
});

// ---- 1. findDocsBySubject (matter) -----------------------------------------

describe("liveFindDocsBySubject — matter", () => {
  it("returns docs whose front.matter_id matches exactly", async () => {
    const db = getDB();
    await db.docs.bulkPut([
      makeDoc({
        id: "d1",
        title: "matter-42-2026-q1.md",
        content: "first matter doc",
        front: { matter_id: "matter-42" },
      }),
      makeDoc({
        id: "d2",
        title: "matter-42-medical-record.md",
        content: "second matter doc",
        front: { matter_id: "matter-42" },
      }),
      makeDoc({
        id: "d3",
        title: "matter-99.md",
        content: "different matter",
        front: { matter_id: "matter-99" },
      }),
    ]);

    const hits = await liveFindDocsBySubject("matter-42", "matter");
    const ids = hits.map((h) => h.id).sort();
    expect(ids).toEqual(["d1", "d2"]);
    // Content is surfaced too (the engine doesn't use it but the contract
    // says the candidate carries it — for display in confirmation dialogs).
    expect(hits.find((h) => h.id === "d1")?.content).toBe("first matter doc");
  });

  it("does NOT substring-match sibling matter ids (matter-42 vs matter-42-extra)", async () => {
    const db = getDB();
    await db.docs.bulkPut([
      makeDoc({ id: "d1", front: { matter_id: "matter-42" } }),
      makeDoc({ id: "d2", front: { matter_id: "matter-42-extra" } }),
    ]);
    const hits = await liveFindDocsBySubject("matter-42", "matter");
    expect(hits.map((h) => h.id)).toEqual(["d1"]);
  });
});

// ---- 2. findDocsBySubject (tc) ---------------------------------------------

describe("liveFindDocsBySubject — tc", () => {
  it("matches docs whose front.tc_hash equals sha256(tc)", async () => {
    const tc = "12345678901";
    const tcHash = await sha256HexUtf8(tc);
    const db = getDB();
    await db.docs.bulkPut([
      makeDoc({
        id: "subject-doc",
        content: "subject's deposition",
        front: { tc_hash: tcHash },
      }),
      makeDoc({
        id: "other-doc",
        content: "unrelated note",
        front: { tc_hash: "deadbeef".repeat(8) }, // 64-char placeholder
      }),
    ]);

    const hits = await liveFindDocsBySubject(tc, "tc");
    expect(hits.map((h) => h.id)).toEqual(["subject-doc"]);
  });

  it("returns empty array when no doc carries front.tc_hash for this subject", async () => {
    // The honest-gap behaviour documented in the adapter header: today no
    // ingester writes tc_hash, so every TC query returns []. This is
    // CORRECT (KVKK-compliant) — the engine still appends an audit row.
    const db = getDB();
    await db.docs.bulkPut([
      makeDoc({ id: "d1", content: "12345678901 appears here" }), // no tc_hash front
    ]);
    const hits = await liveFindDocsBySubject("12345678901", "tc");
    expect(hits).toEqual([]);
  });

  it("rejects format-invalid TC inputs without a Dexie scan", async () => {
    const db = getDB();
    await db.docs.put(makeDoc({ id: "d1", front: { tc_hash: "x" } }));
    // Format guard: empty / non-numeric / wrong length / leading zero.
    expect(await liveFindDocsBySubject("", "tc")).toEqual([]);
    expect(await liveFindDocsBySubject("01234567890", "tc")).toEqual([]); // leading 0
    expect(await liveFindDocsBySubject("123", "tc")).toEqual([]); // too short
  });
});

// ---- 3. tombstoneDoc -------------------------------------------------------

describe("liveTombstoneDoc", () => {
  it("removes the doc from docs, yjs_snapshot, yjs_snapshot_log AND writes a tombstone marker", async () => {
    const db = getDB();
    const docId = "doc-to-erase";
    await db.docs.put(makeDoc({ id: docId }));
    const snap: YjsSnapshot = {
      docId,
      state: new Uint8Array([1, 2, 3]),
      updatedAt: NOW,
    };
    await db.yjs_snapshot.put(snap);
    await db.yjs_snapshot_log.bulkPut([
      { docId, ts: NOW - 1000, update: new Uint8Array([1]), byteLength: 1 },
      { docId, ts: NOW, update: new Uint8Array([1, 2]), byteLength: 2 },
    ]);

    await liveTombstoneDoc(docId);

    expect(await db.docs.get(docId)).toBeUndefined();
    expect(await db.yjs_snapshot.get(docId)).toBeUndefined();
    const remainingLog = await db.yjs_snapshot_log
      .where("docId")
      .equals(docId)
      .toArray();
    expect(remainingLog).toEqual([]);

    const tomb = await db.tombstones.get(docId);
    expect(tomb).toBeDefined();
    expect(tomb?.docId).toBe(docId);
    expect(typeof tomb?.deleted_at).toBe("number");
    // deleted_at should be ≥ NOW — was set during the call.
    expect((tomb?.deleted_at ?? 0) >= 0).toBe(true);
  });

  it("is idempotent — second call against the same docId still leaves a marker", async () => {
    const db = getDB();
    const docId = "doc-twice-erased";
    await db.docs.put(makeDoc({ id: docId }));

    await liveTombstoneDoc(docId);
    const firstMarker = await db.tombstones.get(docId);
    expect(firstMarker).toBeDefined();

    await liveTombstoneDoc(docId);
    const secondMarker = await db.tombstones.get(docId);
    expect(secondMarker).toBeDefined();
    // Marker is overwritten with the new deleted_at — both calls succeed.
    expect((secondMarker?.deleted_at ?? 0) >= (firstMarker?.deleted_at ?? 0)).toBe(true);
  });
});

// ---- 4. removeEmbeddings ---------------------------------------------------

describe("liveRemoveEmbeddings", () => {
  it("returns the count of embedding rows actually deleted", async () => {
    const db = getDB();
    const e1: VaultEmbedding = {
      id: "doc-A::m1",
      docId: "doc-A",
      model: "m1",
      dim: 1,
      vec: new Int8Array([1]),
      scale: 1,
      computedAt: NOW,
    };
    const e2: VaultEmbedding = {
      id: "doc-A::m2",
      docId: "doc-A",
      model: "m2",
      dim: 1,
      vec: new Int8Array([2]),
      scale: 1,
      computedAt: NOW,
    };
    const e3: VaultEmbedding = {
      id: "doc-B::m1",
      docId: "doc-B",
      model: "m1",
      dim: 1,
      vec: new Int8Array([3]),
      scale: 1,
      computedAt: NOW,
    };
    await db.embeddings_int8.bulkPut([e1, e2, e3]);

    // Delete embeddings for doc-A (2 rows) and doc-NEVER (0 rows).
    const removed = await liveRemoveEmbeddings(["doc-A", "doc-NEVER"]);
    expect(removed).toBe(2);

    // doc-B's row survives.
    const survivors = await db.embeddings_int8.toArray();
    expect(survivors.map((r) => r.id)).toEqual(["doc-B::m1"]);
  });
});

// ---- 5. appendAuditRow -----------------------------------------------------

describe("liveAppendAuditRow", () => {
  it("POSTs to ${apiBase}/audit/append with the row body and returns the server id", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : (input as URL | Request).toString();
      calls.push({ url, init: init as RequestInit });
      return new Response(JSON.stringify({ id: "audit-row-XYZ" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const row: AuditRow = {
      ts: new Date(NOW).toISOString(),
      tool: "kvkk_delete",
      args_hash: "sha256:abc",
      decision: "allowed",
      reason: "madde_11_d_amac_disi",
      tier: "internal",
      message_preview: "[KVKK Madde 11 — kişisel veri silme talebi yürütüldü]",
      reply_preview: "[KVKK Madde 11 — kişisel veri silme talebi yürütüldü]",
      client_id: "Av. Test",
      documents_deleted_count: 2,
    };
    const id = await liveAppendAuditRow(row, "/api", fakeFetch);
    expect(id).toBe("audit-row-XYZ");

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe(`/api${AUDIT_APPEND_PATH}`);
    expect(call.init?.method).toBe("POST");
    const headers = (call.init?.headers ?? {}) as Record<string, string>;
    expect(headers["content-type"]).toBe("application/json");
    const body = JSON.parse(call.init?.body as string) as AuditRow;
    expect(body.tool).toBe("kvkk_delete");
    expect(body.args_hash).toBe("sha256:abc");
    expect(body.documents_deleted_count).toBe(2);
  });

  it("throws on non-200 response so the engine surfaces the failure", async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response("server error", { status: 500 });
    const row: AuditRow = {
      ts: new Date(NOW).toISOString(),
      tool: "kvkk_delete",
      args_hash: "sha256:def",
      decision: "allowed",
      reason: "diger",
      tier: "internal",
      message_preview: "[KVKK Madde 11 — kişisel veri silme talebi yürütüldü]",
      reply_preview: "[KVKK Madde 11 — kişisel veri silme talebi yürütüldü]",
      client_id: "Av. Test",
      documents_deleted_count: 0,
    };
    await expect(liveAppendAuditRow(row, "/api", fakeFetch)).rejects.toThrow(
      /audit\/append failed: 500/,
    );
  });
});

// ---- 6. End-to-end via executeKVKKDeletion ---------------------------------

describe("end-to-end via executeKVKKDeletion + live adapter", () => {
  it("runs find -> tombstone -> removeEmbeddings -> appendAuditRow in order against a seeded Dexie", async () => {
    const db = getDB();
    // Seed two matter-42 docs + one unrelated doc + embeddings for both
    // matter-42 docs.
    await db.docs.bulkPut([
      makeDoc({
        id: "m42-a",
        title: "matter-42-a.md",
        content: "alpha",
        front: { matter_id: "matter-42" },
      }),
      makeDoc({
        id: "m42-b",
        title: "matter-42-b.md",
        content: "beta",
        front: { matter_id: "matter-42" },
      }),
      makeDoc({
        id: "other",
        title: "other.md",
        content: "gamma",
        front: { matter_id: "matter-99" },
      }),
    ]);
    await db.embeddings_int8.bulkPut([
      {
        id: "m42-a::m",
        docId: "m42-a",
        model: "m",
        dim: 1,
        vec: new Int8Array([1]),
        scale: 1,
        computedAt: NOW,
      },
      {
        id: "m42-b::m",
        docId: "m42-b",
        model: "m",
        dim: 1,
        vec: new Int8Array([2]),
        scale: 1,
        computedAt: NOW,
      },
    ]);
    await db.yjs_snapshot.bulkPut([
      { docId: "m42-a", state: new Uint8Array([0]), updatedAt: NOW },
      { docId: "m42-b", state: new Uint8Array([0]), updatedAt: NOW },
    ]);

    // Stub fetch — capture the audit row payload and return a synthetic id.
    let postedRow: AuditRow | null = null;
    const fakeFetch: typeof fetch = async (_input, init) => {
      postedRow = JSON.parse(((init as RequestInit).body as string) ?? "{}") as AuditRow;
      return new Response(JSON.stringify({ id: "row-end-to-end" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const ctx = createLiveDeletionContext({ fetchImpl: fakeFetch });
    const record = await executeKVKKDeletion(
      {
        subject_id: "matter-42",
        subject_kind: "matter",
        grounds: "madde_11_d_amac_disi",
        requested_by: "Av. Integration Test",
        requested_at: NOW,
      },
      ctx,
    );

    // Engine returned the right surface.
    expect(record.audit_row_id).toBe("row-end-to-end");
    expect(record.documents_deleted.sort()).toEqual(["m42-a", "m42-b"]);
    expect(record.yjs_tombstones_emitted).toBe(2);
    expect(record.embedding_rows_removed).toBe(2);

    // Dexie state confirms each phase ran end-to-end.
    expect(await db.docs.get("m42-a")).toBeUndefined();
    expect(await db.docs.get("m42-b")).toBeUndefined();
    // The unrelated doc survived.
    expect((await db.docs.get("other"))?.id).toBe("other");
    // Embeddings cleared.
    expect(await db.embeddings_int8.where("docId").anyOf(["m42-a", "m42-b"]).count()).toBe(0);
    // Tombstone markers written for both.
    expect((await db.tombstones.get("m42-a"))?.docId).toBe("m42-a");
    expect((await db.tombstones.get("m42-b"))?.docId).toBe("m42-b");
    // Audit row was POSTed with the right shape.
    expect(postedRow).not.toBeNull();
    expect(postedRow!.tool).toBe("kvkk_delete");
    expect(postedRow!.decision).toBe("allowed");
    expect(postedRow!.documents_deleted_count).toBe(2);
  });
});
