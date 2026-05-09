// SPDX-License-Identifier: Apache-2.0

/**
 * get_mermaid_diagrams — extract mermaid sources, classify diagram type.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import {
  findMarkdownFiles,
  extractMermaidDiagrams,
  jsonResult,
  errorResult,
} from "./_shared.ts";

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "get_mermaid_diagrams",
    {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative path to a specific document. If omitted, scans the vault.",
        },
        type: { type: "string", description: 'Filter by diagram type, e.g. "flowchart", "sequence".' },
      },
    },
    "Extract Mermaid diagrams from a document or vault. Returns diagram type, code, line numbers.",
    async (args) => {
      const filePath = typeof args.path === "string" ? args.path : null;
      const diagramType = typeof args.type === "string" ? args.type.toLowerCase() : null;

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
          let diagrams = extractMermaidDiagrams(content);
          if (diagramType) diagrams = diagrams.filter((d) => d.type === diagramType);
          return { file: path.relative(opts.vaultPath, f), diagrams };
        })
        .filter((r) => r.diagrams.length > 0);

      const totalDiagrams = results.reduce((a, r) => a + r.diagrams.length, 0);
      const types = [...new Set(results.flatMap((r) => r.diagrams.map((d) => d.type)))];
      return jsonResult({ totalDiagrams, diagramTypes: types, files: results });
    }
  );
}
