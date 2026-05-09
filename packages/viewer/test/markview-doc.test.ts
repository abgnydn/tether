// SPDX-License-Identifier: Apache-2.0

// markview-doc.test.ts — unit tests for the <markview-doc> custom element.
//
// The pure markdown helpers (parseFrontmatter, renderMarkdown, slugify) need
// no DOM and run as plain JS. The DOM-dependent specs (custom-element lifecycle,
// theme switch, frontmatter chips) need a window — we install happy-dom's
// globals once at the top.

import { describe, expect, test, beforeAll } from "bun:test";

// ── DOM bootstrap (happy-dom) ────────────────────────────────────────────────
// We install happy-dom into the bun:test process before importing the
// element module, because importing it will attempt to call
// `customElements.define("markview-doc", ...)` at module-eval time.
beforeAll(() => {
  // Idempotent — only install once.
});

import { Window } from "happy-dom";

const win = new Window({ url: "https://markview.test" });
// Splat happy-dom's globals into the bun process so the element module can
// see `HTMLElement`, `customElements`, `document`, `window`, etc.
const g = globalThis as Record<string, unknown>;
g["window"] = win;
g["document"] = win.document;
g["HTMLElement"] = win.HTMLElement;
g["customElements"] = win.customElements;
g["CustomEvent"] = win.CustomEvent;
g["Node"] = win.Node;
g["fetch"] = ((() => Promise.resolve(new Response("not-mocked", { status: 404 }))) as unknown) as typeof fetch;

// Now safe to import the element module.
const mod = await import("../src/index.js");
const { MarkviewDoc } = mod;
const { renderMarkdown, parseFrontmatter, slugify } = mod;

// Tiny utility: render an element into the DOM and wait one microtask for the
// async `connectedCallback` chain to flush.
async function mount(html: string): Promise<InstanceType<typeof MarkviewDoc>> {
  const root = win.document.createElement("div");
  root.innerHTML = html;
  win.document.body.appendChild(root);
  const el = root.firstElementChild as unknown as InstanceType<typeof MarkviewDoc>;
  // connectedCallback is sync but render is async — flush a few microtasks.
  for (let i = 0; i < 5; i++) await Promise.resolve();
  return el;
}

// ─── Pure render specs (no DOM required) ─────────────────────────────────────

describe("renderMarkdown", () => {
  test("renders headings as <h1>..<h6>", () => {
    const html = renderMarkdown("# Title\n\n## Sub\n\n### Nested\n");
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<h2>Sub</h2>");
    expect(html).toContain("<h3>Nested</h3>");
  });

  test("rewrites wikilinks against base", () => {
    const html = renderMarkdown("see [[My Page]] for more", { base: "/n" });
    expect(html).toContain('class="wikilink"');
    expect(html).toContain('href="/n/my-page"');
    expect(html).toContain('data-wikilink="My Page"');
  });

  test("renders inert wikilink when base is empty", () => {
    const html = renderMarkdown("see [[Draft]] please");
    expect(html).toContain('class="wikilink-inert"');
    expect(html).toContain("link target unset");
    // A draft click does nothing — there's no anchor and no href.
    expect(html).not.toContain("<a class=\"wikilink\"");
  });

  test("emits mermaid markers for ```mermaid blocks", () => {
    const md = "```mermaid\ngraph TD; A-->B\n```\n";
    const html = renderMarkdown(md);
    expect(html).toContain('class="mv-mermaid"');
    expect(html).toContain("graph TD");
  });

  test("emits math markers for $$..$$ block and $..$ inline", () => {
    const html = renderMarkdown("formula: $E = mc^2$\n\n$$\\int_0^1 x \\, dx$$\n");
    expect(html).toContain("mv-math--inline");
    expect(html).toContain("mv-math--block");
    expect(html).toContain("E = mc^2");
  });

  test("standard fenced code → <pre><code class=\"language-X\">", () => {
    const html = renderMarkdown("```ts\nconst x = 1\n```\n");
    expect(html).toContain('<pre><code class="language-ts">');
    expect(html).toContain("const x = 1");
  });
});

