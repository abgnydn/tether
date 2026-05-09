// SPDX-License-Identifier: Apache-2.0

// forceLayoutStep — N-body force sim for the vault orbit graph layout.
// Tile-based all-pairs N² repulsion with shared-memory reuse (Nyland/Harris/Prins),
// followed by center attraction + velocity-Verlet integration in the same kernel.
//
// CPU reference: ~/Documents/GitHub/markview/apps/web/src/components/vault/vault-orbit.tsx
// class VaultForceSim, lines 111–266. Constants port byte-for-byte from lines 164–173:
//   K_REPEL=0.9, MIN_D2=0.35, CENTER_K=0.03, DAMPING=0.86, MAX_V=6.0, CAP_DT=min(dt,0.05).
//
// Spring forces (explicit + semantic edges) live in a separate kernel (forceLayoutSprings.wgsl)
// because they are a sparse scatter and need atomicAdd via i32 fixed-point.
//
// This kernel runs in TWO passes per frame:
//   pass A — `accumulate_repel`: compute repulsion + center force, write into `force` buffer
//            (overwrite, NOT atomic — springs kernel adds on top using atomicAdd).
//   pass B — `integrate`: read `force`, integrate velocity + position, write `pos_out`.
// Springs kernel runs between A and B to add spring contributions.

struct Params {
  n        : u32,    // N nodes
  k_repel  : f32,    // 0.9
  min_d2   : f32,    // 0.35
  center_k : f32,    // 0.03
  damping  : f32,    // 0.86
  max_v    : f32,    // 6.0
  cap_dt   : f32,    // min(dt, 0.05)
  fp_scale : f32,    // 65536.0 — q16.16 scale for spring forces
};

// `force` is shared with forceLayoutSprings.wgsl. Sprung kernel uses atomicAdd<i32>
// on a reinterpreted view of the same buffer; here we only write/read non-atomically
// in pass A and pass B respectively (no concurrent access — passes are serialized).
@group(0) @binding(0) var<uniform>             params  : Params;
@group(0) @binding(1) var<storage, read>       pos     : array<vec3<f32>>;
@group(0) @binding(2) var<storage, read_write> vel     : array<vec3<f32>>;
@group(0) @binding(3) var<storage, read_write> pos_out : array<vec3<f32>>;
// Force accumulator: stored as 3×i32 fixed-point per node (q16.16) so the springs
// kernel can atomicAdd<i32> into it. The repulsion pass writes the repel+center
// force here in fixed-point too. Stride = 4 i32 per node (xyz + 1 pad for 16-byte align).
@group(0) @binding(4) var<storage, read_write> force_fixed : array<atomic<i32>>;

const TILE : u32 = 256u;
var<workgroup> shared_pos : array<vec3<f32>, TILE>;

// ----------------------------------------------------------------------------
// Pass A: repulsion (tiled N²) + center attraction → force_fixed (overwrite)
// ----------------------------------------------------------------------------
@compute @workgroup_size(TILE, 1, 1)
fn accumulate_repel(
  @builtin(global_invocation_id) gid : vec3<u32>,
  @builtin(local_invocation_id)  lid : vec3<u32>,
) {
  let i  = gid.x;
  let in_range = i < params.n;
  // Load self position (zero if out of range — guarded below).
  var pi : vec3<f32>;
  if (in_range) {
    pi = pos[i];
  } else {
    pi = vec3<f32>(0.0, 0.0, 0.0);
  }
  var f = vec3<f32>(0.0, 0.0, 0.0);

  // Tile sweep over all N positions.
  let n_tiles = (params.n + TILE - 1u) / TILE;
  for (var t : u32 = 0u; t < n_tiles; t = t + 1u) {
    let j = t * TILE + lid.x;
    if (j < params.n) {
      shared_pos[lid.x] = pos[j];
    } else {
      shared_pos[lid.x] = vec3<f32>(0.0, 0.0, 0.0);
    }
    workgroupBarrier();

    // Tile end may be ragged; clamp the inner loop.
    let tile_end = min(TILE, params.n - t * TILE);
    for (var k : u32 = 0u; k < tile_end; k = k + 1u) {
      let pj = shared_pos[k];
      let global_j = t * TILE + k;
      // Skip self (same as i==j; CPU code does j > i but symmetry of repulsion
      // means accumulating over j != i with full magnitude is equivalent to the
      // CPU's i<j with double-write, no factor-of-2 mismatch since CPU writes
      // BOTH fx[i]+=u and fx[j]-=u — every pair is fully accounted exactly once
      // for each endpoint. Here we re-derive: each thread i sums over all j != i,
      // each pair counted once per endpoint. Same total force as CPU.).
      if (global_j == i) { continue; }
      let d  = pi - pj;
      let d2 = max(params.min_d2, dot(d, d));
      let inv = inverseSqrt(d2);
      // CPU: ux = dx * inv * (K_REPEL / d2)
      //     = d * inv * K_REPEL / d2
      let s  = params.k_repel * inv / d2;
      f = f + d * s;
    }
    workgroupBarrier();
  }

  if (!in_range) { return; }

  // Gentle center attraction: f -= pi * CENTER_K  (CPU: fx[i] -= px[i]*CENTER_K).
  f = f - pi * params.center_k;

  // Write to fixed-point force buffer (overwrite). Springs kernel will atomicAdd on top.
  let base = i * 4u; // 4 i32 per node (xyz + pad)
  atomicStore(&force_fixed[base + 0u], i32(f.x * params.fp_scale));
  atomicStore(&force_fixed[base + 1u], i32(f.y * params.fp_scale));
  atomicStore(&force_fixed[base + 2u], i32(f.z * params.fp_scale));
  // Pad slot left untouched (not read).
}

// ----------------------------------------------------------------------------
// Pass B: integrate velocity + position from accumulated force_fixed.
// CPU lines 250–263.
// ----------------------------------------------------------------------------
@compute @workgroup_size(TILE, 1, 1)
fn integrate(
  @builtin(global_invocation_id) gid : vec3<u32>,
) {
  let i = gid.x;
  if (i >= params.n) { return; }

  let base = i * 4u;
  let fx = f32(atomicLoad(&force_fixed[base + 0u])) / params.fp_scale;
  let fy = f32(atomicLoad(&force_fixed[base + 1u])) / params.fp_scale;
  let fz = f32(atomicLoad(&force_fixed[base + 2u])) / params.fp_scale;
  let f  = vec3<f32>(fx, fy, fz);

  var v = vel[i];
  // CPU: v = (v + f * CAP_DT) * DAMPING
  v = (v + f * params.cap_dt) * params.damping;

  // Velocity clamp to MAX_V (CPU lines 254–259).
  let speed2 = dot(v, v);
  let max2   = params.max_v * params.max_v;
  if (speed2 > max2) {
    v = v * (params.max_v * inverseSqrt(speed2));
  }
  vel[i] = v;

  // Integrate position. CPU: p.x += v.x * CAP_DT.
  pos_out[i] = pos[i] + v * params.cap_dt;
}
