// SPDX-License-Identifier: Apache-2.0

/**
 * IntegrationOrchestrator — parent class for every external-service MCP wrapper
 * that Iris owns. Spawns each integration as ITS OWN stdio child MCP process,
 * proxies tools/list + tools/call into the child via line-delimited JSON-RPC,
 * and registers the child's tools (with an `<ns>.` prefix) in markview-brain's
 * shared ToolRegistry.
 *
 * Design rules (from `_pantheon/iris.md`):
 *   - Each external service is its OWN stdio MCP process. Auth/refresh logic
 *     stays inside the third-party server. We never merge it in.
 *   - Credentials live in the third-party MCP's config dir. Markview-brain
 *     never reads them.
 *   - Crash-resistant: if Slack child dies, ONLY Slack tools throw
 *     `IntegrationOfflineError`. Gmail keeps running. Auto-respawn with
 *     exponential backoff (1s, 2s, 4s, 8s, capped at 30s, max 6 attempts).
 *   - Lifecycle is owned by the parent server: start on boot, stopAll() on
 *     SIGTERM/SIGINT.
 *
 * Wire format: stdio MCP servers speak the standard MCP JSON-RPC 2.0 protocol
 * (initialize → tools/list → tools/call) over line-delimited JSON on
 * stdin/stdout. We're a client to the child server.
 *
 * What we DON'T do here:
 *   - We do NOT validate tool args against the child's schema. The child
 *     surfaces JSON-RPC errors; we forward them.
 *   - We do NOT cache tools/list — we fetch once per (re)spawn and re-register.
 *   - We do NOT translate sensitivity tiers here. That's Veil's job; the
 *     subclasses tag inbound payloads with `_sensitivity` metadata which the
 *     dispatcher routes through Veil before any remote LLM sees them.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { ToolRegistry, ToolInputSchema } from "../registry.ts";
import type { ApprovalMode } from "../permission.ts";

// ---------------------------------------------------------------------------
// Types

const PROTOCOL_VERSION = "2024-11-05";
const RESPAWN_BACKOFFS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
const REQUEST_TIMEOUT_MS = 30_000;

export interface ChildToolDescriptor {
  name: string;
  description: string;
  inputSchema?: ToolInputSchema | Record<string, unknown>;
}

export interface ToolApprovalOverride {
  /** Substring or exact match against the CHILD's tool name (pre-prefix). */
  match: string;
  approval: ApprovalMode;
}

/**
 * Display hint vocabulary — read by the Solid chat panel to choose a
 * specialised tool-card renderer. Plain JSON tools (everything outside
 * Iris's comms namespaces) leave this undefined and render in the generic
 * `<pre>` expander.
 *
 * Schema (frozen for v2):
 *   - `slack-thread`   → SlackThreadCard. Result is `{channel?, channel_name?, messages|message, channels?, users?}`.
 *   - `email-preview`  → EmailPreviewCard. Result is `{message?, messages?, emails?, subject?, from?, ...}`.
 *
 * The hint is metadata on the tool itself (not on each invocation). The
 * registry stores it as a suffix tag in the description: `[display:<hint>]`.
 * The chat panel currently switches on tool-name prefix instead — both
 * paths produce the same UX. Reserved here for callers that want to
 * inspect `tools/list` and pick a renderer without name-sniffing.
 */
export type ToolDisplayHint = "slack-thread" | "email-preview";

export interface ToolDisplayHintOverride {
  /** Substring or exact match against the CHILD's tool name (pre-prefix). */
  match: string;
  hint: ToolDisplayHint;
}

