// SPDX-License-Identifier: Apache-2.0

/**
 * Per-request context carried through AsyncLocalStorage.
 *
 * Why this exists:
 *   Tool files (`apps/mcp/src/tools/*.ts`) closure-capture `toolOpts` at
 *   registration time and read `opts.vaultPath` as a static property. To make
 *   that property per-request without rewriting every tool to read from a
 *   `ctx` argument, we pair this ALS with a Proxy in `index.ts` whose `get`
 *   trap returns the per-request `vaultPath` bound by the HTTP middleware
 *   (or the WS frame handler).
 *
 * Decision:
 *   AsyncLocalStorage + Proxy on `toolOpts.vaultPath`. The Proxy is the
 *   property-access interceptor; ALS is what the Proxy reads.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface RequestCtx {
  /** Resolved from `X-Workspace-Id` header (or DEFAULT_WORKSPACE_ID fallback). */
  workspaceId: string;
  /** Resolved per workspace via the server-side workspaces.json registry. */
  vaultPath: string;
}

export const requestCtxStorage = new AsyncLocalStorage<RequestCtx>();

export function getCurrentVaultPath(fallback: string): string {
  return requestCtxStorage.getStore()?.vaultPath ?? fallback;
}

export function getCurrentWorkspaceId(fallback: string): string {
  return requestCtxStorage.getStore()?.workspaceId ?? fallback;
}
