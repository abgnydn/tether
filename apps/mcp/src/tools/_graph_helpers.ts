// SPDX-License-Identifier: Apache-2.0

/**
 * Shared graph primitives for the 5 graph-extra tools (community detection,
 * ego graph, K-hop reachability, shortest path, vault hubs).
 *
 * Ported from `~/Documents/GitHub/markview/apps/mcp/src/index.ts` (the OLD
 * MarkView's `buildVaultAdjacency`, `bfsKHop`, `bfsShortestPath`,
 * `inducedEgoGraph`, `labelPropagation`).
 *
 * Two upgrades vs. the OLD impl:
 *   1. Edge `kind` is preserved: `'inline' | 'wiki' | 'both'`. The OLD code
 *      only stored an undirected stem set; we keep the link kind so the
 *      ego-graph tool can return `{ from, to, kind }` per the spec.
 *   2. Adjacency is cached by max-mtime across all .md files in the vault.
 *      Repeat calls within the same MCP server run are O(1) after the first
 *      build. Cache invalidates the moment any doc is touched.
 *
 * Why CPU and not the WGSL `kHopBFS` kernel: vault scale (<10k nodes) is
 * dwarfed by the GPU encoder/submit/readback overhead. The brain memory note
 * already flags this — kernel exists, isn't used here.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { findMarkdownFiles, extractLinks } from "./_shared.ts";

export type EdgeKind = "inline" | "wiki" | "both";

/** Undirected adjacency: each node maps to neighbour → kind. */
export type Adjacency = Map<string, Map<string, EdgeKind>>;

export interface VaultGraph {
  /** Undirected adjacency. */
  adjacency: Adjacency;
  /** All vault-relative .md paths (POSIX separators). Sorted for determinism. */
  paths: string[];
  /**
   * Inbound degree (number of distinct docs that link TO each path).
   * Used by `get_vault_hubs`. Directed — counts edges by their original
   * direction even though the adjacency itself is undirected.
   */
  inbound: Map<string, number>;
}

interface CacheEntry {
  vaultPath: string;
  /** max(mtimeMs) across all .md files at build time. */
  maxMtimeMs: number;
  /** Number of .md files at build time — also a cheap invalidation key. */
  fileCount: number;
  graph: VaultGraph;
}

let cache: CacheEntry | null = null;

/** Test-only escape hatch — `__resetGraphCache()`. Not part of the public API. */
export function __resetGraphCache(): void {
  cache = null;
}

/**
 * Lower-cased file stem (no extension, no path) — matches the OLD impl's
 * `normStem`, used as the lookup key for both wiki targets and md hrefs.
 */
