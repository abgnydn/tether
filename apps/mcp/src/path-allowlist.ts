// SPDX-License-Identifier: Apache-2.0

/**
 * Glob-based path allowlist enforcement.
 *
 * Default allow list: `${VAULT_PATH}/**` and `~/.markview-brain/**`.
 * Default deny list: `${VAULT_PATH}/.git/**`, `${VAULT_PATH}/sensitivity-S3/**`.
 *
 * Resolution rules (per MCP_SERVER.md §3.2):
 *  - `~` is expanded to the OS home.
 *  - Symlinks are realpath'd before matching.
 *  - Deny wins over allow.
 *  - Tools that take a `path` argument call `resolveSafe(input)` to get a
 *    realpath'd absolute path inside the allowlist — or throw `PathDeniedError`.
 *
 * We use a tiny minimatch-equivalent (only `**` and `*` segments are
 * supported — full glob isn't needed for the v2 default list and avoids
 * pulling in `picomatch`).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

export class PathDeniedError extends Error {
  code = -32000;
  constructor(public attempted: string, reason: string) {
    super(`Path denied: ${attempted} (${reason})`);
    this.name = "PathDeniedError";
  }
}

export interface PathPolicyConfig {
  allow: string[];
  deny: string[];
}

export class PathPolicy {
  private allow: RegExp[];
  private deny: RegExp[];

  constructor(config: PathPolicyConfig) {
    this.allow = config.allow.map((g) => globToRegex(expandHome(g)));
    this.deny = config.deny.map((g) => globToRegex(expandHome(g)));
  }

  /**
   * Resolve a user-supplied path inside `vaultRoot` (or absolute), realpath
   * it, and verify it's allowlisted. Returns the absolute realpath'd string.
   *
   * For paths that don't exist yet (write tools — not in this stream) we
   * realpath the parent directory instead and append the leaf name. Since
   * this stream only registers read tools, `mustExist` defaults to true.
   */
  resolveSafe(input: string, vaultRoot: string, opts: { mustExist?: boolean } = {}): string {
    const mustExist = opts.mustExist ?? true;
    const expanded = expandHome(input);
    const absolute = path.isAbsolute(expanded) ? expanded : path.resolve(vaultRoot, expanded);

    let real: string;
    if (mustExist) {
      try {
        real = fs.realpathSync(absolute);
      } catch {
        throw new PathDeniedError(absolute, "not-found");
      }
    } else {
      // Realpath the parent, append leaf
      const parent = path.dirname(absolute);
      try {
        real = path.join(fs.realpathSync(parent), path.basename(absolute));
      } catch {
        throw new PathDeniedError(absolute, "parent-not-found");
      }
    }

    if (this.deny.some((r) => r.test(real))) {
      throw new PathDeniedError(real, "deny-rule");
    }
    if (!this.allow.some((r) => r.test(real))) {
      throw new PathDeniedError(real, "not-in-allowlist");
    }
    return real;
  }
}

export function defaultPolicy(vaultRoot: string): PathPolicy {
  const home = os.homedir();
  return new PathPolicy({
    allow: [`${vaultRoot}/**`, `${home}/.markview-brain/**`],
    deny: [`${vaultRoot}/.git/**`, `${vaultRoot}/sensitivity-S3/**`],
  });
}

/**
 * Per-request policy factory — same shape as `defaultPolicy()` but rebound
 * to a different `vaultRoot` for the duration of a single tool dispatch.
 * Built fresh on each request when the SPA sends `X-Workspace-Path`; the
 * MCP middleware caches a small LRU keyed on path so we don't recompile the
 * regex graph for every chat turn.
 *
 * Identical to `defaultPolicy()` semantically — kept as a separate name so
 * call sites grepping for "per-request policy" find the right home.
 */
export function policyForVault(vaultRoot: string): PathPolicy {
  return defaultPolicy(vaultRoot);
}

function expandHome(p: string): string {
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  if (p === "~") return os.homedir();
  return p;
}

/**
 * Tiny glob-to-regex. Supports:
 *  - `**`  → match anything including slashes
 *  - `*`   → match anything except slashes
 *  - everything else escaped literally
 *
 * Anchored to start/end. We never match a partial path.
 */
function globToRegex(glob: string): RegExp {
  let re = "^";
  let i = 0;
  while (i < glob.length) {
    const c = glob[i] ?? "";
    if (c === "*" && glob[i + 1] === "*") {
      re += ".*";
      i += 2;
    } else if (c === "*") {
      re += "[^/]*";
      i += 1;
    } else if ("\\^$+?.()|[]{}".includes(c)) {
      re += "\\" + c;
      i += 1;
    } else {
      re += c;
      i += 1;
    }
  }
  re += "$";
  return new RegExp(re);
}
