// SPDX-License-Identifier: Apache-2.0

// Minimal ambient typings for troika-three-text. The library ships JS-only
// (no .d.ts in its package), and pulling in @types/troika-three-text would
// add a dep we don't otherwise need. We declare just the surface text-msdf.ts
// uses; the rest of the API (font selection, glyph events, etc.) stays
// unknown / untyped — fine, we're not exposing it elsewhere.

declare module "troika-three-text" {
  import * as THREE from "three";

  /** Single-string MSDF Text mesh. Subclass of THREE.Mesh; carries a small
   *  collection of self-managed setters that schedule a text-rebuild on
   *  the next sync(). All fields below are documented at
   *  https://protectwise.github.io/troika/troika-three-text/ */
  export class Text extends THREE.Mesh {
    text: string;
    fontSize: number;
    color: number | string;
    fillOpacity: number;
    /** Anchor in the local x-axis: 'left' | 'center' | 'right' or a fraction. */
    anchorX: string | number;
    /** Anchor in the local y-axis: 'top' | 'middle' | 'bottom' or a fraction. */
    anchorY: string | number;
    outlineColor: number | string;
    outlineWidth: number | string;
    outlineOpacity: number;
    /** Schedule a glyph-pack/render. Cheap when text content unchanged. */
    sync(callback?: () => void): void;
    /** Free the underlying font + glyph buffers. */
    dispose(): void;
  }
}
