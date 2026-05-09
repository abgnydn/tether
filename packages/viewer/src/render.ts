// SPDX-License-Identifier: Apache-2.0

// render.ts — Markdown → HTML for <markview-doc>.
//
// Wraps `marked` (v12) with the four extensions the v2 spec asks for:
//
//   1. Wikilinks  [[target]]            → <a class="wikilink"> or inert span
//   2. Display math $$ ... $$           → <div class="mv-math mv-math--block">
//   3. Inline  math $ ... $             → <span class="mv-math mv-math--inline">
//   4. Mermaid ```mermaid``` blocks     → <div class="mv-mermaid"> markers
//
// KaTeX/Mermaid/Shiki themselves are NOT loaded here — the element lazy-loads
// them from CDN after the HTML is in the DOM, so this module stays small and
// fully synchronous.
//
// Frontmatter parsing is intentionally tiny (no js-yaml dependency) — we
// support the strict subset the v2 vault uses: scalar lines (`key: value`)
// and inline arrays (`tags: [a, b, c]`). Anything fancier falls through as
// a string and the chip row will display it verbatim.
//
// CDN URLs are pinned in the const table at the bottom; bumping a version
// is a one-line change.

import { Marked, type Tokens } from "marked";

// ─── Frontmatter ────────────────────────────────────────────────────────────

export interface Frontmatter {
  [k: string]: string | number | boolean | string[] | undefined;
}

const FRONTMATTER_RE = /^---\s*\n([\s\S]*?)\n---\s*\n?/;

export function parseFrontmatter(src: string): { front: Frontmatter; body: string } {
  const m = FRONTMATTER_RE.exec(src);
  if (!m) return { front: {}, body: src };
  const front: Frontmatter = {};
  for (const raw of (m[1] ?? "").split("\n")) {
    const line = raw.trimEnd();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if (!key) continue;
    // Inline arrays: [a, b, c]
    if (val.startsWith("[") && val.endsWith("]")) {
      front[key] = val
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
      continue;
    }
    // Strip surrounding quotes
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (val === "true") front[key] = true;
    else if (val === "false") front[key] = false;
    else if (val !== "" && !isNaN(Number(val))) front[key] = Number(val);
    else front[key] = val;
  }
  return { front, body: src.slice(m[0].length) };
}

// ─── Slugify for wikilink hrefs ──────────────────────────────────────────────

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

// ─── Render options ──────────────────────────────────────────────────────────

export interface RenderOptions {
  /** Vault base path for wikilink rewrites. Empty string → inert wikilinks. */
  base?: string;
  /** Theme — affects mermaid + shiki only, not the rendered HTML structure. */
  theme?: "dark" | "light";
  /** Resolver invoked per wikilink. Return false → render inert. Default: () => true. */
  resolveWikilink?: (target: string) => boolean;
}

/**
 * Build a fresh `Marked` instance per render. Options like `base` change
 * across calls and we don't want closure leakage across documents.
 */
