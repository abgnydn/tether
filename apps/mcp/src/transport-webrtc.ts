// SPDX-License-Identifier: Apache-2.0

/**
 * WebRTC JSON-RPC transport for browser-extension consumption.
 *
 * Mirrors transport-stdio.ts but reads/writes JSON-RPC frames over a
 * WebRTC DataChannel instead of stdin/stdout. The dispatcher is identical
 * — it serves the same registry, audit, and permission gate.
 *
 * Architecture:
 *   1. WebRTCServerTransport opens an RTCPeerConnection + DataChannel via
 *      a WebSocket signaling server.
 *   2. When a browser peer joins the room, the SDP handshake completes and
 *      the data channel opens.
 *   3. Incoming frames are parsed as JSON-RPC requests and dispatched.
 *   4. Replies are JSON-stringified back over the channel.
 *
 * Reconnects are transparent: a new `peer_joined` triggers a fresh
 * handshake without tearing down the dispatcher.
 */
import type { ToolRegistry } from "./registry.ts";
import type { AuditLog } from "./audit.ts";
import type { PermissionGate } from "./permission.ts";
import { ToolNotFoundError, ToolValidationError } from "./registry.ts";
import { WebRTCServerTransport, type JsonRpcFrame } from "./webrtc-transport.ts";

const PROTOCOL_VERSION = "2024-11-05";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface StartWebRTCTransportOpts {
  registry: ToolRegistry;
  audit: AuditLog;
  vaultPath: string;
  serverName: string;
  serverVersion: string;
  permissionGate?: PermissionGate;
  /** Signaling room id. Browser peer must join the same room. */
  room: string;
  /** WebSocket signaling URL. Defaults to ws://localhost:4445. */
  signalingUrl?: string;
}

export async function startWebRTCTransport(
  opts: StartWebRTCTransportOpts,
): Promise<WebRTCServerTransport> {
  const transport = new WebRTCServerTransport(opts.room, opts.signalingUrl);

  const write = (msg: unknown): void => {
    void transport.send(msg as JsonRpcFrame).catch((err: Error) => {
      console.error(`[webrtc-mcp] send failed: ${err.message}`);
    });
  };

  const handle = async (req: JsonRpcRequest): Promise<void> => {
    const id = req.id ?? null;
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
              transport: "webrtc",
              clientId: `webrtc:${opts.room}`,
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

  transport.onmessage = (frame) => {
    void handle(frame as unknown as JsonRpcRequest);
  };
  transport.onerror = (err) => {
    console.error(`[webrtc-mcp] transport error: ${err.message}`);
  };
  transport.onclose = () => {
    console.error("[webrtc-mcp] transport closed");
  };

  await transport.start();
  return transport;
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
