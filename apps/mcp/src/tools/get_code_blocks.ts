// SPDX-License-Identifier: Apache-2.0

/**
 * get_code_blocks — extract fenced code blocks by optional language filter.
 */
import * as fs from "node:fs";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import { extractCodeBlocks, jsonResult, errorResult } from "./_shared.ts";

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "get_code_blocks",
    {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path to the document." },
        language: { type: "string", description: 'Filter by language, e.g. "typescript".' },
      },
      required: ["path"],
    },
    "Extract all fenced code blocks from a document with their language identifiers.",
    async (args) => {
      const filePath = String(args.path);
      const language = typeof args.language === "string" ? args.language.toLowerCase() : null;
      let safe: string;
      try {
        safe = opts.policy.resolveSafe(filePath, opts.vaultPath);
      } catch (err) {
        if (err instanceof PathDeniedError) return errorResult(err.message);
        throw err;
      }
      const content = fs.readFileSync(safe, "utf-8");
      let blocks = extractCodeBlocks(content);
      if (language) blocks = blocks.filter((b) => b.language.toLowerCase() === language);
      return jsonResult({
        file: filePath,
        totalBlocks: blocks.length,
        languages: [...new Set(blocks.map((b) => b.language))],
        blocks,
      });
    }
  );
}
