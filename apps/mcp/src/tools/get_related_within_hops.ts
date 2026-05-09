// SPDX-License-Identifier: Apache-2.0

/**
 * get_related_within_hops — list every doc reachable from a starting doc
 * within N hops, scored by hop distance and edge weight.
 *
 * Score: closer wins. A 1-hop hit gets a higher score than a 2-hop hit, etc.
 * `'both'` edges (inline + wiki between same pair) bump the score up; pure
 * `'wiki'` slightly outweighs pure `'inline'` because wikilinks tend to be
 * the brain-author's explicit graph (md links may be incidental refs).
 *
 * Score formula:
 *   base = (maxHops - hops + 1) / maxHops      // 1.0 at hop 1, decays
 *   weight = 1.5 (both) | 1.1 (wiki) | 1.0 (inline)
 *   score = base * weight                       // monotone in hop distance
 */
import type { ToolRegistry } from "../registry.ts";
import type { PathPolicy } from "../path-allowlist.ts";
import { buildAdjacency, bfsKHop, type Adjacency, type EdgeKind } from "./_graph_helpers.ts";
import { jsonResult, errorResult } from "./_shared.ts";

function edgeWeight(kind: EdgeKind): number {
  if (kind === "both") return 1.5;
  if (kind === "wiki") return 1.1;
  return 1.0;
}

/**
 * For each hop hit, compute the BEST edge weight along ANY shortest path
 * back to the start. This stays cheap because we only check direct edges
 * from each hit's neighbours that are at hop-1.
 */
function bestEdgeWeightTo(
  adjacency: Adjacency,
  start: string,
  hopMap: Map<string, number>,
  target: string
): number {
  // If the target is a direct neighbour of start, we have the edge in hand.
  if (hopMap.get(target) === 1) {
    const k = adjacency.get(start)?.get(target);
    return k ? edgeWeight(k) : 1.0;
  }
  // Otherwise inspect the predecessor layer (hop = current - 1) and pick
  // the heaviest edge into target.
  const cur = hopMap.get(target);
  if (cur === undefined) return 1.0;
  let best = 1.0;
  const nbrs = adjacency.get(target);
  if (!nbrs) return best;
  for (const [nbr, kind] of nbrs) {
    const nbrHops = hopMap.get(nbr);
    if (nbrHops !== undefined && nbrHops === cur - 1) {
      const w = edgeWeight(kind);
      if (w > best) best = w;
    }
  }
  return best;
}

export function register(
  registry: ToolRegistry,
  opts: { vaultPath: string; policy: PathPolicy }
) {
  registry.register(
    "get_related_within_hops",
    {
      type: "object",
      properties: {
        docPath: {
          type: "string",
          description: "Vault-relative path to the source document.",
        },
        maxHops: {
          type: "number",
          description: "Maximum hop distance (default 3, max 6).",
        },
        limit: {
          type: "number",
          description: "Maximum results to return (default 50).",
        },
      },
      required: ["docPath"],
    },
    "List documents reachable within N hops of a source document, scored by hop distance + edge weight (inline / wiki / both). Higher score = more closely related.",
    async (args) => {
      const docPath = String(args.docPath);
      const maxHops =
        typeof args.maxHops === "number"
          ? Math.max(1, Math.min(6, Math.floor(args.maxHops)))
          : 3;
      const limit =
        typeof args.limit === "number" ? Math.max(1, Math.floor(args.limit)) : 50;

      const { adjacency } = buildAdjacency(opts.vaultPath);
      if (!adjacency.has(docPath)) {
        return errorResult(`Document not found in vault graph: ${docPath}`);
      }

      const hits = bfsKHop(adjacency, docPath, maxHops);
      const hopMap = new Map<string, number>();
      hopMap.set(docPath, 0);
      for (const h of hits) hopMap.set(h.path, h.hops);

      const ranked = hits.map((h) => {
        const base = (maxHops - h.hops + 1) / maxHops;
        const weight = bestEdgeWeightTo(adjacency, docPath, hopMap, h.path);
        const score = base * weight;
        return { path: h.path, hops: h.hops, weight, score };
      });

      ranked.sort(
        (a, b) =>
          b.score - a.score ||
          a.hops - b.hops ||
          (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
      );

      return jsonResult({
        source: docPath,
        maxHops,
        totalReachable: ranked.length,
        results: ranked.slice(0, limit),
      });
    }
  );
}
