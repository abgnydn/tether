// SPDX-License-Identifier: Apache-2.0

/**
 * Smoke test: spawn the MCP server, connect a WS client, call list_documents
 * against `~/brain/`, assert at least one entry comes back and an audit row
 * was written.
 *
 * Run via: bun test
 */
import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const VAULT_PATH = process.env.VAULT_PATH ?? path.join(os.homedir(), "brain");
const PORT = 5418; // distinct from dev :5417 so smoke runs alongside dev
// v2 durable JSONL — Spawn 7 renamed `audit.log` → `audit.log.jsonl`.
const AUDIT_PATH = path.join(os.homedir(), ".markview-brain", "audit.log.jsonl");

let server: { kill: () => void } | null = null;

async function waitFor(url: string, timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      /* not ready yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not become healthy at ${url} within ${timeoutMs}ms`);
}

describe("mcp smoke", () => {
  beforeAll(async () => {
    if (!fs.existsSync(VAULT_PATH)) {
      console.warn(`[smoke] vault ${VAULT_PATH} missing — test will skip the assertion`);
    }
    const BunRef = (
      globalThis as unknown as {
        Bun?: { spawn: (cmd: string[], opts?: unknown) => { kill: () => void } };
      }
    ).Bun;
    if (!BunRef) throw new Error("Bun required for smoke test");
    const entry = path.resolve(import.meta.dir, "..", "src", "index.ts");
    // Use the same Bun executable we're running under so this works whether
    // bun is on PATH or invoked via a full path (e.g. `~/.bun/bin/bun`).
    const bunBin = process.execPath;
    server = BunRef.spawn([bunBin, "run", entry], {
      env: { ...process.env, PORT: String(PORT), VAULT_PATH },
      stdout: "ignore",
      stderr: "ignore",
    });
    await waitFor(`http://localhost:${PORT}/health`);
  });

  afterAll(() => {
    server?.kill();
  });

  it("/health returns ok", async () => {
    const r = await fetch(`http://localhost:${PORT}/health`);
    const body = (await r.json()) as { ok: boolean; tools: number };
    expect(body.ok).toBe(true);
    // OLD MarkView surface = 24: 13 read + 6 write + 5 analyze/export (this
    // stream brings the count from 19 → 24). The current `index.ts` also
    // registers 7 sessions/temple/Bash tools owned by a parallel stream, so
    // total surface is ≥ 24.
    expect(body.tools).toBeGreaterThanOrEqual(24);
  });

  it("WS list_documents returns at least one doc from ~/brain/", async () => {
    const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = (e) => reject(e);
    });

    // Skip the server-hello.
    await new Promise<void>((resolve) => {
      ws.onmessage = () => resolve();
    });

    // Initialize.
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }));
    await waitForId(ws, 1);

    // tools/call list_documents.
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list_documents", arguments: { limit: 5 } },
      })
    );
    const reply = (await waitForId(ws, 2)) as {
      result?: { content?: Array<{ text: string }> };
      error?: unknown;
    };
    ws.close();

    if (!fs.existsSync(VAULT_PATH)) {
      // Vault missing — server should have refused to start. We only get here if it did start, which means /health passed → vault exists.
      return;
    }

    expect(reply.error).toBeUndefined();
    const text = reply.result?.content?.[0]?.text ?? "{}";
    const parsed = JSON.parse(text) as { totalFiles: number; documents: unknown[] };
    expect(parsed.totalFiles).toBeGreaterThan(0);
    expect(parsed.documents.length).toBeGreaterThan(0);
  });

  it("audit log has at least one row after a tool call", async () => {
    if (!fs.existsSync(AUDIT_PATH)) throw new Error(`audit log missing at ${AUDIT_PATH}`);
    const body = fs.readFileSync(AUDIT_PATH, "utf-8");
    const lines = body.trim().split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    const last = JSON.parse(lines[lines.length - 1] ?? "{}") as { tool: string; transport: string };
    expect(["list_documents", "get_document"].includes(last.tool) || last.tool.startsWith("get_") || last.tool === "list_documents").toBe(true);
    expect(["ws", "stdio"].includes(last.transport)).toBe(true);
  });
});

function waitForId(ws: WebSocket, id: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const onMsg = (ev: MessageEvent) => {
      try {
        const msg = JSON.parse(typeof ev.data === "string" ? ev.data : "") as { id?: number };
        if (msg.id === id) {
          ws.removeEventListener("message", onMsg);
          resolve(msg);
        }
      } catch (err) {
        reject(err);
      }
    };
    ws.addEventListener("message", onMsg);
  });
}
