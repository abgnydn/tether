// SPDX-License-Identifier: Apache-2.0

/**
 * get_shortest_path — unweighted BFS shortest path between two docs.
 *
 * Returns the path (inclusive of both endpoints) plus its `length` (hop
 * count = `path.length - 1`). Returns `null` for `path` and `length` if
 * unreachable. NEVER throws on missing nodes — composing tools (and the
 * brain agent) rely on the null sentinel.
 */
import type { ToolRegistry } from "../registry.ts";
import type { PathPolicy } from "../path-allowlist.ts";
import { buildAdjacency, bfsShortestPath } from "./_graph_helpers.ts";
import { jsonResult } from "./_shared.ts";

export function register(
  registry: ToolRegistry,
  opts: { vaultPath: string; policy: PathPolicy }
) {
  registry.register(
    "get_shortest_path",
    {
      type: "object",
      properties: {
        fromPath: {
          type: "string",
          description: "Vault-relative path to the source document.",
        },
        toPath: {
          type: "string",
          description: "Vault-relative path to the target document.",
        },
      },
      required: ["fromPath", "toPath"],
    },
    "Unweighted BFS shortest path between two documents through the link graph (inline + wiki). Returns null path/length when unreachable — NEVER throws.",
    async (args) => {
      const fromPath = String(args.fromPath);
      const toPath = String(args.toPath);

      const { adjacency } = buildAdjacency(opts.vaultPath);
      const found = bfsShortestPath(adjacency, fromPath, toPath);
      const reachable = found !== null;

      return jsonResult({
        from: fromPath,
        to: toPath,
        reachable,
        length: found ? found.length - 1 : null,
        path: found,
      });
    }
  );
}
