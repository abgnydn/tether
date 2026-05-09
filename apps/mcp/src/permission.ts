// SPDX-License-Identifier: Apache-2.0

/**
 * PermissionGate — interactive approval gate for write/mutating tools.
 *
 * Flow:
 *   1. Tool dispatch hits `gate.requestApproval(name, hash, args, opts)`.
 *   2. Gate consults its TTL cache keyed by `(tool, args_hash)`. Cache hit
 *      with mode `'15m'` short-circuits to `{decision:'allow', cached:true}`.
 *   3. On miss (or `cache: 'never'`), gate publishes a WS frame
 *      `{type:'approval_request', id, tool, args, ts}` to every connected
 *      client. The first client to reply with `{type:'approval_response',
 *      id, decision}` wins; later replies are dropped.
 *   4. If no WS client is connected when an approval is needed,
 *      `NoApprovalUI` is thrown — the SPA must be open for any write to
 *      land. This is a deliberate trust-boundary choice (per
 *      MCP_SERVER.md §3 — "ask-then-cache 15m" requires a UI to ask).
 *
 * Cache strategy:
 *   - Mode `'15m'` (default for write tools): cache hit lasts 15 minutes
 *     keyed by `(tool, args_hash)`. Args hash already covers different
 *     argument shapes, so updating the same path after a 15m window
 *     re-prompts.
 *   - Mode `'never'`: bypass cache entirely (used by `Bash` in a future
 *     stream — every shell command must re-ask).
 *
 * Concurrency:
 *   - In-flight requests for the same `(tool, args_hash)` are coalesced —
 *     two concurrent `update_document` calls on the same path with the
 *     same args block on a single approval prompt instead of spamming the
 *     UI. This is implemented with a `pending` map.
 *
 * Threat model (matches MCP_SERVER.md §3.4):
 *   - The gate runs *after* PathPolicy. Path-denied calls never reach the
 *     UI — the user shouldn't be tricked into approving a path they can't
 *     touch.
 *   - The gate logs every decision into the audit row (via the dispatch
 *     path in registry.ts). A "deny" never produces a side effect.
 */

import { isLockedTool, KVKKLockedError } from "@markview/veil";

const DEFAULT_TTL_MS = 15 * 60 * 1000;

export type ApprovalMode = "auto" | "ask-15m" | "always-ask";
export type CachePolicy = "never" | "15m";

export interface ApprovalDecision {
  decision: "allow" | "deny";
  cached: boolean;
}

export interface ApprovalRequest {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  ts: string;
  /**
   * Set true when the gate is operating in KVKK profile (DavaKasası). The
   * SPA inspects this flag and routes the prompt through the specialized
   * KVKKApprovalModal instead of the standard PermissionModal.
   */
  kvkk?: boolean;
}

// Re-export so callers don't have to know which package owns the symbol.
export { KVKKLockedError } from "@markview/veil";

/** Minimal interface a WS-like sink must satisfy to surface prompts. */
export interface ApprovalClient {
  send: (message: string) => void;
}

export class NoApprovalUI extends Error {
  code = -32001;
  constructor(tool: string) {
    super(
      `No approval UI connected. Open markview.app in your browser to authorise "${tool}".`
    );
    this.name = "NoApprovalUI";
  }
}

interface CacheEntry {
  expiresAt: number;
  decision: "allow" | "deny";
}

interface PendingEntry {
  resolve: (d: "allow" | "deny") => void;
  reject: (err: Error) => void;
  ts: number;
}

export interface PermissionGateOptions {
  /** Override the default 15-minute TTL (used in tests). */
  ttlMs?: number;
  /** Per-request timeout; if the UI never replies, the request rejects. */
  requestTimeoutMs?: number;
  /**
   * KVKK regulated-domain mode. When true:
   *   - Tools in the KVKK_PROFILE.lockedTools set throw KVKKLockedError
   *     (with article citation) before any UI is involved.
   *   - The 15-minute approval cache is bypassed for ALL approvals — every
   *     prompt is fresh.
   *   - The approval_request WS frame carries `kvkk: true`, which tells the
   *     SPA to render the specialized KVKKApprovalModal (typed-confirmation
   *     pattern + KVKK Madde 6 / 9–10 citation footer) instead of the
   *     standard PermissionModal.
   * Defaults to false. Set true only for the DavaKasası deployment.
   */
  kvkkMode?: boolean;
}

export class PermissionGate {
  private cache = new Map<string, CacheEntry>();
  private pending = new Map<string, PendingEntry[]>();
  /** Map from approval id → resolver, so the WS reply handler can find it. */
  private inflight = new Map<
    string,
    { key: string; resolve: (d: "allow" | "deny") => void; timer: ReturnType<typeof setTimeout> }
  >();
  private clients = new Set<ApprovalClient>();
  private ttlMs: number;
  private requestTimeoutMs: number;
  /**
   * Regulated-domain flag. Read by `requestApproval` on each call so a
   * single PermissionGate instance can serve both the markview and the
   * davakasasi deployments if the wiring ever shares it (we don't, but the
   * flag is per-call-readable to keep the door open).
   */
  private kvkkMode: boolean;

