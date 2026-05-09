// SPDX-License-Identifier: Apache-2.0

/**
 * get_tables — parse pipe tables from a markdown document into JSON rows.
 */
import * as fs from "node:fs";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import { extractTables, jsonResult, errorResult } from "./_shared.ts";

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "get_tables",
    {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path to the document." },
      },
      required: ["path"],
    },
    "Extract all pipe tables from a markdown document as structured JSON with headers and rows.",
    async (args) => {
      const filePath = String(args.path);
      let safe: string;
      try {
        safe = opts.policy.resolveSafe(filePath, opts.vaultPath);
      } catch (err) {
        if (err instanceof PathDeniedError) return errorResult(err.message);
        throw err;
      }
      const content = fs.readFileSync(safe, "utf-8");
      const tables = extractTables(content);
      return jsonResult({ file: filePath, totalTables: tables.length, tables });
    }
  );
}