export interface IntegrationConfig {
  /** Namespace prefix — `slack.` or `mail.`. Trailing dot included. */
  namespace: string;
  /** Friendly name used in logs and error messages. */
  label: string;
  /** Spawn command — e.g. `["npx", "-y", "korotovsky/slack-mcp-server"]`. */
  command: string[];
  /** Environment passed to the child. Inherits process.env unless suppressed. */
  env?: Record<string, string>;
  /** Working directory for the child. Defaults to process.cwd(). */
  cwd?: string;
  /**
   * Per-tool approval overrides. The default for every imported tool is
   * `'auto'` (read-only). Subclasses pass overrides for send-actions, e.g.
   *   { match: "conversations_add_message", approval: "always-ask" }
   */
  approvalOverrides?: ToolApprovalOverride[];
  /**
   * Tool-name remap. Keys are CHILD-side names; values are the markview-brain
   * surface name (still prefixed with the namespace at register time). Lets
   * us expose Slack's `conversations_add_message` as `slack.send_message`.
   */
  rename?: Record<string, string>;
  /**
   * Subset filter — if defined, only child tools whose ORIGINAL name is in
   * this set get registered. Lets us hide the noisy long tail (e.g.
   * Slack's usergroups_*) without losing them in the upstream MCP.
   */
  include?: string[];
  /**
   * Default display hint applied to EVERY tool registered by this integration.
   * Per-tool overrides via `displayHintOverrides` win.
   */
  defaultDisplayHint?: ToolDisplayHint;
  /**
   * Per-tool display-hint overrides (matched against the CHILD's pre-rename
   * name, like approval overrides). For comms integrations we typically set
   * `defaultDisplayHint` instead and leave overrides empty.
   */
  displayHintOverrides?: ToolDisplayHintOverride[];
}

export class IntegrationOfflineError extends Error {
  code = -32003;
  constructor(label: string, namespace: string) {
    super(
      `Integration "${label}" (${namespace}*) is offline. Check ${label} MCP child process logs and credentials.`
    );
    this.name = "IntegrationOfflineError";
  }
}

// ---------------------------------------------------------------------------
// Pending request tracking

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

// ---------------------------------------------------------------------------
// Child-process abstraction (testable seam)

export interface ChildLike {
  stdin: { write: (chunk: string) => boolean };
  stdout: { on: (event: "data", cb: (chunk: Buffer | string) => void) => void };
  stderr: { on: (event: "data", cb: (chunk: Buffer | string) => void) => void };
  on: (event: "exit" | "error", cb: (...args: unknown[]) => void) => void;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  pid?: number;
}

export type SpawnFn = (
  command: string[],
  env: Record<string, string>,
  cwd: string | undefined
) => ChildLike;

const defaultSpawn: SpawnFn = (command, env, cwd) => {
  const [cmd, ...args] = command;
  if (!cmd) throw new Error("integration command must not be empty");
  const child = spawn(cmd, args, {
    env,
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });
  // The Node typings disagree with our minimal interface; this cast is safe
  // because we only touch the methods/streams declared in ChildLike.
  return child as unknown as ChildLike;
};

// ---------------------------------------------------------------------------
// IntegrationOrchestrator

export class IntegrationOrchestrator {
  private integrations = new Map<string, BaseIntegration>();
  private spawnFn: SpawnFn;
  private stopping = false;

  constructor(opts: { spawnFn?: SpawnFn } = {}) {
    this.spawnFn = opts.spawnFn ?? defaultSpawn;
  }

  /** Register an integration. Idempotent on namespace. */
  register(integration: BaseIntegration): void {
    if (this.integrations.has(integration.namespace)) {
      throw new Error(
        `IntegrationOrchestrator: namespace already registered: ${integration.namespace}`
      );
    }
    integration._attachOrchestrator(this);
    this.integrations.set(integration.namespace, integration);
  }

  /**
   * Boot every registered integration. Failures in one don't stop the others —
   * an unhealthy Slack should never block Gmail.
   */
  async startAll(registry: ToolRegistry): Promise<void> {
    await Promise.allSettled(
      Array.from(this.integrations.values()).map((i) => i._start(registry))
    );
  }

