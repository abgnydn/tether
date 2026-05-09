// SPDX-License-Identifier: Apache-2.0

/**
 * _render_helpers.ts — markdown → standalone HTML used by `render_document`
 * and (transitively) `share_document`.
 *
 * Design rules (from the gift summary):
 *   - One self-contained .html: no relative imports, no bundler. Libraries
 *     are CDN-loaded from cdn.jsdelivr.net (preconnected for first paint).
 *   - Inline tokens.css palette (the brand v2 palette, NOT the OLD repo's
 *     zinc/indigo defaults). Both light + dark themes inline; the user can
 *     toggle via a button in the corner.
 *   - Mermaid renders at runtime, lazily, only if the body contains
 *     ```mermaid blocks. KaTeX renders math via auto-render. Shiki bundles
 *     the JSON themes (`github-dark`, `github-light`) — 140+ languages.
 *   - `[[wikilink]]` rewrites: in vault-mode → `./<slug>.html`; in single-doc
 *     mode (used by share_document where only one doc is published) →
 *     inert `<span class="wikilink-inert" title="linked note not shared">`.
 *
 * The renderer hands the raw markdown to `marked.parse` AT THE BROWSER. We
 * could pre-render server-side, but two things push it to the client:
 *   1. Mermaid + KaTeX must run in the DOM anyway. Doing markdown there too
 *      keeps the entire pipeline in one place.
 *   2. The output stays compact — gift bound is "self-contained html",
 *      and the markdown body is tiny next to the CDN-pulled libraries.
 *
 * The `wikilink` rewrite happens BEFORE marked sees the body — we walk the
 * raw markdown, replace `[[slug]]` and `[[slug|alias]]` with markdown
 * inline links (or inert spans), and feed THAT to marked at the client.
 */

export type RenderTheme = "light" | "dark";

export interface WikilinkResolution {
  /** True when the slug resolves inside the published surface. */
  resolved: boolean;
  /** The href to emit when resolved. Default convention: `./<slug>.html`. */
  href?: string;
}

export interface RenderOptions {
  /** Document title — goes into <title> and the og:title meta. */
  title: string;
  /** Light or dark color scheme (the user can toggle in the UI). */
  theme?: RenderTheme;
  /** Optional og:description override. */
  description?: string;
  /**
   * Wikilink resolver. Returns where to point a `[[slug]]`. When omitted
   * (single-doc mode used by `share_document`), wikilinks become inert spans.
   */
  resolveWikilink?: (slug: string) => WikilinkResolution;
  /**
   * When true, omit the brand footer (used by tests that snapshot the body).
   * Defaults to false.
   */
  omitFooter?: boolean;
}

const TOKENS_CSS_LIGHT = `
:root {
  --bg: #ffffff;
  --bg-raised: #f7f7fb;
  --bg-card: rgba(244, 244, 248, 0.8);
  --border: rgba(0, 0, 0, 0.08);
  --border-strong: rgba(0, 0, 0, 0.18);
  --text: #18181b;
  --text-dim: #52525b;
  --text-muted: #71717a;
  --accent: #7c3aed;
  --accent-soft: rgba(124, 58, 237, 0.12);
  --accent-strong: #6d28d9;
  --cyan: #0891b2;
  --yellow: #ca8a04;
  --success: #16a34a;
  --danger: #dc2626;
}
`.trim();

const TOKENS_CSS_DARK = `
:root {
  --bg: #07070c;
  --bg-raised: #12121a;
  --bg-card: rgba(24, 24, 36, 0.6);
  --border: rgba(255, 255, 255, 0.08);
  --border-strong: rgba(255, 255, 255, 0.18);
  --text: #e8e8ef;
  --text-dim: #9a9ab0;
  --text-muted: #6a6a80;
  --accent: #a78bfa;
  --accent-soft: rgba(167, 139, 250, 0.15);
  --accent-strong: #c4b5fd;
  --cyan: #67e8f9;
  --yellow: #fde047;
  --success: #86efac;
  --danger: #fca5a5;
}
`.trim();

