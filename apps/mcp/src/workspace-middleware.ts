// SPDX-License-Identifier: Apache-2.0

/**
 * Hono middleware that resolves the `X-Workspace-Id` header into a
 * `RequestCtx` and binds it inside an `AsyncLocalStorage.run()` scope so that
 * every tool-dispatch downstream (which reads `toolOpts.vaultPath` via the
 * Proxy in `index.ts`) sees the per-request value.
 *
 * Validation: workspaceId must match `^[a-z0-9_-]{1,64}$` (case-insensitive).
 * Anything else falls back to `defaultWorkspaceId` — covers blank/missing
 * headers, hostile path-traversal payloads, and length-bomb headers.
 */
import type { MiddlewareHandler } from "hono";
import { requestCtxStorage } from "./request-ctx.ts";
import { resolveWorkspacePath } from "./workspace-paths.ts";

const WORKSPACE_ID_RE = /^[a-z0-9_-]{1,64}$/i;

export interface WorkspaceMiddlewareOptions {
  defaultWorkspaceId: string;
}

export function workspaceMiddleware(
  opts: WorkspaceMiddlewareOptions,
): MiddlewareHandler {
  return async (c, next) => {
    const headerId = c.req.header("X-Workspace-Id");
    const workspaceId =
      headerId && WORKSPACE_ID_RE.test(headerId)
        ? headerId
        : opts.defaultWorkspaceId;
    const vaultPath = await resolveWorkspacePath(workspaceId);

    return new Promise<void>((resolve, reject) => {
      requestCtxStorage.run({ workspaceId, vaultPath }, () => {
        next().then(resolve).catch(reject);
      });
    });
  };
}
