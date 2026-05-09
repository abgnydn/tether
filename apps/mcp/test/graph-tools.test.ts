// SPDX-License-Identifier: Apache-2.0

/**
 * graph-tools.test.ts — in-process tests for the 5 graph-extra MCP tools.
 *
 *   - get_communities          : label propagation
 *   - get_ego_graph            : induced subgraph within K hops
 *   - get_related_within_hops  : BFS + hop/edge-weight scoring
 *   - get_shortest_path        : BFS shortest path, null on unreachable
 *   - get_vault_hubs           : top-N by inbound degree
 *
 * Plus the underlying `_graph_helpers.ts` primitives (buildAdjacency cache,
 * adjacency over BOTH inline + wiki, edge `kind`).
 *
 * Synthetic vault layout (POSIX paths, all under `tmpVault/`):
 *
 *   index.md          → wiki [[hub]] + inline (./projects/p1.md)
 *   hub.md            → wiki [[a]], [[b]], [[c]]; inline (./projects/p1.md)
 *                       (hub gets the most inbound: index, a, b, c)
 *   a.md              → wiki [[hub]]
 *   b.md              → wiki [[hub]]
 *   c.md              → wiki [[hub]]
 *   projects/p1.md    → wiki [[hub]]            (p1 receives from index + hub
 *                                                 → both kinds → 'both' edge)
 *   isolated.md       → no links
 *
 *   Plus a second connected component to exercise communities:
 *   island/x.md       → wiki [[y]]
 *   island/y.md       → wiki [[x]]
 */
import { describe, expect, it, beforeAll, afterAll, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

import { ToolRegistry } from "../src/registry.ts";
import { AuditLog } from "../src/audit.ts";
import { PathPolicy } from "../src/path-allowlist.ts";

import { register as registerGetCommunities } from "../src/tools/get_communities.ts";
import { register as registerGetEgoGraph } from "../src/tools/get_ego_graph.ts";
import { register as registerGetRelatedWithinHops } from "../src/tools/get_related_within_hops.ts";
import { register as registerGetShortestPath } from "../src/tools/get_shortest_path.ts";
import { register as registerGetVaultHubs } from "../src/tools/get_vault_hubs.ts";
import {
  buildAdjacency,
  __resetGraphCache,
  type EdgeKind,
} from "../src/tools/_graph_helpers.ts";

let tmpVault: string;
let auditLog: AuditLog;
let policy: PathPolicy;

function makeRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  const opts = { vaultPath: tmpVault, policy };
  registerGetCommunities(registry, opts);
  registerGetEgoGraph(registry, opts);
  registerGetRelatedWithinHops(registry, opts);
  registerGetShortestPath(registry, opts);
  registerGetVaultHubs(registry, opts);
  return registry;
}

function ctxFor() {
  return {
    transport: "ws" as const,
    clientId: "test:graph-tools",
    requestId: 1,
    audit: auditLog,
    vaultPath: tmpVault,
  };
}

function seed(rel: string, body: string): void {
  const full = path.join(tmpVault, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body, "utf-8");
}

function readJson<T>(res: { content: Array<{ text: string }> }): T {
  return JSON.parse(res.content[0]!.text) as T;
}

beforeAll(async () => {
  const raw = await fsp.mkdtemp(path.join(os.tmpdir(), "mv-graph-tools-"));
  tmpVault = fs.realpathSync(raw);
  auditLog = new AuditLog(path.join(tmpVault, "audit.log"));
  policy = new PathPolicy({
    allow: [`${tmpVault}/**`, `${os.homedir()}/.markview-brain/**`],
    deny: [],
  });
});

afterAll(async () => {
  if (tmpVault) await fsp.rm(tmpVault, { recursive: true, force: true });
});

