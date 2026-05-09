// SPDX-License-Identifier: Apache-2.0

/**
 * create_document — write a new markdown doc into the vault.
 *
 * Approval: ask-then-cache 15m (per MCP_SERVER.md §3.3).
 *
 * CRITICAL CAVEAT — frontmatter clobber (per ~/.brain/CLAUDE.md "Vault tooling"):
 *   The optional `title` argument exists for free-form drops, but if it is
 *   passed alongside content that ALREADY starts with frontmatter (`---`)
 *   or an H1 (`# `), prepending another H1 silently breaks the file.
 *   The user explicitly flagged this as the v1 sharp edge of the OLD repo.
 *
 *   Behaviour in v2: detect both leading conditions and IGNORE the title
 *   when either is present. The audit row keeps the original args, so a
 *   reviewer can see when the gate fired.
 *
 * Idempotency: hard-fails if the destination file already exists. Callers
 * who actually want to overwrite must use `update_document` with mode
 * `replace`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import { getDocStats, jsonResult, errorResult } from "./_shared.ts";
import { hashContent } from "./_write_shared.ts";

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "create_document",
    {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: 'Relative path for the new document, e.g. "projects/zero-tvm.md".',
        },
        content: {
          type: "string",
          description: "Markdown content for the new document.",
        },
        title: {
          type: "string",
          description:
            "OPTIONAL H1 title to prepend. IGNORED when content already starts with `---` (frontmatter) or `# ` (H1) — passing title in those cases would break the file.",
        },
      },
      required: ["path", "content"],
    },
    "Create a new markdown document. Fails if the path already exists. Title is ignored when content starts with frontmatter or an existing H1 (avoids clobbering frontmatter).",
    async (args) => {
      const filePath = String(args.path);
      const content = String(args.content);
      const titleArg = typeof args.title === "string" ? args.title : undefined;

      // Path allowlist runs FIRST — before any side effects, before approval
      // would have surfaced. mustExist:false because we're creating.
      // resolveSafe(mustExist:false) realpaths the PARENT, so we need to
      // create intermediate dirs first; the policy still catches escapes.
      const tentativeAbs = path.isAbsolute(filePath)
        ? filePath
        : path.resolve(opts.vaultPath, filePath);
      try {
        fs.mkdirSync(path.dirname(tentativeAbs), { recursive: true });
      } catch {
        // policy resolver will surface the clearer error
      }

      let safe: string;
      try {
        safe = opts.policy.resolveSafe(filePath, opts.vaultPath, { mustExist: false });
      } catch (err) {
        if (err instanceof PathDeniedError) return errorResult(err.message);
        throw err;
      }

      if (fs.existsSync(safe)) {
        return errorResult(`File already exists: ${filePath}. Use update_document to modify it.`);
      }

      // Frontmatter / H1 protection — see header comment.
      const startsWithFrontmatter = content.startsWith("---");
      const startsWithH1 = content.startsWith("# ");
      let finalContent = content;
      let titleApplied: string | null = null;
      let titleSkippedReason: string | null = null;
      if (titleArg) {
        if (startsWithFrontmatter) {
          titleSkippedReason = "content starts with frontmatter (would break YAML)";
        } else if (startsWithH1) {
          titleSkippedReason = "content already starts with an H1";
        } else {
          finalContent = `# ${titleArg}\n\n${content}`;
          titleApplied = titleArg;
        }
      }

      fs.mkdirSync(path.dirname(safe), { recursive: true });
      fs.writeFileSync(safe, finalContent, "utf-8");

      const stats = getDocStats(finalContent);
      const after_hash = await hashContent(finalContent);

      return jsonResult({
        created: filePath,
        bytes: Buffer.byteLength(finalContent, "utf-8"),
        ...stats,
        titleApplied,
        titleSkippedReason,
        before_hash: null,
        after_hash,
      });
    },
    { approval: "ask-15m" }
  );
}
