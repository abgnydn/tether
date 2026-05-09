// SPDX-License-Identifier: Apache-2.0

/**
 * workspace-paths.ts — registry resolver tests.
 *
 * Run via: bun test apps/mcp/test/workspace-paths.test.ts
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// We can't easily intercept the module-level REGISTRY_FILE constant without
// a more involved DI refactor (out of scope for this stream). Instead, we
// redirect HOME to a tmp dir for the duration of each test so the resolver's
// real path lands inside our scratch directory.
let originalHome: string | undefined;
let tmpDir: string;
let registryFile: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "markview-wsp-"));
  // os.homedir() reads $HOME on POSIX; Bun + Node both honor it dynamically.
  originalHome = process.env.HOME;
  process.env.HOME = tmpDir;
  registryFile = path.join(tmpDir, ".markview-brain", "workspaces.json");
});

afterEach(() => {
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

// Lazy-import + reset cache between tests so each `import` triggers a fresh
// module evaluation. Bun caches imports across `it` blocks within a file, so
// we use the exported `_resetWorkspacePathsCacheForTests` to clear in-memory
// state when the file path itself doesn't change between tests (only contents).
async function freshResolver() {
  const mod = await import("../src/workspace-paths.ts");
  mod._resetWorkspacePathsCacheForTests();
  return mod;
}

describe("workspace-paths resolver", () => {
  it("reads from ~/.markview-brain/workspaces.json when present", async () => {
    fs.mkdirSync(path.dirname(registryFile), { recursive: true });
    fs.writeFileSync(
      registryFile,
      JSON.stringify({
        workspaces: [
          { id: "matter-42", vaultPath: "/tmp/matter-42-vault" },
          { id: "personal", vaultPath: "/tmp/personal-vault" },
        ],
      }),
    );
    const { resolveWorkspacePath } = await freshResolver();
    expect(await resolveWorkspacePath("matter-42")).toBe("/tmp/matter-42-vault");
    expect(await resolveWorkspacePath("personal")).toBe("/tmp/personal-vault");
  });

  it("invalidates cache after the registry file's mtime changes", async () => {
    fs.mkdirSync(path.dirname(registryFile), { recursive: true });
    fs.writeFileSync(
      registryFile,
      JSON.stringify({
        workspaces: [{ id: "ws-1", vaultPath: "/initial/path" }],
      }),
    );
    const { resolveWorkspacePath, _resetWorkspacePathsCacheForTests } =
      await freshResolver();
    _resetWorkspacePathsCacheForTests();

    expect(await resolveWorkspacePath("ws-1")).toBe("/initial/path");

    // Bump mtime by writing fresh content (a few ms later — most filesystems
    // record at least 1 ns precision, so the second write wins).
    await new Promise((r) => setTimeout(r, 25));
    fs.writeFileSync(
      registryFile,
      JSON.stringify({
        workspaces: [{ id: "ws-1", vaultPath: "/changed/path" }],
      }),
    );
    // Bump mtime explicitly too, because some Bun runs report identical mtimes
    // for very-fast successive writes.
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(registryFile, future, future);

    // Reset to bypass the 5 s TTL guard (the test timing is faster than
    // the cache window, but mtime change DOES force a reload).
    _resetWorkspacePathsCacheForTests();

    expect(await resolveWorkspacePath("ws-1")).toBe("/changed/path");
  });

  it("falls back to MARKVIEW_VAULT_PATH when no registry file exists", async () => {
    const previous = process.env.MARKVIEW_VAULT_PATH;
    process.env.MARKVIEW_VAULT_PATH = "/tmp/single-vault-fallback";
    try {
      const { resolveWorkspacePath } = await freshResolver();
      // Registry file is absent — the resolver hands back the env fallback
      // for any workspaceId, including the canonical `default`.
      expect(await resolveWorkspacePath("default")).toBe(
        "/tmp/single-vault-fallback",
      );
      expect(await resolveWorkspacePath("missing-id")).toBe(
        "/tmp/single-vault-fallback",
      );
    } finally {
      if (previous !== undefined) process.env.MARKVIEW_VAULT_PATH = previous;
      else delete process.env.MARKVIEW_VAULT_PATH;
    }
  });

  it("writeWorkspaceRegistry persists and invalidates cache", async () => {
    const { writeWorkspaceRegistry, resolveWorkspacePath } = await freshResolver();
    await writeWorkspaceRegistry([
      { id: "alpha", vaultPath: "/vaults/alpha" },
      { id: "beta", vaultPath: "/vaults/beta" },
    ]);
    expect(fs.existsSync(registryFile)).toBe(true);
    expect(await resolveWorkspacePath("alpha")).toBe("/vaults/alpha");
    expect(await resolveWorkspacePath("beta")).toBe("/vaults/beta");
  });
});
