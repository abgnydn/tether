// SPDX-License-Identifier: Apache-2.0

/**
 * get_headings — parse markdown, return heading tree.
 *
 * If `path` provided, returns headings for that doc. Otherwise scans the vault.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import {
  findMarkdownFiles,
  extractHeadings,
  jsonResult,
  errorResult,
} from "./_shared.ts";

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "get_headings",
    {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative path to a specific document. If omitted, returns headings for all documents.",
        },
      },
    },
    "Get the heading structure (table of contents) for a document or the entire vault.",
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
        return jsonResult({ file: filePath, headings: extractHeadings(content) });
      }

      const files = findMarkdownFiles(opts.vaultPath);
      const all = files.map((f) => ({
        file: path.relative(opts.vaultPath, f),
        headings: extractHeadings(fs.readFileSync(f, "utf-8")),
      }));
      return jsonResult(all);
    }
  );
}
