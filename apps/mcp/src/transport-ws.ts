// SPDX-License-Identifier: Apache-2.0

/**
 * WebSocket transport at `ws://localhost:5417/ws`.
 *
 * Speaks the same MCP JSON-RPC protocol as stdio, but framed as WS messages
 * (one JSON object per message — no newline framing required).
 *
 * Also owns two non-MCP frame types for the permission gate:
 *
 *   server → client:  `{type:'approval_request', id, tool, args, ts}`
 *   client → server:  `{type:'approval_response', id, decision:'allow'|'deny'}`
 *
 * The Bun.serve websocket handler is configured separately in index.ts; this
 * module only exposes:
 *   - `wsHandler.open(ws)`    — server-hello + register as approval client.
 *   - `wsHandler.message(ws)` — parse + dispatch MCP or approval frames.
 *   - `wsHandler.close(ws)`   — drop client from the gate's registry.
 */
import type { ToolRegistry } from "./registry.ts";
import type { AuditLog } from "./audit.ts";
import type { PermissionGate, ApprovalClient } from "./permission.ts";
import { ToolNotFoundError, ToolValidationError } from "./registry.ts";
import { requestCtxStorage } from "./request-ctx.ts";
import { resolveWorkspacePath } from "./workspace-paths.ts";

const PROTOCOL_VERSION = "2024-11-05";
const WORKSPACE_ID_RE = /^[a-z0-9_-]{1,64}$/i;
const DEFAULT_WORKSPACE_ID = "default";

export interface WsLike {
  send: (message: string) => void;
  data?: {
    clientId?: string;
    approvalClient?: ApprovalClient;
    /** Workspace bound to this WS connection — set by the `hello` client
     *  frame, defaults to `default` until the SPA sends its hello. */
    workspaceId?: string;
    /** Cached vaultPath resolved from `workspaceId`. */
    vaultPath?: string;
  };
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string | null;
  method: string;
  params?: Record<string, unknown>;
}

interface ApprovalResponseFrame {
  type: "approval_response";
  id: string;
  decision: "allow" | "deny";
}

/**
 * Client-side hello frame. WS connections don't have a per-request scope, so
 * the SPA sends one of these immediately after `open` to bind a workspace id
 * to the connection. Every subsequent JSON-RPC frame runs inside an ALS scope
 * built from this id (with the resolved vaultPath cached on `ws.data`).
 *
 * Frame: `{type: "hello", workspaceId: "matter-42"}`. Workspace id validation
 * matches the HTTP middleware's regex. Hostile / missing ids fall back to
 * `default`.
 */
interface HelloClientFrame {
  type: "hello";
  workspaceId?: string;
}

