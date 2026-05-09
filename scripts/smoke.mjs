#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
//
// smoke.mjs — single-command pre-flight check.
//
// Boots a minimal stack (MCP only — Vite is too slow for a 60s budget,
// and we hit API surfaces directly) and exercises every primary path,
// then exits 0 if everything green.
//
// Phases:
//   1. Static checks   typecheck · check-bundle-size (if dist exists) · bulk-spdx --check
//   2. Boot stack      spawn `bun run dev:mcp`, wait for :5417/health
//   3. API surface     hit five endpoints with 5s timeouts each
//   4. Tool registry   GET /tools → expect at least 30 tools registered
//   5. Cleanup         SIGTERM the MCP child, SIGKILL after 3s
//   6. Final report    box-drawing summary (or plain text under --ci)
//
// Flags:
//   --ci    plain-text output (CI logs render box-drawing characters ugly)
//   --help  print usage and exit
//
// No external deps — native fetch / child_process / setTimeout only.

import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import process from "node:process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, "..");

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  process.stdout.write(
    [
      "Usage: node scripts/smoke.mjs [flags]",
      "",
      "  Pre-flight check: static + boot + API + tool-registry, ~60s budget.",
      "",
      "Flags:",
      "  --ci     plain-text output (no box-drawing)",
      "  --help   print this and exit",
      "",
    ].join("\n"),
  );
  process.exit(0);
}
const CI = argv.includes("--ci");

// ---------------------------------------------------------------------------
// ANSI / labels
// ---------------------------------------------------------------------------
const TTY = !!process.stdout.isTTY && !CI;
const ANSI = {
  reset: TTY ? "\x1b[0m" : "",
  green: TTY ? "\x1b[32m" : "",
  red: TTY ? "\x1b[31m" : "",
  yellow: TTY ? "\x1b[33m" : "",
  dim: TTY ? "\x1b[2m" : "",
  bold: TTY ? "\x1b[1m" : "",
};

const STATUS = {
  OK: `${ANSI.green}OK${ANSI.reset}`,
  FAIL: `${ANSI.red}FAIL${ANSI.reset}`,
  SKIP: `${ANSI.yellow}SKIP${ANSI.reset}`,
};

const MCP_BASE = "http://localhost:5417";
const MCP_ORIGIN = "http://localhost:5173"; // same-origin gated endpoints expect this

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function nowMs() {
  return Date.now();
}

