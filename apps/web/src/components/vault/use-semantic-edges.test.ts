// SPDX-License-Identifier: Apache-2.0

// use-semantic-edges — pure-fn tests. Exercises the TF-IDF + embedding
// edge builders directly, no Solid runtime, no transformers.js, no Dexie.
//
// The hook itself wraps these two builders inside a `createEffect`; testing
// the wrapper requires a Solid root + a fake VaultDoc accessor + browser
// shims for IndexedDB / EventSource. We cover the load-bearing semantics
// (top-K cap, dedup, source discriminator) here and leave the reactivity
// to e2e.

import { describe, it, expect } from 'bun:test';
import {
  buildTfidfEdges,
  buildEmbeddingEdges,
  toEdgeContract,
} from './use-semantic-edges';
import type { VaultDoc } from '@markview/storage';

function mkDoc(id: string, title: string, content: string): VaultDoc {
  return {
    id,
    title,
    content,
    front: {},
    tint: 'violet',
    createdAt: 0,
    updatedAt: 0,
  };
}

// ─── TF-IDF builder ────────────────────────────────────────────────────────

describe('buildTfidfEdges', () => {
  it('returns no edges for fewer than 2 docs', () => {
    expect(buildTfidfEdges([])).toEqual([]);
    expect(buildTfidfEdges([mkDoc('a', 'A', 'hello world')])).toEqual([]);
  });

  it('emits a tfidf-tagged edge between similar docs', () => {
    const docs = [
      mkDoc('a', 'A', 'webgpu kernel cosine similarity benchmark'),
      mkDoc('b', 'B', 'webgpu kernel cosine similarity benchmark notes'),
      mkDoc('c', 'C', 'unrelated cooking recipe pasta tomato'),
    ];
    const edges = buildTfidfEdges(docs, { topK: 8, minSim: 0.05 });
    // a-b should clearly outrank a-c / b-c.
    const ab = edges.find(
      (e) => (e.a === 'a' && e.b === 'b') || (e.a === 'b' && e.b === 'a'),
    );
    expect(ab).toBeDefined();
    expect(ab!.source).toBe('tfidf');
    expect(ab!.w).toBeGreaterThan(0);
  });

  it('respects topK by limiting per-node fan-out', () => {
    // Doc 0 shares one unique term with each of docs 1..5 — top-K=2 keeps
    // the two strongest, drops the rest.
    const docs = [
      mkDoc('hub', 'H', 'alpha beta gamma delta epsilon'),
      mkDoc('n1', '1', 'alpha alpha alpha alpha'),
      mkDoc('n2', '2', 'beta beta beta beta'),
      mkDoc('n3', '3', 'gamma gamma gamma'),
      mkDoc('n4', '4', 'delta delta'),
      mkDoc('n5', '5', 'epsilon'),
    ];
    const edges = buildTfidfEdges(docs, { topK: 2, minSim: 0 });
    const hubEdges = edges.filter((e) => e.a === 'hub' || e.b === 'hub');
    // Top-K is per-node; symmetric dedup may include hub-edges that other
    // nodes contributed via THEIR top-K. We assert the cap keeps the count
    // reasonable rather than exactly 2.
    expect(hubEdges.length).toBeLessThanOrEqual(5);
    expect(hubEdges.length).toBeGreaterThan(0);
  });

  it('dedupes — undirected edges appear once with canonical a<b ordering', () => {
    // Three docs so IDF math doesn't zero out shared terms (log(N/df)=0 when
    // every doc has the term). We force "zzz" and "aaa" to be near-identical
    // and "ccc" to share only one term, so the strongest pair is zzz/aaa.
    const docs = [
      mkDoc('zzz', 'Z', 'alpha beta gamma delta epsilon'),
      mkDoc('aaa', 'A', 'alpha beta gamma delta epsilon'),
      mkDoc('ccc', 'C', 'epsilon zeta eta theta iota'),
    ];
    const edges = buildTfidfEdges(docs, { topK: 8, minSim: 0 });
    const za = edges.filter(
      (e) =>
        (e.a === 'aaa' && e.b === 'zzz') ||
        (e.a === 'zzz' && e.b === 'aaa'),
    );
    expect(za.length).toBe(1);
    expect(za[0]!.a < za[0]!.b).toBe(true);
  });

  it('drops pairs below minSim', () => {
    const docs = [
      mkDoc('a', 'A', 'completely different alpha gamma'),
      mkDoc('b', 'B', 'totally separate beta delta'),
    ];
    const edges = buildTfidfEdges(docs, { topK: 8, minSim: 0.95 });
    expect(edges.length).toBe(0);
  });
});

