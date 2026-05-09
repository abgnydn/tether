// SPDX-License-Identifier: Apache-2.0

// topK · Stage 1 — per-workgroup local top-K via in-shared-memory bitonic sort.
// 1024 sims per workgroup. Each thread owns 4 elements.
// Output: per-workgroup descending top-K → global partial buffer as vec2<f32>(sim, bitcast<f32>(idx)).
// Stage 2 (final merge across n_workgroups partials) runs on CPU.
//
// Defensive rewrite (2026-04-26): explicit if/else for bitonic comparator instead of
// select<bool>; loop variable renamed to `stage` to avoid shadowing `params.k`.

struct Params {
  n: u32,
  k: u32,
};

@group(0) @binding(0) var<uniform>             params  : Params;
@group(0) @binding(1) var<storage, read>       sims    : array<f32>;
@group(0) @binding(2) var<storage, read_write> partial : array<vec2<f32>>;

const WG : u32 = 256u;
const PER_THREAD : u32 = 4u;
const TILE : u32 = 1024u; // WG * PER_THREAD

var<workgroup> shared_v : array<f32, 1024>;
var<workgroup> shared_i : array<u32, 1024>;

@compute @workgroup_size(WG, 1, 1)
fn main(
  @builtin(local_invocation_id) lid : vec3<u32>,
  @builtin(workgroup_id)        wid : vec3<u32>,
) {
  // Load 4 elements per thread into shared (with -INF padding for tail).
  for (var t : u32 = 0u; t < PER_THREAD; t = t + 1u) {
    let s = lid.x * PER_THREAD + t;
    let g = wid.x * TILE + s;
    if (g < params.n) {
      shared_v[s] = sims[g];
      shared_i[s] = g;
    } else {
      // Padding marker: any value smaller than any real sim. Don't use the
      // exact f32 minimum literal — abstract-float parsing rounds it past
      // FLT_MIN and rejects. -1e30 is plenty for our use case (sims live in ~[-50, 50]).
      shared_v[s] = -1e30;
      shared_i[s] = 0xffffffffu;
    }
  }
  workgroupBarrier();

  // Bitonic sort, monotonic descending across the whole 1024-wide tile.
  // 10 outer stages (`stage` = 2,4,...,1024) × up to 10 sub-stages (`sub`).
  for (var stage : u32 = 2u; stage <= TILE; stage = stage << 1u) {
    for (var sub : u32 = stage >> 1u; sub > 0u; sub = sub >> 1u) {
      for (var t : u32 = 0u; t < PER_THREAD; t = t + 1u) {
        let i = lid.x * PER_THREAD + t;
        let ixj = i ^ sub;
        if (ixj > i) {
          let desc = ((i & stage) == 0u);
          let a = shared_v[i];
          let b = shared_v[ixj];
          // Explicit branch (avoids select<bool> which some WGSL compilers reject):
          //   desc=true   → swap when a < b (so larger lands at lower index)
          //   desc=false  → swap when a > b (ascending)
          var should_swap : bool;
          if (desc) {
            should_swap = a < b;
          } else {
            should_swap = a > b;
          }
          if (should_swap) {
            shared_v[i] = b; shared_v[ixj] = a;
            let ti = shared_i[i];
            shared_i[i] = shared_i[ixj];
            shared_i[ixj] = ti;
          }
        }
      }
      workgroupBarrier();
    }
  }

  // After bitonic, shared_v[0..K-1] holds this workgroup's descending top-K.
  // Thread 0 writes to global partial buffer.
  if (lid.x == 0u) {
    let base = wid.x * params.k;
    for (var i : u32 = 0u; i < params.k; i = i + 1u) {
      partial[base + i] = vec2<f32>(shared_v[i], bitcast<f32>(shared_i[i]));
    }
  }
}