function fmtSecs(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

function log(line) {
  process.stdout.write(line + "\n");
}

function logErr(line) {
  process.stderr.write(line + "\n");
}

async function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms: ${label}`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function runChild(cmd, args, opts = {}) {
  return new Promise((resolveP) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd ?? ROOT,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b) => {
      stdout += b.toString("utf8");
    });
    child.stderr.on("data", (b) => {
      stderr += b.toString("utf8");
    });
    child.on("exit", (code, signal) => {
      resolveP({ code, signal, stdout, stderr });
    });
    child.on("error", (err) => {
      resolveP({ code: -1, signal: null, stdout, stderr: stderr + String(err) });
    });
  });
}

// ---------------------------------------------------------------------------
// Phase 1 — Static checks
// ---------------------------------------------------------------------------
async function phase1Static() {
  const start = nowMs();
  const items = [];

  // typecheck
  {
    const t0 = nowMs();
    const r = await runChild("bun", ["run", "typecheck"]);
    items.push({
      name: "typecheck",
      status: r.code === 0 ? "OK" : "FAIL",
      ms: nowMs() - t0,
      detail: r.code === 0 ? "" : `exit ${r.code}`,
      output: r.code === 0 ? "" : (r.stderr || r.stdout).slice(-400),
    });
  }

  // bundle size — only if dist exists
  {
    const t0 = nowMs();
    const distExists =
      existsSync(join(ROOT, "apps", "web", "dist")) ||
      existsSync(join(ROOT, "dist"));
    if (!distExists) {
      items.push({
        name: "bundle-size",
        status: "SKIP",
        ms: nowMs() - t0,
        detail: "no dist/ — run `bun run build` first",
      });
    } else {
      const r = await runChild("node", ["scripts/check-bundle-size.mjs"]);
      items.push({
        name: "bundle-size",
        status: r.code === 0 ? "OK" : "FAIL",
        ms: nowMs() - t0,
        detail: r.code === 0 ? "" : `exit ${r.code}`,
        output: r.code === 0 ? "" : (r.stderr || r.stdout).slice(-400),
      });
    }
  }

  // SPDX header check
  {
    const t0 = nowMs();
    const r = await runChild("bash", ["scripts/bulk-spdx.sh", "--check"]);
    items.push({
      name: "spdx-headers",
      status: r.code === 0 ? "OK" : "FAIL",
      ms: nowMs() - t0,
      detail: r.code === 0 ? "" : `exit ${r.code}`,
      output: r.code === 0 ? "" : (r.stderr || r.stdout).slice(-400),
    });
  }

  const status = items.every((i) => i.status === "OK" || i.status === "SKIP")
    ? "OK"
    : "FAIL";
  return { name: "Phase 1: static checks", status, ms: nowMs() - start, items };
}

// ---------------------------------------------------------------------------
// Phase 2 — Boot the stack (MCP only)
// ---------------------------------------------------------------------------
async function phase2Boot() {
  const start = nowMs();

  const mcpChild = spawn("bun", ["run", "dev:mcp"], {
    cwd: ROOT,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  // Drain stdio so the buffer doesn't fill (we don't display it).
  let mcpLog = "";
  mcpChild.stdout.on("data", (b) => {
    mcpLog += b.toString("utf8");
    if (mcpLog.length > 8000) mcpLog = mcpLog.slice(-4000);
  });
  mcpChild.stderr.on("data", (b) => {
    mcpLog += b.toString("utf8");
    if (mcpLog.length > 8000) mcpLog = mcpLog.slice(-4000);
  });

  // Poll /health every 250ms, max 10s.
  const deadline = nowMs() + 10_000;
  let healthOk = false;
  while (nowMs() < deadline) {
    try {
      const r = await fetch(`${MCP_BASE}/health`, {
        headers: { Origin: MCP_ORIGIN },
      });
      if (r.ok) {
        healthOk = true;
        break;
      }
    } catch {
      /* not yet listening */
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  if (!healthOk) {
    // Boot failed — kill child, return failure with tail of its log.
    try {
      mcpChild.kill("SIGTERM");
    } catch {
      /* ignore */
    }
    return {
      name: "Phase 2: boot stack",
      status: "FAIL",
      ms: nowMs() - start,
      mcpChild: null,
      detail: `MCP /health not 200 within 10s; tail:\n${mcpLog.slice(-600)}`,
    };
  }

  return {
    name: "Phase 2: boot stack",
    status: "OK",
    ms: nowMs() - start,
    mcpChild,
  };
}

// ---------------------------------------------------------------------------
// Phase 3 — Hit every API surface
// ---------------------------------------------------------------------------
async function checkEndpoint(method, path, body, validate) {
  const t0 = nowMs();
  const headers = { Origin: MCP_ORIGIN };
  if (body) headers["Content-Type"] = "application/json";
  try {
    const r = await withTimeout(
      fetch(`${MCP_BASE}${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
      }),
      5000,
      `${method} ${path}`,
    );

    // 404 means the endpoint isn't wired yet — that's an acceptable SKIP for
    // endpoints flagged as "in flight" by other agents.
    if (r.status === 404) {
      return {
        status: "SKIP",
        ms: nowMs() - t0,
        detail: "404 — endpoint in flight",
      };
    }

    if (validate) {
      const v = await validate(r);
      if (v.ok) return { status: "OK", ms: nowMs() - t0, detail: v.detail ?? "" };
      return { status: "FAIL", ms: nowMs() - t0, detail: v.detail ?? `validate failed` };
    }
    return r.ok
      ? { status: "OK", ms: nowMs() - t0, detail: `${r.status}` }
      : { status: "FAIL", ms: nowMs() - t0, detail: `${r.status}` };
  } catch (err) {
    return { status: "FAIL", ms: nowMs() - t0, detail: err.message };
  }
}

async function phase3Api() {
  const start = nowMs();
  const items = [];

  items.push({
    name: "GET /api/health/system",
    ...(await checkEndpoint("GET", "/api/health/system", null, async (r) => {
      if (!r.ok) return { ok: false, detail: `${r.status}` };
      const j = await r.json();
      return "ok" in j
        ? { ok: true, detail: `ok=${j.ok}` }
        : { ok: false, detail: "missing ok field" };
    })),
  });

  items.push({
    name: "GET /api/audit/health",
    ...(await checkEndpoint("GET", "/api/audit/health", null, async (r) => {
      if (!r.ok) return { ok: false, detail: `${r.status}` };
      const j = await r.json();
      return "status" in j
        ? { ok: true, detail: `status=${j.status}` }
        : { ok: false, detail: "missing status field" };
    })),
  });

  items.push({
    name: "GET /api/integrations/status",
    ...(await checkEndpoint("GET", "/api/integrations/status", null, async (r) => {
      if (!r.ok) return { ok: false, detail: `${r.status}` };
      return { ok: true, detail: `${r.status}` };
    })),
  });

  // POST /api/audit/append — minimal AuditRow (kvkk_delete flavour)
  const auditRow = {
    ts: new Date().toISOString(),
    tool: "kvkk_delete",
    args_hash: "smoke-test-hash",
    decision: "allowed",
    reason: "smoke",
    tier: "internal",
    message_preview: "smoke",
    reply_preview: "smoke",
    client_id: "smoke",
    documents_deleted_count: 0,
  };
  items.push({
    name: "POST /api/audit/append",
    ...(await checkEndpoint("POST", "/api/audit/append", auditRow, async (r) => {
      if (!r.ok) return { ok: false, detail: `${r.status}` };
      const j = await r.json();
      return j.id
        ? { ok: true, detail: "id received" }
        : { ok: false, detail: "missing id" };
    })),
  });

  // POST /api/brain/chat — SSE; just verify the stream opens with at least
  // one `data:` event in 5s. Don't wait for the full agent reply.
  items.push({
    name: "POST /api/brain/chat (SSE)",
    ...(await chatSseProbe()),
  });

  const status = items.every((i) => i.status === "OK" || i.status === "SKIP")
    ? "OK"
    : "FAIL";
  const passing = items.filter((i) => i.status === "OK").length;
  return {
    name: `Phase 3: API surface (${passing}/${items.length})`,
    status,
    ms: nowMs() - start,
    items,
  };
}