  /** Graceful shutdown. Sends SIGTERM, then SIGKILL after 2s. */
  async stopAll(): Promise<void> {
    this.stopping = true;
    await Promise.allSettled(
      Array.from(this.integrations.values()).map((i) => i._stop())
    );
  }

  isStopping(): boolean {
    return this.stopping;
  }

  /**
   * Respawn a single integration in-place. Used by the in-SPA setup wizard
   * after writing fresh credentials to disk: the existing child child needs
   * to be killed (SIGTERM, then SIGKILL after 2s) and a new one spawned with
   * the updated environment so `tools/list` re-runs against the new auth.
   *
   * Idempotent on an offline integration — if the child is already dead, we
   * skip the kill and just trigger the respawn path.
   *
   * Returns the post-respawn status — "ready" on success, "offline" if the
   * handshake failed (caller can read `status()` for the full diagnostic).
   */
  async respawnIntegration(namespace: string): Promise<string> {
    const integration = this.integrations.get(namespace);
    if (!integration) {
      throw new Error(
        `IntegrationOrchestrator.respawnIntegration: unknown namespace "${namespace}"`
      );
    }
    if (!integration._registry()) {
      throw new Error(
        `IntegrationOrchestrator.respawnIntegration: ${namespace} not started yet — call startAll() first`
      );
    }
    await integration._respawn();
    return integration._status();
  }

  /**
   * Diagnostic — count tools registered for a single namespace. Used by the
   * setup wizard's `/api/integrations/status` endpoint to surface "10 slack.*
   * tools now reachable from chat" without rebuilding the registry list on
   * every poll.
   */
  toolCountFor(namespace: string): number {
    const integration = this.integrations.get(namespace);
    return integration ? integration._toolCount() : 0;
  }

  /**
   * Diagnostic — does the orchestrator know about this namespace? Lets the
   * status endpoint distinguish "Slack not configured (env was unset at boot,
   * never registered)" from "Slack configured but offline (child crashed)".
   */
  hasIntegration(namespace: string): boolean {
    return this.integrations.has(namespace);
  }

  /** Internal — used by integrations to request a respawn. */
  _spawn(
    command: string[],
    env: Record<string, string>,
    cwd: string | undefined
  ): ChildLike {
    return this.spawnFn(command, env, cwd);
  }

  /** Diagnostic: list of {namespace, status, pid}. */
  status(): Array<{ namespace: string; label: string; status: string; pid?: number }> {
    return Array.from(this.integrations.values()).map((i) => ({
      namespace: i.namespace,
      label: i.label,
      status: i._status(),
      pid: i._pid(),
    }));
  }
}

// ---------------------------------------------------------------------------
// BaseIntegration — shared spawn/respawn/dispatch lifecycle

type Status = "idle" | "spawning" | "ready" | "offline" | "stopped";

export abstract class BaseIntegration {
  readonly namespace: string;
  readonly label: string;

  protected child: ChildLike | null = null;
  protected status: Status = "idle";
  protected nextRequestId = 1;
  protected pending = new Map<number | string, PendingRequest>();
  protected stdoutBuf = "";
  protected respawnAttempts = 0;
  protected respawnTimer: ReturnType<typeof setTimeout> | null = null;
  protected registeredToolNames: string[] = [];
  protected registry: ToolRegistry | null = null;
  protected orchestrator: IntegrationOrchestrator | null = null;

  constructor(protected config: IntegrationConfig) {
    this.namespace = config.namespace;
    this.label = config.label;
  }

  _attachOrchestrator(o: IntegrationOrchestrator): void {
    this.orchestrator = o;
  }

  _status(): string {
    return this.status;
  }

  _pid(): number | undefined {
    return this.child?.pid;
  }

  /** Internal — orchestrator uses this to verify start() has been called. */
  _registry(): ToolRegistry | null {
    return this.registry;
  }

  /**
   * Internal — count of tools that this integration has currently registered
   * on the shared registry. Drops to 0 while the child is offline (we don't
   * unregister on crash, but a fresh registry has zero entries).
   */
  _toolCount(): number {
    return this.registeredToolNames.length;
  }

