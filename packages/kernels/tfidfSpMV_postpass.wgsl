// SPDX-License-Identifier: Apache-2.0

// tfidfSpMV_postpass — convert q16.16 fixed-point u32 scores to f32.
// Runs after the main scatter kernel. One thread per doc; trivial.

struct Params {
  n_docs   : u32,
  inv_scale: f32,  // 1.0 / 65536.0
};

@group(0) @binding(0) var<uniform>             params       : Params;
@group(0) @binding(1) var<storage, read>       scores_fixed : array<u32>;
@group(0) @binding(2) var<storage, read_write> scores_f32   : array<f32>;

const WG : u32 = 64u;

@compute @workgroup_size(WG, 1, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let d = gid.x;
  if (d >= params.n_docs) { return; }
  scores_f32[d] = f32(scores_fixed[d]) * params.inv_scale;
}
