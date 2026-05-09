// SPDX-License-Identifier: Apache-2.0

/**
 * Server-side workspace registry resolver.
 *
 * The SPA holds the source of truth for workspaces (Dexie + localStorage),
 * but the local MCP server needs to know the `id -> vaultPath` map too so
 * that an incoming `X-Workspace-Id` header can be resolved to a real disk
 * folder. The SPA mirrors its registry to `~/.markview-brain/workspaces.json`
 * via `POST /api/workspaces/sync`; we read it here.
 *
 * Cache: parse + mtime-stamp once per call window. We re-stat on every
 * resolve (cheap) and re-parse only when the mtime changed OR ≥5s elapsed.
 *
 * Fallback: when the registry file is missing OR the workspaceId isn't in
 * it, we hand back `process.env.MARKVIEW_VAULT_PATH ?? path.join(homedir(),
 * "brain")`. That keeps the single-vault deploy path working.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

/** Mirror of one row from the SPA's workspace registry. Keep this loose —
 *  the SPA may add fields over time and the server should ignore unknowns. */
interface WorkspaceEntry {
  id: string;
  vaultPath?: string;
}

interface RegistryFile {
  workspaces: WorkspaceEntry[];
}

interface CacheState {
  loadedAt: number;
  mtimeMs: number;
  byId: Map<string, string>; // id -> vaultPath
}

const CACHE_TTL_MS = 5_000;

let cache: CacheState | null = null;

// Resolve paths lazily (per-call) so test harnesses can swap `$HOME` between
// runs and observe the new directory immediately. We prefer `process.env.HOME`
// when set so tests can redirect it; we fall back to `os.homedir()` for the
// production case. Caching the values at module-load time would lock tests to
// the original homedir.
function homeDir(): string {
  return process.env.HOME ?? os.homedir();
}

function registryDir(): string {
  return path.join(homeDir(), ".markview-brain");
}

function registryFile(): string {
  return path.join(registryDir(), "workspaces.json");
}

function defaultVaultPath(): string {
  return process.env.MARKVIEW_VAULT_PATH ?? path.join(homeDir(), "brain");
}

function readRegistrySync(): { mtimeMs: number; byId: Map<string, string> } | null {
  const file = registryFile();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch {
    return null;
  }
  let parsed: RegistryFile;
  try {
    parsed = JSON.parse(raw) as RegistryFile;
  } catch {
    return null;
  }
  const byId = new Map<string, string>();
  if (Array.isArray(parsed?.workspaces)) {
    for (const w of parsed.workspaces) {
      if (
        w &&
        typeof w.id === "string" &&
        typeof w.vaultPath === "string" &&
        w.vaultPath.length > 0
      ) {
        byId.set(w.id, w.vaultPath);
      }
    }
  }
  return { mtimeMs: stat.mtimeMs, byId };
}

function refreshCache(): void {
  const fresh = readRegistrySync();
  if (!fresh) {
    cache = { loadedAt: Date.now(), mtimeMs: 0, byId: new Map() };
    return;
  }
  cache = { loadedAt: Date.now(), mtimeMs: fresh.mtimeMs, byId: fresh.byId };
}

/**
 * Resolve a workspace id to its on-disk vault path. Async by API, but the
 * implementation is sync — kept async so a future SPA-server bridge or
 * sandbox-resolver swap doesn't ripple through callers.
 *
 * Cache strategy:
 *   - If no cache yet: load.
 *   - If cache age < 5s AND file mtime unchanged: use cache.
 *   - Else: re-stat. If file is missing, drop cache entries (resolve to
 *     fallback). If mtime changed, re-parse.
 */
export async function resolveWorkspacePath(workspaceId: string): Promise<string> {
  const fallback = defaultVaultPath();

  // First call — populate cache.
  if (!cache) {
    refreshCache();
  } else {
    const age = Date.now() - cache.loadedAt;
    if (age >= CACHE_TTL_MS) {
      // Stat-only quick check.
      let stat: fs.Stats | null = null;
      try {
        stat = fs.statSync(registryFile());
      } catch {
        stat = null;
      }
      if (!stat) {
        cache = { loadedAt: Date.now(), mtimeMs: 0, byId: new Map() };
      } else if (stat.mtimeMs !== cache.mtimeMs) {
        refreshCache();
      } else {
        cache.loadedAt = Date.now();
      }
    }
  }

  const hit = cache?.byId.get(workspaceId);
  if (hit && hit.length > 0) return hit;
  return fallback;
}

/**
 * Persist the SPA's workspace registry to `~/.markview-brain/workspaces.json`.
 * Called from the `POST /api/workspaces/sync` endpoint. Ensures the parent
 * directory exists, writes 0644, and invalidates the in-memory cache so the
 * next `resolveWorkspacePath` call sees the new content immediately.
 */
export async function writeWorkspaceRegistry(
  workspaces: WorkspaceEntry[],
): Promise<void> {
  await fs.promises.mkdir(registryDir(), { recursive: true });
  const body: RegistryFile = {
    workspaces: workspaces
      .filter(
        (w): w is { id: string; vaultPath: string } =>
          !!w &&
          typeof w.id === "string" &&
          typeof w.vaultPath === "string" &&
          w.vaultPath.length > 0,
      )
      .map((w) => ({ id: w.id, vaultPath: w.vaultPath })),
  };
  await fs.promises.writeFile(
    registryFile(),
    JSON.stringify(body, null, 2) + "\n",
    { mode: 0o644 },
  );
  // Invalidate cache so the very next resolve re-reads.
  cache = null;
}

/** Test-only — clear the in-memory cache so tests can simulate fresh boot. */
export function _resetWorkspacePathsCacheForTests(): void {
  cache = null;
}

/** Test-only — read the resolved registry file path (homedir-relative). */
export function getRegistryFilePath(): string {
  return registryFile();
}

export type { WorkspaceEntry };
