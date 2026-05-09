// SPDX-License-Identifier: Apache-2.0

// Multi-workspace acceptance suite — covers create/rename/delete/switch +
// persistence across `_resetWorkspacesForTests()`. Mirrors the bun:test +
// fake-indexeddb pattern from `dexie-schema.test.ts`.
//
// Each spec uses a unique registry DB name + a fresh manager so concurrent
// runs (and inter-spec leakage in fake-indexeddb's shared state) don't
// cross-contaminate. We bypass `migrateLegacyIfPresent` by giving each test
// a unique registry — the legacy DB at the global `markview-brain-v2` name
// only gets touched when an empty registry inits, so once a test calls
// `manager.create()` first, the migration probe's no-op-on-empty path runs
// and we control all state.

import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';

import {
  WorkspacesManager,
  _resetWorkspacesForTests,
  ACTIVE_LS_KEY,
  type Workspace,
} from './workspaces';
import { _resetStoreForTests, getVaultStore } from './vault-store';
import { _resetDBForTests, DB_NAME as LEGACY_DB_NAME } from './dexie-schema';
import Dexie from 'dexie';

// ─── tiny localStorage shim (fake-indexeddb has no LS) ──────────────────────

class MemLocalStorage {
  private map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, String(v));
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
  clear(): void {
    this.map.clear();
  }
  key(_i: number): string | null {
    return null;
  }
  get length(): number {
    return this.map.size;
  }
}

const memLS = new MemLocalStorage();

// Install before any test runs.
(globalThis as unknown as { localStorage: MemLocalStorage }).localStorage =
  memLS;

// ─── per-test helpers ───────────────────────────────────────────────────────

let counter = 0;
function uniqueRegistryName(): string {
  counter += 1;
  return `markview-brain-v2-workspaces-test-${Date.now()}-${counter}`;
}

// Wipe cross-test pollution before every spec. fake-indexeddb persists IDB
// state across the whole bun:test run, so docs seeded by sibling test files
// (notably `kvkk-deletion-adapter.test.ts`, which writes into the singleton
// `markview-brain-v2` DB) leak into `migrateLegacyIfPresent()` and cause it
// to bootstrap a `default` workspace on a registry the spec believes is
// pristine. Deleting the legacy Dexie DB + the FSAccess DB before each test
// guarantees the migration probe sees a true empty slate.
const LEGACY_FSACC_DB_NAME = 'markview-brain-v2-fsacc';

