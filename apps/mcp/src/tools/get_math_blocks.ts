// SPDX-License-Identifier: Apache-2.0

/**
 * get_math_blocks — extract KaTeX/LaTeX inline ($) and display ($$) math.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import { findMarkdownFiles, extractMathBlocks, jsonResult, errorResult } from "./_shared.ts";

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "get_math_blocks",
    {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative path to a specific document. If omitted, scans the vault.",
        },
        type: {
          type: "string",
          description: 'Filter by math type: "inline" or "display".',
          enum: ["inline", "display"],
        },
      },
    },
    "Extract KaTeX/LaTeX math expressions from a document or vault. Returns inline ($...$) and display ($$...$$) math with line numbers.",
    async (args) => {
      const filePath = typeof args.path === "string" ? args.path : null;
      const type = args.type === "inline" || args.type === "display" ? args.type : null;

      const filesToScan: string[] = [];
      if (filePath) {
        try {
          filesToScan.push(opts.policy.resolveSafe(filePath, opts.vaultPath));
        } catch (err) {
          if (err instanceof PathDeniedError) return errorResult(err.message);
          throw err;
        }
      } else {
        filesToScan.push(...findMarkdownFiles(opts.vaultPath));
      }

      const results = filesToScan
        .map((f) => {
          const content = fs.readFileSync(f, "utf-8");
          let blocks = extractMathBlocks(content);
          if (type) blocks = blocks.filter((b) => b.type === type);
          return { file: path.relative(opts.vaultPath, f), blocks };
        })
        .filter((r) => r.blocks.length > 0);

      const totalBlocks = results.reduce((a, r) => a + r.blocks.length, 0);
      return jsonResult({ totalBlocks, files: results });
    }
  );
}