const BASE_CSS = `
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; min-height: 100vh; }
body {
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif;
  font-size: 16px;
  line-height: 1.65;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  background-image:
    radial-gradient(1200px 700px at 75% 110%, var(--accent-soft), transparent 60%);
  background-attachment: fixed;
}
main {
  max-width: 760px;
  margin: 0 auto;
  padding: 4rem 1.5rem 6rem;
}
h1, h2, h3, h4, h5, h6 {
  font-family: "Space Grotesk", -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif;
  font-weight: 650;
  line-height: 1.2;
  margin: 1.8rem 0 0.6rem;
}
h1 { font-size: 2.2rem; margin: 0 0 1rem; }
h2 { font-size: 1.55rem; border-bottom: 1px solid var(--border); padding-bottom: 0.3em; }
h3 { font-size: 1.25rem; }
h4 { font-size: 1.05rem; }
p { margin: 0.9em 0; }
a { color: var(--accent); text-decoration: none; }
a:hover { color: var(--accent-strong); text-decoration: underline; }
strong { font-weight: 650; }
em { font-style: italic; }
code {
  font-family: "JetBrains Mono", "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.9em;
  background: var(--bg-raised);
  padding: 0.1em 0.4em;
  border-radius: 4px;
  border: 1px solid var(--border);
}
pre {
  background: var(--bg-raised);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 1rem 1.1rem;
  overflow-x: auto;
  margin: 1.2em 0;
  font-size: 0.92em;
  line-height: 1.55;
}
pre code { background: none; padding: 0; border: 0; font-size: inherit; }
blockquote {
  border-left: 3px solid var(--accent);
  padding: 0.4em 1em;
  margin: 1em 0;
  color: var(--text-dim);
  background: var(--accent-soft);
  border-radius: 0 8px 8px 0;
}
ul, ol { padding-left: 1.6em; margin: 0.6em 0; }
li { margin: 0.3em 0; }
table { border-collapse: collapse; width: 100%; margin: 1.2em 0; font-size: 0.95em; }
th, td { border: 1px solid var(--border); padding: 0.5em 0.8em; text-align: left; }
th { background: var(--bg-raised); font-weight: 600; }
img { max-width: 100%; height: auto; border-radius: 8px; }
hr { border: none; border-top: 1px solid var(--border); margin: 2em 0; }
.mermaid { text-align: center; margin: 1.5em 0; }
.wikilink {
  color: var(--accent);
  border-bottom: 1px dashed var(--accent-soft);
  text-decoration: none;
}
.wikilink:hover { color: var(--accent-strong); border-bottom-color: var(--accent-strong); }
.wikilink-inert {
  color: var(--text-muted);
  border-bottom: 1px dashed var(--border-strong);
  cursor: help;
}
.markview-footer {
  margin-top: 4rem;
  padding-top: 1.2rem;
  border-top: 1px solid var(--border);
  text-align: center;
  color: var(--text-muted);
  font-size: 0.85em;
}
.markview-footer a { color: var(--text-muted); border-bottom: 1px dashed var(--border-strong); }
.theme-toggle {
  position: fixed;
  top: 1rem;
  right: 1rem;
  background: var(--bg-card);
  color: var(--text-dim);
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.4rem 0.8rem;
  font-family: "JetBrains Mono", "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.8em;
  cursor: pointer;
  backdrop-filter: blur(8px);
}
.theme-toggle:hover { color: var(--text); border-color: var(--border-strong); }
.katex-display { overflow-x: auto; overflow-y: hidden; }
`.trim();

/**
 * Replace `[[slug]]` and `[[slug|alias]]` (with optional `#anchor`) with
 * either a real markdown inline link or an inert span. The body is then
 * fed to marked at runtime.
 *
 * Walks line-by-line and SKIPS fenced code blocks so a literal `[[x]]`
 * inside ``` stays unchanged.
 */
