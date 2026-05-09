// SPDX-License-Identifier: Apache-2.0

/**
 * get_links — extract `[text](url)` AND `[[wikilinks]]` from a doc or vault.
 *
 * Fixes the gift's flagged gap: the OLD validator only counted markdown
 * inline links. Here both kinds are returned with `kind: 'inline' | 'wiki'`,
 * and broken-link detection works for both (wiki via basename slug index,
 * inline via relative-path resolve).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import {
  findMarkdownFiles,
  extractLinks,
  buildSlugIndex,
  jsonResult,
  errorResult,
  type MdLink,
} from "./_shared.ts";

interface ResolvedLink extends MdLink {
  resolvedPath?: string | null;
  exists?: boolean;
}

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "get_links",
    {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative path to a specific document. If omitted, scans all documents.",
        },
        internalOnly: {
          type: "boolean",
          description: "If true, only return internal links (markdown + wikilinks).",
        },
      },
    },
    "Extract outgoing links from a document or the entire vault. Returns both inline `[text](url)` and Obsidian-style `[[wikilinks]]`. Internal targets are validated against the vault basename index.",
    async (args) => {
      const filePath = typeof args.path === "string" ? args.path : null;
      const internalOnly = args.internalOnly === true;

      const allFiles = findMarkdownFiles(opts.vaultPath);
      const allRelative = new Set(allFiles.map((f) => path.relative(opts.vaultPath, f)));
      const slugIndex = buildSlugIndex(opts.vaultPath, allFiles);

      const processFile = (fAbs: string): { file: string; links: ResolvedLink[] } => {
        const content = fs.readFileSync(fAbs, "utf-8");
        let links = extractLinks(content);
        if (internalOnly) links = links.filter((l) => l.isInternal);
        const relative = path.relative(opts.vaultPath, fAbs);
        const resolved: ResolvedLink[] = links.map((l) => {
          if (!l.isInternal) return { ...l };
          if (l.kind === "wiki") {
            const target = slugIndex.byBase.get(l.href);
            return { ...l, resolvedPath: target ?? null, exists: target !== undefined };
          }
          const cleanHref = (l.href.split("#")[0] ?? "").split("?")[0] ?? "";
          if (!cleanHref) return { ...l, resolvedPath: null, exists: false };
          const r = path.normalize(path.join(path.dirname(relative), cleanHref));
          return { ...l, resolvedPath: r, exists: allRelative.has(r) };
        });
        return { file: relative, links: resolved };
      };

      if (filePath) {
        let safe: string;
        try {
          safe = opts.policy.resolveSafe(filePath, opts.vaultPath);
        } catch (err) {
          if (err instanceof PathDeniedError) return errorResult(err.message);
          throw err;
        }
        return jsonResult(processFile(safe));
      }

      const results = allFiles.map(processFile);
      const brokenLinks = results.flatMap((r) =>
        r.links
          .filter((l) => l.isInternal && l.exists === false)
          .map((l) => ({ from: r.file, ...l }))
      );

      return jsonResult({
        totalFiles: results.length,
        totalLinks: results.reduce((a, r) => a + r.links.length, 0),
        totalInline: results.reduce((a, r) => a + r.links.filter((l) => l.kind === "inline").length, 0),
        totalWiki: results.reduce((a, r) => a + r.links.filter((l) => l.kind === "wiki").length, 0),
        brokenLinks,
        files: results,
      });
    }
  );
}
