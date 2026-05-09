// SPDX-License-Identifier: Apache-2.0

/**
 * Smoke test for the /share/:id Worker.
 *
 * Run with:  bun test apps/mcp/workers/share.test.ts
 *
 * Stubs an R2 bucket in memory; asserts the rendered HTML contains
 * the doc title (from frontmatter and from #-heading), the og:* meta
 * tags, and the cache-control header.
 */

import { describe, expect, it } from "bun:test";
import worker, { renderMarkdown, type ShareEnv } from "./share.ts";

interface StubObject {
  body: string;
}

function makeR2(initial: Record<string, string>) {
  const store = new Map<string, StubObject>();
  for (const [k, v] of Object.entries(initial)) store.set(k, { body: v });
  return {
    async get(key: string) {
      const o = store.get(key);
      if (!o) return null;
      return { text: async () => o.body };
    },
    async head(key: string) {
      const o = store.get(key);
      if (!o) return null;
      return { key, size: o.body.length };
    },
  };
}

function envWith(docs: Record<string, string>): ShareEnv {
  return { SHARES: makeR2(docs) as unknown as ShareEnv["SHARES"] };
}

describe("share worker", () => {
  it("renders an existing doc with frontmatter title", async () => {
    const md = `---\ntitle: Hello World\ndescription: A friendly greeting.\n---\n\n# Heading inside\n\nBody copy here.`;
    const env = envWith({ "test-id": md });
    const res = await worker.fetch(new Request("https://markview.app/share/test-id"), env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<title>Hello World</title>");
    expect(html).toContain('property="og:title" content="Hello World"');
    expect(html).toContain('property="og:description" content="A friendly greeting."');
    expect(html).toContain("Body copy here.");
    expect(res.headers.get("cache-control")).toContain("max-age=3600");
    expect(res.headers.get("content-type")).toContain("text/html");
  });

  it("falls back to first H1 when frontmatter has no title", async () => {
    const md = `# My Note\n\njust a paragraph`;
    const env = envWith({ "abc": md });
    const res = await worker.fetch(new Request("https://markview.app/share/abc"), env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<title>My Note</title>");
    expect(html).toContain("<h1>My Note</h1>");
  });

  it("probes the .md fallback key", async () => {
    const md = `# Suffix Probe\n\nfound via .md`;
    const env = envWith({ "doc1.md": md });
    const res = await worker.fetch(new Request("https://markview.app/share/doc1"), env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Suffix Probe");
  });

  it("returns 404 for a missing id", async () => {
    const env = envWith({});
    const res = await worker.fetch(new Request("https://markview.app/share/nope"), env);
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain("revoked");
  });

  it("rejects non-GET methods", async () => {
    const env = envWith({ "id": "# x" });
    const res = await worker.fetch(
      new Request("https://markview.app/share/id", { method: "POST" }),
      env,
    );
    expect(res.status).toBe(405);
  });

  it("rejects malformed share paths", async () => {
    const env = envWith({});
    const res = await worker.fetch(new Request("https://markview.app/share/"), env);
    expect(res.status).toBe(404);
  });
});

describe("renderMarkdown", () => {
  it("renders headings, code, lists, links", () => {
    const md = `# Title\n\nSome **bold** and *italic* and \`code\`.\n\n- one\n- two\n\n[link](https://example.com)\n\n\`\`\`ts\nconst x = 1;\n\`\`\`\n`;
    const html = renderMarkdown(md);
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<em>italic</em>");
    expect(html).toContain("<code>code</code>");
    expect(html).toContain("<li>one</li>");
    expect(html).toContain('<a href="https://example.com"');
    expect(html).toContain('language-ts');
    expect(html).toContain("const x = 1;");
  });

  it("strips javascript: links", () => {
    const html = renderMarkdown(`[click](javascript:alert(1))`);
    expect(html).not.toContain("javascript:");
  });

  it("escapes HTML in body", () => {
    const html = renderMarkdown(`<script>alert(1)</script>`);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });
});
