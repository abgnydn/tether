// SPDX-License-Identifier: Apache-2.0

// markview-doc.ts — the <markview-doc> custom element.
//
// Framework-free. No React, no Solid, no Lit. Just `class MarkviewDoc
// extends HTMLElement`. The whole pitch of this package is portability:
// drop the bundle in any page with one <script> tag and you've got a
// rich markdown viewer with frontmatter chips, wikilinks, math, mermaid,
// and shiki-highlighted code.
//
// Lifecycle:
//   connectedCallback
//     ├─ resolve theme (attribute → prefers-color-scheme fallback)
//     ├─ resolve content:
//     │     - inline: read this.textContent
//     │     - remote: fetch the `src` attribute
//     ├─ parseFrontmatter → renderMarkdown to shadow DOM
//     └─ schedule lazy enrichers (KaTeX/Mermaid/Shiki) iff their markers exist
//
// Attributes (all optional, all reactive via attributeChangedCallback):
//   src             — URL to fetch markdown from
//   theme           — "dark" | "light"  (auto-detect if absent)
//   base            — vault base path for wikilink rewrites
//   light-dom       — "true" disables Shadow DOM (rare; for global-CSS embeds)
//
// Events:
//   render-complete  — detail: { html: string, frontmatter: Frontmatter }
//   wikilink-click   — detail: { target: string, href: string }
//                       (cancelable; preventDefault to handle SPA-style)

import { renderMarkdown, parseFrontmatter, escapeHtml, escapeAttr, CDN, type Frontmatter, type RenderOptions } from "./render.js";
import { shadowStyles } from "./styles.js";

type Theme = "dark" | "light";

// Sensitivity badge colors keyed off frontmatter's `sensitivity:` field —
// matches the Veil tier ladder (public / internal / private / secret).
const SENSITIVITY_VALUES = new Set(["public", "internal", "private", "secret"]);

export class MarkviewDoc extends HTMLElement {
  static get observedAttributes(): string[] {
    return ["src", "theme", "base", "light-dom"];
  }

  // Either a Shadow root (default) or `this` for light-DOM mode.
  private root!: ShadowRoot | HTMLElement;
  private container!: HTMLDivElement;
  private styleEl: HTMLStyleElement | null = null;
  private rendering = false;
  private pendingRender = false;
  private currentFront: Frontmatter = {};
  private mediaQuery: MediaQueryList | null = null;
  private mediaQueryHandler: ((e: MediaQueryListEvent) => void) | null = null;

  constructor() {
    super();
  }

  connectedCallback(): void {
    // Capture inline textContent BEFORE setupRoot wipes light-dom children.
    // Shadow-DOM mode doesn't touch `this`'s children, but we stash anyway
    // so re-renders (light-dom toggle, attribute change) don't lose source.
    if (!this.hasAttribute("src") && !this.hasAttribute("data-mv-inline")) {
      const initial = (this.textContent ?? "").trim();
      if (initial) this.setAttribute("data-mv-inline", initial);
    }
    this.setupRoot();
    this.attachAutoThemeListener();
    void this.render();
  }

  disconnectedCallback(): void {
    if (this.mediaQuery && this.mediaQueryHandler) {
      this.mediaQuery.removeEventListener("change", this.mediaQueryHandler);
      this.mediaQuery = null;
      this.mediaQueryHandler = null;
    }
  }

  attributeChangedCallback(name: string, oldVal: string | null, newVal: string | null): void {
    if (oldVal === newVal) return;
    if (!this.isConnected) return;
    // light-dom toggling needs a full re-mount; keep it simple by re-rendering.
    if (name === "light-dom") {
      this.setupRoot();
    }
    void this.render();
  }

  // ── Public API ──────────────────────────────────────────────────────────

  /** Imperative content setter: bypasses src/textContent and renders directly. */
  async setContent(md: string): Promise<void> {
    await this.renderFromText(md);
  }

  /** Frontmatter from the most recent render (or {} pre-render). */
  get frontmatter(): Frontmatter {
    return { ...this.currentFront };
  }

  // ── Setup ───────────────────────────────────────────────────────────────

