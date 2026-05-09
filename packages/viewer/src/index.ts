// SPDX-License-Identifier: Apache-2.0

// @markview/viewer — framework-free markdown viewer custom element.
//
// Importing this module *registers* `<markview-doc>` on the global custom
// element registry as a side-effect (idempotent — safe to import many times).
// It also re-exports the class for advanced consumers that want to subclass
// or call methods imperatively.
//
//   <script type="module" src="./markview-doc.js"></script>
//   <markview-doc src="/notes/hello.md" theme="dark" base="/n"></markview-doc>

import { MarkviewDoc, registerMarkviewDoc } from "./markview-doc.js";

// Side-effect: register on import.
registerMarkviewDoc();

export { MarkviewDoc, registerMarkviewDoc };
export {
  parseFrontmatter,
  renderMarkdown,
  slugify,
  escapeHtml,
  CDN,
  type Frontmatter,
  type RenderOptions,
} from "./render.js";
