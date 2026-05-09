// SPDX-License-Identifier: Apache-2.0

/**
 * generate_toc — produce a table of contents from headings.
 *
 * Two modes:
 *   - "return" (default; auto-approval): build the TOC and return the
 *     markdown string. No file IO beyond the read.
 *   - "inline" (ask-15m): splice the TOC block into the file just below
 *     the first H1 (or at the top), replacing any existing
 *     `<!-- TOC -->...<!-- /TOC -->` block.
 *
 * Arg-shape compatibility with the OLD repo: the OLD impl took a single
 * `insert: boolean` flag. We keep `insert` as an alias for `mode: "inline"`
 * so old Claude Code transcripts keep working — passing `insert: true` is
 * equivalent to passing `mode: "inline"` (which is what the gift summary
 * asks for).
 *
 * The TOC line shape matches the OLD impl: 2-space indent per relative
 * level, `[heading text](#slug)` — slug is lowercased, non-word chars
 * stripped, spaces → dashes.
 *
 * Wikilink-style format note — the gift summary mentions `[[wikilink]]`-style
 * TOC. In MarkView convention `#heading` anchors ARE the wikilink-internal
 * navigation primitive (a `[[slug#section]]` resolves through these slugs),
 * so the inline-link format we emit IS the wikilink-compatible one. Pass
 * `style: "wiki"` to emit a true `[[doc#section]]`-form line list instead;
 * default stays "anchor" for OLD-repo back-compat.
 *
 * Approval mode: handler-side switch — when mode === "inline", the registry
 * was registered as `ask-15m`; when mode === "return", `auto`. We register
 * the tool ONCE with `ask-15m` and special-case "return" inside the handler
 * to bypass the gate via... actually no — the registry approval is per-tool,
 * not per-call. Solution: register `auto` and call the gate INSIDE the
 * handler when mode === "inline". The audit row still records the mode,
 * approval_decision is "auto" for return, "allow"/"deny"/"cached" for inline.
 */
import * as fs from "node:fs";
import type { ToolRegistry } from "../registry.ts";
import type { CallContext } from "../registry.ts";
import { PermissionDeniedError } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import {
  extractHeadings,
  jsonResult,
  errorResult,
} from "./_shared.ts";
import { hashContent } from "./_write_shared.ts";

type TocMode = "inline" | "return";
type TocStyle = "anchor" | "wiki";

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function buildTocBody(content: string, maxDepth: number, style: TocStyle, docSlug?: string): string {
  const headings = extractHeadings(content);
  if (headings.length === 0) return "";
  const minLevel = Math.min(...headings.map((h) => h.level));
  const lines: string[] = [];
  for (const h of headings) {
    const rel = h.level - minLevel;
    if (rel >= maxDepth) continue;
    const indent = "  ".repeat(rel);
    const slug = slugifyHeading(h.text);
    if (style === "wiki" && docSlug) {
      lines.push(`${indent}- [[${docSlug}#${slug}|${h.text}]]`);
    } else if (style === "wiki") {
      lines.push(`${indent}- [[#${slug}|${h.text}]]`);
    } else {
      lines.push(`${indent}- [${h.text}](#${slug})`);
    }
  }
  return lines.join("\n");
}