  private setupRoot(): void {
    const wantLight = this.getAttribute("light-dom") === "true";
    if (wantLight) {
      // Light-DOM mode: render into the element itself; global CSS bleeds in.
      this.root = this;
      this.innerHTML = "";
      this.container = document.createElement("div");
      this.container.className = "mv-root";
      this.appendChild(this.container);
      this.styleEl = null; // Caller's responsibility to provide CSS.
    } else {
      const sr = this.shadowRoot ?? this.attachShadow({ mode: "open" });
      // Clear the shadow root if it was previously populated.
      while (sr.firstChild) sr.removeChild(sr.firstChild);
      this.styleEl = document.createElement("style");
      this.styleEl.textContent = shadowStyles();
      sr.appendChild(this.styleEl);
      this.container = document.createElement("div");
      this.container.className = "mv-root";
      sr.appendChild(this.container);
      this.root = sr;
    }
  }

  private attachAutoThemeListener(): void {
    if (this.getAttribute("theme")) return; // explicit theme, no auto.
    if (typeof window === "undefined" || !window.matchMedia) return;
    this.mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    this.mediaQueryHandler = () => {
      // Only react if the user hasn't set theme explicitly meanwhile.
      if (!this.getAttribute("theme")) void this.render();
    };
    this.mediaQuery.addEventListener("change", this.mediaQueryHandler);
  }

