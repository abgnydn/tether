// SPDX-License-Identifier: Apache-2.0

// kHopBFS — frontier-based level-synchronous BFS over CSR adjacency.
// One thread per node in the current frontier; for each node it scans its
// out-neighbors, claims unvisited ones via atomicOr on a packed bitmap, and
// appends survivors to frontier_out via atomicAdd on a counter.
//
// Race tolerance (by design): two threads may discover the same neighbor
// simultaneously. Both will atomicOr the same bit; the loser sees the bit
// already set on the prior-value return and silently drops its enqueue.
// Level-sync BFS tolerates this — don't "fix" the race.
//
// Diagnostic discipline (matches cosineSim/topK pattern):
//   - empty-frontier guard
//   - hop_of holds 0xffffffff for unvisited so the host can distinguish
//     "untouched" from "level 0 = source"

struct Params {
  level        : u32,
  frontier_len : u32,
  n_nodes      : u32,
  _pad         : u32,
};

@group(0) @binding(0) var<uniform>             params       : Params;
@group(0) @binding(1) var<storage, read>       row_offsets  : array<u32>;          // CSR: N+1
@group(0) @binding(2) var<storage, read>       col_indices  : array<u32>;          // CSR: total edges
@group(0) @binding(3) var<storage, read>       frontier_in  : array<u32>;          // current frontier ids
@group(0) @binding(4) var<storage, read_write> frontier_out : array<atomic<u32>>;  // [count, ids...]
@group(0) @binding(5) var<storage, read_write> visited      : array<atomic<u32>>;  // bitmap, ceil(N/32) u32
@group(0) @binding(6) var<storage, read_write> hop_of       : array<u32>;          // N entries, 0xffffffff = unvisited

const WG : u32 = 64u;

@compute @workgroup_size(WG, 1, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let f = gid.x;
  if (f >= params.frontier_len) { return; }

  let u = frontier_in[f];
  if (u >= params.n_nodes) { return; }

  let start = row_offsets[u];
  let end   = row_offsets[u + 1u];

  for (var e : u32 = start; e < end; e = e + 1u) {
    let v = col_indices[e];
    if (v >= params.n_nodes) { continue; }
    let word = v >> 5u;
    let bit  = 1u << (v & 31u);
    let prev = atomicOr(&visited[word], bit);
    if ((prev & bit) == 0u) {
      // First claimer — record level and enqueue.
      hop_of[v] = params.level;
      // frontier_out[0] is the count slot; ids start at index 1.
      let slot = atomicAdd(&frontier_out[0], 1u);
      // Plain (non-atomic) store is OK: each `slot` is unique by construction.
      // WGSL doesn't let us write through `&frontier_out[slot+1]` with non-atomic
      // semantics on an atomic<u32> array element, so we use atomicStore.
      atomicStore(&frontier_out[slot + 1u], v);
    }
  }
}