beforeEach(() => {
  // Each spec gets a fresh vault state — wipe + rebuild seeds + reset cache.
  // Keeping the temp root constant so realpath is stable.
  for (const entry of fs.readdirSync(tmpVault)) {
    if (entry === "audit.log") continue;
    fs.rmSync(path.join(tmpVault, entry), { recursive: true, force: true });
  }
  __resetGraphCache();

  // Star around `hub` (4 nodes link in: index, a, b, c) plus a second island.
  seed("index.md", "# Index\n\nSee [[hub]] and [look at p1](./projects/p1.md).\n");
  seed(
    "hub.md",
    [
      "# Hub",
      "",
      "Children: [[a]], [[b]], [[c]].",
      "",
      "Project: [p1](./projects/p1.md).",
    ].join("\n")
  );
  seed("a.md", "# A\n\nrefs [[hub]]\n");
  seed("b.md", "# B\n\nrefs [[hub]]\n");
  seed("c.md", "# C\n\nrefs [[hub]]\n");
  seed("projects/p1.md", "# P1\n\nrefs [[hub]]\n");
  seed("isolated.md", "# Lonely\n\nno links here.\n");
  seed("island/x.md", "# X\n\nrefs [[y]]\n");
  seed("island/y.md", "# Y\n\nrefs [[x]]\n");
});

// ---------------------------------------------------------------------------
// _graph_helpers — adjacency build, edge kind, cache
// ---------------------------------------------------------------------------

