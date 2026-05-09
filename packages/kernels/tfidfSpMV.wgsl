// SPDX-License-Identifier: Apache-2.0

// tfidfSpMV — sparse posting reduction for keyword search.
// CSR-by-term scatter SpMV. One workgroup-grid axis per query term;
// threads stride through that term's posting list.
//
// WebGPU has no atomicAdd<f32> on storage buffers, so each contribution is
// quantized to q16.16 fixed-point (×65536) and added to a u32 accumulator.
// A second tiny postpass kernel converts u32 → f32.
//
// Diagnostic discipline (matches cosineSim/topK pattern):
//   - all inputs are storage<read>
//   - scores_fixed is storage<read_write> with atomic<u32>
//   - empty-term guard so zero-posting query terms don't underflow the loop

struct Params {
  n_query_terms : u32,
  vocab_size    : u32,
  n_docs        : u32,
  _pad          : u32,
};

@group(0) @binding(0) var<uniform>             params       : Params;
// CSR posting list: term_offsets[t] .. term_offsets[t+1]-1 are postings of term t.
@group(0) @binding(1) var<storage, read>       term_offsets : array<u32>;            // V+1 entries
@group(0) @binding(2) var<storage, read>       posting_doc  : array<u32>;            // total postings × u32
@group(0) @binding(3) var<storage, read>       posting_w    : array<f32>;            // total postings × f32
@group(0) @binding(4) var<storage, read>       q_term       : array<u32>;            // Q query term ids
@group(0) @binding(5) var<storage, read>       q_w          : array<f32>;            // Q query term weights
@group(0) @binding(6) var<storage, read_write> scores_fixed : array<atomic<u32>>;    // N × u32, q16.16

const WG : u32 = 64u;

// Q16.16 fixed-point scale factor. Matches postpass divisor in tfidfSpMV_postpass.wgsl.
const FIXED_SCALE : f32 = 65536.0;

@compute @workgroup_size(WG, 1, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  // gid.y = query-term index, gid.x = posting stride within that term.
  let qi = gid.y;
  if (qi >= params.n_query_terms) { return; }

  let t = q_term[qi];
  // Guard against out-of-range term ids — zero-contribution.
  if (t >= params.vocab_size) { return; }

  let qw    = q_w[qi];
  let start = term_offsets[t];
  let end   = term_offsets[t + 1u];

  // Stride loop: each thread handles every WG-th posting from `start + gid.x`.
  for (var p : u32 = start + gid.x; p < end; p = p + WG) {
    let doc = posting_doc[p];
    if (doc >= params.n_docs) { continue; }
    let pw = posting_w[p];
    // Quantize contribution to q16.16 fixed-point. With qw, pw both in [0, 1] for
    // unit-normalized TF-IDF, max increment is 65536 → safely within u32.
    // For Q=10 query terms, worst-case accumulator is ~10 × 65536 = 655360.
    let inc : u32 = u32(qw * pw * FIXED_SCALE);
    atomicAdd(&scores_fixed[doc], inc);
  }
}