const TOC_OPEN = "<!-- TOC -->";
const TOC_CLOSE = "<!-- /TOC -->";

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "generate_toc",
    {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path to the markdown document." },
        maxDepth: {
          type: "number",
          description: "Maximum heading depth to include (relative to top heading). Default 3.",
        },
        mode: {
          type: "string",
          enum: ["inline", "return"],
          description:
            "`return` (default) — output the TOC string; `inline` — splice the TOC block into the file (asks for permission).",
        },
        insert: {
          type: "boolean",
          description: "OLD-repo alias for `mode: \"inline\"`. Treated as `mode = insert ? 'inline' : 'return'`.",
        },
        style: {
          type: "string",
          enum: ["anchor", "wiki"],
          description: "`anchor` (default) emits `[text](#slug)`. `wiki` emits `[[doc#slug|text]]`.",
        },
      },
      required: ["path"],
    },
    "Generate a table of contents from a doc's headings. `mode: \"return\"` (default) returns markdown; `mode: \"inline\"` splices a `<!-- TOC -->...<!-- /TOC -->` block into the file (ask-15m).",
    async (args, ctx: CallContext) => {
      const filePath = String(args.path);
      const maxDepth = typeof args.maxDepth === "number" && args.maxDepth > 0
        ? Math.floor(args.maxDepth)
        : 3;
      const insertAlias = args.insert === true;
      const mode: TocMode = (args.mode === "inline" || insertAlias) ? "inline" : "return";
      const style: TocStyle = args.style === "wiki" ? "wiki" : "anchor";

      let safe: string;
      try {
        safe = opts.policy.resolveSafe(filePath, opts.vaultPath);
      } catch (err) {
        if (err instanceof PathDeniedError) return errorResult(err.message);
        throw err;
      }

      let content: string;
      try {
        content = fs.readFileSync(safe, "utf-8");
      } catch (err) {
        return errorResult(`Could not read ${filePath}: ${(err as Error).message}`);
      }

      const docSlug = filePath.replace(/\.(md|markdown)$/i, "").split("/").pop() ?? "";
      const tocBody = buildTocBody(content, maxDepth, style, docSlug);
      if (!tocBody) {
        return jsonResult({ file: filePath, headings: 0, mode, toc: "", note: "no headings found" });
      }
      const tocBlock = `${TOC_OPEN}\n## Table of Contents\n\n${tocBody}\n${TOC_CLOSE}`;

      // Return-mode: auto-approval, no write.
      if (mode === "return") {
        return jsonResult({ file: filePath, mode, style, toc: tocBlock, lines: tocBody.split("\n").length });
      }

      // Inline-mode: ask-15m. Funnel through the registry's gate manually
      // (we can't elevate per-call via `register` options, so we replicate
      // the gate logic the dispatch path uses).
      if (!ctx.permissionGate) {
        throw new PermissionDeniedError("generate_toc");
      }
      const argsHash = await hashContent(JSON.stringify({ tool: "generate_toc:inline", path: filePath, maxDepth, style }));
      const decision = await ctx.permissionGate.requestApproval(
        "generate_toc",
        argsHash,
        { path: filePath, mode: "inline", maxDepth, style },
        { cache: "15m" },
      );
      if (decision.decision === "deny") {
        throw new PermissionDeniedError("generate_toc");
      }

      const before_hash = await hashContent(content);

      const lines = content.split("\n");
      // Find first H1 → splice after it. If no H1, splice at top.
      let insertIdx = 0;
      for (let i = 0; i < lines.length; i++) {
        if (/^#\s+/.test(lines[i] ?? "")) {
          insertIdx = i + 1;
          break;
        }
      }
      // Remove existing TOC if present (anywhere — use whichever appears first).
      const tocStart = lines.findIndex((l) => l.trim() === TOC_OPEN);
      const tocEnd = lines.findIndex((l) => l.trim() === TOC_CLOSE);
      if (tocStart !== -1 && tocEnd !== -1 && tocEnd > tocStart) {
        lines.splice(tocStart, tocEnd - tocStart + 1);
        if (insertIdx > tocStart) insertIdx -= tocEnd - tocStart + 1;
      }
      lines.splice(insertIdx, 0, "", tocBlock, "");
      const result = lines.join("\n");
      fs.writeFileSync(safe, result, "utf-8");
      const after_hash = await hashContent(result);

      return jsonResult({
        file: filePath,
        mode: "inline",
        style,
        inserted: true,
        toc: tocBlock,
        before_hash,
        after_hash,
        approval: decision.cached ? "cached" : "allow",
      });
    },
    // Default approval mode — `return` flows through as auto. `inline`
    // re-asks via the gate inside the handler. We mark it auto so the
    // dispatch wrapper doesn't double-prompt; the handler does its own gate.
    { approval: "auto" },
  );
}
