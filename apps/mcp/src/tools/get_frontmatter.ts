// SPDX-License-Identifier: Apache-2.0

/**
 * get_frontmatter — yaml-parse frontmatter only.
 *
 * Per-doc or vault-wide. Uses gray-matter so arrays + nesting parse correctly
 * (the OLD impl was a flat-key regex that missed `tags: [a, b]`).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import { findMarkdownFiles, parseFrontmatter, jsonResult, errorResult } from "./_shared.ts";

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "get_frontmatter",
    {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative path to a specific document. If omitted, extracts frontmatter from all documents.",
        },
      },
    },
    "Extract YAML frontmatter from a document or all documents. Returns parsed key-value pairs (arrays + nesting supported).",
    async (args) => {
      const filePath = typeof args.path === "string" ? args.path : null;

      if (filePath) {
        let safe: string;
        try {
          safe = opts.policy.resolveSafe(filePath, opts.vaultPath);
        } catch (err) {
          if (err instanceof PathDeniedError) return errorResult(err.message);
          throw err;
        }
        const content = fs.readFileSync(safe, "utf-8");
        const fm = parseFrontmatter(content);
        return jsonResult({
          file: filePath,
          hasFrontmatter: !!fm,
          frontmatter: fm?.data ?? {},
        });
      }

      const files = findMarkdownFiles(opts.vaultPath);
      const results = files
        .map((f) => {
          let content = "";
          try {
            content = fs.readFileSync(f, "utf-8");
          } catch {
            return null;
          }
          const fm = parseFrontmatter(content);
          return {
            file: path.relative(opts.vaultPath, f),
            hasFrontmatter: !!fm,
            frontmatter: fm?.data ?? {},
          };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null && r.hasFrontmatter);

      return jsonResult({ totalWithFrontmatter: results.length, documents: results });
    }
  );
}
