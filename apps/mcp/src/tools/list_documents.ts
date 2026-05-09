// SPDX-License-Identifier: Apache-2.0

/**
 * list_documents — paginated vault listing.
 *
 * Walks the vault, returns documents with frontmatter snippets, sorted by
 * mtime descending (newest first). Optional `pattern` filter on relative path.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolRegistry } from "../registry.ts";
import type { PathPolicy } from "../path-allowlist.ts";
import {
  findMarkdownFiles,
  extractHeadings,
  getDocStats,
  parseFrontmatter,
  jsonResult,
} from "./_shared.ts";

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "list_documents",
    {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: 'Optional substring filter on the file path, e.g. "projects".',
        },
        limit: { type: "number", description: "Max documents to return (default 200)." },
        offset: { type: "number", description: "Skip this many before returning (default 0)." },
      },
    },
    "List all markdown documents in the vault with metadata (word count, headings count, last modified, frontmatter snippet). Sorted by mtime desc.",
    async (args) => {
      const pattern = typeof args.pattern === "string" ? args.pattern.toLowerCase() : null;
      const limit = typeof args.limit === "number" ? args.limit : 200;
      const offset = typeof args.offset === "number" ? args.offset : 0;

      const files = findMarkdownFiles(opts.vaultPath);
      const rows = files
        .map((f) => {
          const rel = path.relative(opts.vaultPath, f);
          let content = "";
          try {
            content = fs.readFileSync(f, "utf-8");
          } catch {
            return null;
          }
          const fm = parseFrontmatter(content);
          const stats = getDocStats(content);
          const fileStat = fs.statSync(f);
          return {
            path: rel,
            words: stats.words,
            readingTimeMinutes: stats.readingTimeMinutes,
            lines: stats.lines,
            headings: extractHeadings(content).length,
            lastModified: fileStat.mtime.toISOString(),
            mtime: fileStat.mtimeMs,
            frontmatter: fm?.data ?? null,
          };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null)
        .filter((r) => !pattern || r.path.toLowerCase().includes(pattern))
        .sort((a, b) => b.mtime - a.mtime);

      const total = rows.length;
      const page = rows.slice(offset, offset + limit).map(({ mtime: _mtime, ...rest }) => rest);

      return jsonResult({
        vaultPath: opts.vaultPath,
        totalFiles: total,
        offset,
        limit,
        returned: page.length,
        documents: page,
      });
    }
  );
}
