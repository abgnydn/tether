// SPDX-License-Identifier: Apache-2.0

// @markview/viewer — barrel re-exports from ./src/.
//
// Importing this module registers the `<markview-doc>` custom element as a
// side-effect (idempotent). Solid/React consumers in the v2 monorepo import
// this; the standalone CDN bundle is built from `src/index.ts` directly via
// `dist-config.ts`.
export * from "./src/index.js";
