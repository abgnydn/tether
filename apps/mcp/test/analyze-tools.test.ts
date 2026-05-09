// SPDX-License-Identifier: Apache-2.0

/**
 * analyze-tools.test.ts — in-process tests for the 5 ANALYZE & EXPORT tools.
 *
 *   - analyze_reading_level  : Flesch-Kincaid + word-frequency
 *   - generate_toc           : return-mode (auto) + inline-mode (ask-15m)
 *   - render_document        : standalone HTML, wikilink rewrite, theme
 *   - share_document         : R2 PUT with HMAC sign — fetch is stubbed via
 *                              `globalThis.__MV_R2_FETCH__`
 *   - validate_workspace     : broken inline + wiki links, orphans, etc.
 *
 * No real network, no real R2. Tests run in-process against a temp vault
 * directory that's torn down in afterAll.
 */
import { describe, expect, it, beforeAll, afterAll, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

import { ToolRegistry } from "../src/registry.ts";
import { AuditLog } from "../src/audit.ts";
import { PathPolicy } from "../src/path-allowlist.ts";
import { PermissionGate, type ApprovalClient } from "../src/permission.ts";

import { register as registerAnalyzeReadingLevel } from "../src/tools/analyze_reading_level.ts";
import { register as registerGenerateToc } from "../src/tools/generate_toc.ts";
import { register as registerRenderDocument } from "../src/tools/render_document.ts";
import { register as registerShareDocument } from "../src/tools/share_document.ts";
import { register as registerValidateWorkspace } from "../src/tools/validate_workspace.ts";
import {
  rewriteWikilinks,
  hasMermaidBlock,
  hasMathBlock,
  renderStandaloneHtml,
} from "../src/tools/_render_helpers.ts";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

let tmpVault: string;
let tmpAudit: string;
let auditLog: AuditLog;
let policy: PathPolicy;

interface R2Capture {
  url: string;
  method: string;
  /** Flattened headers — copied via Headers.entries() so AWS sigv4 keys survive. */
  headers: Record<string, string>;
  body: string;
}

function flattenHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    for (const [k, v] of headers.entries()) out[k.toLowerCase()] = v;
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) out[(k ?? "").toLowerCase()] = String(v);
    return out;
  }
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = String(v);
  return out;
}

/** Captures every signed PUT for inspection in share_document tests. */
const r2Captures: R2Capture[] = [];

function makeRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  const opts = { vaultPath: tmpVault, policy };
  registerAnalyzeReadingLevel(registry, opts);
  registerGenerateToc(registry, opts);
  registerRenderDocument(registry, opts);
  registerShareDocument(registry, opts);
  registerValidateWorkspace(registry, opts);
  return registry;
}

function ctxFor(gate?: PermissionGate) {
  return {
    transport: "ws" as const,
    clientId: "test:analyze-tools",
    requestId: 1,
    audit: auditLog,
    vaultPath: tmpVault,
    permissionGate: gate,
  };
}

function makeAutoAllowGate(): PermissionGate {
  const gate = new PermissionGate({ ttlMs: 1_000_000 });
  const fakeClient: ApprovalClient = {
    send: (msg: string) => {
      const frame = JSON.parse(msg) as { type: string; id: string };
      if (frame.type === "approval_request") {
        setTimeout(() => gate.resolveApproval(frame.id, "allow"), 0);
      }
    },
  };
  gate.attachClient(fakeClient);
  return gate;
}

function makeAutoDenyGate(): PermissionGate {
  const gate = new PermissionGate({ ttlMs: 1_000_000 });
  const fakeClient: ApprovalClient = {
    send: (msg: string) => {
      const frame = JSON.parse(msg) as { type: string; id: string };
      if (frame.type === "approval_request") {
        setTimeout(() => gate.resolveApproval(frame.id, "deny"), 0);
      }
    },
  };
  gate.attachClient(fakeClient);
  return gate;
}

beforeAll(async () => {
  const raw = await fsp.mkdtemp(path.join(os.tmpdir(), "mv-analyze-tools-"));
  tmpVault = fs.realpathSync(raw);
  tmpAudit = path.join(tmpVault, "audit.log");
  auditLog = new AuditLog(tmpAudit);
  policy = new PathPolicy({
    allow: [`${tmpVault}/**`, `${os.homedir()}/.markview-brain/**`],
    deny: [],
  });
});

afterAll(async () => {
  if (tmpVault) await fsp.rm(tmpVault, { recursive: true, force: true });
  // Restore any test-mode globals.
  delete (globalThis as Record<string, unknown>).__MV_R2_FETCH__;
});

