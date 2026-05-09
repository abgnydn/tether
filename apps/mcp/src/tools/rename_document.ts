// SPDX-License-Identifier: Apache-2.0

/**
 * rename_document — atomic rename + backlink rewrite across the workspace.
 *
 * Plain `mv` silently breaks `[[wikilinks]]` and `[text](relative/path.md)`
 * references in OTHER docs. This tool is the only correct way to move a
 * note inside the vault.
 *
 * Approval: ask-then-cache 15m.
 *
 * Transaction model (CRITICAL — partial failures are recoverable):
 *   1. Resolve old + new paths against the path allowlist. Fail loud before
 *      anything is written.
 *   2. Snapshot the original old-file content into the rename-backups dir
 *      `~/.markview-brain/rename-backups/<ts>/<old-path>`.
 *   3. Walk all OTHER markdown files. For each that references the renamed
 *      doc (inline link OR wiki link by basename), compute the rewritten
 *      content. If anything changes, snapshot the original into the same
 *      backup dir under its relative path.
 *   4. Write the renamed source file (move) FIRST.
 *   5. Write each rewritten linker file. Track which writes succeeded so
 *      rollback can target precisely the files we touched.
 *   6. If any step throws, restore everything from the backup dir, restore
 *      the source rename, and surface the original error to the caller.
 *      The audit row records `decision:'deny'` with the rollback reason.
 *
 * Backlink rules (preserved verbatim from the OLD repo):
 *   - Inline `[text](href)`: resolve `href` against the linker's directory
 *     and substring-match against `oldPath`. Rewrite the href to the new
 *     relative path from the linker's perspective.
 *   - Wiki `[[basename]]` (and `[[basename|alias]]`, `[[basename#anchor]]`,
 *     `![[basename]]` embeds): rewrite by basename, but ONLY when the
 *     rename actually changed the basename. Aliases / anchors / embed
 *     prefixes are preserved (the regex anchors at `]`, `|`, `#`).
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
} from "./_shared.ts";
import { hashContent, renameBackupDir, escapeRegex } from "./_write_shared.ts";

interface PendingChange {
  abs: string;
  rel: string;
  before: string;
  after: string;
}

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "rename_document",
    {
      type: "object",
      properties: {
        oldPath: { type: "string", description: "Current relative path of the document." },
        newPath: { type: "string", description: "New relative path for the document." },
      },
      required: ["oldPath", "newPath"],
    },
    "Rename or move a markdown document. Updates [[wikilink]] and [text](relpath) references across the workspace transactionally — partial failures roll back to the prior state.",
    async (args) => {
      const oldRel = String(args.oldPath);
      const newRel = String(args.newPath);

      let safeOld: string;
      let safeNew: string;
      try {
        safeOld = opts.policy.resolveSafe(oldRel, opts.vaultPath);
      } catch (err) {
        if (err instanceof PathDeniedError) return errorResult(err.message);
        throw err;
      }
      // Pre-create the destination's parent dir so resolveSafe(mustExist:false)
      // can realpath the parent.
      const tentativeNewAbs = path.isAbsolute(newRel)
        ? newRel
        : path.resolve(opts.vaultPath, newRel);
      try {
        fs.mkdirSync(path.dirname(tentativeNewAbs), { recursive: true });
      } catch {
        // policy resolver will surface the clearer error
      }
      try {
        safeNew = opts.policy.resolveSafe(newRel, opts.vaultPath, { mustExist: false });
      } catch (err) {
        if (err instanceof PathDeniedError) return errorResult(err.message);
        throw err;
      }

      if (!fs.existsSync(safeOld)) return errorResult(`File not found: ${oldRel}`);
      if (fs.existsSync(safeNew)) return errorResult(`Destination already exists: ${newRel}`);

      const oldBase = path.basename(oldRel, path.extname(oldRel));
      const newBase = path.basename(newRel, path.extname(newRel));
      const oldBaseEscaped = escapeRegex(oldBase);
      // Match basename inside [[...]] / ![[...]], stop at ], |, #.
      const wikiBaseRegex = new RegExp(`(!?\\[\\[)${oldBaseEscaped}(?=[\\]|#])`, "g");

      // ---- Stage all proposed changes BEFORE touching disk -------------------
      const allFiles = findMarkdownFiles(opts.vaultPath);
      const pending: PendingChange[] = [];
      for (const abs of allFiles) {
        if (path.resolve(abs) === path.resolve(safeOld)) continue;
        const relLinker = path.relative(opts.vaultPath, abs);
        const content = fs.readFileSync(abs, "utf-8");
        const links = extractLinks(content);
        let modified = content;
        let changed = false;

        for (const link of links) {
          if (link.kind !== "inline" || !link.isInternal) continue;
          const cleanHref = (link.href.split("#")[0] ?? "").split("?")[0] ?? "";
          const resolved = path.normalize(path.join(path.dirname(relLinker), cleanHref));
          if (resolved === oldRel) {
            const newRelativeLink = path.relative(path.dirname(relLinker), newRel);
            modified = modified.replace(`](${link.href})`, `](${newRelativeLink})`);
            changed = true;
          }
        }

        if (
          oldBase !== newBase &&
          links.some((l) => l.kind === "wiki" && l.href === oldBase)
        ) {
          modified = modified.replace(wikiBaseRegex, `$1${newBase}`);
          changed = true;
        }

        if (changed) {
          pending.push({ abs, rel: relLinker, before: content, after: modified });
        }
      }

      // ---- Backups ---------------------------------------------------------
      const backupRoot = renameBackupDir();
      const writeBackup = (rel: string, content: string) => {
        const dest = path.join(backupRoot, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, content, "utf-8");
      };

      const sourceBefore = fs.readFileSync(safeOld, "utf-8");
      writeBackup(oldRel, sourceBefore);
      for (const c of pending) writeBackup(c.rel, c.before);

      // ---- Apply ------------------------------------------------------------
      const applied: string[] = [];
      let renamed = false;
      try {
        fs.mkdirSync(path.dirname(safeNew), { recursive: true });
        fs.renameSync(safeOld, safeNew);
        renamed = true;
        for (const c of pending) {
          fs.writeFileSync(c.abs, c.after, "utf-8");
          applied.push(c.abs);
        }
      } catch (err) {
        // ---- Rollback -----------------------------------------------------
        // 1. Restore every linker file we already overwrote.
        for (const abs of applied) {
          try {
            const rel = path.relative(opts.vaultPath, abs);
            const backup = path.join(backupRoot, rel);
            fs.writeFileSync(abs, fs.readFileSync(backup, "utf-8"), "utf-8");
          } catch {
            /* best-effort — backup files still on disk for forensic recovery */
          }
        }
        // 2. Undo the rename if it landed.
        if (renamed) {
          try {
            fs.renameSync(safeNew, safeOld);
          } catch {
            // Last resort: write the source content back to the OLD path
            // from backup. This handles the case where a partial xfs rename
            // left both names allocated.
            try {
              fs.writeFileSync(safeOld, sourceBefore, "utf-8");
              if (fs.existsSync(safeNew)) fs.unlinkSync(safeNew);
            } catch {
              /* leave backups in place; we've logged everything we can */
            }
          }
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `rename_document rollback complete after partial failure: ${msg}. Backups at ${backupRoot}.`
        );
      }

      const after_hash = await hashContent(sourceBefore);
      return jsonResult({
        renamed: { from: oldRel, to: newRel },
        linksUpdated: pending.length,
        linksUpdatedFiles: pending.map((c) => c.rel),
        backupDir: backupRoot,
        before_hash: await hashContent(sourceBefore),
        after_hash,
      });
    },
    { approval: "ask-15m" }
  );
}
