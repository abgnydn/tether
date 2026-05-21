// SPDX-License-Identifier: Apache-2.0

/**
 * Tether WebRTC signaling server — local, in-memory, per-room broadcast.
 *
 * The browser extension (apps/context-injector) and the local MCP server
 * connect to ws://localhost:4445 with the same `room` id. The server
 * relays SDP offers, answers, and ICE candidates between the two peers.
 *
 * Stays running for the duration of the dev session. Stateless across
 * restart — peers re-join with the same room id and resume.
 */
import { WebSocketServer, WebSocket } from "ws";

const PORT = Number(process.env.TETHER_SIGNAL_PORT ?? 4445);
const wss = new WebSocketServer({ port: PORT });
const rooms = new Map<string, Set<WebSocket>>();

console.log(`[signaling] running on ws://localhost:${PORT}`);

wss.on("connection", (ws) => {
  ws.on("message", (message) => {
    try {
      const data = JSON.parse(message.toString()) as { type?: string; room?: string };
      const room = data.room;
      if (!room) return;

      if (data.type === "join") {
        if (!rooms.has(room)) rooms.set(room, new Set());
        rooms.get(room)!.add(ws);
        console.log(`[signaling] peer joined room ${room} (size=${rooms.get(room)!.size})`);
      } else {
        // Broadcast offer/answer/candidate/peer_joined to all other peers.
        const peers = rooms.get(room);
        if (peers) {
          for (const peer of peers) {
            if (peer !== ws && peer.readyState === WebSocket.OPEN) {
              peer.send(message.toString());
            }
          }
        }
      }
    } catch {
      console.error("[signaling] invalid message format");
    }
  });

  ws.on("close", () => {
    for (const [room, peers] of rooms.entries()) {
      if (peers.has(ws)) {
        peers.delete(ws);
        console.log(`[signaling] peer left room ${room} (size=${peers.size})`);
        if (peers.size === 0) rooms.delete(room);
      }
    }
  });
});
