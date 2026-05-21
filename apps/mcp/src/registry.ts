// SPDX-License-Identifier: Apache-2.0

/**
 * Tool registry — single source of truth for both stdio and WS transports.
 *
 * Each tool registers a JSON-Schema-shaped `inputSchema` (plain object form,
 * not zod — we avoid zod to keep the dep tree small and to mirror what the
 * MCP wire protocol actually expects when the spec says `tools/list`).
 *
 * Both transport adapters call `registry.dispatch(name, args, ctx)`. The
 * registry validates loosely (presence of required keys), invokes the
 * handler inside a try/finally that records duration, and routes the result
 * (or error) back through an audit row.
 *
 * Approval modes (set per-tool when registered):
 *   - 'auto'        — read-only tools. No prompt, no cache lookup.
 *   - 'ask-15m'     — write tools. Prompt the user; cache the decision per
 *                     `(tool, args_hash)` for 15 minutes.
 *   - 'always-ask'  — Bash and similar high-blast-radius tools. Prompt
 *                     every time; never cache.
 *
 * If a `PermissionGate` is supplied via the call context, modes other than
 * `'auto'` route through it before the handler runs. A `'deny'` short-
 * circuits with a `PermissionDeniedError` that's logged in the audit row.
 */
import type { AuditLog } from "./audit.ts";
import type { PermissionGate, ApprovalMode } from "./permission.ts";

export type Transport = "stdio" | "ws" | "sse-internal" | "webrtc";

export interface CallContext {
  transport: Transport;
  clientId: string;
  requestId: string | number | null;
  audit: AuditLog;
  vaultPath: string;
  /** Optional — read-only stdio call paths can omit this; write tools assert. */
  permissionGate?: PermissionGate;
}

export interface ToolInputSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: CallContext
) => Promise<unknown>;

export interface RegisterOptions {
  /** Approval mode for this tool. Defaults to 'auto' (read tools). */
  approval?: ApprovalMode;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  handler: ToolHandler;
  approval: ApprovalMode;
}

export class ToolNotFoundError extends Error {
  code = -32601;
  constructor(name: string) {
    super(`Tool not found: ${name}`);
    this.name = "ToolNotFoundError";
  }
}

export class ToolValidationError extends Error {
  code = -32602;
  constructor(message: string) {
    super(message);
    this.name = "ToolValidationError";
  }
}

export class PermissionDeniedError extends Error {
  code = -32002;
  constructor(toolName: string) {
    super(`Permission denied for "${toolName}".`);
    this.name = "PermissionDeniedError";
  }
}

export class ToolRegistry {
  private tools = new Map<string, ToolDef>();

  register(
    name: string,
    schema: ToolInputSchema,
    description: string,
    handler: ToolHandler,
    options: RegisterOptions = {}
  ): void {
    if (this.tools.has(name)) {
      throw new Error(`Tool already registered: ${name}`);
    }
    this.tools.set(name, {
      name,
      description,
      inputSchema: schema,
      handler,
      approval: options.approval ?? "auto",
    });
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(): Array<{
    name: string;
    description: string;
    inputSchema: ToolInputSchema;
    approval: ApprovalMode;
  }> {
    return Array.from(this.tools.values()).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      approval: t.approval,
    }));
  }

  approvalFor(name: string): ApprovalMode {
    return this.tools.get(name)?.approval ?? "auto";
  }

  /**
   * Dispatch a tool call. Validates required-args presence, runs the handler,
   * and emits an audit row regardless of success/failure.
   *
   * Returns the raw handler output. Transport adapters wrap this in MCP
   * `tools/call` envelope (`{ content: [...] }`) themselves.
   */
  async dispatch(
    name: string,
    args: Record<string, unknown>,
    ctx: CallContext
  ): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new ToolNotFoundError(name);
    }

    // Loose schema check — only verify required keys exist. Full JSON-Schema
    // validation is out of scope for v2; we trust the handlers to coerce.
    const required = tool.inputSchema.required ?? [];
    for (const key of required) {
      if (args[key] === undefined || args[key] === null) {
        throw new ToolValidationError(
          `Missing required argument "${key}" for tool "${name}"`
        );
      }
    }

    const start = performance.now();
    let decision: "allow" | "deny" = "allow";
    let approvalDecision: "allow" | "deny" | "auto" | "cached" = "auto";
    let approvalId: string | null = null;
    let errorMessage: string | undefined;
    const argsHash = await hashArgs(args);
    try {
      // Approval gate — reads are 'auto' and skip; writes ask the SPA.
      if (tool.approval !== "auto") {
        if (!ctx.permissionGate) {
          throw new PermissionDeniedError(name);
        }
        const cachePolicy = tool.approval === "always-ask" ? "never" : "15m";
        const result = await ctx.permissionGate.requestApproval(
          name,
          argsHash,
          args,
          { cache: cachePolicy }
        );
        approvalDecision = result.cached ? "cached" : result.decision;
        approvalId = `${name}:${argsHash}`;
        if (result.decision === "deny") {
          decision = "deny";
          throw new PermissionDeniedError(name);
        }
      }

      return await tool.handler(args, ctx);
    } catch (err) {
      decision = "deny";
      errorMessage = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      const duration_ms = Math.round(performance.now() - start);
      await ctx.audit.append({
        ts: new Date().toISOString(),
        tool: name,
        args_hash: argsHash,
        decision,
        reason: errorMessage ?? null,
        duration_ms,
        transport: ctx.transport,
        client_id: ctx.clientId,
        approval_id: approvalId,
        approval_mode: tool.approval,
        approval_decision: approvalDecision,
      });
    }
  }
}

async function hashArgs(args: unknown): Promise<string> {
  const json = JSON.stringify(args, Object.keys(args ?? {}).sort());
  // Web Crypto subtle.digest works in Bun.
  const buf = new TextEncoder().encode(json);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256:${hex.slice(0, 16)}`;
}
