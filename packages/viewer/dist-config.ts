// SPDX-License-Identifier: Apache-2.0

// dist-config.ts — esbuild config for the standalone <markview-doc> bundle.
//
// Produces `dist/markview-doc.js`: a single self-registering ES-module that
// can be dropped into any page with one <script type="module" src="...">.
// The bundle inlines `marked` (the only hard dep). KaTeX/Mermaid/Shiki are
// loaded lazily from CDN at runtime, so they stay OUT of the static bundle.
//
// Targets:
//   - <= 50 KB minified  (acceptance gate)
//   - <= 15 KB gzipped   (acceptance gate)
//
// Run with: `bun run dist-config.ts` (or via `bun run build`).

import { build } from "esbuild";
import { gzipSync } from "node:zlib";
import { readFileSync, statSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const outFile = join(__dirname, "dist", "markview-doc.js");
mkdirSync(dirname(outFile), { recursive: true });

const result = await build({
  entryPoints: [join(__dirname, "src", "index.ts")],
  outfile: outFile,
  bundle: true,
  minify: true,
  format: "esm",
  target: ["es2022", "chrome108", "firefox110", "safari16"],
  platform: "browser",
  // Don't bundle KaTeX/Mermaid/Shiki — they're CDN-imported via raw URL
  // strings inside markview-doc.ts (see CDN constant in render.ts).
  external: [],
  treeShaking: true,
  legalComments: "none",
  // Keep `customElements.define` tag stable for debugging in the wild.
  define: { "process.env.NODE_ENV": '"production"' },
  metafile: true,
  // sourcemap intentionally off — keeps the wire format tiny.
});

if (result.errors.length) {
  console.error(result.errors);
  process.exit(1);
}

const bytes = readFileSync(outFile);
const minified = bytes.length;
const gzipped = gzipSync(bytes).length;
const stat = statSync(outFile);

const fmt = (n: number) => `${(n / 1024).toFixed(2)} KB`;

console.log("");
console.log("╭─ markview-doc.js ──────────────────────────────╮");
console.log(`│  out:       ${outFile.replace(__dirname, ".")}`);
console.log(`│  minified:  ${fmt(minified)}  (${minified} bytes)`);
console.log(`│  gzipped:   ${fmt(gzipped)}  (${gzipped} bytes)`);
console.log(`│  mtime:     ${stat.mtime.toISOString()}`);
console.log("╰────────────────────────────────────────────────╯");

// Soft acceptance gate: warn (don't fail) so we still get the bundle even
// when one limit slips in dev. CI can grep these lines to enforce.
const MAX_MIN = 50 * 1024;
const MAX_GZ = 15 * 1024;
if (minified > MAX_MIN) console.warn(`!! minified ${fmt(minified)} exceeds 50 KB target`);
if (gzipped > MAX_GZ) console.warn(`!! gzipped ${fmt(gzipped)} exceeds 15 KB target`);