  private resolveTheme(): Theme {
    const explicit = this.getAttribute("theme");
    if (explicit === "dark" || explicit === "light") return explicit;
    if (typeof window !== "undefined" && window.matchMedia) {
      return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
    return "dark";
  }

  // ── Content resolution ─────────────────────────────────────────────────

  private async resolveContent(): Promise<string> {
    const src = this.getAttribute("src");
    if (src) {
      try {
        const res = await fetch(src);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.text();
      } catch (e) {
        return `> Could not load \`${src}\`: ${(e as Error).message}\n`;
      }
    }
    // Inline mode: use textContent. We grabbed text BEFORE setupRoot wiped
    // the slot, but the element's `textContent` view of children survives
    // the shadow root attach because slots are preserved.
    // For light-dom mode we read the original text from a data attribute we
    // stash on first render, otherwise the textContent we cleared is gone.
    const inline = this.getAttribute("data-mv-inline");
    if (inline !== null) return inline;
    // First time: snapshot textContent before any DOM manipulation removed it.
    const initial = (this.textContent ?? "").trim();
    if (initial) this.setAttribute("data-mv-inline", initial);
    return initial;
  }

  // ── Render pipeline ────────────────────────────────────────────────────

  private async render(): Promise<void> {
    if (this.rendering) {
      this.pendingRender = true;
      return;
    }
    this.rendering = true;
    try {
      const md = await this.resolveContent();
      await this.renderFromText(md);
    } finally {
      this.rendering = false;
      if (this.pendingRender) {
        this.pendingRender = false;
        void this.render();
      }
    }
  }

  private async renderFromText(md: string): Promise<void> {
    const theme = this.resolveTheme();
    // Mirror theme onto the host so :host([theme="light"]) flips CSS even when
    // the attribute was implicit (auto-detected from prefers-color-scheme).
    if (this.getAttribute("theme") !== theme) {
      // Don't write the attribute if user set it; avoid recursive change loop.
      if (!this.getAttribute("theme")) this.dataset.resolvedTheme = theme;
    }
    // Make sure :host([theme="light"]) actually triggers when light is auto.
    if (theme === "light" && !this.hasAttribute("theme")) {
      this.setAttribute("theme", "light");
    }

    const { front, body } = parseFrontmatter(md);
    this.currentFront = front;

    const base = this.getAttribute("base") ?? "";
    const renderOpts: RenderOptions = { base, theme };
    const bodyHtml = renderMarkdown(body, renderOpts);
    const frontHtml = renderFrontmatterChips(front);

    this.container.innerHTML = `${frontHtml}${bodyHtml}`;

    // Wire wikilink clicks for SPA-style consumers (cancellable event).
    this.wireWikilinks();

    // Lazy enrichers — fired in parallel; each is a no-op if its markers are
    // absent. They mutate the already-attached DOM in-place.
    const enrichers: Array<Promise<void>> = [];
    if (this.container.querySelector(".mv-math")) enrichers.push(this.enrichKatex());
    if (this.container.querySelector(".mv-mermaid")) enrichers.push(this.enrichMermaid(theme));
    if (this.container.querySelector("pre code[class^=language-]")) enrichers.push(this.enrichShiki(theme));
    await Promise.all(enrichers);

    this.dispatchEvent(
      new CustomEvent("render-complete", {
        detail: { html: this.container.innerHTML, frontmatter: front },
        bubbles: true,
      })
    );
  }

  private wireWikilinks(): void {
    this.container.querySelectorAll<HTMLAnchorElement>("a.wikilink").forEach((a) => {
      a.addEventListener("click", (e) => {
        const target = a.getAttribute("data-wikilink") ?? "";
        const href = a.getAttribute("href") ?? "";
        const ev = new CustomEvent("wikilink-click", {
          detail: { target, href },
          bubbles: true,
          cancelable: true,
        });
        const proceed = this.dispatchEvent(ev);
        if (!proceed) e.preventDefault();
      });
    });
  }

  // ── Lazy enrichers (CDN-loaded on first use) ───────────────────────────

  private async enrichKatex(): Promise<void> {
    try {
      const katex = await loadKatex();
      // Inject KaTeX CSS into our shadow root once.
      this.injectKatexCss();
      this.container.querySelectorAll<HTMLElement>(".mv-math").forEach((el) => {
        const tex = el.dataset["math"] ?? el.textContent ?? "";
        const display = el.classList.contains("mv-math--block");
        try {
          el.innerHTML = katex.renderToString(tex, {
            displayMode: display,
            throwOnError: false,
          });
        } catch {
          /* leave raw text in place */
        }
      });
    } catch {
      /* CDN unreachable — leave raw $...$ visible, better than blowing up */
    }
  }

  private injectKatexCss(): void {
    if (this.root instanceof ShadowRoot) {
      if ((this.root as ShadowRoot).querySelector('link[data-mv="katex"]')) return;
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = CDN.katexCss;
      link.dataset["mv"] = "katex";
      (this.root as ShadowRoot).appendChild(link);
    } else {
      // Light-DOM: inject into <head> once.
      if (document.head.querySelector('link[data-mv="katex"]')) return;
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = CDN.katexCss;
      link.dataset["mv"] = "katex";
      document.head.appendChild(link);
    }
  }

  private async enrichMermaid(theme: Theme): Promise<void> {
    try {
      const mermaid = await loadMermaid();
      mermaid.initialize({
        startOnLoad: false,
        theme: theme === "dark" ? "dark" : "default",
        securityLevel: "loose",
        suppressErrorRendering: true,
      });
      const blocks = Array.from(this.container.querySelectorAll<HTMLElement>(".mv-mermaid"));
      let n = 0;
      for (const el of blocks) {
        const code = el.dataset["mermaid"] ?? el.textContent ?? "";
        const id = `mv-mermaid-${Date.now()}-${n++}`;
        try {
          const { svg } = await mermaid.render(id, code.trim());
          el.innerHTML = svg;
        } catch {
          // Keep the raw source visible so the failure is debuggable.
        }
      }
    } catch {
      /* CDN unreachable */
    }
  }

  private async enrichShiki(theme: Theme): Promise<void> {
    try {
      const shiki = await loadShiki();
      const themeName = theme === "dark" ? "github-dark" : "github-light";
      const blocks = Array.from(this.container.querySelectorAll<HTMLPreElement>("pre"));
      // Collect distinct languages so we createHighlighter once per render.
      const langs = new Set<string>();
      for (const pre of blocks) {
        const code = pre.querySelector("code");
        const cls = code?.getAttribute("class") ?? "";
        const m = /language-(\w+)/.exec(cls);
        if (m && m[1]) langs.add(m[1]);
      }
      if (!langs.size) return;
      const hl = await shiki.createHighlighter({
        themes: [themeName],
        langs: Array.from(langs),
      });
      for (const pre of blocks) {
        const code = pre.querySelector("code");
        if (!code) continue;
        const cls = code.getAttribute("class") ?? "";
        const m = /language-(\w+)/.exec(cls);
        if (!m || !m[1]) continue;
        const lang = m[1];
        if (!hl.getLoadedLanguages().includes(lang)) continue;
        const text = code.textContent ?? "";
        try {
          const html = hl.codeToHtml(text, { lang, theme: themeName });
          pre.outerHTML = html;
        } catch {
          /* leave the un-highlighted pre in place */
        }
      }
    } catch {
      /* CDN unreachable */
    }
  }
}

// ─── Frontmatter chip-row HTML ─────────────────────────────────────────────

function renderFrontmatterChips(front: Frontmatter): string {
  const keys = Object.keys(front);
  if (!keys.length) return "";

  const parts: string[] = ['<div class="mv-front">'];

  // Title (bold, leading)
  const title = front["title"];
  if (typeof title === "string" && title) {
    parts.push(`<span class="mv-front__title">${escapeHtml(title)}</span>`);
  }

  // Sensitivity badge — color-coded.
  const sensitivity = front["sensitivity"];
  if (typeof sensitivity === "string" && SENSITIVITY_VALUES.has(sensitivity)) {
    parts.push(
      `<span class="mv-chip" data-sensitivity="${escapeAttr(sensitivity)}">` +
        `<span class="mv-chip__k">tier</span>` +
        `<span class="mv-chip__v">${escapeHtml(sensitivity)}</span>` +
        `</span>`
    );
  }

  // Tags chips.
  const tags = front["tags"];
  if (Array.isArray(tags)) {
    for (const t of tags) {
      parts.push(
        `<span class="mv-chip">` +
          `<span class="mv-chip__v">#${escapeHtml(String(t))}</span>` +
          `</span>`
      );
    }
  }

  // Other scalar fields (excluding the ones we already rendered).
  const handled = new Set(["title", "sensitivity", "tags", "permalink"]);
  for (const k of keys) {
    if (handled.has(k)) continue;
    const v = front[k];
    if (v == null || v === "" || Array.isArray(v)) continue;
    parts.push(
      `<span class="mv-chip">` +
        `<span class="mv-chip__k">${escapeHtml(k)}</span>` +
        `<span class="mv-chip__v">${escapeHtml(String(v))}</span>` +
        `</span>`
    );
  }

  // Permalink (mono, right-aligned via margin-left:auto).
  const permalink = front["permalink"];
  if (typeof permalink === "string" && permalink) {
    parts.push(`<span class="mv-front__permalink">${escapeHtml(permalink)}</span>`);
  }

  parts.push("</div>");
  return parts.join("");
}

// ─── CDN loaders (cached promises) ────────────────────────────────────────

interface KatexModule {
  renderToString(tex: string, opts: { displayMode?: boolean; throwOnError?: boolean }): string;
}

interface MermaidModule {
  initialize(cfg: Record<string, unknown>): void;
  render(id: string, code: string): Promise<{ svg: string }>;
}

interface ShikiModule {
  createHighlighter(opts: { themes: string[]; langs: string[] }): Promise<{
    codeToHtml(code: string, opts: { lang: string; theme: string }): string;
    getLoadedLanguages(): string[];
  }>;
}

let katexPromise: Promise<KatexModule> | null = null;
let mermaidPromise: Promise<MermaidModule> | null = null;
let shikiPromise: Promise<ShikiModule> | null = null;

async function loadKatex(): Promise<KatexModule> {
  if (katexPromise) return katexPromise;
  katexPromise = (async () => {
    // KaTeX ships UMD; load via classic <script> and pull off window.
    await loadClassicScript(CDN.katex);
    const w = window as unknown as { katex?: KatexModule };
    if (!w.katex) throw new Error("katex global missing after load");
    return w.katex;
  })();
  return katexPromise;
}

async function loadMermaid(): Promise<MermaidModule> {
  if (mermaidPromise) return mermaidPromise;
  mermaidPromise = (async () => {
    // Mermaid is shipped as ESM; dynamic import works.
    /* @vite-ignore */
    const mod = await import(/* @vite-ignore */ CDN.mermaid);
    return (mod as { default: MermaidModule }).default;
  })();
  return mermaidPromise;
}

async function loadShiki(): Promise<ShikiModule> {
  if (shikiPromise) return shikiPromise;
  shikiPromise = (async () => {
    /* @vite-ignore */
    const mod = await import(/* @vite-ignore */ CDN.shiki);
    return mod as ShikiModule;
  })();
  return shikiPromise;
}

function loadClassicScript(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[data-mv-src="${url}"]`);
    if (existing) {
      existing.addEventListener("load", () => resolve());
      existing.addEventListener("error", () => reject(new Error(`script load failed: ${url}`)));
      return;
    }
    const s = document.createElement("script");
    s.src = url;
    s.async = true;
    s.dataset["mvSrc"] = url;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`script load failed: ${url}`));
    document.head.appendChild(s);
  });
}

// ─── Auto-register on import (idempotent) ─────────────────────────────────

export function registerMarkviewDoc(): void {
  if (typeof customElements === "undefined") return;
  if (customElements.get("markview-doc")) return;
  customElements.define("markview-doc", MarkviewDoc);
}