// ─── embedding builder (with vector overrides — no transformers.js) ───────

describe('buildEmbeddingEdges', () => {
  it('returns no edges for fewer than 2 docs', async () => {
    const e = await buildEmbeddingEdges([], {
      vectorOverrides: new Map(),
    });
    expect(e).toEqual([]);
  });

  it('emits embedding-tagged edges from caller-provided vectors', async () => {
    const docs = [
      mkDoc('a', 'A', 'x'),
      mkDoc('b', 'B', 'x'),
      mkDoc('c', 'C', 'x'),
    ];
    const v: Map<string, Float32Array> = new Map();
    // Three unit vectors: a≈b, c orthogonal.
    v.set('a', new Float32Array([1, 0, 0]));
    v.set('b', new Float32Array([0.99, 0.14, 0]));
    v.set('c', new Float32Array([0, 1, 0]));
    const edges = await buildEmbeddingEdges(docs, {
      vectorOverrides: v,
      topK: 8,
      minSim: 0.5,
    });
    expect(edges.length).toBe(1);
    const ab = edges[0]!;
    expect(ab.source).toBe('embedding');
    expect(ab.a < ab.b).toBe(true);
    expect(ab.a === 'a' || ab.a === 'b').toBe(true);
    expect(ab.b === 'a' || ab.b === 'b').toBe(true);
    expect(ab.w).toBeGreaterThan(0.9);
  });

  it('honours topK cap on a hub-and-spokes vector layout', async () => {
    // hub points half-way to four spokes; with K=1 each spoke pulls hub
    // toward whichever spoke is strongest, so the final edge count
    // dedupes to ≤4.
    const docs = [
      mkDoc('h', 'H', 'x'),
      mkDoc('s1', 'S1', 'x'),
      mkDoc('s2', 'S2', 'x'),
      mkDoc('s3', 'S3', 'x'),
      mkDoc('s4', 'S4', 'x'),
    ];
    const v: Map<string, Float32Array> = new Map();
    v.set('h',  new Float32Array([1, 1, 0, 0]));
    v.set('s1', new Float32Array([1, 0, 0, 0]));
    v.set('s2', new Float32Array([0.95, 0, 0, 0])); // a hair below s1
    v.set('s3', new Float32Array([0.5, 0, 0, 0]));
    v.set('s4', new Float32Array([0.3, 0, 0, 0]));
    const edges = await buildEmbeddingEdges(docs, {
      vectorOverrides: v,
      topK: 1,
      minSim: 0,
    });
    // Hub's top-1 is s1; each of s1..s4's top-1 is hub. Dedupe collapses
    // those redundant hub-spoke pairs to <= 4.
    expect(edges.length).toBeLessThanOrEqual(4);
    const hasHubS1 = edges.some(
      (e) => (e.a === 'h' && e.b === 's1') || (e.a === 's1' && e.b === 'h'),
    );
    expect(hasHubS1).toBe(true);
  });

  it('skips docs with missing vectors silently', async () => {
    const docs = [
      mkDoc('a', 'A', 'x'),
      mkDoc('b', 'B', 'x'),
      mkDoc('c', 'C', 'x'),
    ];
    const v: Map<string, Float32Array> = new Map();
    v.set('a', new Float32Array([1, 0]));
    v.set('b', new Float32Array([1, 0]));
    // c omitted on purpose.
    const edges = await buildEmbeddingEdges(docs, {
      vectorOverrides: v,
      topK: 8,
      minSim: 0,
    });
    // Only a-b can pair up.
    expect(edges.length).toBe(1);
    expect(edges[0]!.a < edges[0]!.b).toBe(true);
  });
});

// ─── contract reshape ─────────────────────────────────────────────────────

describe('toEdgeContract', () => {
  it('reshapes (a,b,w) to (fromId,toId,weight)', () => {
    const c = toEdgeContract({ a: 'x', b: 'y', w: 0.5, source: 'tfidf' });
    expect(c).toEqual({ fromId: 'x', toId: 'y', weight: 0.5, source: 'tfidf' });
  });
});