export function rewriteWikilinks(
  body: string,
  resolve: (slug: string) => WikilinkResolution,
): string {
  const lines = body.split("\n");
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    lines[i] = line.replace(
      /(!?)\[\[([^\]|#\n]+?)(?:#([^\]|\n]+))?(?:\|([^\]\n]+))?\]\]/g,
      (_match, bang: string, slug: string, anchor: string | undefined, alias: string | undefined) => {
        const cleanSlug = slug.trim();
        const label = (alias ?? cleanSlug).trim();
        const resolved = resolve(cleanSlug);
        if (resolved.resolved && resolved.href) {
          const href = anchor ? `${resolved.href}#${anchor.trim()}` : resolved.href;
          // We emit raw HTML so marked passes it through unchanged. (marked
          // by default lets HTML through; safe because we only construct
          // attributes from values we control.)
          return `<a class="wikilink" data-target="${escapeAttr(cleanSlug)}" href="${escapeAttr(href)}">${escapeHtml(label)}</a>`;
        }
        // Inert — surfaced via tooltip.
        if (bang) {
          return `<span class="wikilink-inert" data-target="${escapeAttr(cleanSlug)}" title="linked note not shared">${escapeHtml(label)}</span>`;
        }
        return `<span class="wikilink-inert" data-target="${escapeAttr(cleanSlug)}" title="linked note not shared">${escapeHtml(label)}</span>`;
      },
    );
  }
  return lines.join("\n");
}

/** Quick check — does the body contain at least one ```mermaid block? */
export function hasMermaidBlock(body: string): boolean {
  return /^```mermaid\b/m.test(body);
}

/** Quick check — does the body contain at least one $...$ or $$...$$ math span? */
export function hasMathBlock(body: string): boolean {
  // Display math is unambiguous; inline `$` is greedy enough that any single
  // `$` followed by a non-space char on the same line counts.
  if (/\$\$[\s\S]+?\$\$/.test(body)) return true;
  if (/(^|[^\\$])\$[^\s$][^$]*\$/m.test(body)) return true;
  return false;
}

/**
 * Build the standalone HTML. The body argument is RAW markdown (not yet
 * parsed); the runtime script feeds it to marked then runs Mermaid +
 * KaTeX + Shiki over the result.
 */
export function renderStandaloneHtml(rawMarkdown: string, opts: RenderOptions): string {
  const theme: RenderTheme = opts.theme ?? "dark";
  const title = opts.title;
  const desc = opts.description ?? `${title} — rendered by markview.app`;
  const resolveWikilink = opts.resolveWikilink ?? (() => ({ resolved: false }));
  const rewritten = rewriteWikilinks(rawMarkdown, resolveWikilink);
  const hasMermaid = hasMermaidBlock(rawMarkdown);
  const hasMath = hasMathBlock(rawMarkdown);
  const omitFooter = opts.omitFooter ?? false;

  // We embed the raw markdown into a <script type="text/markdown"> block —
  // keeps it out of the DOM tree until JS hydrates it, and dodges any HTML
  // parser confusion around `<` / `&` in the body.
  const mdEscaped = rawMarkdown.replace(/<\/script>/gi, "<\\/script>");
  const rewrittenEscaped = rewritten.replace(/<\/script>/gi, "<\\/script>");

  // light theme is default; data-theme switches via a button.
  const initialTheme = theme;

  return `<!doctype html>
<html lang="en" data-theme="${initialTheme}">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeAttr(desc)}"/>
<meta property="og:title" content="${escapeAttr(title)}"/>
<meta property="og:description" content="${escapeAttr(desc)}"/>
<meta property="og:type" content="article"/>
<meta property="og:site_name" content="markview.app"/>
<meta name="twitter:card" content="summary_large_image"/>
<meta name="generator" content="markview-brain render_document"/>
<link rel="preconnect" href="https://cdn.jsdelivr.net" crossorigin/>
${hasMath ? '<link rel="preload" href="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/fonts/KaTeX_Main-Regular.woff2" as="font" type="font/woff2" crossorigin/>' : ""}
${hasMath ? '<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css"/>' : ""}
<style id="mv-tokens-light">${TOKENS_CSS_LIGHT}</style>
<style id="mv-tokens-dark">${TOKENS_CSS_DARK}</style>
<style id="mv-base">${BASE_CSS}</style>
<style>
  html[data-theme="light"] #mv-tokens-dark { all: revert; }
  html[data-theme="dark"]  #mv-tokens-light { all: revert; }
</style>
<script type="text/markdown" id="mv-source">${mdEscaped}</script>
<script type="text/markdown" id="mv-rewritten">${rewrittenEscaped}</script>
</head>
<body>
<button class="theme-toggle" type="button" id="mv-theme-toggle" aria-label="toggle theme">${initialTheme === "dark" ? "☀ light" : "☾ dark"}</button>
<main>
<article id="mv-content"></article>
${omitFooter ? "" : `<footer class="markview-footer">Rendered by <a href="https://markview.app" target="_blank" rel="noopener">markview.app</a> — local-first.</footer>`}
</main>

<script src="https://cdn.jsdelivr.net/npm/marked@12.0.2/marked.min.js"></script>
${hasMermaid ? '<script src="https://cdn.jsdelivr.net/npm/mermaid@10.9.1/dist/mermaid.min.js"></script>' : ""}
${hasMath ? '<script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js"></script>' : ""}
${hasMath ? '<script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/contrib/auto-render.min.js"></script>' : ""}
<script type="module">
  // Theme toggle
  const root = document.documentElement;
  const btn = document.getElementById("mv-theme-toggle");
  function applyThemeUi() {
    const t = root.getAttribute("data-theme");
    btn.textContent = t === "dark" ? "☀ light" : "☾ dark";
  }
  btn.addEventListener("click", () => {
    const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
    root.setAttribute("data-theme", next);
    applyThemeUi();
    // Re-init Mermaid with the matching theme.
    if (window.mermaid) {
      window.mermaid.initialize({ startOnLoad: false, theme: next === "dark" ? "dark" : "default" });
      // Mermaid keeps its rendered SVGs; we don't re-run on toggle.
    }
  });

  // Markdown render — run on the wikilink-rewritten body so [[slug]] →
  // <a class="wikilink"> survives as raw HTML.
  const md = document.getElementById("mv-rewritten").textContent || "";
  const article = document.getElementById("mv-content");
  // Configure marked for GFM + headerIds.
  if (window.marked) {
    window.marked.setOptions({ gfm: true, breaks: false, headerIds: true });
  }
  article.innerHTML = window.marked ? window.marked.parse(md) : md;

  ${hasMermaid ? `
  // Mermaid pass — convert <pre><code class="language-mermaid"> → <div class="mermaid">.
  if (window.mermaid) {
    document.querySelectorAll('pre > code.language-mermaid').forEach((el) => {
      const div = document.createElement('div');
      div.className = 'mermaid';
      div.textContent = el.textContent || '';
      el.parentElement.replaceWith(div);
    });
    window.mermaid.initialize({ startOnLoad: false, theme: root.getAttribute("data-theme") === "dark" ? "dark" : "default" });
    window.mermaid.run();
  }` : ""}

  ${hasMath ? `
  // KaTeX pass — auto-render once the contrib script loads.
  function runKatex() {
    if (typeof renderMathInElement !== 'function') return setTimeout(runKatex, 50);
    renderMathInElement(article, {
      delimiters: [
        { left: "$$", right: "$$", display: true },
        { left: "$", right: "$", display: false },
      ],
      throwOnError: false,
    });
  }
  runKatex();` : ""}

  // Shiki pass — highlight every <pre><code class="language-*"> EXCEPT mermaid.
  // Uses the JSON-bundled themes (github-dark, github-light); 140+ langs.
  (async () => {
    try {
      const shiki = await import("https://cdn.jsdelivr.net/npm/shiki@1.10.0/+esm");
      const highlighter = await shiki.createHighlighter({
        themes: ["github-dark", "github-light"],
        langs: ["javascript", "typescript", "tsx", "jsx", "python", "rust", "go", "bash", "shell", "html", "css", "json", "yaml", "toml", "markdown", "wgsl", "glsl", "sql", "diff"],
      });
      const themeName = () => root.getAttribute("data-theme") === "dark" ? "github-dark" : "github-light";
      const codeBlocks = article.querySelectorAll('pre > code[class*="language-"]');
      for (const code of codeBlocks) {
        const cls = (code.getAttribute("class") || "").match(/language-([\\w-]+)/);
        const lang = cls ? cls[1] : "text";
        if (lang === "mermaid") continue;
        try {
          const html = highlighter.codeToHtml(code.textContent || "", { lang, theme: themeName() });
          const wrapper = document.createElement("div");
          wrapper.innerHTML = html;
          code.parentElement.replaceWith(wrapper.firstElementChild);
        } catch (_) {
          // Unknown lang — leave plain.
        }
      }
    } catch (e) {
      console.warn("[markview] shiki failed to load; using plain code blocks", e);
    }
  })();
</script>
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeAttr(s: string): string {
  return escapeHtml(s);
}