async function wipeLegacyDBs(): Promise<void> {
  // Drop the singleton + any cached resolver state first so a stale Dexie
  // connection isn't holding the legacy DB open against the delete.
  _resetDBForTests();
  _resetStoreForTests();
  _resetWorkspacesForTests();
  try {
    await Dexie.delete(LEGACY_DB_NAME);
  } catch {
    /* already gone */
  }
  // FSAccess uses a raw IDB store, not Dexie. Use the native API.
  await new Promise<void>((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(LEGACY_FSACC_DB_NAME);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

beforeEach(async () => {
  memLS.clear();
  await wipeLegacyDBs();
});

afterEach(() => {
  _resetWorkspacesForTests();
  _resetStoreForTests();
});

// ─── specs ──────────────────────────────────────────────────────────────────

describe('WorkspacesManager', () => {
  it('init() on a fresh registry leaves zero workspaces (no legacy data)', async () => {
    const mgr = new WorkspacesManager(uniqueRegistryName());
    await mgr.init();
    expect(mgr.list()).toEqual([]);
    expect(mgr.getActiveId()).toBeNull();
  });

  it('create() registers a new workspace with a generated ULID-ish id', async () => {
    const mgr = new WorkspacesManager(uniqueRegistryName());
    await mgr.init();

    const ws = await mgr.create('personal');
    expect(ws.name).toBe('personal');
    expect(ws.id.length).toBeGreaterThan(20);
    expect(ws.createdAt).toBeGreaterThan(0);

    const list = mgr.list();
    expect(list).toHaveLength(1);
    expect(list[0]?.name).toBe('personal');
  });

  it('create() rejects empty / whitespace names', async () => {
    const mgr = new WorkspacesManager(uniqueRegistryName());
    await mgr.init();
    await expect(mgr.create('')).rejects.toThrow(/empty/);
    await expect(mgr.create('   ')).rejects.toThrow(/empty/);
    expect(mgr.list()).toHaveLength(0);
  });

  it('list() returns workspaces sorted by createdAt ascending', async () => {
    const mgr = new WorkspacesManager(uniqueRegistryName());
    await mgr.init();
    const a = await mgr.create('alpha');
    // Force separable createdAt timestamps (Date.now resolution is ms).
    await new Promise((r) => setTimeout(r, 2));
    const b = await mgr.create('beta');
    await new Promise((r) => setTimeout(r, 2));
    const c = await mgr.create('gamma');

    const ids = mgr.list().map((w) => w.id);
    expect(ids).toEqual([a.id, b.id, c.id]);
  });

  it('setActiveId() persists to localStorage and refuses unknown ids', async () => {
    const mgr = new WorkspacesManager(uniqueRegistryName());
    await mgr.init();
    const ws = await mgr.create('work');
    await mgr.setActiveId(ws.id);
    expect(mgr.getActiveId()).toBe(ws.id);
    expect(memLS.getItem(ACTIVE_LS_KEY)).toBe(ws.id);

    await expect(mgr.setActiveId('nonexistent-id')).rejects.toThrow(
      /not registered/,
    );
  });

  it('setActiveId() updates lastActive on the row', async () => {
    const mgr = new WorkspacesManager(uniqueRegistryName());
    await mgr.init();
    const ws = await mgr.create('work');
    const before = ws.lastActive;
    await new Promise((r) => setTimeout(r, 5));
    await mgr.setActiveId(ws.id);
    const after = mgr.get(ws.id)?.lastActive ?? 0;
    expect(after).toBeGreaterThan(before);
  });

  it('rename() updates the display name without changing the id', async () => {
    const mgr = new WorkspacesManager(uniqueRegistryName());
    await mgr.init();
    const ws = await mgr.create('personal');
    await mgr.rename(ws.id, 'home');
    const list = mgr.list();
    expect(list[0]?.id).toBe(ws.id);
    expect(list[0]?.name).toBe('home');

    await expect(mgr.rename('bogus', 'x')).rejects.toThrow(/not found/);
    await expect(mgr.rename(ws.id, '   ')).rejects.toThrow(/empty/);
  });

  it('delete() removes a workspace but refuses to drop the last one', async () => {
    const mgr = new WorkspacesManager(uniqueRegistryName());
    await mgr.init();
    const a = await mgr.create('alpha');
    const b = await mgr.create('beta');

    await mgr.delete(a.id);
    expect(mgr.list().map((w) => w.id)).toEqual([b.id]);

    await expect(mgr.delete(b.id)).rejects.toThrow(/last remaining/);
    expect(mgr.list()).toHaveLength(1);
  });

  it('delete() of the active workspace falls back to the survivor', async () => {
    const mgr = new WorkspacesManager(uniqueRegistryName());
    await mgr.init();
    const a = await mgr.create('alpha');
    await new Promise((r) => setTimeout(r, 2));
    const b = await mgr.create('beta');

    await mgr.setActiveId(a.id);
    expect(mgr.getActiveId()).toBe(a.id);

    await mgr.delete(a.id);
    expect(mgr.getActiveId()).toBe(b.id);
    expect(memLS.getItem(ACTIVE_LS_KEY)).toBe(b.id);
  });

  it('subscribe() fires create/rename/delete/switch events', async () => {
    const mgr = new WorkspacesManager(uniqueRegistryName());
    await mgr.init();
    const events: string[] = [];
    const off = mgr.subscribe((e) => events.push(e.type));

    const a = await mgr.create('a');
    const b = await mgr.create('b');
    await mgr.setActiveId(a.id);
    await mgr.rename(a.id, 'A');
    await mgr.delete(b.id);

    off();
    expect(events).toEqual([
      'create',
      'create',
      'switch',
      'rename',
      'delete',
    ]);
  });

  it('getStore() returns distinct VaultStore instances per workspace', async () => {
    const mgr = new WorkspacesManager(uniqueRegistryName());
    await mgr.init();
    const a = await mgr.create('a');
    const b = await mgr.create('b');

    const sA1 = mgr.getStore(a.id);
    const sA2 = mgr.getStore(a.id);
    const sB = mgr.getStore(b.id);

    expect(sA1).toBe(sA2); // cached
    expect(sA1).not.toBe(sB); // distinct per workspace
  });

  it('persists across a singleton reset (rehydrates from registry DB)', async () => {
    const name = uniqueRegistryName();
    const mgr1 = new WorkspacesManager(name);
    await mgr1.init();
    const ws = await mgr1.create('persistent');
    await mgr1.setActiveId(ws.id);
    expect(mgr1.list()).toHaveLength(1);

    // Simulate a page reload — drop the singleton, re-open the same registry.
    _resetWorkspacesForTests();

    const mgr2 = new WorkspacesManager(name);
    await mgr2.init();
    const survivors = mgr2.list();
    expect(survivors).toHaveLength(1);
    expect(survivors[0]?.name).toBe('persistent');
    expect(survivors[0]?.id).toBe(ws.id);
    // localStorage keeps the active pointer across reload.
    expect(mgr2.getActiveId()).toBe(ws.id);
  });

  it('routes getVaultStore() through the active workspace once registered', async () => {
    // Wire the manager up via the test setter so the resolver is in place.
    const { _setWorkspacesManagerForTests } = await import('./workspaces');
    const mgr = _setWorkspacesManagerForTests(uniqueRegistryName());
    await mgr.init();

    // No workspaces yet → resolver returns null → fall back to legacy default.
    const fallback = getVaultStore();
    expect(fallback).toBeDefined();

    const ws = await mgr.create('routed');
    await mgr.setActiveId(ws.id);
    const routed = getVaultStore();
    expect(routed).toBe(mgr.getStore(ws.id));
    expect(routed).not.toBe(fallback);
  });

  it('getActiveId() falls back to most-recently-active when LS pointer is stale', async () => {
    const mgr = new WorkspacesManager(uniqueRegistryName());
    await mgr.init();
    await mgr.create('alpha');
    await new Promise((r) => setTimeout(r, 2));
    const beta = await mgr.create('beta');

    // Stale LS pointer — id doesn't exist in the registry.
    memLS.setItem(ACTIVE_LS_KEY, 'never-existed');

    // Falls back to the most-recently-active row (beta, since it was created
    // last and the create path stamps lastActive=createdAt).
    expect(mgr.getActiveId()).toBe(beta.id);
  });
});

// Ensure the WorkspaceChangeEvent type is at least imported somewhere so
// tsc --noEmit on the test surface isn't surprised by an unused import.
const _typeProbe: Workspace | null = null;
void _typeProbe;
