// SPDX-License-Identifier: Apache-2.0

// Acceptance test for the storage stream — create DB, insert a VaultDoc,
// query it back, assert shape. Runs under `bun test`.
//
// Bun ships fake-indexeddb compatibility via the `fake-indexeddb/auto` import
// (it monkey-patches the global `indexedDB`/`IDBKeyRange`). Dexie picks them
// up at construction time, so the import has to come BEFORE we touch dexie.

import 'fake-indexeddb/auto';
import { describe, it, expect, afterEach } from 'bun:test';
import Dexie from 'dexie';

import {
  openNamedDB,
  _resetDBForTests,
  DB_NAME,
  DB_VERSION,
} from './dexie-schema';
import { appendSnapshotLog, LOG_LIMIT } from './yjs-binding';
import type { VaultDoc } from './schema';

afterEach(() => {
  _resetDBForTests();
});

describe('MarkviewDB current schema', () => {
  it('exposes the canonical 10 tables (v1 8 + yjs_snapshot_log + tombstones)', () => {
    const db = openNamedDB(`${DB_NAME}-test-tables-${Date.now()}`);
    const names = db.tables.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        'adjacency_cache',
        'docs',
        'edges',
        'embeddings_int8',
        'model_shards',
        'tfidf_postings',
        'tfidf_vocab',
        'tombstones',
        'yjs_snapshot',
        'yjs_snapshot_log',
      ].sort(),
    );
    db.close();
  });

  it('versions at DB_VERSION (v3 = 3)', () => {
    const db = openNamedDB(`${DB_NAME}-test-version-${Date.now()}`);
    expect(db.verno).toBe(DB_VERSION);
    expect(DB_VERSION).toBe(3);
    db.close();
  });

  it('round-trips a VaultDoc with frontmatter', async () => {
    const db = openNamedDB(`${DB_NAME}-test-doc-${Date.now()}`);
    const doc: VaultDoc = {
      id: 'doc-abc',
      title: 'welcome.md',
      content: '# Welcome\n\nbody',
      front: {
        title: 'welcome',
        type: 'note',
        tags: ['intro', 'demo'],
        permalink: 'welcome',
        sensitivity: 'internal',
        created: '2026-04-26',
      },
      tint: 'cyan',
      createdAt: 1714111111111,
      updatedAt: 1714111111111,
      bytes: 16,
    };
    await db.docs.put(doc);

    const loaded = await db.docs.get('doc-abc');
    expect(loaded).toBeDefined();
    expect(loaded?.id).toBe('doc-abc');
    expect(loaded?.title).toBe('welcome.md');
    expect(loaded?.content).toBe('# Welcome\n\nbody');
    expect(loaded?.front.sensitivity).toBe('internal');
    expect(loaded?.front.tags).toEqual(['intro', 'demo']);
    expect(loaded?.tint).toBe('cyan');
    expect(loaded?.bytes).toBe(16);
    db.close();
  });

  it('indexes sensitivity for tier-filtered listing', async () => {
    const db = openNamedDB(`${DB_NAME}-test-sens-${Date.now()}`);
    const now = Date.now();
    const docs: VaultDoc[] = [
      {
        id: 'a',
        title: 'a.md',
        content: '',
        front: { sensitivity: 'public' },
        tint: 'cyan',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'b',
        title: 'b.md',
        content: '',
        front: { sensitivity: 'secret' },
        tint: 'violet',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'c',
        title: 'c.md',
        content: '',
        front: { sensitivity: 'public' },
        tint: 'amber',
        createdAt: now,
        updatedAt: now,
      },
    ];
    await db.docs.bulkPut(docs);

    const publics = await db.docs
      .where('front.sensitivity')
      .equals('public')
      .toArray();
    expect(publics.map((d) => d.id).sort()).toEqual(['a', 'c']);

    const secrets = await db.docs
      .where('front.sensitivity')
      .equals('secret')
      .toArray();
    expect(secrets.map((d) => d.id)).toEqual(['b']);
    db.close();
  });

  it('persists int8 embeddings as Int8Array view', async () => {
    const db = openNamedDB(`${DB_NAME}-test-emb-${Date.now()}`);
    const vec = new Int8Array([1, -2, 3, 127, -127]);
    await db.embeddings_int8.put({
      id: 'doc-1::e5-small',
      docId: 'doc-1',
      model: 'multilingual-e5-small',
      dim: 5,
      vec,
      scale: 0.42,
      computedAt: Date.now(),
    });
    const got = await db.embeddings_int8.get('doc-1::e5-small');
    expect(got).toBeDefined();
    expect(got?.dim).toBe(5);
    expect(got?.scale).toBe(0.42);
    expect(Array.from(got?.vec ?? [])).toEqual([1, -2, 3, 127, -127]);
    db.close();
  });

  it('compound [docId+model] lookup works', async () => {
    const db = openNamedDB(`${DB_NAME}-test-compound-${Date.now()}`);
    const e1 = {
      id: 'doc-1::a',
      docId: 'doc-1',
      model: 'a',
      dim: 1,
      vec: new Int8Array([1]),
      scale: 1,
      computedAt: 1,
    };
    const e2 = {
      id: 'doc-1::b',
      docId: 'doc-1',
      model: 'b',
      dim: 1,
      vec: new Int8Array([2]),
      scale: 1,
      computedAt: 2,
    };
    await db.embeddings_int8.bulkPut([e1, e2]);
    const found = await db.embeddings_int8
      .where('[docId+model]')
      .equals(['doc-1', 'b'])
      .toArray();
    expect(found.length).toBe(1);
    expect(found[0]?.id).toBe('doc-1::b');
    db.close();
  });
});

