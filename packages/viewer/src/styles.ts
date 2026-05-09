// SPDX-License-Identifier: Apache-2.0

// styles.ts — Shadow-DOM CSS for <markview-doc>.
//
// Returns a single <style> string for injection into the open shadow root.
// Uses CSS variables under the `--mv-*` namespace, but every var has a
// hard-coded fallback so the component reads correctly when dropped into a
// page that has zero design tokens.
//
// Light theme is exposed via `:host([theme="light"])` so consumers can flip it
// declaratively (`<markview-doc theme="light">`). Auto-detect via
// `prefers-color-scheme` lives inside the element class, not here, because
// shadow CSS @media queries can't read host attributes back-and-forth.
//
// CSS is stored pre-minified to keep dist/markview-doc.js under the 50 KB
// budget. The structure: `:host` (dark default), `:host([theme="light"])`
// (light overrides), then the `.mv-root` typography + element selectors.

const CSS =
  ':host{display:block;' +
  '--mv-bg:var(--markview-bg,#0b0c10);--mv-fg:var(--markview-fg,#e4e4e7);--mv-fg-dim:var(--markview-fg-dim,#a1a1aa);' +
  '--mv-accent:var(--markview-accent,#a78bfa);--mv-accent-2:var(--markview-accent-2,#67e8f9);' +
  '--mv-border:var(--markview-border,rgba(167,139,250,.22));' +
  '--mv-code-bg:var(--markview-code-bg,#16181d);--mv-code-fg:var(--markview-code-fg,#e4e4e7);' +
  '--mv-quote-fg:var(--markview-quote-fg,#c4b5fd);--mv-link:var(--markview-link,#67e8f9);' +
  '--mv-wikilink-bg:var(--markview-wikilink-bg,rgba(167,139,250,.14));' +
  '--mv-wikilink-fg:var(--markview-wikilink-fg,#c4b5fd);' +
  '--mv-chip-bg:rgba(167,139,250,.12);--mv-chip-border:rgba(167,139,250,.30);' +
  "--mv-font:var(--markview-font,-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,sans-serif);" +
  "--mv-mono:var(--markview-mono,ui-monospace,SFMono-Regular,Menlo,Monaco,'Cascadia Mono',monospace);" +
  'font-family:var(--mv-font);color:var(--mv-fg);background:transparent;line-height:1.65}' +
  ':host([theme="light"]){' +
  '--mv-bg:var(--markview-bg,#fff);--mv-fg:var(--markview-fg,#18181b);--mv-fg-dim:var(--markview-fg-dim,#52525b);' +
  '--mv-accent:var(--markview-accent,#7c3aed);--mv-accent-2:var(--markview-accent-2,#06b6d4);' +
  '--mv-border:var(--markview-border,rgba(124,58,237,.18));' +
  '--mv-code-bg:var(--markview-code-bg,#f4f4f5);--mv-code-fg:var(--markview-code-fg,#18181b);' +
  '--mv-quote-fg:var(--markview-quote-fg,#6d28d9);--mv-link:var(--markview-link,#0891b2);' +
  '--mv-wikilink-bg:var(--markview-wikilink-bg,rgba(124,58,237,.10));' +
  '--mv-wikilink-fg:var(--markview-wikilink-fg,#6d28d9);' +
  '--mv-chip-bg:rgba(124,58,237,.08);--mv-chip-border:rgba(124,58,237,.22)}' +
  ':host([hidden]){display:none}' +
  '.mv-root{font-family:var(--mv-font);color:var(--mv-fg);font-size:15px}' +
  // Frontmatter chip row
  '.mv-front{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 16px;padding:0 0 12px;border-bottom:1px solid var(--mv-border);align-items:center}' +
  '.mv-front__title{font-weight:600;font-size:1.05em;margin-right:4px}' +
  '.mv-front__permalink{font-family:var(--mv-mono);font-size:11px;color:var(--mv-fg-dim);margin-left:auto}' +
  '.mv-chip{display:inline-flex;gap:4px;align-items:center;padding:2px 8px;font-size:11px;border-radius:999px;background:var(--mv-chip-bg);border:1px solid var(--mv-chip-border);color:var(--mv-fg-dim)}' +
  '.mv-chip__k{color:var(--mv-fg-dim);opacity:.7}.mv-chip__v{color:var(--mv-fg)}' +
  '.mv-chip[data-sensitivity="public"]{color:#67e8f9;border-color:rgba(103,232,249,.45)}' +
  '.mv-chip[data-sensitivity="internal"]{color:#fbbf24;border-color:rgba(251,191,36,.45)}' +
  '.mv-chip[data-sensitivity="private"]{color:#fb7185;border-color:rgba(251,113,133,.45)}' +
  '.mv-chip[data-sensitivity="secret"]{color:#f43f5e;border-color:rgba(244,63,94,.55);background:rgba(244,63,94,.10)}' +
  // Block elements
  '.mv-root h1,.mv-root h2,.mv-root h3,.mv-root h4,.mv-root h5,.mv-root h6{font-weight:650;line-height:1.25;margin:1.4em 0 .6em;color:var(--mv-fg)}' +
  '.mv-root h1{font-size:1.9em}.mv-root h2{font-size:1.5em}.mv-root h3{font-size:1.25em}.mv-root h4{font-size:1.1em}' +
  '.mv-root p{margin:.7em 0}.mv-root ul,.mv-root ol{padding-left:1.4em;margin:.7em 0}.mv-root li{margin:.2em 0}' +
  '.mv-root a{color:var(--mv-link);text-decoration:none;border-bottom:1px solid color-mix(in srgb,var(--mv-link) 30%,transparent)}' +
  '.mv-root a:hover{border-bottom-color:var(--mv-link)}' +
  '.mv-root blockquote{margin:1em 0;padding:.4em 1em;border-left:3px solid var(--mv-accent);color:var(--mv-quote-fg);background:color-mix(in srgb,var(--mv-accent) 6%,transparent)}' +
  '.mv-root hr{border:0;border-top:1px solid var(--mv-border);margin:1.5em 0}' +
  '.mv-root table{border-collapse:collapse;margin:1em 0;font-size:.95em}' +
  '.mv-root th,.mv-root td{border:1px solid var(--mv-border);padding:6px 10px;text-align:left}' +
  '.mv-root th{background:color-mix(in srgb,var(--mv-accent) 10%,transparent)}' +
  // Code
  '.mv-root code{font-family:var(--mv-mono);font-size:.92em;background:var(--mv-code-bg);color:var(--mv-code-fg);padding:1px 5px;border-radius:4px}' +
  '.mv-root pre{background:var(--mv-code-bg);color:var(--mv-code-fg);padding:12px 14px;border-radius:8px;overflow-x:auto;margin:1em 0;font-size:13px;line-height:1.55;border:1px solid var(--mv-border)}' +
  '.mv-root pre code{background:transparent;padding:0;font-size:inherit}' +
  // Wikilinks
  '.mv-root .wikilink,.mv-root .wikilink-inert{display:inline;font-family:var(--mv-mono);font-size:.9em;padding:1px 6px;border-radius:4px;background:var(--mv-wikilink-bg);color:var(--mv-wikilink-fg);border:none;text-decoration:none}' +
  '.mv-root .wikilink:hover{background:color-mix(in srgb,var(--mv-wikilink-fg) 22%,transparent)}' +
  '.mv-root .wikilink-inert{cursor:help;opacity:.65;text-decoration:line-through;text-decoration-color:var(--mv-fg-dim)}' +
  // Math + Mermaid
  '.mv-root .katex-display{margin:1em 0;overflow-x:auto;overflow-y:hidden}' +
  '.mv-root .mv-mermaid{display:flex;justify-content:center;margin:1em 0;background:color-mix(in srgb,var(--mv-accent) 4%,transparent);padding:12px;border-radius:8px;border:1px solid var(--mv-border)}' +
  // Empty-doc state
  '.mv-empty{font-family:var(--mv-mono);font-size:13px;color:var(--mv-fg-dim);opacity:.5;padding:24px 0;text-align:center}';

export function shadowStyles(): string {
  return CSS;
}