beforeEach(() => {
  r2Captures.length = 0;
});

function seed(rel: string, body: string): void {
  const full = path.join(tmpVault, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body, "utf-8");
}

function readJson<T>(res: { content: Array<{ text: string }> }): T {
  return JSON.parse(res.content[0]!.text) as T;
}

// ---------------------------------------------------------------------------
// _render_helpers — pure unit slices (don't need the registry)
// ---------------------------------------------------------------------------

describe("_render_helpers", () => {
  it("rewriteWikilinks resolves [[slug]] when resolver returns a hit", () => {
    const out = rewriteWikilinks("See [[my-note]] please.", () => ({
      resolved: true,
      href: "./my-note.html",
    }));
    expect(out).toContain('class="wikilink"');
    expect(out).toContain('href="./my-note.html"');
    expect(out).toContain("my-note");
  });

  it("rewriteWikilinks marks [[slug]] inert when resolver misses", () => {
    const out = rewriteWikilinks("See [[ghost]] here.", () => ({ resolved: false }));
    expect(out).toContain("wikilink-inert");
    expect(out).toContain('title="linked note not shared"');
    expect(out).not.toContain("wikilink-inert href");
  });

  it("rewriteWikilinks honours alias and anchor suffix", () => {
    const out = rewriteWikilinks("Read [[note#section|my section]]!", () => ({
      resolved: true,
      href: "./note.html",
    }));
    expect(out).toContain('href="./note.html#section"');
    expect(out).toContain(">my section<");
  });

  it("rewriteWikilinks leaves fenced-code [[brackets]] untouched", () => {
    const md = ["before", "```", "literal [[no-rewrite]] inside", "```", "after [[real]]"]
      .join("\n");
    const out = rewriteWikilinks(md, () => ({ resolved: true, href: "./real.html" }));
    expect(out).toContain("literal [[no-rewrite]] inside");
    expect(out).toContain('href="./real.html"');
  });

  it("hasMermaidBlock + hasMathBlock detect fences and $$/$ math", () => {
    expect(hasMermaidBlock("```mermaid\ngraph TD;\n```")).toBe(true);
    expect(hasMermaidBlock("```js\nfoo()\n```")).toBe(false);
    expect(hasMathBlock("inline $x^2$ here")).toBe(true);
    expect(hasMathBlock("$$\n\\sum_i a_i\n$$")).toBe(true);
    expect(hasMathBlock("plain text only")).toBe(false);
  });

  it("renderStandaloneHtml returns a self-contained doctype with CDN preconnect", () => {
    const html = renderStandaloneHtml("# Hi\n\nbody", {
      title: "Hi",
      theme: "dark",
      omitFooter: true,
    });
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('preconnect" href="https://cdn.jsdelivr.net"');
    expect(html).toContain('marked@');
    expect(html).toContain('data-theme="dark"');
    expect(html).toContain("<title>Hi</title>");
    // No relative imports allowed.
    expect(html).not.toMatch(/src="\.\//);
  });
});

// ---------------------------------------------------------------------------
// analyze_reading_level
// ---------------------------------------------------------------------------

describe("analyze_reading_level", () => {
  it("scores a single doc with grade level + word frequency", async () => {
    const registry = makeRegistry();
    seed(
      "essay.md",
      [
        "# Topic",
        "",
        "Markview brain stores notes in markdown files. Markdown supports headings, links, and code.",
        "Word frequency reveals what topics a document leans on.",
      ].join("\n")
    );
    const res = (await registry.dispatch(
      "analyze_reading_level",
      { path: "essay.md" },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{
      gradeLevel: number;
      readingEase: number;
      avgSentenceLength: number;
      avgSyllablesPerWord: number;
      syllableDensity: number;
      wordFrequency: Array<{ word: string; count: number }>;
      level: string;
    }>(res);
    expect(typeof body.gradeLevel).toBe("number");
    expect(typeof body.readingEase).toBe("number");
    expect(body.avgSentenceLength).toBeGreaterThan(0);
    expect(body.avgSyllablesPerWord).toBeGreaterThan(0);
    expect(body.syllableDensity).toBeGreaterThan(0);
    expect(Array.isArray(body.wordFrequency)).toBe(true);
    expect(body.wordFrequency.length).toBeGreaterThan(0);
    expect(typeof body.level).toBe("string");
    // markdown / markview are both seeded and non-stopword.
    const words = body.wordFrequency.map((e) => e.word);
    expect(words).toContain("markdown");
  });

  it("returns vault-wide aggregate when path is omitted", async () => {
    const registry = makeRegistry();
    seed("a.md", "# A\n\nFirst doc with several short words.");
    seed("b.md", "# B\n\nSecond document with similarly simple words.");
    const res = (await registry.dispatch(
      "analyze_reading_level",
      {},
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{
      totalFiles: number;
      averageGradeLevel: number;
      averageReadingEase: number;
      syllableDensity: number;
      documents: Array<{ file: string }>;
      wordFrequency: Array<{ word: string; count: number }>;
    }>(res);
    expect(body.totalFiles).toBeGreaterThanOrEqual(2);
    expect(body.documents.some((d) => d.file === "a.md")).toBe(true);
    expect(body.documents.some((d) => d.file === "b.md")).toBe(true);
    expect(body.syllableDensity).toBeGreaterThan(0);
    expect(body.wordFrequency.length).toBeGreaterThan(0);
  });

  it("returns an error when path is missing on disk", async () => {
    const registry = makeRegistry();
    const res = (await registry.dispatch(
      "analyze_reading_level",
      { path: "nope-does-not-exist.md" },
      ctxFor()
    )) as { content: Array<{ text: string }>; isError?: boolean };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/Path denied|not found|denied/i);
  });
});

// ---------------------------------------------------------------------------
// generate_toc
// ---------------------------------------------------------------------------

describe("generate_toc", () => {
  it("return-mode emits `[text](#slug)` lines without touching the file", async () => {
    const registry = makeRegistry();
    const before = "# Top\n\n## Alpha\n\n## Beta\n\n### Gamma\n";
    seed("toc-doc.md", before);
    const res = (await registry.dispatch(
      "generate_toc",
      { path: "toc-doc.md", mode: "return", maxDepth: 4 },
      ctxFor(makeAutoAllowGate())
    )) as { content: Array<{ text: string }> };
    const body = readJson<{ toc: string; mode: string }>(res);
    expect(body.mode).toBe("return");
    expect(body.toc).toContain("[Top](#top)");
    expect(body.toc).toContain("[Alpha](#alpha)");
    expect(body.toc).toContain("[Beta](#beta)");
    expect(body.toc).toContain("[Gamma](#gamma)");
    // Return-mode never writes.
    const after = fs.readFileSync(path.join(tmpVault, "toc-doc.md"), "utf-8");
    expect(after).toBe(before);
  });

  it("inline-mode splices a TOC block when approval is granted", async () => {
    const registry = makeRegistry();
    seed("inline-toc.md", "# Title\n\n## Section A\n\n## Section B\n\nbody\n");
    const res = (await registry.dispatch(
      "generate_toc",
      { path: "inline-toc.md", mode: "inline" },
      ctxFor(makeAutoAllowGate())
    )) as { content: Array<{ text: string }> };
    const body = readJson<{ inserted: boolean; toc: string }>(res);
    expect(body.inserted).toBe(true);
    const after = fs.readFileSync(path.join(tmpVault, "inline-toc.md"), "utf-8");
    expect(after).toContain("<!-- TOC -->");
    expect(after).toContain("<!-- /TOC -->");
    expect(after).toContain("[Section A](#section-a)");
    expect(after).toContain("[Section B](#section-b)");
  });

  it("inline-mode honours `insert: true` legacy alias", async () => {
    const registry = makeRegistry();
    seed("legacy-insert.md", "# X\n\n## One\n\n## Two\n");
    const res = (await registry.dispatch(
      "generate_toc",
      { path: "legacy-insert.md", insert: true },
      ctxFor(makeAutoAllowGate())
    )) as { content: Array<{ text: string }> };
    const body = readJson<{ mode: string }>(res);
    expect(body.mode).toBe("inline");
    const after = fs.readFileSync(path.join(tmpVault, "legacy-insert.md"), "utf-8");
    expect(after).toContain("<!-- TOC -->");
  });

  it("inline-mode aborts cleanly when approval is denied", async () => {
    const registry = makeRegistry();
    const before = "# Z\n\n## Only\n\nbody\n";
    seed("denied-toc.md", before);
    await expect(
      registry.dispatch(
        "generate_toc",
        { path: "denied-toc.md", mode: "inline" },
        ctxFor(makeAutoDenyGate())
      )
    ).rejects.toThrow(/Permission denied/);
    const after = fs.readFileSync(path.join(tmpVault, "denied-toc.md"), "utf-8");
    expect(after).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// render_document
// ---------------------------------------------------------------------------

describe("render_document", () => {
  it("renders a doc to standalone HTML with brand tokens + theme toggle", async () => {
    const registry = makeRegistry();
    // Title precedence (per tool comment): titleArg > h1 > frontmatter > basename.
    // Frontmatter title is present but the H1 wins — matches the OLD repo.
    seed(
      "render-me.md",
      "---\ntitle: Frontmatter Title\n---\n\n# H1 Heading\n\nBody text with `code`.\n"
    );
    const res = (await registry.dispatch(
      "render_document",
      { path: "render-me.md", theme: "dark" },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{ html: string; title: string; theme: string; bytes: number }>(res);
    expect(body.theme).toBe("dark");
    expect(body.title).toBe("H1 Heading");
    expect(body.html.startsWith("<!doctype html>")).toBe(true);
    expect(body.html).toContain("--accent");
    expect(body.html).toContain("theme-toggle");
    expect(body.html).toContain("cdn.jsdelivr.net");
    expect(body.bytes).toBeGreaterThan(500);
  });

  it("honours an explicit `title` arg over the H1", async () => {
    const registry = makeRegistry();
    seed("title-override.md", "# H1 Heading\n\nbody\n");
    const res = (await registry.dispatch(
      "render_document",
      { path: "title-override.md", title: "Explicit Override" },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{ title: string; html: string }>(res);
    expect(body.title).toBe("Explicit Override");
    expect(body.html).toContain("<title>Explicit Override</title>");
  });

  it("rewrites [[wikilinks]] to `./<slug>.html` when the target exists in vault", async () => {
    const registry = makeRegistry();
    seed("hub.md", "Linked: [[target-doc]] and [[ghost-doc]].");
    seed("target-doc.md", "# Target\n\nbody\n");
    const res = (await registry.dispatch(
      "render_document",
      { path: "hub.md" },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{ html: string }>(res);
    expect(body.html).toContain('href="./target-doc.html"');
    // Ghost link → inert span.
    expect(body.html).toContain('class="wikilink-inert"');
    expect(body.html).toContain("ghost-doc");
  });

  it("optionally writes the html to outputPath inside the vault", async () => {
    const registry = makeRegistry();
    seed("write-me.md", "# Output\n\nbody\n");
    // PathPolicy.resolveSafe(mustExist:false) realpaths the parent dir, so
    // the parent must exist before the call. Pre-create it.
    fs.mkdirSync(path.join(tmpVault, "render-out"), { recursive: true });
    const res = (await registry.dispatch(
      "render_document",
      { path: "write-me.md", outputPath: "render-out/write-me.html" },
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{ wrote: string | null; after_hash: string | null }>(res);
    expect(body.wrote).toBe("render-out/write-me.html");
    expect(body.after_hash).toMatch(/^sha256:/);
    const onDisk = fs.readFileSync(
      path.join(tmpVault, "render-out", "write-me.html"),
      "utf-8"
    );
    expect(onDisk.startsWith("<!doctype html>")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// share_document — fetch is stubbed via __MV_R2_FETCH__
// ---------------------------------------------------------------------------

describe("share_document", () => {
  it("returns { id, url } on a successful R2 PUT (mock fetch + HMAC sign)", async () => {
    process.env.R2_ENDPOINT = "https://acct.r2.cloudflarestorage.com";
    process.env.R2_ACCESS_KEY_ID = "test-id";
    process.env.R2_SECRET = "test-secret";

    (globalThis as Record<string, unknown>).__MV_R2_FETCH__ = async (
      input: string | URL | Request,
      init?: RequestInit
    ): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      r2Captures.push({
        url,
        method: init?.method ?? "GET",
        headers: flattenHeaders(init?.headers),
        body: typeof init?.body === "string" ? init.body : "",
      });
      return new Response("", { status: 200 });
    };

    const registry = makeRegistry();
    seed("share-me.md", "# Public\n\nbody to share\n");
    const res = (await registry.dispatch(
      "share_document",
      { path: "share-me.md", theme: "light" },
      ctxFor(makeAutoAllowGate())
    )) as { content: Array<{ text: string }> };
    const body = readJson<{
      id: string;
      url: string;
      bucket: string;
      bytes: number;
      docPathHash: string;
    }>(res);
    expect(body.id).toMatch(/^[A-Za-z0-9]{12}$/);
    expect(body.url).toBe(`https://markview.app/share/${body.id}`);
    expect(body.bucket).toBe("markview-shares");
    expect(body.docPathHash).toMatch(/^sha256:/);
    expect(body.bytes).toBeGreaterThan(0);

    expect(r2Captures.length).toBe(1);
    const cap = r2Captures[0]!;
    expect(cap.method).toBe("PUT");
    expect(cap.url).toContain("markview-shares");
    expect(cap.url).toContain(body.id);
    // aws4fetch sets Authorization with sigv4 HMAC.
    const authHeader = cap.headers["authorization"] ?? "";
    expect(authHeader).toContain("AWS4-HMAC-SHA256");
    expect(authHeader).toContain("Credential=test-id");
    expect(cap.body.startsWith("<!doctype html>")).toBe(true);
  });

  it("surfaces a friendly error when R2 env vars are missing", async () => {
    delete process.env.R2_ENDPOINT;
    delete process.env.R2_ACCESS_KEY_ID;
    delete process.env.R2_SECRET;
    const registry = makeRegistry();
    seed("missing-env.md", "# X\n");
    const res = (await registry.dispatch(
      "share_document",
      { path: "missing-env.md" },
      ctxFor(makeAutoAllowGate())
    )) as { content: Array<{ text: string }>; isError?: boolean };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/R2 credentials missing/);
  });

  it("aborts on denied approval and never PUTs to R2", async () => {
    process.env.R2_ENDPOINT = "https://acct.r2.cloudflarestorage.com";
    process.env.R2_ACCESS_KEY_ID = "test-id";
    process.env.R2_SECRET = "test-secret";
    let putCalls = 0;
    (globalThis as Record<string, unknown>).__MV_R2_FETCH__ = async () => {
      putCalls++;
      return new Response("", { status: 200 });
    };
    const registry = makeRegistry();
    seed("deny-share.md", "# Y\n");
    await expect(
      registry.dispatch(
        "share_document",
        { path: "deny-share.md" },
        ctxFor(makeAutoDenyGate())
      )
    ).rejects.toThrow(/Permission denied/);
    expect(putCalls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// validate_workspace
// ---------------------------------------------------------------------------

describe("validate_workspace", () => {
  it("flags broken inline links + broken wikilinks (gift-fix: BOTH counted)", async () => {
    const registry = makeRegistry();
    seed("hub.md", [
      "# Hub",
      "",
      "Broken inline: [missing](./does-not-exist.md).",
      "Broken wiki: [[no-such-note]].",
      "Working wiki: [[real-target]].",
    ].join("\n"));
    seed("real-target.md", "# Real Target\n\nbody\n");
    const res = (await registry.dispatch(
      "validate_workspace",
      {},
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{
      issues: Array<{ type: string; severity: string; file: string; message: string }>;
      issuesByType: Record<string, number>;
    }>(res);
    const types = body.issues.map((i) => i.type);
    expect(types).toContain("broken_link");
    expect(types).toContain("broken_wikilink");
    expect(body.issuesByType.broken_link).toBeGreaterThanOrEqual(1);
    expect(body.issuesByType.broken_wikilink).toBeGreaterThanOrEqual(1);
  });

  it("surfaces missing-title, empty-doc, duplicate-heading, orphan", async () => {
    const registry = makeRegistry();
    seed("no-title.md", "Body without an H1 anywhere in this doc, just running prose for words.\n");
    seed("nearly-empty.md", "tiny\n");
    seed("dupes.md", "# Top\n\n## Same\n\n## Same\n\nbody body body body body body.\n");
    seed("orphan.md", "# Orphan\n\nNothing references me at all from anywhere.\n");
    seed("linker.md", "# Linker\n\nReferences [[no-title]] and [[dupes]] and [[nearly-empty]].\n");
    const res = (await registry.dispatch(
      "validate_workspace",
      {},
      ctxFor()
    )) as { content: Array<{ text: string }> };
    const body = readJson<{
      issues: Array<{ type: string; file: string; message: string }>;
      issuesByType: Record<string, number>;
    }>(res);
    const types = new Set(body.issues.map((i) => i.type));
    expect(types.has("missing_title")).toBe(true);
    expect(types.has("empty_doc")).toBe(true);
    expect(types.has("duplicate_heading")).toBe(true);
    // Orphan flagged on orphan.md (nothing links to it).
    const orphans = body.issues.filter((i) => i.type === "orphan").map((i) => i.file);
    expect(orphans).toContain("orphan.md");
  });
});
