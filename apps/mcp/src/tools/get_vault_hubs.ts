// SPDX-License-Identifier: Apache-2.0

/**
 * get_vault_hubs — top-N most-linked-TO docs in the vault, by inbound
 * degree. Surfaces hub notes and indices the brain agent should consult
 * first when answering vague queries.
 *
 * "Inbound" here means: how many distinct other docs link to this one
 * (counting either inline `[text](url)` or `[[wikilinks]]`). Self-links
 * don't count. The OLD repo used undirected degree which conflated hubs
 * with broadcast-only authors; this fixes that — only authority counts.
 */
import type { ToolRegistry } from "../registry.ts";
import type { PathPolicy } from "../path-allowlist.ts";
import { buildAdjacency } from "./_graph_helpers.ts";
import { jsonResult } from "./_shared.ts";

export function register(
  registry: ToolRegistry,
  opts: { vaultPath: string; policy: PathPolicy }
) {
  registry.register(
    "get_vault_hubs",
    {
      type: "object",
      properties: {
        topN: {
          type: "number",
          description: "How many top hubs to return (default 20, max 100).",
        },
      },
    },
    "Return the top-N most-linked-TO documents in the vault, ranked by inbound degree (distinct docs linking IN). Considers both inline links and wikilinks.",
    async (args) => {
      const topN =
        typeof args.topN === "number" ? Math.max(1, Math.min(100, Math.floor(args.topN))) : 20;

      const { adjacency, inbound } = buildAdjacency(opts.vaultPath);
      const ranked = Array.from(inbound, ([path, degree]) => ({ path, degree }))
        .sort(
          (a, b) =>
            b.degree - a.degree || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
        )
        .slice(0, topN);

      return jsonResult({
        totalDocs: adjacency.size,
        topN,
        hubs: ranked,
      });
    }
  );
}