describe("_graph_helpers.buildAdjacency", () => {
  it("walks BOTH [[wikilinks]] and [text](url) markdown links", () => {
    const { adjacency } = buildAdjacency(tmpVault);
    // index has wiki link to hub AND inline link to projects/p1.md.
    const indexNbrs = adjacency.get("index.md");
    expect(indexNbrs).toBeTruthy();
    expect(indexNbrs!.has("hub.md")).toBe(true);
    expect(indexNbrs!.has("projects/p1.md")).toBe(true);
  });

  it("preserves edge `kind`: wiki / inline / both", () => {
    const { adjacency } = buildAdjacency(tmpVault);
    // index.md → hub.md is wiki-only.
    expect(adjacency.get("index.md")!.get("hub.md")).toBe<EdgeKind>("wiki");
    // index.md → projects/p1.md is inline-only.
    expect(adjacency.get("index.md")!.get("projects/p1.md")).toBe<EdgeKind>("inline");
    // hub ↔ p1 was forged from BOTH directions: hub uses inline `[p1](./...)`
    // while p1 uses wiki `[[hub]]`. The undirected edge collapses to 'both'.
    expect(adjacency.get("hub.md")!.get("projects/p1.md")).toBe<EdgeKind>("both");
    expect(adjacency.get("projects/p1.md")!.get("hub.md")).toBe<EdgeKind>("both");
    // Pure wiki neighbours of hub stay 'wiki'.
    expect(adjacency.get("hub.md")!.get("a.md")).toBe<EdgeKind>("wiki");
  });

  it("caches by max mtime + file count and returns the same object on hit", () => {
    const g1 = buildAdjacency(tmpVault);
    const g2 = buildAdjacency(tmpVault);
    expect(g2).toBe(g1); // identity equality on cache hit
  });

  it("invalidates the cache when a doc's mtime changes", async () => {
    const g1 = buildAdjacency(tmpVault);
    // Bump mtime on hub.md by one second so probeVaultStamp sees it.
    const hubAbs = path.join(tmpVault, "hub.md");
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(hubAbs, future, future);
    const g2 = buildAdjacency(tmpVault);
    expect(g2).not.toBe(g1);
  });

  it("self-links are dropped (a → a even if author writes [[a]] inside a.md)", () => {
    seed("self.md", "# Self\n\nlinks to [[self]] which should be ignored.\n");
    __resetGraphCache();
    const { adjacency } = buildAdjacency(tmpVault);
    expect(adjacency.get("self.md")?.has("self.md")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// get_vault_hubs
// ---------------------------------------------------------------------------

describe("get_vault_hubs", () => {
  it("ranks hub.md as the top hub (4 distinct inbound: index, a, b, c, p1)", async () => {
    const registry = makeRegistry();
    const res = (await registry.dispatch(
      "get_vault_hubs",
      { topN: 5 },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{
      totalDocs: number;
      hubs: Array<{ path: string; degree: number }>;
    }>(res);
    expect(body.totalDocs).toBe(9);
    expect(body.hubs[0]!.path).toBe("hub.md");
    // 5 distinct inbound: index, a, b, c, projects/p1
    expect(body.hubs[0]!.degree).toBe(5);
  });

  it("isolated docs have zero inbound degree", async () => {
    const registry = makeRegistry();
    const res = (await registry.dispatch(
      "get_vault_hubs",
      { topN: 100 },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{ hubs: Array<{ path: string; degree: number }> }>(res);
    const lonely = body.hubs.find((h) => h.path === "isolated.md");
    expect(lonely?.degree).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// get_shortest_path
// ---------------------------------------------------------------------------

describe("get_shortest_path", () => {
  it("returns the BFS path with length=hop count", async () => {
    const registry = makeRegistry();
    const res = (await registry.dispatch(
      "get_shortest_path",
      { fromPath: "a.md", toPath: "b.md" },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{
      reachable: boolean;
      length: number | null;
      path: string[] | null;
    }>(res);
    expect(body.reachable).toBe(true);
    // a → hub → b is the only short path.
    expect(body.path).toEqual(["a.md", "hub.md", "b.md"]);
    expect(body.length).toBe(2);
  });

  it("source == target returns a single-node path of length 0", async () => {
    const registry = makeRegistry();
    const res = (await registry.dispatch(
      "get_shortest_path",
      { fromPath: "hub.md", toPath: "hub.md" },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{ length: number | null; path: string[] | null }>(res);
    expect(body.path).toEqual(["hub.md"]);
    expect(body.length).toBe(0);
  });

  it("unreachable returns null and never throws", async () => {
    const registry = makeRegistry();
    const res = (await registry.dispatch(
      "get_shortest_path",
      { fromPath: "a.md", toPath: "island/x.md" },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{
      reachable: boolean;
      length: number | null;
      path: string[] | null;
    }>(res);
    expect(body.reachable).toBe(false);
    expect(body.path).toBeNull();
    expect(body.length).toBeNull();
  });

  it("missing endpoint returns null (does NOT throw)", async () => {
    const registry = makeRegistry();
    const res = (await registry.dispatch(
      "get_shortest_path",
      { fromPath: "a.md", toPath: "ghost.md" },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{ reachable: boolean; path: string[] | null }>(res);
    expect(body.reachable).toBe(false);
    expect(body.path).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// get_ego_graph
// ---------------------------------------------------------------------------

describe("get_ego_graph", () => {
  it("returns center + 1-hop neighbours and the spanning edges", async () => {
    const registry = makeRegistry();
    const res = (await registry.dispatch(
      "get_ego_graph",
      { docPath: "hub.md", k: 1 },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{
      center: string;
      nodes: Array<{ path: string; hops: number }>;
      edges: Array<{ from: string; to: string; kind: EdgeKind }>;
    }>(res);
    expect(body.center).toBe("hub.md");
    const nodePaths = new Set(body.nodes.map((n) => n.path));
    // hub plus index, a, b, c, projects/p1
    expect(nodePaths.has("hub.md")).toBe(true);
    expect(nodePaths.has("a.md")).toBe(true);
    expect(nodePaths.has("b.md")).toBe(true);
    expect(nodePaths.has("c.md")).toBe(true);
    expect(nodePaths.has("index.md")).toBe(true);
    expect(nodePaths.has("projects/p1.md")).toBe(true);
    // Center has hops=0.
    expect(body.nodes.find((n) => n.path === "hub.md")!.hops).toBe(0);

    // Find the hub ↔ p1 edge — it should be 'both' (inline from hub, wiki from p1).
    const both = body.edges.find(
      (e) =>
        (e.from === "hub.md" && e.to === "projects/p1.md") ||
        (e.from === "projects/p1.md" && e.to === "hub.md")
    );
    expect(both).toBeTruthy();
    expect(both!.kind).toBe("both");
  });

  it("k=2 reaches docs two hops away from a leaf", async () => {
    const registry = makeRegistry();
    const res = (await registry.dispatch(
      "get_ego_graph",
      { docPath: "a.md", k: 2 },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{
      nodes: Array<{ path: string; hops: number }>;
    }>(res);
    // a (hop 0) → hub (hop 1) → b/c/index/projects/p1 (hop 2)
    const byPath = new Map(body.nodes.map((n) => [n.path, n.hops]));
    expect(byPath.get("a.md")).toBe(0);
    expect(byPath.get("hub.md")).toBe(1);
    expect(byPath.get("b.md")).toBe(2);
    expect(byPath.get("c.md")).toBe(2);
    expect(byPath.get("index.md")).toBe(2);
    expect(byPath.get("projects/p1.md")).toBe(2);
    // isolated.md never appears.
    expect(byPath.has("isolated.md")).toBe(false);
  });

  it("returns an error envelope when center doc is unknown", async () => {
    const registry = makeRegistry();
    const res = (await registry.dispatch(
      "get_ego_graph",
      { docPath: "ghost.md", k: 2 },
      ctxFor()
    )) as { content: Array<{ text: string }>; isError?: boolean };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/not found/i);
  });
});

// ---------------------------------------------------------------------------
// get_related_within_hops
// ---------------------------------------------------------------------------

describe("get_related_within_hops", () => {
  it("returns hits sorted by score (closer hops + heavier edges win)", async () => {
    const registry = makeRegistry();
    const res = (await registry.dispatch(
      "get_related_within_hops",
      { docPath: "a.md", maxHops: 3, limit: 50 },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{
      source: string;
      results: Array<{ path: string; hops: number; score: number; weight: number }>;
    }>(res);
    expect(body.source).toBe("a.md");
    // hub is 1 hop, score should be highest.
    expect(body.results[0]!.path).toBe("hub.md");
    // All other hits are 2 hops (b, c, index, projects/p1) — score lower than hub.
    for (let i = 1; i < body.results.length; i++) {
      expect(body.results[i]!.score).toBeLessThanOrEqual(body.results[0]!.score);
    }
  });

  it("respects `limit`", async () => {
    const registry = makeRegistry();
    const res = (await registry.dispatch(
      "get_related_within_hops",
      { docPath: "hub.md", maxHops: 2, limit: 2 },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{
      totalReachable: number;
      results: Array<{ path: string }>;
    }>(res);
    expect(body.results.length).toBe(2);
    expect(body.totalReachable).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// get_communities
// ---------------------------------------------------------------------------

describe("get_communities", () => {
  it("separates the hub-star from the island component", async () => {
    const registry = makeRegistry();
    const res = (await registry.dispatch(
      "get_communities",
      { minSize: 2 },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{
      totalDocs: number;
      communityCount: number;
      communities: Array<{ id: string; size: number; members: string[] }>;
    }>(res);
    // hub-star ≥ 6 members (hub, a, b, c, index, projects/p1).
    const star = body.communities.find((c) => c.members.includes("hub.md"));
    expect(star).toBeTruthy();
    expect(star!.size).toBeGreaterThanOrEqual(6);
    expect(star!.members).toContain("a.md");
    expect(star!.members).toContain("b.md");
    expect(star!.members).toContain("c.md");
    // Island {x,y} is its own community.
    const island = body.communities.find((c) => c.members.includes("island/x.md"));
    expect(island).toBeTruthy();
    expect(new Set(island!.members)).toEqual(new Set(["island/x.md", "island/y.md"]));
    // The two communities are disjoint.
    const overlap = star!.members.filter((m) => island!.members.includes(m));
    expect(overlap.length).toBe(0);
  });

  it("filters out singletons when minSize=2 (isolated.md should be hidden)", async () => {
    const registry = makeRegistry();
    const res = (await registry.dispatch(
      "get_communities",
      { minSize: 2 },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{
      communities: Array<{ id: string; members: string[] }>;
    }>(res);
    const flat = body.communities.flatMap((c) => c.members);
    expect(flat).not.toContain("isolated.md");
  });

  it("includes singletons when minSize=1 (default behaviour)", async () => {
    const registry = makeRegistry();
    const res = (await registry.dispatch(
      "get_communities",
      {},
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{
      communities: Array<{ id: string; size: number; members: string[] }>;
    }>(res);
    const flat = body.communities.flatMap((c) => c.members);
    expect(flat).toContain("isolated.md");
    // The lonely doc is its own community of size 1.
    const lonely = body.communities.find((c) => c.members.includes("isolated.md"));
    expect(lonely?.size).toBe(1);
  });
});