  /**
   * Internal — kill the current child (best-effort SIGTERM, hard SIGKILL
   * after 2s) and start a fresh spawn. Used by the in-SPA setup wizard after
   * writing new credentials. The next `process.env.*` read inside `spawn()`
   * picks up the updated env automatically — there's no env caching in this
   * class.
   *
   * Distinct from `_stop()`: stop() marks the integration as terminal and
   * cancels respawn timers. respawn() does the kill + new spawn but keeps the
   * integration live (status flows offline → spawning → ready).
   */
  async _respawn(): Promise<void> {
    if (this.status === "stopped") {
      throw new Error(
        `BaseIntegration._respawn: ${this.label} is stopped — orchestrator was shut down`
      );
    }
    // Cancel any pending backoff timer so we don't double-spawn.
    if (this.respawnTimer) {
      clearTimeout(this.respawnTimer);
      this.respawnTimer = null;
    }
    // Kill the current child if there is one. Same SIGTERM-then-SIGKILL ladder
    // as _stop(), but we DON'T set status='stopped' — the integration stays
    // alive, we just need a fresh process.
    if (this.child) {
      try {
        this.child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
      const kid = this.child;
      setTimeout(() => {
        try {
          kid.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }, 2_000).unref?.();
      this.child = null;
    }
    // Reject any pending requests — they've lost their reply path.
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new IntegrationOfflineError(this.label, this.namespace));
      this.pending.delete(id);
    }
    // Reset attempt counter — the user just gave us fresh credentials, so
    // the previous failure history shouldn't gate the new attempt.
    this.respawnAttempts = 0;
    await this.spawn();
  }

  /** Internal: orchestrator calls this on boot. */
  async _start(registry: ToolRegistry): Promise<void> {
    this.registry = registry;
    await this.spawn();
  }