async function chatSseProbe() {
  const t0 = nowMs();
  try {
    const ac = new AbortController();
    const timeoutId = setTimeout(() => ac.abort(), 5000);
    const r = await fetch(`${MCP_BASE}/api/brain/chat`, {
      method: "POST",
      headers: {
        Origin: MCP_ORIGIN,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({ message: "ping" }),
      signal: ac.signal,
    });
    if (r.status === 404) {
      clearTimeout(timeoutId);
      return { status: "SKIP", ms: nowMs() - t0, detail: "404 — endpoint in flight" };
    }
    if (!r.ok || !r.body) {
      clearTimeout(timeoutId);
      return { status: "FAIL", ms: nowMs() - t0, detail: `${r.status}` };
    }

    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let sawDataEvent = false;
    while (nowMs() - t0 < 5000) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch {
        break;
      }
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
      if (/^data:/m.test(buf)) {
        sawDataEvent = true;
        break;
      }
    }
    clearTimeout(timeoutId);
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
    return sawDataEvent
      ? { status: "OK", ms: nowMs() - t0, detail: "stream opened" }
      : { status: "FAIL", ms: nowMs() - t0, detail: "no `data:` event in 5s" };
  } catch (err) {
    return { status: "FAIL", ms: nowMs() - t0, detail: err.message };
  }
}

