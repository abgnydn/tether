// SPDX-License-Identifier: Apache-2.0

/**
 * WebRTC server transport for Tether MCP.
 *
 * Acts as the offerer in a one-server / many-client room. Connects to a
 * WebSocket signaling server, waits for `peer_joined` from a browser
 * extension peer, creates a fresh RTCPeerConnection + DataChannel, and
 * negotiates the SDP handshake. Once the data channel opens, JSON-RPC
 * frames flow in either direction.
 *
 * Designed to be transport-agnostic with respect to the dispatcher above:
 * `onmessage` is called with parsed JSON-RPC frames; `send()` accepts any
 * JSON-serializable value.
 *
 * Reconnect story: when a new `peer_joined` arrives (e.g. the extension
 * reloads), the existing PC + DC are torn down and a fresh handshake runs.
 * This keeps the signaling client alive across many client lifetimes.
 *
 * Ported from the v1 (Next.js) Tether codebase. The transport itself does
 * not depend on the MCP SDK Transport interface — it's defined locally
 * as a structural type so the file stays portable.
 */

// @roamhq/wrtc is published as CJS — default import + destructure so the
// ESM consumer doesn't fail at module-init time with "Named export not found".
import wrtcPkg from "@roamhq/wrtc";
import WebSocket from "ws";

const { RTCPeerConnection } = wrtcPkg as typeof wrtcPkg & {
  RTCPeerConnection: typeof globalThis.RTCPeerConnection;
};
type RTCDataChannel = globalThis.RTCDataChannel;

export type JsonRpcFrame = Record<string, unknown>;

export interface TetherTransport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JsonRpcFrame) => void;
  start(): Promise<void>;
  send(message: JsonRpcFrame): Promise<void>;
  close(): Promise<void>;
}

interface SignalingFrame {
  type: string;
  room?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
}

class SignalingClient {
  private ws: WebSocket;
  private connected = false;
  private messageQueue: SignalingFrame[] = [];

  constructor(
    private url: string,
    private roomId: string,
    private onMessage: (msg: SignalingFrame) => void,
    private onConnect?: () => void,
  ) {
    this.ws = new WebSocket(this.url);
    this.ws.on("open", () => {
      console.error(`[signaling] connected to ${this.url}`);
      this.connected = true;
      this.ws.send(JSON.stringify({ type: "join", room: this.roomId }));
      for (const msg of this.messageQueue) {
        this.ws.send(JSON.stringify({ ...msg, room: this.roomId }));
      }
      this.messageQueue = [];
      this.onConnect?.();
    });

    this.ws.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString()) as SignalingFrame;
        if (msg.room === this.roomId) {
          this.onMessage(msg);
        }
      } catch {
        // Ignore parse errors — the relay can echo non-JSON probes.
      }
    });

    this.ws.on("error", (err) => {
      console.error(`[signaling] error: ${err.message}`);
    });
  }

  send(msg: SignalingFrame): void {
    if (this.connected) {
      this.ws.send(JSON.stringify({ ...msg, room: this.roomId }));
    } else {
      this.messageQueue.push(msg);
    }
  }

  close(): void {
    this.ws.close();
  }
}

export class WebRTCServerTransport implements TetherTransport {
  public onclose?: () => void;
  public onerror?: (error: Error) => void;
  public onmessage?: (message: JsonRpcFrame) => void;

  private pc: RTCPeerConnection;
  private dc?: RTCDataChannel;
  private signaling: SignalingClient;
  private started = false;

  constructor(
    private roomId: string,
    private signalingUrl: string = "ws://localhost:4445",
  ) {
    this.pc = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
    });

    this.signaling = new SignalingClient(
      this.signalingUrl,
      this.roomId,
      (msg) => void this.handleSignalingMessage(msg),
    );

    this.wirePc();
  }

  private wirePc(): void {
    this.pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.signaling.send({
          type: "candidate",
          candidate: event.candidate.toJSON(),
        });
      }
    };
    // Do NOT close the signaling on PC state changes — we want to survive
    // peer reconnects without rejoining the room.
    this.pc.onconnectionstatechange = () => {
      console.error(`[webrtc-server] pc state: ${this.pc.connectionState}`);
    };
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    this.dc = this.pc.createDataChannel("mcp");
    this.setupDataChannel(this.dc);
    console.error("[webrtc-server] data channel created — waiting for peers");
  }

  private async handleSignalingMessage(msg: SignalingFrame): Promise<void> {
    try {
      if (msg.type === "answer" && msg.answer) {
        await this.pc.setRemoteDescription(msg.answer);
      } else if (msg.type === "candidate" && msg.candidate) {
        await this.pc.addIceCandidate(msg.candidate);
      } else if (msg.type === "peer_joined") {
        console.error("[webrtc-server] peer_joined — fresh handshake");

        try {
          this.dc?.close();
          this.pc.close();
        } catch {
          // Cleanup of old PC; not fatal.
        }

        this.pc = new RTCPeerConnection({
          iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
        });
        this.wirePc();

        this.dc = this.pc.createDataChannel("mcp");
        this.setupDataChannel(this.dc);

        const offer = await this.pc.createOffer();
        await this.pc.setLocalDescription(offer);
        this.signaling.send({ type: "offer", offer: this.pc.localDescription });
      }
    } catch (e) {
      const err = e as Error;
      console.error(`[webrtc-server] signaling error: ${err.message}`);
      this.onerror?.(err);
    }
  }

  private setupDataChannel(dc: RTCDataChannel): void {
    dc.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data.toString()) as JsonRpcFrame;
        this.onmessage?.(parsed);
      } catch (e) {
        this.onerror?.(e as Error);
      }
    };
    dc.onopen = () => {
      console.error("[webrtc-server] data channel open");
    };
    dc.onclose = () => {
      console.error("[webrtc-server] data channel closed");
      // Stay alive for the next peer_joined.
    };
    dc.onerror = (event) => {
      const err = (event as unknown as { error?: Error }).error;
      console.error(`[webrtc-server] data channel error: ${err?.message ?? "unknown"}`);
    };
  }

  async send(message: JsonRpcFrame): Promise<void> {
    if (this.dc?.readyState === "open") {
      this.dc.send(JSON.stringify(message));
    } else {
      throw new Error("DataChannel is not open");
    }
  }

  async close(): Promise<void> {
    try {
      this.dc?.close();
      this.pc.close();
      this.signaling.close();
    } finally {
      this.onclose?.();
    }
  }
}