// ─── v2 migration + retention ──────────────────────────────────────────────
//
// These tests target the schema change shipped at DB_VERSION=2: the new
// `yjs_snapshot_log` table for persistent history. Two specs:
//
//   1. Migration safety — open a fresh DB declared at v1, close it, then
//      reopen with the v2 (current) schema and confirm both the old tables
//      and the new `yjs_snapshot_log` table are queryable. fake-indexeddb's
//      persistence across opens of the same db name is what makes this work.
//
//   2. Retention — append > LOG_LIMIT entries via `appendSnapshotLog` and
//      confirm the trim keeps exactly LOG_LIMIT rows, with the oldest by
//      `ts` being the ones removed.

describe('MarkviewDB v1 → current migration', () => {
  it('migrates a v1 DB forward without losing pre-existing data', async () => {
    const dbName = `${DB_NAME}-migration-${Date.now()}`;

    // 1. Seed a v1 DB with the v1 schema only — declare it inline so we
    //    don't need a frozen-in-time copy of MarkviewDB.
    const v1 = new Dexie(dbName);
    v1.version(1).stores({
      docs:
        'id, title, updatedAt, createdAt, ' +
        'front.sensitivity, front.type, front.slot, ' +
        '*front.tags',
      embeddings_int8:
        'id, docId, model, computedAt, [docId+model]',
      tfidf_postings: 'id, term, docId, [term+docId]',
      tfidf_vocab: 'term, df, idf',
      edges: 'id, a, b, kind, w, computedAt, [a+kind], [b+kind]',
      adjacency_cache: 'id, docId, k, computedAt, [docId+k]',
      yjs_snapshot: 'docId, updatedAt',
      model_shards: 'id, model, [model+shard]',
    });
    await v1.open();
    expect(v1.verno).toBe(1);
    // Insert a doc so we can confirm it survives the migration.
    await v1.table('docs').put({
      id: 'pre-migration',
      title: 'pre.md',
      content: 'hello',
      front: {},
      tint: 'cyan',
      createdAt: 1,
      updatedAt: 1,
    });
    v1.close();

    // 2. Reopen the SAME db name via the current MarkviewDB schema.
    const v2 = openNamedDB(dbName);
    await v2.open();
    expect(v2.verno).toBe(DB_VERSION);

    // 3. Confirm pre-existing v1 row survived.
    const survivor = await v2.docs.get('pre-migration');
    expect(survivor).toBeDefined();
    expect(survivor?.title).toBe('pre.md');

    // 4. Confirm the new yjs_snapshot_log table exists and is queryable.
    const logTable = v2.tables.find((t) => t.name === 'yjs_snapshot_log');
    expect(logTable).toBeDefined();
    const empty = await v2.yjs_snapshot_log.toArray();
    expect(empty).toEqual([]);

    // 5. Round-trip a row through the new table to prove the [docId+ts]
    //    composite pk and the docId/ts indices wired correctly.
    const update = new Uint8Array([1, 2, 3, 4]);
    await v2.yjs_snapshot_log.put({
      docId: 'doc-X',
      ts: 1000,
      update,
      byteLength: update.byteLength,
    });
    const found = await v2.yjs_snapshot_log
      .where('docId')
      .equals('doc-X')
      .toArray();
    expect(found.length).toBe(1);
    expect(found[0]?.ts).toBe(1000);
    expect(Array.from(found[0]?.update ?? [])).toEqual([1, 2, 3, 4]);

    v2.close();
  });
});

describe('appendSnapshotLog retention', () => {
  it('caps the log at LOG_LIMIT entries per docId, dropping oldest ts', async () => {
    // appendSnapshotLog hits the singleton DB via getDB(); afterEach above
    // calls _resetDBForTests() so each test starts fresh.
    const docId = `retention-test-${Date.now()}`;
    const N = LOG_LIMIT + 6; // 70 if LOG_LIMIT=64

    // Append N entries with strictly increasing ts so we know which ones
    // should be retained vs trimmed. Use a tight loop — the trim runs after
    // every append, but only the FINAL state matters for the assertion.
    for (let i = 0; i < N; i++) {
      const update = new Uint8Array([i & 0xff]);
      await appendSnapshotLog(docId, 1_000_000 + i, update);
    }

    // Read everything back. The retention path runs inside appendSnapshotLog
    // itself, so the table should now hold exactly LOG_LIMIT rows.
    const { getDB } = await import('./dexie-schema');
    const rows = await getDB()
      .yjs_snapshot_log.where('docId')
      .equals(docId)
      .toArray();
    expect(rows.length).toBe(LOG_LIMIT);

    // The 6 oldest by ts should be GONE: those are ts = 1_000_000 .. 1_000_005.
    const remainingTs = rows.map((r) => r.ts).sort((a, b) => a - b);
    expect(remainingTs[0]).toBe(1_000_000 + (N - LOG_LIMIT)); // first kept
    expect(remainingTs[remainingTs.length - 1]).toBe(1_000_000 + N - 1); // last kept

    // None of the trimmed-tail ts values should remain.
    const trimmed = new Set<number>();
    for (let i = 0; i < N - LOG_LIMIT; i++) trimmed.add(1_000_000 + i);
    for (const ts of remainingTs) expect(trimmed.has(ts)).toBe(false);
  });
});
