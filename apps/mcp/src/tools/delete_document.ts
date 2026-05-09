// SPDX-License-Identifier: Apache-2.0

/**
 * delete_document — soft-delete: move to trash, scan for dangling refs.
 *
 * Approval: ask-then-cache 15m.
 *
 * Behaviour:
 *   1. Resolve path. Refuse if missing or outside the allowlist.
 *   2. Move the file into `~/.markview-brain/trash/<ts>-<flat>.md` and write
 *      a sibling `<...>.meta.json` with the original path + timestamp +
 *      content hash. Recoverable for 30 days (cleanup is the user's job
 *      for now — we keep them indefinitely until v2.1 lands a janitor).
 *   3. Re-run the rename-style backlink scan over OTHER docs to flag
 *      references that NOW dangle. We do NOT auto-edit those — deletion
 *      is intent-bearing, the user may want the references to break loud.
 *      The response payload lists every dangling reference with file +
 *      line so a follow-up `update_document` is one click away.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import {
  findMarkdownFiles,
  extractLinks,
  jsonResult,
  errorResult,
  getDocStats,
} from "./_shared.ts";
import { hashContent, ensureTrashDir, trashLeafName } from "./_write_shared.ts";

interface DanglingRef {
  file: string;
  line: number;
  kind: "inline" | "wiki";
  href: string;
  text: string;
}

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "delete_document",
    {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path to the document to delete." },
      },
      required: ["path"],
    },
    "Soft-delete a markdown document by moving it to ~/.markview-brain/trash/. Recoverable for 30 days. Returns a list of dangling references in OTHER docs (does not auto-edit them).",
    async (args) => {
      const filePath = String(args.path);

      let safe: string;
      try {
        safe = opts.policy.resolveSafe(filePath, opts.vaultPath);
      } catch (err) {
        if (err instanceof PathDeniedError) return errorResult(err.message);
        throw err;
      }

      if (!fs.existsSync(safe)) return errorResult(`File not found: ${filePath}`);

      const content = fs.readFileSync(safe, "utf-8");
      const stats = getDocStats(content);
      const before_hash = await hashContent(content);

      // ---- Move to trash ---------------------------------------------------
      const trashDir = ensureTrashDir();
      const leaf = trashLeafName(filePath);
      const trashAbs = path.join(trashDir, leaf);
      const metaAbs = `${trashAbs}.meta.json`;
      fs.copyFileSync(safe, trashAbs);
      fs.writeFileSync(
        metaAbs,
        JSON.stringify(
          {
            originalPath: filePath,
            originalAbsolute: safe,
            deletedAt: new Date().toISOString(),
            sizeBytes: Buffer.byteLength(content, "utf-8"),
            content_hash: before_hash,
          },
          null,
          2
        ),
        "utf-8"
      );
      fs.unlinkSync(safe);

      // ---- Dangling-ref scan ----------------------------------------------
      const oldBase = path.basename(filePath, path.extname(filePath));
      const allFiles = findMarkdownFiles(opts.vaultPath);
      const dangling: DanglingRef[] = [];

      for (const abs of allFiles) {
        const relLinker = path.relative(opts.vaultPath, abs);
        const linkerContent = fs.readFileSync(abs, "utf-8");
        const links = extractLinks(linkerContent);
        for (const link of links) {
          if (link.kind === "inline") {
            if (!link.isInternal) continue;
            const cleanHref = (link.href.split("#")[0] ?? "").split("?")[0] ?? "";
            const resolved = path.normalize(path.join(path.dirname(relLinker), cleanHref));
            if (resolved === filePath) {
              dangling.push({
                file: relLinker,
                line: link.line,
                kind: "inline",
                href: link.href,
                text: link.text,
              });
            }
          } else if (link.kind === "wiki" && link.href === oldBase) {
            dangling.push({
              file: relLinker,
              line: link.line,
              kind: "wiki",
              href: link.href,
              text: link.text,
            });
          }
        }
      }

      return jsonResult({
        deleted: filePath,
        movedTo: trashAbs,
        meta: metaAbs,
        ...stats,
        before_hash,
        after_hash: null,
        danglingReferences: {
          count: dangling.length,
          refs: dangling,
        },
      });
    },
    { approval: "ask-15m" }
  );
}