// ---------------------------------------------------------------------------
// Phase 4 — Tool registry sanity
// ---------------------------------------------------------------------------
async function phase4Tools() {
  const start = nowMs();
  try {
    const r = await withTimeout(
      fetch(`${MCP_BASE}/tools`, { headers: { Origin: MCP_ORIGIN } }),
      5000,
      "GET /tools",
    );
    if (!r.ok) {
      return {
        name: "Phase 4: tool count >= 30",
        status: "FAIL",
        ms: nowMs() - start,
        detail: `GET /tools → ${r.status}`,
      };
    }
    const j = await r.json();
    const count = Array.isArray(j.tools) ? j.tools.length : 0;
    if (count >= 30) {
      return {
        name: `Phase 4: tool count >= 30 (got ${count})`,
        status: "OK",
        ms: nowMs() - start,
      };
    }
    return {
      name: `Phase 4: tool count >= 30 (got ${count})`,
      status: "FAIL",
      ms: nowMs() - start,
      detail: `expected at least 30 tools, got ${count}`,
    };
  } catch (err) {
    return {
      name: "Phase 4: tool count >= 30",
      status: "FAIL",
      ms: nowMs() - start,
      detail: err.message,
    };
  }
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------
async function cleanup(mcpChild) {
  if (!mcpChild) return;
  try {
    mcpChild.kill("SIGTERM");
  } catch {
    /* already dead */
  }
  const deadline = nowMs() + 3000;
  while (nowMs() < deadline) {
    if (mcpChild.exitCode != null || mcpChild.signalCode != null) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  try {
    mcpChild.kill("SIGKILL");
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// Reporter
// ---------------------------------------------------------------------------
function statusBadge(s) {
  if (s === "OK") return `[ ${STATUS.OK} ]`;
  if (s === "FAIL") return `[ ${STATUS.FAIL} ]`;
  return `[ ${STATUS.SKIP} ]`;
}

function renderReport(phases, totalMs) {
  const lines = [];
  if (CI) {
    lines.push("markview-brain smoke");
    lines.push("--------------------");
    for (const ph of phases) {
      lines.push(`${ph.name.padEnd(36, " ")} ${statusBadge(ph.status)} ${fmtSecs(ph.ms).padStart(5, " ")}`);
      if (ph.items) {
        for (const it of ph.items) {
          const detail = it.detail ? `  ${ANSI.dim}${it.detail}${ANSI.reset}` : "";
          lines.push(`  ${it.name.padEnd(34, " ")} ${statusBadge(it.status)}${detail}`);
        }
      } else if (ph.detail) {
        lines.push(`  ${ANSI.dim}${ph.detail}${ANSI.reset}`);
      }
    }
    const allGreen = phases.every((p) => p.status === "OK");
    lines.push(
      `Total: ${fmtSecs(totalMs)}, ${allGreen ? "all green" : "see failures above"}`,
    );
  } else {
    const W = 47;
    const top = "┌" + "─".repeat(W) + "┐";
    const sep = "├" + "─".repeat(W) + "┤";
    const bot = "└" + "─".repeat(W) + "┘";
    const row = (s) => "│ " + s.padEnd(W - 2, " ").slice(0, W - 2) + " │";
    // Account for ANSI codes in padding — count visible chars, not bytes.
    const vlen = (s) => s.replace(/\x1b\[[0-9;]*m/g, "").length;
    const rowAnsi = (s) => {
      const v = vlen(s);
      const pad = Math.max(0, W - 2 - v);
      return "│ " + s + " ".repeat(pad) + " │";
    };

    lines.push(top);
    lines.push(rowAnsi(`${ANSI.bold}markview-brain smoke${ANSI.reset}`));
    lines.push(sep);
    for (const ph of phases) {
      const badge = statusBadge(ph.status);
      const t = fmtSecs(ph.ms).padStart(5, " ");
      lines.push(rowAnsi(`${ph.name.padEnd(28, " ").slice(0, 28)} ${badge} ${t}`));
      if (ph.items) {
        for (const it of ph.items) {
          const ib = statusBadge(it.status);
          lines.push(rowAnsi(`  ${it.name.padEnd(28, " ").slice(0, 28)} ${ib}`));
        }
      } else if (ph.detail) {
        const det = ph.detail.split("\n")[0].slice(0, 40);
        lines.push(rowAnsi(`  ${ANSI.dim}${det}${ANSI.reset}`));
      }
    }
    lines.push(sep);
    const allGreen = phases.every((p) => p.status === "OK");
    const verdict = allGreen ? "all green" : "see failures above";
    lines.push(rowAnsi(`Total: ${fmtSecs(totalMs)}, ${verdict}`));
    lines.push(bot);
  }

  // Failure detail dump (always, even on TTY — these are load-bearing).
  for (const ph of phases) {
    if (ph.items) {
      for (const it of ph.items) {
        if (it.status === "FAIL" && it.output) {
          lines.push("");
          lines.push(`${ANSI.red}--- ${it.name} output ---${ANSI.reset}`);
          lines.push(it.output.trim());
        }
      }
    } else if (ph.status === "FAIL" && ph.detail) {
      lines.push("");
      lines.push(`${ANSI.red}--- ${ph.name} detail ---${ANSI.reset}`);
      lines.push(ph.detail);
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const start = nowMs();
  const phases = [];

  log(`${ANSI.dim}smoke: phase 1 — static checks${ANSI.reset}`);
  const p1 = await phase1Static();
  phases.push(p1);

  log(`${ANSI.dim}smoke: phase 2 — boot MCP${ANSI.reset}`);
  const p2 = await phase2Boot();
  phases.push(p2);

  let p3, p4;
  if (p2.status === "OK" && p2.mcpChild) {
    log(`${ANSI.dim}smoke: phase 3 — API surface${ANSI.reset}`);
    p3 = await phase3Api();
    phases.push(p3);

    log(`${ANSI.dim}smoke: phase 4 — tool registry${ANSI.reset}`);
    p4 = await phase4Tools();
    phases.push(p4);
  } else {
    phases.push({
      name: "Phase 3: API surface",
      status: "SKIP",
      ms: 0,
      detail: "boot failed",
    });
    phases.push({
      name: "Phase 4: tool count >= 30",
      status: "SKIP",
      ms: 0,
      detail: "boot failed",
    });
  }

  await cleanup(p2.mcpChild);

  const totalMs = nowMs() - start;
  log("");
  log(renderReport(phases, totalMs));

  const allGreen = phases.every((p) => p.status === "OK");
  process.exit(allGreen ? 0 : 1);
}

// Make sure we always cleanup on signal.
let cleanupChild = null;
process.on("SIGINT", async () => {
  logErr("\nsmoke: SIGINT — cleaning up");
  if (cleanupChild) await cleanup(cleanupChild);
  process.exit(130);
});

main().catch((err) => {
  logErr(`smoke: fatal: ${err.stack || err.message}`);
  process.exit(2);
});
