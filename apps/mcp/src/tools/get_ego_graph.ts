// SPDX-License-Identifier: Apache-2.0

/**
 * get_ego_graph — induced subgraph (nodes + edges) within K hops of a center
 * doc. Useful for visualisation and for the brain agent when it wants to
 * summarise a local neighbourhood.
 *
 * Edge `kind` is one of `'inline' | 'wiki' | 'both'` — preserves whether the
 * connection came from `[text](url)`, `[[wikilinks]]`, or both. The OLD repo
 * dropped this distinction; v2 keeps it because the agent uses it to weigh
 * link confidence.
 */
import type { ToolRegistry } from "../registry.ts";
import type { PathPolicy } from "../path-allowlist.ts";
import { buildAdjacency, inducedEgoGraph } from "./_graph_helpers.ts";
import { jsonResult, errorResult } from "./_shared.ts";

export function register(
  registry: ToolRegistry,
  opts: { vaultPath: string; policy: PathPolicy }
) {
  registry.register(
    "get_ego_graph",
    {
      type: "object",
      properties: {
        docPath: {
          type: "string",
          description: "Vault-relative path to the center document.",
        },
        k: {
          type: "number",
          description: "Hop radius (default 2, max 4).",
        },
      },
      required: ["docPath"],
    },
    "Return the induced subgraph (nodes + edges) within K hops of a center document. Each edge carries `kind: 'inline' | 'wiki' | 'both'`.",
    async (args) => {
      const docPath = String(args.docPath);
      const kRaw = typeof args.k === "number" ? args.k : 2;
      const k = Math.max(1, Math.min(4, Math.floor(kRaw)));

      const { adjacency } = buildAdjacency(opts.vaultPath);
      if (!adjacency.has(docPath)) {
        return errorResult(`Document not found in vault graph: ${docPath}`);
      }

      const ego = inducedEgoGraph(adjacency, docPath, k);
      return jsonResult({
        center: docPath,
        k,
        nodeCount: ego.nodes.length,
        edgeCount: ego.edges.length,
        nodes: ego.nodes,
        edges: ego.edges,
      });
    }
  );
}
