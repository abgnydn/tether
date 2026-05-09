// SPDX-License-Identifier: Apache-2.0

// forceLayoutSprings — sparse spring-force scatter for the orbit force sim.
// CPU reference: ~/Documents/GitHub/markview/apps/web/src/components/vault/vault-orbit.tsx
// lines 213–239 (explicit edges + semantic edges).
//
// WebGPU has no `atomicAdd<f32>` — we quantize the spring increment to q16.16 i32
// and atomicAdd<i32> into the shared `force_fixed` buffer that forceLayoutStep
// already wrote in its repulsion pass. The integrate pass then reads f32 from the
// fixed-point buffer and the q16.16 noise (~1.5e-5 force units) is well below the
// damping floor at DAMPING=0.86.
//
// One thread per edge. Each edge contributes equal-and-opposite force to its two
// endpoints — done as two atomicAdd calls per axis per edge (6 atomics/edge).
// At E ≈ 5N edges this is ~30 atomics/node — contention is low because edges are
// sparse (each node touches ~5 edges, scattered across the buffer).
//
// `edges` layout: array of vec4<u32> per edge: (a, b, kind, w_packed). `kind` is
// 0 for explicit (full-strength K_SPRING, REST), 1 for semantic (K_SPRING_SEM,
// REST_SEM, weight `w`). w is packed as bitcast<f32> into the u32 slot for kind==1;
// for kind==0 it's ignored.

struct SpringParams {
  n_edges       : u32,
  k_spring      : f32,    // 0.06 — explicit edge stiffness
  k_spring_sem  : f32,    // 0.03 — semantic edge stiffness
  rest          : f32,    // 2.2  — explicit rest length
  rest_sem      : f32,    // 2.8  — semantic rest length
  fp_scale      : f32,    // 65536.0 — q16.16
  _pad0         : u32,
  _pad1         : u32,
};

struct Edge {
  a       : u32,
  b       : u32,
  kind    : u32,   // 0 = explicit, 1 = semantic
  w_bits  : u32,   // f32 weight bit-packed (semantic only); ignored if kind==0
};

@group(0) @binding(0) var<uniform>             params      : SpringParams;
@group(0) @binding(1) var<storage, read>       pos         : array<vec3<f32>>;
@group(0) @binding(2) var<storage, read>       edges       : array<Edge>;
@group(0) @binding(3) var<storage, read_write> force_fixed : array<atomic<i32>>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let e = gid.x;
  if (e >= params.n_edges) { return; }

  let edge = edges[e];
  let ia = edge.a;
  let ib = edge.b;

  let pa = pos[ia];
  let pb = pos[ib];
  let d  = pb - pa;                          // vector from a → b (matches CPU lines 218–220)
  let dist2 = dot(d, d);
  // CPU: dist = Math.sqrt(...) || 0.01  → guard against zero distance.
  let dist  = max(sqrt(dist2), 0.01);

  var k_eff : f32;
  if (edge.kind == 0u) {
    // Explicit edge — full strength.
    // CPU: k = (K_SPRING * (dist - REST)) / dist
    k_eff = (params.k_spring * (dist - params.rest)) / dist;
  } else {
    // Semantic edge — softer, weighted by cosine similarity w.
    // CPU: k = (K_SPRING_SEM * w * (dist - REST_SEM)) / dist
    let w = bitcast<f32>(edge.w_bits);
    k_eff = (params.k_spring_sem * w * (dist - params.rest_sem)) / dist;
  }

  // CPU lines 223–225 / 237–239:
  //   fx[ia] += dx*k;  fx[ib] -= dx*k
  // i.e. equal-and-opposite. Here we scatter to force_fixed (q16.16) via atomicAdd<i32>.
  let f_vec = d * k_eff;
  let fx_inc = i32(f_vec.x * params.fp_scale);
  let fy_inc = i32(f_vec.y * params.fp_scale);
  let fz_inc = i32(f_vec.z * params.fp_scale);

  let base_a = ia * 4u;
  let base_b = ib * 4u;
  atomicAdd(&force_fixed[base_a + 0u],  fx_inc);
  atomicAdd(&force_fixed[base_a + 1u],  fy_inc);
  atomicAdd(&force_fixed[base_a + 2u],  fz_inc);
  atomicAdd(&force_fixed[base_b + 0u], -fx_inc);
  atomicAdd(&force_fixed[base_b + 1u], -fy_inc);
  atomicAdd(&force_fixed[base_b + 2u], -fz_inc);
}
