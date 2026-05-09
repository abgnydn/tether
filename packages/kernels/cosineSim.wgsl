// SPDX-License-Identifier: Apache-2.0

// cosineSim — 1M × 384 int8 cosine similarity, single query
// Manual-unpack path (no shader-i8 feature required).
// One thread = one doc. Each doc has 96 u32 values, each u32 packs 4 i8.

struct Params {
  n_docs: u32,
  dim_packed: u32,  // dim / 4
};

@group(0) @binding(0) var<uniform>             params  : Params;
@group(0) @binding(1) var<storage, read>       corpus  : array<u32>;
@group(0) @binding(2) var<storage, read>       query   : array<u32>;
@group(0) @binding(3) var<storage, read>       scales  : array<f32>;  // [..n_docs] = doc scales, [n_docs] = query scale
@group(0) @binding(4) var<storage, read_write> sims    : array<f32>;

// extractBits on a signed type does sign-extension per WGSL spec.
fn dot4_i8_packed(a: u32, b: u32) -> i32 {
  let a0 = extractBits(i32(a),  0u, 8u);
  let a1 = extractBits(i32(a),  8u, 8u);
  let a2 = extractBits(i32(a), 16u, 8u);
  let a3 = extractBits(i32(a), 24u, 8u);
  let b0 = extractBits(i32(b),  0u, 8u);
  let b1 = extractBits(i32(b),  8u, 8u);
  let b2 = extractBits(i32(b), 16u, 8u);
  let b3 = extractBits(i32(b), 24u, 8u);
  return a0 * b0 + a1 * b1 + a2 * b2 + a3 * b3;
}

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let doc = gid.x;
  if (doc >= params.n_docs) { return; }

  var acc: i32 = 0;
  let base = doc * params.dim_packed;
  for (var k: u32 = 0u; k < params.dim_packed; k = k + 1u) {
    acc = acc + dot4_i8_packed(corpus[base + k], query[k]);
  }
  let s_doc   = scales[doc];
  let s_query = scales[params.n_docs];
  sims[doc] = f32(acc) * s_doc * s_query;
}
