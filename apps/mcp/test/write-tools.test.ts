// SPDX-License-Identifier: Apache-2.0

/**
 * write-tools.test.ts — direct in-process tests for the 6 write tools and
 * the PermissionGate.
 *
 * We don't spin up a real WS for these — too slow, and the permission gate
 * is the actual unit under test. Instead we register the write tools
 * against a temp vault, drive `registry.dispatch` directly with a mock
 * permission gate (or a real one + a fake client for the gate-specific
 * tests), and assert filesystem state plus audit-log rows.
 */
import { describe, expect, it, beforeAll, afterAll, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

import { ToolRegistry } from "../src/registry.ts";
import { AuditLog } from "../src/audit.ts";
import { PathPolicy } from "../src/path-allowlist.ts";
import {
  PermissionGate,
  NoApprovalUI,
  type ApprovalClient,
} from "../src/permission.ts";

import { register as registerCreateDocument } from "../src/tools/create_document.ts";
import { register as registerUpdateDocument } from "../src/tools/update_document.ts";
import { register as registerRenameDocument } from "../src/tools/rename_document.ts";
import { register as registerDeleteDocument } from "../src/tools/delete_document.ts";
import { register as registerMergeDocuments } from "../src/tools/merge_documents.ts";
import { register as registerSaveToVault } from "../src/tools/save_to_vault.ts";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

let tmpVault: string;
let tmpAudit: string;
let auditLog: AuditLog;
let policy: PathPolicy;
let alwaysAllowGate: PermissionGate;

function makeRegistry(gate: PermissionGate): ToolRegistry {
  const registry = new ToolRegistry();
  const opts = { vaultPath: tmpVault, policy };
  registerCreateDocument(registry, opts);
  registerUpdateDocument(registry, opts);
  registerRenameDocument(registry, opts);
  registerDeleteDocument(registry, opts);
  registerMergeDocuments(registry, opts);
  registerSaveToVault(registry, opts);
  return registry;
}

function ctxFor(gate: PermissionGate) {
  return {
    transport: "ws" as const,
    clientId: "test:write-tools",
    requestId: 1,
    audit: auditLog,
    vaultPath: tmpVault,
    permissionGate: gate,
  };
}

/** Build a gate that auto-approves whatever request lands. */
function makeAutoAllowGate(): PermissionGate {
  const gate = new PermissionGate({ ttlMs: 1_000_000 });
  const fakeClient: ApprovalClient = {
    send: (msg: string) => {
      const frame = JSON.parse(msg) as { type: string; id: string };
      if (frame.type === "approval_request") {
        // Reply on the next tick so we never re-enter synchronously.
        setTimeout(() => gate.resolveApproval(frame.id, "allow"), 0);
      }
    },
  };
  gate.attachClient(fakeClient);
  return gate;
}

/** Build a gate that auto-denies. */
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
  const raw = await fsp.mkdtemp(path.join(os.tmpdir(), "mv-write-tools-"));
  // mkdtemp under /tmp lands on /var/folders/.../T/ which is symlinked from
  // /private/var/folders/...; PathPolicy resolves through symlinks, so the
  // allowlist must use the real path.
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
});

beforeEach(() => {
  alwaysAllowGate = makeAutoAllowGate();
});

// ---------------------------------------------------------------------------
// PermissionGate unit tests
// ---------------------------------------------------------------------------