  /** Internal: orchestrator calls this on shutdown. */
  async _stop(): Promise<void> {
    this.status = "stopped";
    if (this.respawnTimer) {
      clearTimeout(this.respawnTimer);
      this.respawnTimer = null;
    }
    // Fail-fast all pending: the child is going away.
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new IntegrationOfflineError(this.label, this.namespace));
      this.pending.delete(id);
    }
    if (this.child) {
      try {
        this.child.kill("SIGTERM");
      } catch {
        // Best-effort; the process may already be gone.
      }
      // Hard-kill window — give it 2s before going SIGKILL.
      const kid = this.child;
      setTimeout(() => {
        try {
          kid.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }, 2_000).unref?.();
      this.child = null;
    }
  }

  /**
   * Send a JSON-RPC `tools/call` to the child for the given (post-rename)
   * surface tool name. Subclasses' tool handlers route through this.
   */
  protected async dispatchToChild(
    childToolName: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    if (this.status !== "ready" || !this.child) {
      throw new IntegrationOfflineError(this.label, this.namespace);
    }
    return this.rpc("tools/call", {
      name: childToolName,
      arguments: args,
    });
  }

  // -------------------------------------------------------------------------
  // Spawn lifecycle

  private async spawn(): Promise<void> {
    if (!this.orchestrator) {
      throw new Error(`Integration ${this.label} not attached to orchestrator`);
    }
    if (this.status === "stopped") return;
    this.status = "spawning";

    const env = { ...process.env, ...(this.config.env ?? {}) } as Record<string, string>;
    let child: ChildLike;
    try {
      child = this.orchestrator._spawn(this.config.command, env, this.config.cwd);
    } catch (err) {
      console.error(
        `[iris/${this.label}] spawn failed: ${(err as Error).message} — marking offline`
      );
      this.status = "offline";
      this.scheduleRespawn();
      return;
    }
    this.child = child;
    this.stdoutBuf = "";

    child.stdout.on("data", (chunk) => this.onStdout(chunk));
    child.stderr.on("data", (chunk) => this.onStderr(chunk));
    child.on("exit", (...args) => this.onExit(args[0] as number | null));
    child.on("error", (...args) => {
      const err = args[0] as Error;
      console.error(`[iris/${this.label}] child error: ${err?.message ?? err}`);
    });

    try {
      // Initialize handshake.
      await this.rpc("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "markview-brain-iris", version: "0.1.0" },
      });
      // Notify init done — required by MCP spec for some servers.
      this.notify("notifications/initialized", {});
      // Pull tool list.
      const listResult = (await this.rpc("tools/list", {})) as {
        tools?: ChildToolDescriptor[];
      };
      const tools = Array.isArray(listResult?.tools) ? listResult.tools : [];
      this.registerChildTools(tools);
      this.status = "ready";
      this.respawnAttempts = 0;
    } catch (err) {
      console.error(
        `[iris/${this.label}] handshake failed: ${(err as Error).message} — marking offline`
      );
      this.status = "offline";
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      this.child = null;
      this.scheduleRespawn();
    }
  }

  private onStdout(chunk: Buffer | string): void {
    this.stdoutBuf += typeof chunk === "string" ? chunk : chunk.toString("utf-8");
    let nl: number;
    while ((nl = this.stdoutBuf.indexOf("\n")) >= 0) {
      const line = this.stdoutBuf.slice(0, nl).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (!line) continue;
      this.handleChildLine(line);
    }
  }

  private onStderr(chunk: Buffer | string): void {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
    // Forward verbatim to our own stderr — keeps stdout clean for MCP if
    // we're being launched from Claude Code. Prefix so logs are scannable.
    for (const line of text.split("\n")) {
      if (line.length > 0) console.error(`[iris/${this.label}/child] ${line}`);
    }
  }

  private onExit(code: number | null): void {
    if (this.status === "stopped") return;
    console.error(`[iris/${this.label}] child exited (code=${code}) — marking offline`);
    this.status = "offline";
    this.child = null;
    // Reject all pending — they've lost their reply path.
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new IntegrationOfflineError(this.label, this.namespace));
      this.pending.delete(id);
    }
    this.scheduleRespawn();
  }

  private scheduleRespawn(): void {
    if (this.status === "stopped") return;
    if (this.orchestrator?.isStopping()) return;
    if (this.respawnAttempts >= RESPAWN_BACKOFFS_MS.length) {
      console.error(
        `[iris/${this.label}] giving up respawn after ${this.respawnAttempts} attempts. Restart markview-brain to retry.`
      );
      return;
    }
    const delay =
      RESPAWN_BACKOFFS_MS[this.respawnAttempts] ??
      RESPAWN_BACKOFFS_MS[RESPAWN_BACKOFFS_MS.length - 1] ??
      30_000;
    this.respawnAttempts += 1;
    console.error(
      `[iris/${this.label}] respawn in ${delay}ms (attempt ${this.respawnAttempts}/${RESPAWN_BACKOFFS_MS.length})`
    );
    this.respawnTimer = setTimeout(() => {
      this.respawnTimer = null;
      void this.spawn();
    }, delay);
    this.respawnTimer.unref?.();
  }

  // -------------------------------------------------------------------------
  // Child JSON-RPC plumbing

  private handleChildLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      console.error(`[iris/${this.label}] non-JSON stdout line dropped: ${line.slice(0, 200)}`);
      return;
    }
    const msg = parsed as {
      id?: number | string | null;
      result?: unknown;
      error?: { code: number; message: string };
      method?: string;
    };
    // Notifications-from-child have no id and no pending entry — log & drop.
    if (msg.id === undefined || msg.id === null) {
      // Some servers emit progress notifications; just ignore them at v0.1.
      return;
    }
    const pending = this.pending.get(msg.id);
    if (!pending) {
      // Stale or unsolicited — drop.
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(msg.id);
    if (msg.error) {
      pending.reject(new Error(`[${this.label}] ${msg.error.message ?? "RPC error"}`));
    } else {
      pending.resolve(msg.result);
    }
  }

  private rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.child) {
      return Promise.reject(new IntegrationOfflineError(this.label, this.namespace));
    }
    const id = this.nextRequestId++;
    const frame = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const child = this.child;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(`[${this.label}] RPC timeout after ${REQUEST_TIMEOUT_MS}ms (method=${method})`)
        );
      }, REQUEST_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(frame + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.child) return;
    const frame = JSON.stringify({ jsonrpc: "2.0", method, params });
    try {
      this.child.stdin.write(frame + "\n");
    } catch {
      // Best-effort.
    }
  }

  // -------------------------------------------------------------------------
  // Registry wiring

  private registerChildTools(childTools: ChildToolDescriptor[]): void {
    if (!this.registry) return;
    const include = this.config.include ? new Set(this.config.include) : null;
    const rename = this.config.rename ?? {};
    const overrides = this.config.approvalOverrides ?? [];
    const hintOverrides = this.config.displayHintOverrides ?? [];
    const defaultHint = this.config.defaultDisplayHint;
    this.registeredToolNames = [];

    // The exposed-name → child-name map for dispatch.
    const surfaceToChild = new Map<string, string>();

    for (const t of childTools) {
      if (include && !include.has(t.name)) continue;
      const renamed = rename[t.name] ?? t.name;
      const surfaceName = `${this.namespace}${renamed}`;
      const approval = overrides.find((o) => t.name.includes(o.match))?.approval ?? "auto";
      const hint =
        hintOverrides.find((h) => t.name.includes(h.match))?.hint ?? defaultHint;

      // We may already have registered this on a previous spawn — skip if so
      // and just refresh the dispatch mapping.
      if (this.registry.has(surfaceName)) {
        surfaceToChild.set(surfaceName, t.name);
        this.registeredToolNames.push(surfaceName);
        continue;
      }

      const baseDesc = compactOneLine(t.description ?? `${this.label} tool ${t.name}`);
      // Encode the display hint as a description tail tag. The chat panel
      // doesn't read this (it switches on name-prefix), but the
      // tools/list output advertises it for any other client.
      const description = hint ? `${baseDesc} [display:${hint}]` : baseDesc;
      const schema = normaliseSchema(t.inputSchema);

      this.registry.register(
        surfaceName,
        schema,
        description,
        async (args) => {
          const childName = surfaceToChild.get(surfaceName) ?? t.name;
          return this.dispatchToChild(childName, args);
        },
        { approval }
      );
      surfaceToChild.set(surfaceName, t.name);
      this.registeredToolNames.push(surfaceName);
    }

    if (this.registeredToolNames.length === 0) {
      console.error(
        `[iris/${this.label}] WARNING: child reported zero tools. Check that ${this.label} MCP server is configured (see header comment in slack.ts/gmail.ts).`
      );
    } else {
      console.error(
        `[iris/${this.label}] registered ${this.registeredToolNames.length} tools under ${this.namespace}*`
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers

function compactOneLine(s: string): string {
  // Iris's rule: tool descriptions are ONE LINE. Brain agent reads them.
  return s.replace(/\s+/g, " ").trim();
}

function normaliseSchema(schema: unknown): ToolInputSchema {
  if (
    schema &&
    typeof schema === "object" &&
    (schema as { type?: string }).type === "object"
  ) {
    const s = schema as ToolInputSchema;
    return {
      type: "object",
      properties: s.properties ?? {},
      ...(s.required ? { required: s.required } : {}),
      ...(s.additionalProperties !== undefined
        ? { additionalProperties: s.additionalProperties }
        : {}),
    };
  }
  // Fallback: empty object schema (the registry's loose validator just checks
  // required-key presence, so a bare object is enough).
  return { type: "object", properties: {} };
}