  constructor(opts: PermissionGateOptions = {}) {
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 5 * 60 * 1000;
    this.kvkkMode = opts.kvkkMode ?? false;
  }

  /** Read-only view of the KVKK flag. Used by tests + the WS handler. */
  isKVKKMode(): boolean {
    return this.kvkkMode;
  }

  /** Register a connected approval-capable client (the WS for the SPA tab). */
  attachClient(client: ApprovalClient): void {
    this.clients.add(client);
  }

  detachClient(client: ApprovalClient): void {
    this.clients.delete(client);
  }

  hasClient(): boolean {
    return this.clients.size > 0;
  }

  /**
   * Resolve an outstanding approval request. The SPA calls this when the
   * user clicks Allow/Deny in the modal. Unknown ids are silently ignored
   * (could be a stale reply after timeout).
   */
  resolveApproval(id: string, decision: "allow" | "deny"): void {
    const entry = this.inflight.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.inflight.delete(id);

    // Update cache (only for non-`never` policies — those are
    // skipped at request time, so they never reach here with a cache key).
    if (entry.key) {
      this.cache.set(entry.key, {
        expiresAt: Date.now() + this.ttlMs,
        decision,
      });
    }

    // Resolve any coalesced waiters too.
    const waiters = this.pending.get(entry.key) ?? [];
    this.pending.delete(entry.key);
    for (const w of waiters) w.resolve(decision);

    entry.resolve(decision);
  }

  async requestApproval(
    toolName: string,
    argsHash: string,
    args: Record<string, unknown>,
    opts: { cache?: CachePolicy } = {}
  ): Promise<ApprovalDecision> {
    // ---- KVKK locked-tool short-circuit ---------------------------------
    // Under regulated mode, the locked tools throw BEFORE any UI is shown.
    // The lawyer must not be able to *approve* a Bash call — the modal
    // never even appears. The error carries an article citation for the
    // audit row.
    if (this.kvkkMode && isLockedTool(toolName)) {
      throw new KVKKLockedError(toolName);
    }

    // Under KVKK mode the cache is disabled for ALL approvals — every
    // prompt is fresh, regardless of the per-tool `cache` policy. Outside
    // KVKK mode the original 15m / never policy applies.
    const effectiveCache: CachePolicy =
      this.kvkkMode ? "never" : (opts.cache ?? "15m");
    const key = `${toolName}::${argsHash}`;

    // Cache check (only for 15m policy — KVKK mode forces 'never').
    if (effectiveCache === "15m") {
      const cached = this.cache.get(key);
      if (cached && cached.expiresAt > Date.now()) {
        return { decision: cached.decision, cached: true };
      }
      if (cached) this.cache.delete(key);

      // Coalesce concurrent identical requests onto a single in-flight prompt.
      if (this.pending.has(key)) {
        return new Promise<ApprovalDecision>((resolve, reject) => {
          this.pending.get(key)!.push({
            resolve: (d) => resolve({ decision: d, cached: false }),
            reject,
            ts: Date.now(),
          });
        });
      }
    }

    if (!this.hasClient()) {
      throw new NoApprovalUI(toolName);
    }

    const id = `appr_${crypto.randomUUID()}`;
    const ts = new Date().toISOString();

    // Track waiters for this key (so the resolver can wake them too).
    // Skipped in KVKK mode — there's no cache key to wake them on.
    if (effectiveCache === "15m") {
      this.pending.set(key, []);
    }

    const decision = await new Promise<"allow" | "deny">((resolve, reject) => {
      const timer = setTimeout(() => {
        this.inflight.delete(id);
        const waiters = this.pending.get(key) ?? [];
        this.pending.delete(key);
        const err = new Error(`Approval timeout for ${toolName} (id=${id})`);
        for (const w of waiters) w.reject(err);
        reject(err);
      }, this.requestTimeoutMs);

      this.inflight.set(id, {
        key: effectiveCache === "15m" ? key : "",
        resolve,
        timer,
      });

      // KVKK mode tags the WS frame so the SPA renders KVKKApprovalModal
      // instead of the standard PermissionModal.
      const frame = JSON.stringify({
        type: "approval_request",
        id,
        tool: toolName,
        args,
        ts,
        ...(this.kvkkMode ? { kvkk: true } : {}),
      });
      for (const client of this.clients) {
        try {
          client.send(frame);
        } catch {
          // Best-effort broadcast — a dead client doesn't poison others.
        }
      }
    });

    return { decision, cached: false };
  }

  /** Test-only: clear the cache. */
  clearCache(): void {
    this.cache.clear();
  }
}
