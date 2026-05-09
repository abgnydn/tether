// SPDX-License-Identifier: Apache-2.0

/**
 * workspace-middleware.ts — header → ALS binding tests.
 *
 * Exercises:
 *   1. Default fallback when the header is missing.
 *   2. Valid header sets the ALS context.
 *   3. Invalid header chars (path traversal) falls back to default.
 *   4. Length-cap (>64 chars) falls back to default.
 *   5. Concurrent requests don't cross-contaminate ALS state.
 *   6. Proxy on toolOpts returns the ALS value over the closure default.
 *
 * Run via: bun test apps/mcp/test/workspace-middleware.test.ts
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Hono } from "hono";

import { workspaceMiddleware } from "../src/workspace-middleware.ts";
import {
  requestCtxStorage,
  getCurrentVaultPath,
  getCurrentWorkspaceId,
} from "../src/request-ctx.ts";
import {
  writeWorkspaceRegistry,
  _resetWorkspacePathsCacheForTests,
} from "../src/workspace-paths.ts";

let originalHome: string | undefined;
let originalEnvVault: string | undefined;
let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "markview-wsmw-"));
  originalHome = process.env.HOME;
  process.env.HOME = tmpDir;
  originalEnvVault = process.env.MARKVIEW_VAULT_PATH;
  process.env.MARKVIEW_VAULT_PATH = "/tmp/test-default-vault";
  _resetWorkspacePathsCacheForTests();
});

afterEach(() => {
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  if (originalEnvVault !== undefined) {
    process.env.MARKVIEW_VAULT_PATH = originalEnvVault;
  } else {
    delete process.env.MARKVIEW_VAULT_PATH;
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

/** Build a one-off Hono app that captures the ALS values inside its handler. */
function buildApp(): {
  app: Hono;
  /** Last seen ctx — populated by the route handler on every request. */
  seen: { workspaceId: string; vaultPath: string }[];
} {
  const seen: { workspaceId: string; vaultPath: string }[] = [];
  const app = new Hono();
  app.use("/api/*", workspaceMiddleware({ defaultWorkspaceId: "default" }));
  app.get("/api/echo", (c) => {
    const store = requestCtxStorage.getStore();
    seen.push({
      workspaceId: store?.workspaceId ?? "<none>",
      vaultPath: store?.vaultPath ?? "<none>",
    });
    return c.json({
      workspaceId: store?.workspaceId ?? "<none>",
      vaultPath: store?.vaultPath ?? "<none>",
    });
  });
  return { app, seen };
}

describe("workspace-middleware", () => {
  it("falls back to defaultWorkspaceId when no header is sent", async () => {
    const { app } = buildApp();
    const res = await app.request("/api/echo");
    const body = (await res.json()) as { workspaceId: string; vaultPath: string };
    expect(body.workspaceId).toBe("default");
    expect(body.vaultPath).toBe("/tmp/test-default-vault");
  });

  it("uses a valid X-Workspace-Id header to bind the ALS context", async () => {
    await writeWorkspaceRegistry([
      { id: "matter-42", vaultPath: "/vaults/matter-42" },
    ]);
    _resetWorkspacePathsCacheForTests();

    const { app } = buildApp();
    const res = await app.request("/api/echo", {
      headers: { "X-Workspace-Id": "matter-42" },
    });
    const body = (await res.json()) as { workspaceId: string; vaultPath: string };
    expect(body.workspaceId).toBe("matter-42");
    expect(body.vaultPath).toBe("/vaults/matter-42");
  });

  it("rejects path-traversal characters in the header (regex fallback)", async () => {
    const { app } = buildApp();
    const res = await app.request("/api/echo", {
      headers: { "X-Workspace-Id": "../etc/passwd" },
    });
    const body = (await res.json()) as { workspaceId: string };
    expect(body.workspaceId).toBe("default");
  });

  it("rejects headers longer than 64 chars (length-cap fallback)", async () => {
    const { app } = buildApp();
    const long = "a".repeat(65);
    const res = await app.request("/api/echo", {
      headers: { "X-Workspace-Id": long },
    });
    const body = (await res.json()) as { workspaceId: string };
    expect(body.workspaceId).toBe("default");
  });

  it("isolates 50 concurrent requests with different headers (ALS guarantee)", async () => {
    // Seed the registry with 50 distinct workspaces.
    const ids = Array.from({ length: 50 }, (_, i) => `ws-${i.toString().padStart(2, "0")}`);
    await writeWorkspaceRegistry(
      ids.map((id) => ({ id, vaultPath: `/v/${id}` })),
    );
    _resetWorkspacePathsCacheForTests();

    const { app } = buildApp();

    // Fire all 50 in parallel; each handler reads its own ALS scope and
    // writes the seen workspaceId into the response. If the ALS guarantee
    // is broken, we'd see workspaceId values from sibling requests bleed in.
    const results = await Promise.all(
      ids.map(async (id) => {
        const res = await app.request("/api/echo", {
          headers: { "X-Workspace-Id": id },
        });
        return (await res.json()) as { workspaceId: string; vaultPath: string };
      }),
    );

    // Each request must have observed exactly its own header, never a sibling's.
    for (let i = 0; i < ids.length; i++) {
      expect(results[i]!.workspaceId).toBe(ids[i]!);
      expect(results[i]!.vaultPath).toBe(`/v/${ids[i]!}`);
    }
  });

  it("Proxy on toolOpts returns the ALS value over the closure default", async () => {
    // Mirror the production wiring from `index.ts`. The Proxy's `get` trap
    // calls `getCurrentVaultPath(target.vaultPath)` — when running inside an
    // ALS scope the ALS value wins; outside, the closure default wins.
    const baseToolOpts = { vaultPath: "/closure-default", policy: "stub" };
    const toolOpts: typeof baseToolOpts = new Proxy(baseToolOpts, {
      get(target, prop, recv) {
        if (prop === "vaultPath") {
          return getCurrentVaultPath(target.vaultPath);
        }
        return Reflect.get(target, prop, recv);
      },
    }) as typeof baseToolOpts;

    // Outside any scope: closure default wins.
    expect(toolOpts.vaultPath).toBe("/closure-default");

    // Inside a scope: ALS value wins.
    requestCtxStorage.run(
      { workspaceId: "scoped", vaultPath: "/als-bound" },
      () => {
        expect(toolOpts.vaultPath).toBe("/als-bound");
        expect(getCurrentWorkspaceId("default")).toBe("scoped");
      },
    );

    // After the scope: back to closure default.
    expect(toolOpts.vaultPath).toBe("/closure-default");
  });
});