describe("PermissionGate", () => {
  it("throws NoApprovalUI when no client is connected", async () => {
    const gate = new PermissionGate();
    await expect(
      gate.requestApproval("create_document", "sha256:abc", { path: "x.md" })
    ).rejects.toBeInstanceOf(NoApprovalUI);
  });

  it("allow path: tool runs when client approves", async () => {
    const gate = makeAutoAllowGate();
    const decision = await gate.requestApproval("create_document", "sha256:k1", { a: 1 });
    expect(decision.decision).toBe("allow");
    expect(decision.cached).toBe(false);
  });

  it("deny path: tool aborts when client denies", async () => {
    const gate = makeAutoDenyGate();
    const decision = await gate.requestApproval("create_document", "sha256:k2", { a: 1 });
    expect(decision.decision).toBe("deny");
  });

  it("caches the decision for 15m policy on identical args", async () => {
    const gate = makeAutoAllowGate();
    const first = await gate.requestApproval("update_document", "sha256:k3", { a: 1 });
    expect(first.cached).toBe(false);
    const second = await gate.requestApproval("update_document", "sha256:k3", { a: 1 });
    expect(second.cached).toBe(true);
    expect(second.decision).toBe("allow");
  });

  it("never-cache mode prompts every call", async () => {
    const gate = makeAutoAllowGate();
    const first = await gate.requestApproval("Bash", "sha256:k4", { cmd: "ls" }, { cache: "never" });
    expect(first.cached).toBe(false);
    const second = await gate.requestApproval("Bash", "sha256:k4", { cmd: "ls" }, { cache: "never" });
    expect(second.cached).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Write tool integration tests
// ---------------------------------------------------------------------------

describe("write tools (e2e, in-process)", () => {
  it("create + update(append) + rename + delete with backlinks + audit rows", async () => {
    const gate = alwaysAllowGate;
    const registry = makeRegistry(gate);

    // ---- create -------------------------------------------------------
    const createRes = (await registry.dispatch(
      "create_document",
      {
        path: "alpha.md",
        content: "# Alpha\n\nHello",
      },
      ctxFor(gate)
    )) as { content: Array<{ text: string }> };
    expect(fs.existsSync(path.join(tmpVault, "alpha.md"))).toBe(true);
    const createBody = JSON.parse(createRes.content[0]!.text) as { created: string };
    expect(createBody.created).toBe("alpha.md");

    // Seed a sibling that references alpha via wiki + inline link.
    fs.writeFileSync(
      path.join(tmpVault, "linker.md"),
      "See [[alpha]] and [Alpha](./alpha.md) for context.",
      "utf-8"
    );

    // ---- update (append) ---------------------------------------------
    const updateRes = (await registry.dispatch(
      "update_document",
      {
        path: "alpha.md",
        mode: "append",
        content: "Appended line.",
      },
      ctxFor(gate)
    )) as { content: Array<{ text: string }> };
    expect(JSON.parse(updateRes.content[0]!.text).mode).toBe("append");
    const after = fs.readFileSync(path.join(tmpVault, "alpha.md"), "utf-8");
    expect(after).toContain("Appended line.");

    // ---- rename ------------------------------------------------------
    await registry.dispatch(
      "rename_document",
      { oldPath: "alpha.md", newPath: "alpha-renamed.md" },
      ctxFor(gate)
    );
    expect(fs.existsSync(path.join(tmpVault, "alpha.md"))).toBe(false);
    expect(fs.existsSync(path.join(tmpVault, "alpha-renamed.md"))).toBe(true);

    // Backlink updated in linker.md (wiki + inline both rewritten).
    const linker = fs.readFileSync(path.join(tmpVault, "linker.md"), "utf-8");
    expect(linker).toContain("[[alpha-renamed]]");
    expect(linker).toContain("alpha-renamed.md");
    expect(linker).not.toContain("[[alpha]]");
    expect(linker).not.toContain("./alpha.md");

    // ---- delete ------------------------------------------------------
    const deleteRes = (await registry.dispatch(
      "delete_document",
      { path: "alpha-renamed.md" },
      ctxFor(gate)
    )) as { content: Array<{ text: string }> };
    expect(fs.existsSync(path.join(tmpVault, "alpha-renamed.md"))).toBe(false);
    const deleteBody = JSON.parse(deleteRes.content[0]!.text) as {
      movedTo: string;
      danglingReferences: { count: number };
    };
    expect(fs.existsSync(deleteBody.movedTo)).toBe(true);
    expect(fs.existsSync(`${deleteBody.movedTo}.meta.json`)).toBe(true);
    // After rename, linker.md points at alpha-renamed → dangling after delete.
    expect(deleteBody.danglingReferences.count).toBeGreaterThanOrEqual(1);

    // ---- audit log ---------------------------------------------------
    // Drain pending audit writes (audit.append chain is async).
    await new Promise((r) => setTimeout(r, 50));
    const audit = fs.readFileSync(tmpAudit, "utf-8").trim().split("\n").filter(Boolean);
    const tools = audit
      .map((l) => JSON.parse(l) as { tool: string; decision: string; approval_decision?: string })
      .filter((r) =>
        ["create_document", "update_document", "rename_document", "delete_document"].includes(r.tool)
      );
    expect(tools.length).toBeGreaterThanOrEqual(4);
    for (const row of tools) {
      expect(row.decision).toBe("allow");
      const approvalDecision = row.approval_decision ?? "missing";
      expect(["allow", "cached"]).toContain(approvalDecision);
    }
  });

  it("create_document IGNORES title when content starts with frontmatter", async () => {
    const gate = makeAutoAllowGate();
    const registry = makeRegistry(gate);
    const fmContent = `---\ntitle: Real\nsensitivity: private\n---\n\nbody`;
    const res = (await registry.dispatch(
      "create_document",
      {
        path: "fm-doc.md",
        content: fmContent,
        title: "Should Be Ignored",
      },
      ctxFor(gate)
    )) as { content: Array<{ text: string }> };
    const body = JSON.parse(res.content[0]!.text) as {
      titleApplied: string | null;
      titleSkippedReason: string | null;
    };
    expect(body.titleApplied).toBeNull();
    expect(body.titleSkippedReason).toContain("frontmatter");
    const written = fs.readFileSync(path.join(tmpVault, "fm-doc.md"), "utf-8");
    expect(written.startsWith("---")).toBe(true);
    expect(written).not.toContain("# Should Be Ignored");
  });

  it("create_document IGNORES title when content starts with H1", async () => {
    const gate = makeAutoAllowGate();
    const registry = makeRegistry(gate);
    const res = (await registry.dispatch(
      "create_document",
      {
        path: "h1-doc.md",
        content: "# Existing H1\n\nbody",
        title: "Should Also Be Ignored",
      },
      ctxFor(gate)
    )) as { content: Array<{ text: string }> };
    const body = JSON.parse(res.content[0]!.text) as { titleApplied: string | null };
    expect(body.titleApplied).toBeNull();
    const written = fs.readFileSync(path.join(tmpVault, "h1-doc.md"), "utf-8");
    expect(written.startsWith("# Existing H1")).toBe(true);
  });

  it("merge_documents combines bodies and escalates sensitivity to the max", async () => {
    const gate = makeAutoAllowGate();
    const registry = makeRegistry(gate);
    fs.writeFileSync(
      path.join(tmpVault, "src-a.md"),
      "---\ntitle: A\ntags: [x, y]\nsensitivity: internal\n---\n\nbody A",
      "utf-8"
    );
    fs.writeFileSync(
      path.join(tmpVault, "src-b.md"),
      "---\ntitle: B\ntags: [y, z]\nsensitivity: private\n---\n\nbody B",
      "utf-8"
    );
    const res = (await registry.dispatch(
      "merge_documents",
      {
        paths: ["src-a.md", "src-b.md"],
        outputPath: "merged.md",
      },
      ctxFor(gate)
    )) as { content: Array<{ text: string }> };
    const body = JSON.parse(res.content[0]!.text) as {
      frontmatter: { sensitivity: string; tags: string[] };
    };
    expect(body.frontmatter.sensitivity).toBe("private");
    expect(body.frontmatter.tags.sort()).toEqual(["x", "y", "z"]);
    const merged = fs.readFileSync(path.join(tmpVault, "merged.md"), "utf-8");
    expect(merged).toContain("body A");
    expect(merged).toContain("body B");
    // Sources trashed by default.
    expect(fs.existsSync(path.join(tmpVault, "src-a.md"))).toBe(false);
    expect(fs.existsSync(path.join(tmpVault, "src-b.md"))).toBe(false);
  });

  it("save_to_vault drops a snippet with private-by-default sensitivity", async () => {
    const gate = makeAutoAllowGate();
    const registry = makeRegistry(gate);
    const res = (await registry.dispatch(
      "save_to_vault",
      {
        title: "Quick Note",
        content: "snippet body",
        location: "inbox",
        url: "https://example.com",
        tags: ["captured", "test"],
      },
      ctxFor(gate)
    )) as { content: Array<{ text: string }> };
    const body = JSON.parse(res.content[0]!.text) as { saved: string; sensitivity: string };
    expect(body.sensitivity).toBe("private");
    expect(body.saved).toMatch(/^inbox\/\d{4}-\d{2}-\d{2}-Quick-Note\.md$/);
    const written = fs.readFileSync(path.join(tmpVault, body.saved), "utf-8");
    expect(written).toContain('sensitivity: private');
    expect(written).toContain('source: "https://example.com"');
  });

  it("denied approval surfaces PermissionDeniedError and writes no file", async () => {
    const gate = makeAutoDenyGate();
    const registry = makeRegistry(gate);
    const before = fs.existsSync(path.join(tmpVault, "denied.md"));
    expect(before).toBe(false);
    await expect(
      registry.dispatch(
        "create_document",
        { path: "denied.md", content: "should never land" },
        ctxFor(gate)
      )
    ).rejects.toThrow(/Permission denied/);
    expect(fs.existsSync(path.join(tmpVault, "denied.md"))).toBe(false);
  });
});
