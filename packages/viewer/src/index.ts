// SPDX-License-Identifier: Apache-2.0

// @tether/viewer — framework-free markdown viewer custom element.
//
// Importing this module *registers* `<tether-doc>` on the global custom
// element registry as a side-effect (idempotent — safe to import many times).
// It also re-exports the class for advanced consumers that want to subclass
// or call methods imperatively.
//
//   <script type="module" src="./tether-doc.js"></script>
//   <tether-doc src="/notes/hello.md" theme="dark" base="/n"></tether-doc>

import { TetherDoc, registerTetherDoc } from "./tether-doc.js";

// Side-effect: register on import.
registerTetherDoc();

export { TetherDoc, registerTetherDoc };
export {
  parseFrontmatter,
  renderMarkdown,
  slugify,
  escapeHtml,
  CDN,
  type Frontmatter,
  type RenderOptions,
} from "./render.js";