describe("parseFrontmatter", () => {
  test("parses scalar fields and inline arrays", () => {
    const src = `---
title: Hello
sensitivity: private
tags: [a, b, c]
permalink: /n/hello
---
# body
`;
    const { front, body } = parseFrontmatter(src);
    expect(front["title"]).toBe("Hello");
    expect(front["sensitivity"]).toBe("private");
    expect(front["tags"]).toEqual(["a", "b", "c"]);
    expect(front["permalink"]).toBe("/n/hello");
    expect(body.trimStart()).toMatch(/^# body/);
  });

  test("returns empty front when no frontmatter", () => {
    const { front, body } = parseFrontmatter("# just a heading");
    expect(Object.keys(front).length).toBe(0);
    expect(body).toBe("# just a heading");
  });
});

describe("slugify", () => {
  test("lowercases, strips punctuation, hyphenates", () => {
    expect(slugify("My Note: Title!")).toBe("my-note-title");
    expect(slugify("  spaced  out  ")).toBe("spaced-out");
    expect(slugify("kept_underscores")).toBe("kept_underscores");
  });
});

// ─── DOM-dependent specs (happy-dom) ────────────────────────────────────────

describe("<markview-doc> custom element", () => {
  test("registers as `markview-doc` on import", () => {
    expect(win.customElements.get("markview-doc")).toBeDefined();
  });

  test("renders inline markdown from textContent into shadow root", async () => {
    const el = await mount("<markview-doc># Hello\n\nWorld</markview-doc>");
    const sr = el.shadowRoot;
    expect(sr).toBeTruthy();
    const html = sr!.querySelector(".mv-root")?.innerHTML ?? "";
    expect(html).toContain("<h1>Hello</h1>");
    expect(html).toContain("World");
  });

  test("frontmatter chip row appears when title/tags present", async () => {
    const md = `---
title: Demo
sensitivity: private
tags: [veil, brain]
---
body text`;
    const el = await mount(`<markview-doc>${md}</markview-doc>`);
    const sr = el.shadowRoot!;
    const front = sr.querySelector(".mv-front");
    expect(front).toBeTruthy();
    expect(front!.textContent).toContain("Demo");
    expect(front!.textContent).toContain("private");
    expect(front!.textContent).toContain("veil");
    expect(front!.textContent).toContain("brain");
    // Sensitivity badge color-coded via attribute.
    const badge = sr.querySelector('.mv-chip[data-sensitivity="private"]');
    expect(badge).toBeTruthy();
  });

  test("theme attribute controls :host theme tier (dark default, light explicit)", async () => {
    const elDark = await mount("<markview-doc theme=\"dark\"># t</markview-doc>");
    expect(elDark.getAttribute("theme")).toBe("dark");
    const elLight = await mount("<markview-doc theme=\"light\"># t</markview-doc>");
    expect(elLight.getAttribute("theme")).toBe("light");
    // Style tag is present in shadow root with both themes' CSS variables.
    const css = elLight.shadowRoot!.querySelector("style")?.textContent ?? "";
    expect(css).toContain(':host([theme="light"])');
    expect(css).toContain("--mv-bg");
  });

  test("base attribute drives wikilink href rewrite", async () => {
    const el = await mount('<markview-doc base="/n">go to [[My Note]] now</markview-doc>');
    const sr = el.shadowRoot!;
    const a = sr.querySelector("a.wikilink");
    expect(a).toBeTruthy();
    expect(a!.getAttribute("href")).toBe("/n/my-note");
    expect(a!.getAttribute("data-wikilink")).toBe("My Note");
  });

  test("missing base → wikilink renders as inert span (draft click-safe)", async () => {
    const el = await mount("<markview-doc>see [[Draft Idea]]</markview-doc>");
    const sr = el.shadowRoot!;
    expect(sr.querySelector("a.wikilink")).toBeNull();
    const inert = sr.querySelector(".wikilink-inert");
    expect(inert).toBeTruthy();
    expect(inert!.textContent).toBe("Draft Idea");
  });

  test("mermaid block becomes a placeholder div for lazy enrichment", async () => {
    const md = "```mermaid\ngraph TD; A-->B\n```\n";
    const el = await mount(`<markview-doc>${md}</markview-doc>`);
    const sr = el.shadowRoot!;
    const mer = sr.querySelector(".mv-mermaid");
    expect(mer).toBeTruthy();
    // We don't await CDN load in test — placeholder text is the raw mermaid.
    expect(mer!.textContent).toContain("graph TD");
  });

  test("light-dom escape hatch renders into the element itself, no shadow root", async () => {
    const el = await mount('<markview-doc light-dom="true"># light</markview-doc>');
    expect(el.shadowRoot).toBeNull();
    const root = el.querySelector(".mv-root");
    expect(root).toBeTruthy();
    expect(root!.innerHTML).toContain("<h1>light</h1>");
  });

  test("setContent() imperatively updates the rendered HTML", async () => {
    const el = await mount("<markview-doc># initial</markview-doc>");
    await el.setContent("# replaced");
    const sr = el.shadowRoot!;
    expect(sr.querySelector(".mv-root")!.innerHTML).toContain("<h1>replaced</h1>");
  });
});