function normStem(raw: string): string {
  const noFragment = (raw.split(/[#?]/)[0] ?? "");
  const parts = noFragment.split("/");
  const last = parts[parts.length - 1] ?? noFragment;
  return last.trim().replace(/\.(md|markdown)$/i, "").toLowerCase();
}

/** Convert a posix-or-platform separator path to forward-slashes. */
function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

/**
 * Cheap mtime probe — DOESN'T read file contents, just stats. The
 * cache key is `(maxMtime, fileCount)`. If either changes we rebuild.
 */
function probeVaultStamp(vaultPath: string): { maxMtimeMs: number; fileCount: number } {
  const files = findMarkdownFiles(vaultPath);
  let max = 0;
  for (const f of files) {
    try {
      const stat = fs.statSync(f);
      if (stat.mtimeMs > max) max = stat.mtimeMs;
    } catch {
      // file disappeared mid-scan; ignore
    }
  }
  return { maxMtimeMs: max, fileCount: files.length };
}

/**
 * Build (or fetch the cached) vault graph.
 *
 * Cache hit: maxMtimeMs + fileCount unchanged → return memoized graph.
 * Cache miss: rebuild fully.
 *
 * Both `[text](url)` markdown links AND `[[wikilinks]]` produce edges.
 * Self-loops are dropped (the OLD impl did the same).
 */
export function buildAdjacency(vaultPath: string): VaultGraph {
  const stamp = probeVaultStamp(vaultPath);
  if (
    cache &&
    cache.vaultPath === vaultPath &&
    cache.maxMtimeMs === stamp.maxMtimeMs &&
    cache.fileCount === stamp.fileCount
  ) {
    return cache.graph;
  }

  const files = findMarkdownFiles(vaultPath);
  const paths = files.map((f) => toPosix(path.relative(vaultPath, f))).sort();

  // Re-derive abs files in the same order as paths so indices line up.
  const fileByRel = new Map<string, string>();
  for (const f of files) fileByRel.set(toPosix(path.relative(vaultPath, f)), f);

  const stemIndex = new Map<string, string>();
  for (const rel of paths) stemIndex.set(normStem(rel), rel);

  const adjacency: Adjacency = new Map();
  for (const rel of paths) adjacency.set(rel, new Map());

  const inbound = new Map<string, number>();
  for (const rel of paths) inbound.set(rel, 0);

  for (const rel of paths) {
    const abs = fileByRel.get(rel);
    if (!abs) continue;
    let content = "";
    try {
      content = fs.readFileSync(abs, "utf-8");
    } catch {
      continue;
    }

    // Per-source edge kinds: target → kind seen so far. If both an inline
    // and a wiki link to the same target exist, kind upgrades to 'both'.
    const targets = new Map<string, EdgeKind>();
    const links = extractLinks(content);
    for (const link of links) {
      if (!link.isInternal) continue;
      const stem = normStem(link.href);
      const target = stemIndex.get(stem);
      if (!target || target === rel) continue;
      const prev = targets.get(target);
      const kind: EdgeKind = link.kind === "wiki" ? "wiki" : "inline";
      if (!prev) targets.set(target, kind);
      else if (prev !== kind) targets.set(target, "both");
    }

    for (const [target, kind] of targets) {
      // Inbound counts the directed edge rel → target.
      inbound.set(target, (inbound.get(target) ?? 0) + 1);

      // Undirected adjacency. If the reverse already saw a different kind,
      // upgrade to 'both' (matches what the user would see on a graph view).
      const fwd = adjacency.get(rel)!;
      const fwdPrev = fwd.get(target);
      fwd.set(target, fwdPrev && fwdPrev !== kind ? "both" : (fwdPrev ?? kind));

      const back = adjacency.get(target)!;
      const backPrev = back.get(rel);
      back.set(rel, backPrev && backPrev !== kind ? "both" : (backPrev ?? kind));
    }
  }

  const graph: VaultGraph = { adjacency, paths, inbound };
  cache = {
    vaultPath,
    maxMtimeMs: stamp.maxMtimeMs,
    fileCount: stamp.fileCount,
    graph,
  };
  return graph;
}

/**
 * BFS within `k` hops of `start`. Returns each visited path with its
 * minimum hop distance from `start`. The start node itself is NOT included.
 */
export function bfsKHop(
  adjacency: Adjacency,
  start: string,
  k: number
): Array<{ path: string; hops: number }> {
  if (k < 1 || !adjacency.has(start)) return [];
  const visited = new Set<string>([start]);
  const out: Array<{ path: string; hops: number }> = [];
  let frontier: string[] = [start];
  for (let depth = 1; depth <= k && frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const u of frontier) {
      const nbrs = adjacency.get(u);
      if (!nbrs) continue;
      for (const v of nbrs.keys()) {
        if (visited.has(v)) continue;
        visited.add(v);
        out.push({ path: v, hops: depth });
        next.push(v);
      }
    }
    frontier = next;
  }
  return out;
}

/**
 * BFS shortest path between two nodes. Returns `null` if unreachable.
 *
 * The path is inclusive of both endpoints. `length` is `path.length - 1`
 * (the hop count). If `source === target` we return `[source]` with length 0.
 */
export function bfsShortestPath(
  adjacency: Adjacency,
  source: string,
  target: string
): string[] | null {
  if (source === target) return adjacency.has(source) ? [source] : null;
  if (!adjacency.has(source) || !adjacency.has(target)) return null;
  const prev = new Map<string, string>();
  const visited = new Set<string>([source]);
  let frontier: string[] = [source];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const u of frontier) {
      const nbrs = adjacency.get(u);
      if (!nbrs) continue;
      for (const v of nbrs.keys()) {
        if (visited.has(v)) continue;
        visited.add(v);
        prev.set(v, u);
        if (v === target) {
          const out = [target];
          let cur = u;
          while (cur !== source) {
            out.push(cur);
            cur = prev.get(cur)!;
          }
          out.push(source);
          return out.reverse();
        }
        next.push(v);
      }
    }
    frontier = next;
  }
  return null;
}

/**
 * Induced subgraph within `k` hops of `center`. Returns nodes (with
 * their hop distance from center) AND edges (with the original link kind).
 *
 * Edges are emitted once each — `from` is the lexicographically smaller
 * endpoint. The center node has hops=0.
 */
export function inducedEgoGraph(
  adjacency: Adjacency,
  center: string,
  k: number
): {
  nodes: Array<{ path: string; hops: number }>;
  edges: Array<{ from: string; to: string; kind: EdgeKind }>;
} {
  if (!adjacency.has(center)) return { nodes: [], edges: [] };
  const hits = bfsKHop(adjacency, center, k);
  const nodes = [{ path: center, hops: 0 }, ...hits];
  const set = new Set(nodes.map((n) => n.path));
  const edges: Array<{ from: string; to: string; kind: EdgeKind }> = [];
  const seen = new Set<string>();
  for (const u of set) {
    const nbrs = adjacency.get(u);
    if (!nbrs) continue;
    for (const [v, kind] of nbrs) {
      if (!set.has(v)) continue;
      const a = u < v ? u : v;
      const b = u < v ? v : u;
      const key = `${a}|${b}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ from: a, to: b, kind });
    }
  }
  return { nodes, edges };
}

/**
 * Label-propagation community detection — the OLD MarkView's chosen
 * algorithm. Deterministic: iteration order is sorted, ties broken by
 * lexicographic label. Converges when no node changes label or after
 * `maxIterations` sweeps.
 *
 * Returns a map `node → community label` (the label is itself a node id —
 * the "anchor" node that won the propagation in that community).
 */
export function labelPropagation(
  adjacency: Adjacency,
  maxIterations: number
): Map<string, string> {
  const nodes = Array.from(adjacency.keys()).sort();
  const label = new Map<string, string>();
  for (const id of nodes) label.set(id, id);
  for (let iter = 0; iter < maxIterations; iter++) {
    let changed = false;
    for (const u of nodes) {
      const nbrs = adjacency.get(u);
      if (!nbrs || nbrs.size === 0) continue;
      const counts = new Map<string, number>();
      for (const v of nbrs.keys()) {
        const lab = label.get(v)!;
        counts.set(lab, (counts.get(lab) ?? 0) + 1);
      }
      let bestLabel = label.get(u)!;
      let bestCount = -1;
      for (const [lab, count] of counts) {
        if (count > bestCount || (count === bestCount && lab < bestLabel)) {
          bestLabel = lab;
          bestCount = count;
        }
      }
      if (label.get(u) !== bestLabel) {
        label.set(u, bestLabel);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return label;
}
