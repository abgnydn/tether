// SPDX-License-Identifier: Apache-2.0

/**
 * get_communities — cluster vault docs into communities by label propagation
 * over the (undirected) link graph.
 *
 * Algorithm choice: label propagation, matching the OLD MarkView impl. It's
 * deterministic (sorted iteration, lex-tie-break) and O(V·E) per sweep —
 * cheap at vault scale. Connected-components is a strict subset of what LP
 * produces; LP also splits weakly connected hubs that share dense
 * sub-clusters, which is what the brain agent actually wants when it's
 * reasoning about topical neighbourhoods. Louvain is overkill here:
 * extra modularity gain doesn't justify the complexity for <10k nodes.
 */
import type { ToolRegistry } from "../registry.ts";
import type { PathPolicy } from "../path-allowlist.ts";
import { buildAdjacency, labelPropagation } from "./_graph_helpers.ts";
import { jsonResult } from "./_shared.ts";

export function register(
  registry: ToolRegistry,
  opts: { vaultPath: string; policy: PathPolicy }
) {
  registry.register(
    "get_communities",
    {
      type: "object",
      properties: {
        minSize: {
          type: "number",
          description: "Drop communities smaller than this many members. Default 1.",
        },
        maxIterations: {
          type: "number",
          description: "Max label-propagation sweeps. Default 20.",
        },
      },
    },
    "Cluster vault documents into communities via label propagation over the link graph (inline + wiki). Deterministic; returns each community with its member paths sorted.",
    async (args) => {
      const minSize = typeof args.minSize === "number" ? Math.max(1, args.minSize) : 1;
      const maxIterations =
        typeof args.maxIterations === "number"
          ? Math.max(1, Math.min(100, args.maxIterations))
          : 20;

      const { adjacency } = buildAdjacency(opts.vaultPath);
      const labels = labelPropagation(adjacency, maxIterations);

      const grouped = new Map<string, string[]>();
      for (const [node, lab] of labels) {
        const list = grouped.get(lab);
        if (list) list.push(node);
        else grouped.set(lab, [node]);
      }

      const communities = Array.from(grouped, ([id, members]) => ({
        id,
        size: members.length,
        members: members.slice().sort(),
      }))
        .filter((c) => c.size >= minSize)
        .sort((a, b) => b.size - a.size || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

      return jsonResult({
        totalDocs: adjacency.size,
        communityCount: communities.length,
        communities,
      });
    }
  );
}
