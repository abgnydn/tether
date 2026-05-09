// SPDX-License-Identifier: Apache-2.0

/**
 * Shared markdown helpers used by the read-and-navigate tools.
 *
 * Ported from `~/Documents/GitHub/markview/apps/mcp/src/index.ts` with
 * minimal behaviour changes:
 *   - YAML frontmatter parsing now uses `gray-matter` (handles arrays + nesting,
 *     not just flat key/value).
 *   - `extractLinks` already returns inline + wiki — old behaviour kept; this
 *     fixes the gift's flagged validator gap (only counted inline before).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import matter from "gray-matter";

export interface Heading {
  level: number;
  text: string;
  line: number;
}

export interface MdLink {
  text: string;
  href: string;
  line: number;
  isInternal: boolean;
  kind: "inline" | "wiki";
}

export interface CodeBlock {
  language: string;
  code: string;
  line: number;
}

export interface MathBlock {
  expression: string;
  type: "inline" | "display";
  line: number;
}

export interface MermaidDiagram {
  type: string;
  code: string;
  line: number;
}

export interface MdTable {
  headers: string[];
  rows: string[][];
  line: number;
}

export interface DocStats {
  words: number;
  readingTimeMinutes: number;
  lines: number;
}

/** Recursively find all .md files in a directory. Skips hidden dirs and node_modules. */
export function findMarkdownFiles(dir: string): string[] {
  const results: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      results.push(...findMarkdownFiles(full));
    } else if (entry.name.endsWith(".md") || entry.name.endsWith(".markdown")) {
      results.push(full);
    }
  }
  return results;
}

export function extractHeadings(content: string): Heading[] {
  const headings: Heading[] = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const match = line.match(/^(#{1,6})\s+(.+)/);
    if (match) {
      headings.push({
        level: (match[1] ?? "").length,
        text: (match[2] ?? "").replace(/[#*`\[\]]/g, "").trim(),
        line: i + 1,
      });
    }
  }
  return headings;
}

/**
 * Extract inline `[text](href)` and wiki `[[slug]]` links.
 *
 * Skips fenced code blocks. For wiki links the `href` is the bare slug
 * (no `.md`, no path) — caller resolves via basename index if needed.
 */
export function extractLinks(content: string): MdLink[] {
  const links: MdLink[] = [];
  const lines = content.split("\n");
  const inlineRegex = /\[([^\]]*)\]\(([^)]+)\)/g;
  const wikiRegex = /!?\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g;
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    let match: RegExpExecArray | null;

    inlineRegex.lastIndex = 0;
    while ((match = inlineRegex.exec(line)) !== null) {
      const href = match[2] ?? "";
      const isInternal =
        !href.startsWith("http") &&
        !href.startsWith("//") &&
        !href.startsWith("#") &&
        !href.startsWith("mailto:");
      links.push({ text: match[1] ?? "", href, line: i + 1, isInternal, kind: "inline" });
    }

    wikiRegex.lastIndex = 0;
    while ((match = wikiRegex.exec(line)) !== null) {
      const slug = (match[1] ?? "").trim();
      const alias = match[2]?.trim();
      links.push({ text: alias || slug, href: slug, line: i + 1, isInternal: true, kind: "wiki" });
    }
  }
  return links;
}

export function buildSlugIndex(
  vaultRoot: string,
  files: string[]
): { byBase: Map<string, string>; duplicates: Set<string> } {
  const byBase = new Map<string, string>();
  const duplicates = new Set<string>();
  for (const f of files) {
    const rel = path.relative(vaultRoot, f);
    const base = path.basename(rel, path.extname(rel));
    if (byBase.has(base)) duplicates.add(base);
    else byBase.set(base, rel);
  }
  return { byBase, duplicates };
}

