// SPDX-License-Identifier: Apache-2.0

/**
 * get_document — read a document, return content + parsed frontmatter +
 * headings + stats. Honor path-allowlist via PathPolicy.resolveSafe.
 */
import * as fs from "node:fs";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import {
  extractHeadings,
  extractLinks,
  getDocStats,
  parseFrontmatter,
  jsonResult,
  errorResult,
} from "./_shared.ts";

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "get_document",
    {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: 'Relative path to the document, e.g. "projects/zero-tvm.md"',
        },
        includeMetadata: {
          type: "boolean",
          description: "Include parsed frontmatter, headings, links, and stats.",
        },
      },
      required: ["path"],
    },
    "Read the full content of a specific markdown document. Optionally returns frontmatter, headings, links, and stats.",
    async (args) => {
      const filePath = String(args.path);
      const includeMetadata = args.includeMetadata !== false; // default true

      let safe: string;
      try {
        safe = opts.policy.resolveSafe(filePath, opts.vaultPath);
      } catch (err) {
        if (err instanceof PathDeniedError) return errorResult(err.message);
        throw err;
      }

      let content = "";
      try {
        content = fs.readFileSync(safe, "utf-8");
      } catch (err) {
        return errorResult(`Could not read ${filePath}: ${(err as Error).message}`);
      }

      if (!includeMetadata) {
        return {
          content: [{ type: "text" as const, text: content }],
        };
      }

      const fm = parseFrontmatter(content);
      const body = fm?.content ?? content;
      const payload = {
        path: filePath,
        content,
        frontmatter: fm?.data ?? null,
        body,
        stats: getDocStats(content),
        headings: extractHeadings(content),
        links: extractLinks(content),
      };
      return jsonResult(payload);
    }
  );
}