export function createWsHandler(opts: {
  registry: ToolRegistry;
  audit: AuditLog;
  vaultPath: string;
  serverName: string;
  serverVersion: string;
  permissionGate?: PermissionGate;
}) {
  const send = (ws: WsLike, msg: unknown) => ws.send(JSON.stringify(msg));

  const clientIdFor = (ws: WsLike): string => {
    if (!ws.data) ws.data = {};
    if (!ws.data.clientId) ws.data.clientId = `ws:${crypto.randomUUID().slice(0, 8)}`;
    return ws.data.clientId;
  };

  const handle = async (ws: WsLike, raw: string | ArrayBuffer | Uint8Array): Promise<void> => {
    const text =
      typeof raw === "string"
        ? raw
        : raw instanceof Uint8Array
          ? new TextDecoder().decode(raw)
          : new TextDecoder().decode(new Uint8Array(raw));

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      send(ws, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }

    // Approval-response frame (from the SPA modal).
    if (
      parsed &&
      typeof parsed === "object" &&
      (parsed as { type?: string }).type === "approval_response"
    ) {
      const frame = parsed as ApprovalResponseFrame;
      if (opts.permissionGate && typeof frame.id === "string") {
        const decision = frame.decision === "deny" ? "deny" : "allow";
        opts.permissionGate.resolveApproval(frame.id, decision);
      }
      return;
    }

    // Workspace hello frame — binds a workspace id to this WS connection.
    // Subsequent JSON-RPC frames will run inside an ALS scope using this id.
    if (
      parsed &&
      typeof parsed === "object" &&
      (parsed as { type?: string }).type === "hello"
    ) {
      const frame = parsed as HelloClientFrame;
      const wid =
        typeof frame.workspaceId === "string" &&
        WORKSPACE_ID_RE.test(frame.workspaceId)
          ? frame.workspaceId
          : DEFAULT_WORKSPACE_ID;
      const vp = await resolveWorkspacePath(wid);
      if (!ws.data) ws.data = {};
      ws.data.workspaceId = wid;
      ws.data.vaultPath = vp;
      // Acknowledge so the SPA can flip a "ready" flag if needed.
      send(ws, { type: "hello_ack", workspaceId: wid });
      return;
    }

    const req = parsed as JsonRpcRequest;
    const id = req.id ?? null;
    const isNotification = req.id === undefined;

    try {
      switch (req.method) {
        case "initialize": {
          if (isNotification) return;
          send(ws, {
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
          send(ws, { jsonrpc: "2.0", id, result: { tools: opts.registry.list() } });
          return;
        }
        case "tools/call": {
          if (isNotification) return;
          const params = req.params ?? {};
          const name = String(params.name ?? "");
          const args = (params.arguments ?? {}) as Record<string, unknown>;
          try {
            const result = await opts.registry.dispatch(name, args, {
              transport: "ws",
              clientId: clientIdFor(ws),
              requestId: id,
              audit: opts.audit,
              vaultPath: opts.vaultPath,
              permissionGate: opts.permissionGate,
            });
            send(ws, { jsonrpc: "2.0", id, result });
          } catch (err) {
            send(ws, { jsonrpc: "2.0", id, ...errorEnvelope(err) });
          }
          return;
        }
        case "ping": {
          if (isNotification) return;
          send(ws, { jsonrpc: "2.0", id, result: {} });
          return;
        }
        default: {
          if (isNotification) return;
          send(ws, {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found: ${req.method}` },
          });
        }
      }
    } catch (err) {
      if (!isNotification) {
        send(ws, { jsonrpc: "2.0", id, ...errorEnvelope(err) });
      }
    }
  };

  return {
    open(ws: WsLike) {
      const cid = clientIdFor(ws);
      // Register this connection as an approval-capable client. The gate
      // will fan out approval_request frames to all attached clients; the
      // first to respond wins.
      if (opts.permissionGate) {
        const approvalClient: ApprovalClient = { send: (m: string) => ws.send(m) };
        if (!ws.data) ws.data = {};
        ws.data.approvalClient = approvalClient;
        opts.permissionGate.attachClient(approvalClient);
      }
      // Default workspace binding until the client sends its `hello` frame.
      // The SPA's first frame after `open` should be `{type:'hello',
      // workspaceId:'…'}`; until then, every dispatch runs against the
      // server's default vault.
      if (!ws.data) ws.data = {};
      ws.data.workspaceId = ws.data.workspaceId ?? DEFAULT_WORKSPACE_ID;
      ws.data.vaultPath = ws.data.vaultPath ?? opts.vaultPath;
      send(ws, {
        type: "hello",
        service: opts.serverName,
        version: opts.serverVersion,
        protocolVersion: PROTOCOL_VERSION,
        clientId: cid,
      });
    },
    message(ws: WsLike, data: string | ArrayBuffer | Uint8Array) {
      // Bind every incoming frame into the ALS scope tied to this connection.
      // The hello frame itself runs inside this same wrapper — that's fine,
      // the hello handler updates `ws.data.workspaceId` before any tool call
      // could possibly read it (RPC frames serialize per-connection).
      const wid = ws.data?.workspaceId ?? DEFAULT_WORKSPACE_ID;
      const vp = ws.data?.vaultPath ?? opts.vaultPath;
      requestCtxStorage.run({ workspaceId: wid, vaultPath: vp }, () => {
        void handle(ws, data);
      });
    },
    close(ws: WsLike) {
      if (opts.permissionGate && ws.data?.approvalClient) {
        opts.permissionGate.detachClient(ws.data.approvalClient);
      }
    },
  };
}

function errorEnvelope(err: unknown): { error: { code: number; message: string } } {
  if (err instanceof ToolNotFoundError) return { error: { code: err.code, message: err.message } };
  if (err instanceof ToolValidationError) return { error: { code: err.code, message: err.message } };
  const message = err instanceof Error ? err.message : String(err);
  return { error: { code: -32000, message } };
}
