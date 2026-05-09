// SPDX-License-Identifier: Apache-2.0

/**
 * update_document — mutate an existing markdown doc.
 *
 * Modes (preserved verbatim from the OLD repo):
 *   - 'replace'      : overwrite the entire file with `content`.
 *   - 'append'       : write `existing + "\n" + content`.
 *   - 'prepend'      : write `content + "\n" + existing`.
 *   - 'find_replace' : substitute the first occurrence of `find` with `content`.
 *
 * Approval: ask-then-cache 15m.
 *
 * Audit forensics: records `before_hash` and `after_hash` of the file
 * content. A `find_replace` that didn't match returns an error before any
 * write — `before_hash` is captured but `after_hash` is null.
 */
import * as fs from "node:fs";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import { getDocStats, jsonResult, errorResult } from "./_shared.ts";
import { hashContent } from "./_write_shared.ts";

type UpdateMode = "replace" | "append" | "prepend" | "find_replace";

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "update_document",
    {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path to the document." },
        mode: {
          type: "string",
          enum: ["replace", "append", "prepend", "find_replace"],
          description: "Update mode.",
        },
        content: {
          type: "string",
          description:
            "New content (for replace/append/prepend) or replacement text (for find_replace).",
        },
        find: {
          type: "string",
          description: "Substring to search for (required for find_replace mode).",
        },
      },
      required: ["path", "mode", "content"],
    },
    "Update an existing markdown document. Modes: replace, append, prepend, find_replace.",
    async (args) => {
      const filePath = String(args.path);
      const mode = String(args.mode) as UpdateMode;
      const newContent = String(args.content);
      const find = typeof args.find === "string" ? args.find : undefined;

      let safe: string;
      try {
        safe = opts.policy.resolveSafe(filePath, opts.vaultPath);
      } catch (err) {
        if (err instanceof PathDeniedError) return errorResult(err.message);
        throw err;
      }

      let existing = "";
      try {
        existing = fs.readFileSync(safe, "utf-8");
      } catch (err) {
        return errorResult(`Could not read ${filePath}: ${(err as Error).message}`);
      }

      const before_hash = await hashContent(existing);
      let result: string;
      switch (mode) {
        case "replace":
          result = newContent;
          break;
        case "append":
          result = existing + "\n" + newContent;
          break;
        case "prepend":
          result = newContent + "\n" + existing;
          break;
        case "find_replace": {
          if (!find) return errorResult('"find" is required for find_replace mode.');
          if (!existing.includes(find)) {
            return errorResult(`Could not find "${find}" in ${filePath}.`);
          }
          result = existing.replace(find, newContent);
          break;
        }
        default:
          return errorResult(`Unknown mode: ${mode}`);
      }

      fs.writeFileSync(safe, result, "utf-8");
      const stats = getDocStats(result);
      const after_hash = await hashContent(result);

      return jsonResult({
        updated: filePath,
        mode,
        bytes: Buffer.byteLength(result, "utf-8"),
        ...stats,
        before_hash,
        after_hash,
      });
    },
    { approval: "ask-15m" }
  );
}
