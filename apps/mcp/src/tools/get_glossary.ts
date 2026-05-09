// SPDX-License-Identifier: Apache-2.0

/**
 * get_glossary — pull defined-term/definition pairs out of the vault.
 *
 * Patterns matched (in priority order):
 *   1. `**Term**: definition` or `**Term** — definition`
 *   2. `- **Term**: definition` (list item)
 *   3. `Term\n: definition` (markdown definition list)
 *   4. `### Term` followed by a blank line then a paragraph
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import { findMarkdownFiles, jsonResult, errorResult } from "./_shared.ts";

interface GlossaryEntry {
  term: string;
  definition: string;
  source: string;
  line: number;
}

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "get_glossary",
    {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative path to a specific document. If omitted, scans the vault.",
        },
      },
    },
    "Extract terms and definitions from the vault. Recognizes bold-prefix, list-item, definition-list, and heading-paragraph patterns.",
    async (args) => {
      const filePath = typeof args.path === "string" ? args.path : null;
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

      const glossary: GlossaryEntry[] = [];

      for (const f of filesToScan) {
        const relative = path.relative(opts.vaultPath, f);
        let content = "";
        try {
          content = fs.readFileSync(f, "utf-8");
        } catch {
          continue;
        }
        const lines = content.split("\n");

        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? "";

          const boldDefn = line.match(/^\s*\*\*(.+?)\*\*\s*[-:—]\s*(.+)/);
          if (boldDefn) {
            glossary.push({
              term: (boldDefn[1] ?? "").trim(),
              definition: (boldDefn[2] ?? "").trim(),
              source: relative,
              line: i + 1,
            });
            continue;
          }

          const listDefn = line.match(/^\s*[-*]\s+\*\*(.+?)\*\*\s*[-:—]\s*(.+)/);
          if (listDefn) {
            glossary.push({
              term: (listDefn[1] ?? "").trim(),
              definition: (listDefn[2] ?? "").trim(),
              source: relative,
              line: i + 1,
            });
            continue;
          }

          if (i + 1 < lines.length && (lines[i + 1] ?? "").match(/^:\s+.+/)) {
            const term = line.trim();
            const def = (lines[i + 1] ?? "").replace(/^:\s+/, "").trim();
            if (term && !term.startsWith("#") && !term.startsWith("-") && term.length < 60) {
              glossary.push({ term, definition: def, source: relative, line: i + 1 });
            }
          }

          const heading = line.match(/^#{3,4}\s+(.+)/);
          if (heading && i + 2 < lines.length) {
            const next = (lines[i + 1] ?? "").trim();
            const nextNext = (lines[i + 2] ?? "").trim();
            if (next === "" && nextNext && !nextNext.startsWith("#")) {
              glossary.push({
                term: (heading[1] ?? "").trim(),
                definition: nextNext,
                source: relative,
                line: i + 1,
              });
            }
          }
        }
      }

      const seen = new Set<string>();
      const unique = glossary.filter((g) => {
        const key = g.term.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      unique.sort((a, b) => a.term.localeCompare(b.term));

      return jsonResult({ totalTerms: unique.length, glossary: unique });
    }
  );
}