export function getDocStats(content: string): DocStats {
  const text = content.replace(/[#*`\[\]()>-]/g, "").trim();
  const words = text.split(/\s+/).filter(Boolean).length;
  const minutes = Math.max(1, Math.ceil(words / 230));
  return { words, readingTimeMinutes: minutes, lines: content.split("\n").length };
}

export function extractCodeBlocks(content: string): CodeBlock[] {
  const blocks: CodeBlock[] = [];
  const lines = content.split("\n");
  let inBlock = false;
  let lang = "";
  let code: string[] = [];
  let startLine = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const m = line.match(/^```(\w*)/);
    if (!inBlock && m) {
      inBlock = true;
      lang = m[1] || "text";
      code = [];
      startLine = i + 1;
    } else if (inBlock && line.trimEnd() === "```") {
      blocks.push({ language: lang, code: code.join("\n"), line: startLine });
      inBlock = false;
    } else if (inBlock) {
      code.push(line);
    }
  }
  return blocks;
}

export function extractTables(content: string): MdTable[] {
  const tables: MdTable[] = [];
  const lines = content.split("\n");
  let i = 0;
  while (i < lines.length) {
    const cur = lines[i] ?? "";
    const nxt = lines[i + 1] ?? "";
    if (cur.includes("|") && /^\|?\s*[-:]+/.test(nxt)) {
      const parseRow = (line: string) =>
        line
          .split("|")
          .map((c) => c.trim())
          .filter((c) => c.length > 0);

      const headers = parseRow(cur);
      const rows: string[][] = [];
      let j = i + 2;
      while (j < lines.length && (lines[j] ?? "").includes("|")) {
        rows.push(parseRow(lines[j] ?? ""));
        j++;
      }
      tables.push({ headers, rows, line: i + 1 });
      i = j;
    } else {
      i++;
    }
  }
  return tables;
}

export function extractMermaidDiagrams(content: string): MermaidDiagram[] {
  const blocks = extractCodeBlocks(content);
  return blocks
    .filter((b) => b.language.toLowerCase() === "mermaid")
    .map((b) => {
      const firstLine = (b.code.trim().split("\n")[0] ?? "").trim().toLowerCase();
      let type = "unknown";
      if (firstLine.startsWith("graph") || firstLine.startsWith("flowchart")) type = "flowchart";
      else if (firstLine.startsWith("sequencediagram")) type = "sequence";
      else if (firstLine.startsWith("classdiagram")) type = "class";
      else if (firstLine.startsWith("statediagram")) type = "state";
      else if (firstLine.startsWith("erdiagram")) type = "er";
      else if (firstLine.startsWith("gantt")) type = "gantt";
      else if (firstLine.startsWith("pie")) type = "pie";
      else if (firstLine.startsWith("gitgraph")) type = "gitgraph";
      else if (firstLine.startsWith("journey")) type = "journey";
      else if (firstLine.startsWith("mindmap")) type = "mindmap";
      else if (firstLine.startsWith("timeline")) type = "timeline";
      else if (firstLine.startsWith("sankey")) type = "sankey";
      else if (firstLine.startsWith("xychart")) type = "xychart";
      else if (firstLine.startsWith("block")) type = "block";
      return { type, code: b.code, line: b.line };
    });
}

export function extractMathBlocks(content: string): MathBlock[] {
  const results: MathBlock[] = [];
  const lines = content.split("\n");

  let inDisplay = false;
  let displayStart = 0;
  let displayLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";

    if (!inDisplay && line.trim().startsWith("$$")) {
      const singleLine = line.trim();
      if (singleLine.endsWith("$$") && singleLine.length > 4) {
        results.push({ expression: singleLine.slice(2, -2).trim(), type: "display", line: i + 1 });
        continue;
      }
      inDisplay = true;
      displayStart = i;
      displayLines = [line.trim().slice(2)];
    } else if (inDisplay && line.trim().endsWith("$$")) {
      displayLines.push(line.trim().slice(0, -2));
      results.push({
        expression: displayLines.join("\n").trim(),
        type: "display",
        line: displayStart + 1,
      });
      inDisplay = false;
      displayLines = [];
    } else if (inDisplay) {
      displayLines.push(line);
    } else {
      const inlineRegex = /(?<!\$)\$(?!\$)(.+?)(?<!\$)\$(?!\$)/g;
      let match;
      while ((match = inlineRegex.exec(line)) !== null) {
        results.push({ expression: (match[1] ?? "").trim(), type: "inline", line: i + 1 });
      }
    }
  }
  return results;
}

/**
 * Parse YAML frontmatter via `gray-matter`. Returns the parsed data dict
 * (arrays and nested objects supported) and the body content. Returns null
 * if no frontmatter.
 */
export function parseFrontmatter(
  content: string
): { data: Record<string, unknown>; content: string } | null {
  if (!content.trimStart().startsWith("---")) return null;
  try {
    const parsed = matter(content);
    if (Object.keys(parsed.data).length === 0 && !parsed.matter) return null;
    return { data: parsed.data as Record<string, unknown>, content: parsed.content };
  } catch {
    return null;
  }
}

/**
 * Wraps a JSON payload into the MCP tools/call result envelope.
 *   { content: [{ type: 'text', text: <json-stringified> }] }
 */
export function jsonResult(payload: unknown): { content: Array<{ type: "text"; text: string }> } {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

export function errorResult(message: string): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
} {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
  };
}
