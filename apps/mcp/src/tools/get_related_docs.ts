// SPDX-License-Identifier: Apache-2.0

/**
 * get_related_docs — heuristic neighbours by shared headings, links, and word
 * overlap. Cosine-vector backend (the spec's stated direction) is deferred to
 * the kernels stream — this is the same scoring the OLD impl used and gives
 * the agent something useful to work with today.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import {
  findMarkdownFiles,
  extractHeadings,
  extractLinks,
  jsonResult,
  errorResult,
} from "./_shared.ts";

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "get_related_docs",
    {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path to the source document." },
        maxResults: { type: "number", description: "Maximum related docs (default 5)." },
      },
      required: ["path"],
    },
    "Find documents related to a given document by shared headings, links, and word overlap. Cosine-similarity backend (kernels stream) replaces this once shipped.",
    async (args) => {
      const filePath = String(args.path);
      const maxResults = typeof args.maxResults === "number" ? args.maxResults : 5;

      let safe: string;
      try {
        safe = opts.policy.resolveSafe(filePath, opts.vaultPath);
      } catch (err) {
        if (err instanceof PathDeniedError) return errorResult(err.message);
        throw err;
      }

      const sourceContent = fs.readFileSync(safe, "utf-8");
      const sourceHeadings = new Set(extractHeadings(sourceContent).map((h) => h.text.toLowerCase()));
      const sourceLinks = new Set(extractLinks(sourceContent).map((l) => l.href.toLowerCase()));
      const sourceWords = new Set(
        sourceContent
          .toLowerCase()
          .replace(/[#*`\[\]()>-]/g, "")
          .split(/\s+/)
          .filter((w) => w.length > 4)
      );

      const allFiles = findMarkdownFiles(opts.vaultPath);
      const scores: Array<{ file: string; score: number; reasons: string[] }> = [];

      for (const f of allFiles) {
        const relative = path.relative(opts.vaultPath, f);
        if (relative === filePath) continue;

        let content = "";
        try {
          content = fs.readFileSync(f, "utf-8");
        } catch {
          continue;
        }
        const headings = extractHeadings(content).map((h) => h.text.toLowerCase());
        const links = extractLinks(content).map((l) => l.href.toLowerCase());
        const words = new Set(
          content
            .toLowerCase()
            .replace(/[#*`\[\]()>-]/g, "")
            .split(/\s+/)
            .filter((w) => w.length > 4)
        );

        let score = 0;
        const reasons: string[] = [];

        const sharedHeadings = headings.filter((h) => sourceHeadings.has(h));
        if (sharedHeadings.length > 0) {
          score += sharedHeadings.length * 3;
          reasons.push(`${sharedHeadings.length} shared headings`);
        }

        const linksToSource = links.filter((l) => l.includes(filePath.toLowerCase()));
        if (linksToSource.length > 0) {
          score += linksToSource.length * 5;
          reasons.push(`${linksToSource.length} links to this document`);
        }

        const sharedLinks = links.filter((l) => sourceLinks.has(l));
        if (sharedLinks.length > 0) {
          score += sharedLinks.length * 2;
          reasons.push(`${sharedLinks.length} shared link targets`);
        }

        let commonWords = 0;
        for (const w of words) if (sourceWords.has(w)) commonWords++;
        const overlapRatio = sourceWords.size > 0 ? commonWords / sourceWords.size : 0;
        if (overlapRatio > 0.3) {
          score += Math.round(overlapRatio * 5);
          reasons.push(`${Math.round(overlapRatio * 100)}% word overlap`);
        }

        if (score > 0) scores.push({ file: relative, score, reasons });
      }

      scores.sort((a, b) => b.score - a.score);
      return jsonResult({
        source: filePath,
        relatedDocuments: scores.slice(0, maxResults),
      });
    }
  );
}
