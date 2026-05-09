// SPDX-License-Identifier: Apache-2.0

/**
 * render_document — markdown → standalone .html string.
 *
 * Approval: auto (compute only — does NOT write to disk; `share_document`
 * uses the same renderer and does the R2 upload).
 *
 * Arg shape preserved from the OLD repo:
 *   - path        (required)
 *   - outputPath  (optional) — when provided, ALSO writes the html to that
 *                  path inside the vault (for users who want a local
 *                  artifact). Subject to the path allowlist.
 *   - theme       ("light" | "dark") — default "dark"
 *   - title       (optional) — overrides `<title>`. Falls back to first H1
 *                  → frontmatter `title:` → file basename.
 *
 * The renderer is in `_render_helpers.ts` so `share_document` can call it
 * directly without going through the registry.
 *
 * Wikilink resolution: `render_document` resolves against the actual vault
 * — if `[[my-note]]` matches a markdown file, the link points to
 * `./<basename>.html` (the convention assumes a sibling html drop). When
 * the slug doesn't match anything, the link goes inert.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import {
  findMarkdownFiles,
  parseFrontmatter,
  jsonResult,
  errorResult,
} from "./_shared.ts";
import { renderStandaloneHtml } from "./_render_helpers.ts";
import { hashContent } from "./_write_shared.ts";

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "render_document",
    {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path to the markdown document." },
        outputPath: {
          type: "string",
          description:
            "Optional — also write the html to this vault-relative path. Omit to compute only and return the html string.",
        },
        theme: {
          type: "string",
          enum: ["light", "dark"],
          description: "Default color scheme. The reader can toggle in the UI.",
        },
        title: { type: "string", description: "Override the <title> meta." },
      },
      required: ["path"],
    },
    "Render a markdown doc to a standalone HTML string. CDN-loaded Mermaid + KaTeX + Shiki, light/dark palette inline. Optionally also writes to outputPath.",
    async (args, ctx) => {
      const filePath = String(args.path);
      const outputPath = typeof args.outputPath === "string" ? args.outputPath : undefined;
      const theme = (args.theme === "light" ? "light" : "dark") as "light" | "dark";
      const titleArg = typeof args.title === "string" ? args.title : undefined;

      let safe: string;
      try {
        safe = opts.policy.resolveSafe(filePath, opts.vaultPath);
      } catch (err) {
        if (err instanceof PathDeniedError) return errorResult(err.message);
        throw err;
      }

      let content: string;
      try {
        content = fs.readFileSync(safe, "utf-8");
      } catch (err) {
        return errorResult(`Could not read ${filePath}: ${(err as Error).message}`);
      }

      // Title resolution: explicit override → frontmatter `title:` → first H1
      // → basename.
      const fm = parseFrontmatter(content);
      const fmTitle = fm && typeof fm.data["title"] === "string" ? (fm.data["title"] as string) : undefined;
      const body = fm?.content ?? content;
      const h1Match = body.match(/^#\s+(.+?)\s*$/m);
      const h1Title = h1Match?.[1]?.trim();
      const baseName = path.basename(filePath, path.extname(filePath));
      const title = titleArg || h1Title || fmTitle || baseName;

      // Wikilink resolver — vault mode. Build a basename → relative-path
      // index of every md in the vault, point matches at `./<basename>.html`,
      // mark misses as inert.
      const allFiles = findMarkdownFiles(opts.vaultPath);
      const slugIndex = new Map<string, string>();
      for (const f of allFiles) {
        const rel = path.relative(opts.vaultPath, f);
        const stem = path.basename(rel, path.extname(rel));
        if (!slugIndex.has(stem)) slugIndex.set(stem, stem);
      }
      const html = renderStandaloneHtml(body, {
        title,
        theme,
        description: fmTitle ? title : undefined,
        resolveWikilink: (slug) => {
          const match = slugIndex.get(slug);
          return match ? { resolved: true, href: `./${match}.html` } : { resolved: false };
        },
      });

      let written: string | null = null;
      let after_hash: string | null = null;
      if (outputPath) {
        let outSafe: string;
        try {
          outSafe = opts.policy.resolveSafe(outputPath, opts.vaultPath, { mustExist: false });
        } catch (err) {
          if (err instanceof PathDeniedError) return errorResult(err.message);
          throw err;
        }
        fs.mkdirSync(path.dirname(outSafe), { recursive: true });
        fs.writeFileSync(outSafe, html, "utf-8");
        written = path.relative(opts.vaultPath, outSafe);
        after_hash = await hashContent(html);
      }

      // Stash the doc-path hash on the audit row via the registry's existing
      // dispatch envelope — we surface it in the JSON return so it shows up
      // in the audit if the consumer logs the response. The registry's
      // own audit-row already includes args_hash; this is in-band data.
      const docPathHash = (await hashContent(filePath)).slice(0, 19);

      void ctx;

      return jsonResult({
        rendered: filePath,
        title,
        theme,
        bytes: Buffer.byteLength(html, "utf-8"),
        hasMermaid: /^```mermaid\b/m.test(body),
        hasMath: /\$\$[\s\S]+?\$\$|\$[^\s$][^$]*\$/m.test(body),
        wrote: written,
        after_hash,
        docPathHash,
        html,
      });
    },
  );
}
