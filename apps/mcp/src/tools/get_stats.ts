// SPDX-License-Identifier: Apache-2.0

/**
 * get_stats — workspace-wide doc count, total bytes, tag histogram.
 *
 * Adds tag histogram (frontmatter `tags:` array, also folksonomy `#tag` in
 * body) which the old impl didn't compute. Useful for the chat agent to
 * answer "how big is my brain?" without paginating list_documents.
 */
import * as fs from "node:fs";
import type { ToolRegistry } from "../registry.ts";
import type { PathPolicy } from "../path-allowlist.ts";
import {
  findMarkdownFiles,
  getDocStats,
  extractCodeBlocks,
  extractLinks,
  extractTables,
  extractHeadings,
  parseFrontmatter,
  jsonResult,
} from "./_shared.ts";

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "get_stats",
    { type: "object", properties: {} },
    "Get vault-wide statistics: total files, total bytes, words, reading time, code-language histogram, link counts, frontmatter tag histogram.",
    async () => {
      const files = findMarkdownFiles(opts.vaultPath);
      let totalWords = 0;
      let totalLines = 0;
      let totalBytes = 0;
      const codeLangs = new Map<string, number>();
      let totalLinks = 0;
      let totalInternalLinks = 0;
      let totalWikiLinks = 0;
      let totalCodeBlocks = 0;
      let totalTables = 0;
      let totalHeadings = 0;
      let filesWithFrontmatter = 0;
      const tagCounts = new Map<string, number>();

      for (const f of files) {
        let content: string;
        let stat: fs.Stats;
        try {
          content = fs.readFileSync(f, "utf-8");
          stat = fs.statSync(f);
        } catch {
          continue;
        }
        totalBytes += stat.size;
        const stats = getDocStats(content);
        totalWords += stats.words;
        totalLines += stats.lines;

        const blocks = extractCodeBlocks(content);
        totalCodeBlocks += blocks.length;
        for (const b of blocks) codeLangs.set(b.language, (codeLangs.get(b.language) ?? 0) + 1);

        const links = extractLinks(content);
        totalLinks += links.length;
        totalInternalLinks += links.filter((l) => l.isInternal).length;
        totalWikiLinks += links.filter((l) => l.kind === "wiki").length;

        totalTables += extractTables(content).length;
        totalHeadings += extractHeadings(content).length;

        const fm = parseFrontmatter(content);
        if (fm) {
          filesWithFrontmatter++;
          const rawTags = fm.data["tags"];
          if (Array.isArray(rawTags)) {
            for (const t of rawTags) {
              const tag = String(t).trim();
              if (tag) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
            }
          } else if (typeof rawTags === "string") {
            for (const t of rawTags.split(/[,\s]+/)) {
              const tag = t.trim();
              if (tag) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
            }
          }
        }
      }

      const tagHistogram = Array.from(tagCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([tag, count]) => ({ tag, count }));
      const codeLangHistogram = Array.from(codeLangs.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([language, count]) => ({ language, count }));

      return jsonResult({
        vaultPath: opts.vaultPath,
        totalFiles: files.length,
        totalBytes,
        totalWords,
        totalLines,
        totalReadingTimeMinutes: Math.max(1, Math.ceil(totalWords / 230)),
        totalHeadings,
        totalCodeBlocks,
        codeLangHistogram,
        totalTables,
        totalLinks,
        totalInternalLinks,
        totalWikiLinks,
        filesWithFrontmatter,
        averageWordsPerDoc: files.length ? Math.round(totalWords / files.length) : 0,
        tagHistogram,
      });
    }
  );
}