function buildMarked(opts: RenderOptions): Marked {
  const base = opts.base ?? "";
  const resolve = opts.resolveWikilink ?? (() => true);

  const m = new Marked({
    gfm: true,
    breaks: false,
    async: false,
  });

  // Wikilinks: [[target]] or [[target|alias]]
  m.use({
    extensions: [
      {
        name: "wikilink",
        level: "inline",
        start(src: string): number | undefined {
          const i = src.indexOf("[[");
          return i < 0 ? undefined : i;
        },
        tokenizer(src: string): Tokens.Generic | undefined {
          const match = /^\[\[([^\]\n|]+?)(?:\|([^\]\n]+?))?\]\]/.exec(src);
          if (!match) return undefined;
          return {
            type: "wikilink",
            raw: match[0],
            target: (match[1] ?? "").trim(),
            label: (match[2] ?? match[1] ?? "").trim(),
          };
        },
        renderer(token: Tokens.Generic): string {
          const target = String(token["target"] ?? "");
          const label = String(token["label"] ?? token["target"] ?? "");
          const safeLabel = escapeHtml(label);
          if (!base || !resolve(target)) {
            return `<span class="wikilink-inert" title="link target unset: ${escapeAttr(target)}">${safeLabel}</span>`;
          }
          const href = `${base.replace(/\/$/, "")}/${slugify(target)}`;
          return `<a class="wikilink" href="${escapeAttr(href)}" data-wikilink="${escapeAttr(target)}">${safeLabel}</a>`;
        },
      },
      // Display math: $$ ... $$ (block)
      {
        name: "mathBlock",
        level: "block",
        start(src: string): number | undefined {
          const i = src.indexOf("$$");
          return i < 0 ? undefined : i;
        },
        tokenizer(src: string): Tokens.Generic | undefined {
          const match = /^\$\$([\s\S]+?)\$\$\s*(?:\n|$)/.exec(src);
          if (!match) return undefined;
          return {
            type: "mathBlock",
            raw: match[0],
            text: (match[1] ?? "").trim(),
          };
        },
        renderer(token: Tokens.Generic): string {
          const tex = String(token["text"] ?? "");
          // Element class lazy-loads KaTeX, finds these, and renders into them.
          return `<div class="mv-math mv-math--block" data-math="${escapeAttr(tex)}">${escapeHtml(tex)}</div>\n`;
        },
      },
      // Inline math: $ ... $ (cannot start with whitespace, cannot wrap pure number)
      {
        name: "mathInline",
        level: "inline",
        start(src: string): number | undefined {
          const i = src.indexOf("$");
          return i < 0 ? undefined : i;
        },
        tokenizer(src: string): Tokens.Generic | undefined {
          // Don't grab $$ — let the block tokenizer have it.
          if (src.startsWith("$$")) return undefined;
          const match = /^\$([^\s$][^$\n]*?)\$(?!\d)/.exec(src);
          if (!match) return undefined;
          return {
            type: "mathInline",
            raw: match[0],
            text: (match[1] ?? "").trim(),
          };
        },
        renderer(token: Tokens.Generic): string {
          const tex = String(token["text"] ?? "");
          return `<span class="mv-math mv-math--inline" data-math="${escapeAttr(tex)}">${escapeHtml(tex)}</span>`;
        },
      },
    ],
  });

  // Mermaid: tag fenced ```mermaid blocks for post-processing.
  // (marked@12 renderer signature: code(code, infostring, escaped) → string)
  m.use({
    renderer: {
      code(code: string, infostring: string | undefined, _escaped: boolean): string {
        const lang = (infostring ?? "").trim().toLowerCase();
        if (lang === "mermaid") {
          return `<div class="mv-mermaid" data-mermaid="${escapeAttr(code)}">${escapeHtml(code)}</div>\n`;
        }
        // Standard <pre><code class="language-X"> form so Shiki can swap it.
        const langClass = lang ? ` class="language-${escapeAttr(lang)}"` : "";
        return `<pre><code${langClass}>${escapeHtml(code)}</code></pre>\n`;
      },
    },
  });

  return m;
}

/**
 * Render markdown body to HTML. Synchronous because marked is sync (we set
 * `async: false`) and KaTeX/Mermaid/Shiki are post-processed by the element
 * after the HTML is already attached to the shadow tree.
 */
export function renderMarkdown(body: string, opts: RenderOptions = {}): string {
  if (!body || !body.trim()) {
    return `<div class="mv-empty">(empty doc)</div>`;
  }
  const m = buildMarked(opts);
  const out = m.parse(body);
  // With `async: false` marked.parse is synchronous. Belt-and-braces for the
  // type system though: if a Promise comes back, we forced something async
  // and that's a bug — surface it loudly rather than ship `[object Promise]`.
  if (typeof out !== "string") {
    throw new Error("markview/render: marked returned a Promise (extension forced async?)");
  }
  return out;
}

// ─── HTML escaping ───────────────────────────────────────────────────────────

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function escapeAttr(s: string): string {
  return escapeHtml(s);
}

// ─── CDN URLs (pinned) ───────────────────────────────────────────────────────

export const CDN = {
  katex: "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js",
  katexCss: "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css",
  mermaid: "https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.esm.min.mjs",
  shiki: "https://esm.sh/shiki@1.24.0",
} as const;
