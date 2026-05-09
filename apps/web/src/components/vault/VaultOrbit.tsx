// SPDX-License-Identifier: Apache-2.0

// Re-export shim — the original v2 sketch lived here as a 793-line single
// file. Hephaestus replaced it with a multi-file port under ./orbit/ so the
// scene/postfx/brain/nodes/edges/active-link/labels can each be reasoned
// about in isolation. This shim preserves the existing
// `import { VaultOrbit } from "./VaultOrbit"` call site in VaultExperience.

export { default as VaultOrbit, default } from "./orbit/VaultOrbit3D";
export type { VaultOrbit3DProps as VaultOrbitProps, Edge } from "./orbit/VaultOrbit3D";
