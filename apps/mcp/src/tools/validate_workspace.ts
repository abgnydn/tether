// SPDX-License-Identifier: Apache-2.0

/**
 * validate_workspace — health check across the entire vault.
 *
 * Issues surfaced (severities: 'error' | 'warning' | 'info'):
 *   - broken_link        : [text](path.md) target doesn't exist (error)
 *   - broken_wikilink    : [[slug]] target has no matching basename (error)
 *   - orphan             : file isn't referenced by any other doc (info)
 *   - missing_title      : no H1 heading (warning)
 *   - empty_doc          : <5 words after stripping (warning)
 *   - duplicate_h1       : multiple H1 headings in one file (info)
 *   - duplicate_heading  : same heading text repeated >1 in a file (info)
 *   - ambiguous_slug     : multiple files share a basename → wikilinks
 *                          resolve nondeterministically (warning)
 *
 * Compatibility note (per the gift's CLAUDE.md flag): the OLD validator only
 * counted markdown link orphans. We now count BOTH `[text](url)` AND
 * `[[wikilink]]` references for orphan detection AND broken-link surfacing.
 *
 * Approval: auto (read-only).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy } from "../path-allowlist.ts";
import {
  findMarkdownFiles,
  extractHeadings,
  extractLinks,
  buildSlugIndex,
  getDocStats,
  jsonResult,
} from "./_shared.ts";

interface Issue {
  type:
    | "broken_link"
    | "broken_wikilink"
    | "orphan"
    | "missing_title"
    | "empty_doc"
    | "duplicate_h1"
    | "duplicate_heading"
    | "ambiguous_slug";
  severity: "error" | "warning" | "info";
  file: string;
  message: string;
  line?: number;
}

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "validate_workspace",
    { type: "object", properties: {} },
    "Validate the entire vault: broken markdown + wikilink links, orphan files, missing H1, empty docs, duplicate headings, ambiguous basename slugs.",
    async () => {
      const allFiles = findMarkdownFiles(opts.vaultPath);
      const allRelative = new Set(allFiles.map((f) => path.relative(opts.vaultPath, f)));
      const slugIndex = buildSlugIndex(opts.vaultPath, allFiles);

      const issues: Issue[] = [];
      const linkedTo = new Set<string>();

      for (const f of allFiles) {
        const relative = path.relative(opts.vaultPath, f);
        let content: string;
        try {
          content = fs.readFileSync(f, "utf-8");
        } catch {
          continue;
        }
        const headings = extractHeadings(content);
        const links = extractLinks(content);
        const stats = getDocStats(content);

        // empty
        if (stats.words < 5) {
          issues.push({
            type: "empty_doc",
            severity: "warning",
            file: relative,
            message: `Document has only ${stats.words} words`,
          });
        }

        // missing H1
        if (!headings.some((h) => h.level === 1)) {
          issues.push({
            type: "missing_title",
            severity: "warning",
            file: relative,
            message: "No H1 heading found",
          });
        }

        // duplicate H1
        const h1s = headings.filter((h) => h.level === 1);
        if (h1s.length > 1) {
          issues.push({
            type: "duplicate_h1",
            severity: "info",
            file: relative,
            message: `Multiple H1 headings (${h1s.length})`,
          });
        }

        // duplicate heading text within a file
        const seenHeadings = new Map<string, number>();
        for (const h of headings) {
          const key = `${h.level}::${h.text.toLowerCase()}`;
          seenHeadings.set(key, (seenHeadings.get(key) ?? 0) + 1);
        }
        for (const [key, count] of seenHeadings) {
          if (count > 1) {
            const text = key.split("::").slice(1).join("::");
            issues.push({
              type: "duplicate_heading",
              severity: "info",
              file: relative,
              message: `Heading "${text}" appears ${count} times`,
            });
          }
        }

        // links → both kinds.
        for (const link of links) {
          if (!link.isInternal) continue;
          if (link.kind === "wiki") {
            const target = slugIndex.byBase.get(link.href);
            if (target) {
              linkedTo.add(target);
            } else {
              issues.push({
                type: "broken_wikilink",
                severity: "error",
                file: relative,
                line: link.line,
                message: `Broken wikilink: [[${link.href}]] — no file matches that basename`,
              });
            }
          } else {
            const cleanHref = (link.href.split("#")[0] ?? "").split("?")[0] ?? "";
            if (!cleanHref) continue;
            // Only validate file targets — anchors and external schemes were
            // skipped above, but a `[link](some-text)` with no extension is
            // probably a non-file ref, ignore it.
            if (!/\.(md|markdown|html?|txt)$/i.test(cleanHref)) continue;
            const resolved = path.normalize(path.join(path.dirname(relative), cleanHref));
            linkedTo.add(resolved);
            if (/\.(md|markdown)$/i.test(cleanHref) && !allRelative.has(resolved)) {
              issues.push({
                type: "broken_link",
                severity: "error",
                file: relative,
                line: link.line,
                message: `Broken inline link: ${link.href} (resolved: ${resolved})`,
              });
            }
          }
        }
      }

      // ambiguous basenames → wikilinks resolve nondeterministically.
      for (const dup of slugIndex.duplicates) {
        issues.push({
          type: "ambiguous_slug",
          severity: "warning",
          file: slugIndex.byBase.get(dup) ?? dup,
          message: `Basename "${dup}" is shared by multiple files — wikilinks to [[${dup}]] resolve to only one of them`,
        });
      }

      // orphans — counted across BOTH inline and wiki references (gift fix).
      if (allFiles.length > 1) {
        for (const f of allFiles) {
          const relative = path.relative(opts.vaultPath, f);
          if (linkedTo.has(relative)) continue;
          issues.push({
            type: "orphan",
            severity: "info",
            file: relative,
            message: "Not referenced by any other document (no inline link, no wikilink)",
          });
        }
      }

      const byType = issues.reduce<Record<string, number>>((acc, i) => {
        acc[i.type] = (acc[i.type] || 0) + 1;
        return acc;
      }, {});
      const bySeverity = issues.reduce<Record<string, number>>((acc, i) => {
        acc[i.severity] = (acc[i.severity] || 0) + 1;
        return acc;
      }, {});

      return jsonResult({
        totalFiles: allFiles.length,
        totalIssues: issues.length,
        errors: bySeverity.error ?? 0,
        warnings: bySeverity.warning ?? 0,
        infos: bySeverity.info ?? 0,
        issuesByType: byType,
        issues,
      });
    },
  );
}
