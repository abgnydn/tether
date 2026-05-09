// SPDX-License-Identifier: Apache-2.0

// markview-brain v2 WGSL kernels.
// Per Prometheus's MIGRATION.md, build order: cosineSim → topK → forceLayoutStep → tfidfSpMV → kHopBFS.

// Kernel 1 — cosineSim (1M × 384 int8 cosine similarity)
export {
  createDevice,
  setupCosineSim,
  uploadCorpus,
  runCosineSim,
  disposeCosineSim,
  peekSims,
  type CosineSimSetup,
  type CosineSimResult,
  type DeviceCaps,
  type SimsDiag,
} from "./cosineSim";

// Kernel 2 — topK (per-workgroup bitonic, chained off cosineSim's output)
export {
  setupSearch,
  runSearch,
  disposeSearch,
  disposeSearchAll,
  type SearchSetup,
  type SearchResult,
} from "./search";

// Kernel 3 — forceLayoutStep (N-body force sim for the vault orbit)
export {
  FORCE_CONSTANTS,
  setupForceLayout,
  stepForceLayout,
  disposeForceLayout,
  peekPositions,
  type ForceEdge,
  type ForceEdgeKind,
  type ForceLayoutSetup,
} from "./forceLayoutStep";

// Kernel 4 — tfidfSpMV (sparse posting reduction for keyword search)
export {
  setupTfidfSpMV,
  uploadPostings,
  runTfidfSpMV,
  disposeTfidfSpMV,
  buildRandomCSR,
  type TfidfSpMVSetup,
  type TfidfSpMVResult,
} from "./tfidfSpMV";

// Kernel 5 — kHopBFS (level-synchronous BFS for ego graphs)
export {
  setupKHopBFS,
  runKHopBFS,
  disposeKHopBFS,
  buildRandomGraph,
  type KHopBFSSetup,
  type KHopBFSResult,
} from "./kHopBFS";
