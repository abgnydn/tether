// SPDX-License-Identifier: Apache-2.0

/**
 * stdio JSON-RPC transport for Claude Code consumption.
 *
 * Implements the MCP wire protocol directly (no SDK):
 *   - `initialize` → server info + capabilities
 *   - `tools/list` → all registered tools with their JSON schemas
 *   - `tools/call` → dispatch through the registry
 *   - `notifications/initialized` → silently accepted
 *
 * MCP spec reference: https://spec.modelcontextprotocol.io/specification/
 *
 * Wire format: line-delimited JSON-RPC 2.0 on stdin/stdout. Logs go to stderr
 * to keep the JSON channel clean.
 */
import type { ToolRegistry } from "./registry.ts";
import type { AuditLog } from "./audit.ts";
import type { PermissionGate } from "./permission.ts";
import { ToolNotFoundError, ToolValidationError } from "./registry.ts";

const PROTOCOL_VERSION = "2024-11-05";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string | null;
  method: string;
  params?: Record<string, unknown>;
}

export function startStdioTransport(opts: {
  registry: ToolRegistry;
  audit: AuditLog;
  vaultPath: string;
  serverName: string;
  serverVersion: string;
  permissionGate?: PermissionGate;
}): void {
  if (process.stdin.isTTY) {
    // Running attached to a TTY (developer doing `bun run dev:mcp`). Skip stdio.
    return;
  }

  const decoder = new TextDecoder();
  let buf = "";

  const write = (msg: unknown) => {
    process.stdout.write(JSON.stringify(msg) + "\n");
  };

  const handle = async (req: JsonRpcRequest): Promise<void> => {
    const id = req.id ?? null;

    // Notifications have no id and expect no reply.
    const isNotification = req.id === undefined;

    try {
      switch (req.method) {
        case "initialize": {
          if (isNotification) return;
          write({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: opts.serverName, version: opts.serverVersion },
            },
          });
          return;
        }
        case "notifications/initialized":
        case "initialized":
          return;
        case "tools/list": {
          if (isNotification) return;
          write({ jsonrpc: "2.0", id, result: { tools: opts.registry.list() } });
          return;
        }
        case "tools/call": {
          if (isNotification) return;
          const params = req.params ?? {};
          const name = String(params.name ?? "");
          const args = (params.arguments ?? {}) as Record<string, unknown>;
          try {
            const result = await opts.registry.dispatch(name, args, {
              transport: "stdio",
              clientId: `stdio:${process.pid}`,
              requestId: id,
              audit: opts.audit,
              vaultPath: opts.vaultPath,
              permissionGate: opts.permissionGate,
            });
            write({ jsonrpc: "2.0", id, result });
          } catch (err) {
            write({ jsonrpc: "2.0", id, ...errorEnvelope(err) });
          }
          return;
        }
        case "ping": {
          if (isNotification) return;
          write({ jsonrpc: "2.0", id, result: {} });
          return;
        }
        default: {
          if (isNotification) return;
          write({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found: ${req.method}` },
          });
        }
      }
    } catch (err) {
      if (!isNotification) {
        write({ jsonrpc: "2.0", id, ...errorEnvelope(err) });
      }
    }
  };

  void (async () => {
    for await (const chunk of process.stdin as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk);
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let parsed: JsonRpcRequest;
        try {
          parsed = JSON.parse(line) as JsonRpcRequest;
        } catch {
          process.stdout.write(
            JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n"
          );
          continue;
        }
        // Don't await — handle each request concurrently.
        void handle(parsed);
      }
    }
  })();
}

function errorEnvelope(err: unknown): { error: { code: number; message: string } } {
  if (err instanceof ToolNotFoundError) {
    return { error: { code: err.code, message: err.message } };
  }
  if (err instanceof ToolValidationError) {
    return { error: { code: err.code, message: err.message } };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { error: { code: -32000, message } };
}
