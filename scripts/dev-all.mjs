#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
//
// dev-all.mjs — single-command parallel dev environment.
//
// Spawns three children with prefixed/coloured line-by-line output:
//
//   [web   ] cyan      bun run dev          (Vite SPA on :5173)
//   [mcp   ] magenta   bun run dev:mcp      (Hono MCP on :5417)
//   [audit ] yellow    tail -F audit log    (~/.markview-brain/audit.log.jsonl)
//
// Audit lines are JSON-pretty-printed when parseable; otherwise raw.
// Ctrl+C tears all three down gracefully (SIGTERM, then SIGKILL after 5s).
// Unexpected exits prompt for restart of just that child (R = respawn).
//
// Flags:
//   --quiet     drop the audit-tail child (just SPA + MCP)
//   --no-mcp    drop the MCP child (just SPA + audit)
//   --help      print usage and exit
//
// No external deps — native `child_process` + raw ANSI codes only.

import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, closeSync, openSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import process from "node:process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, "..");

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  printUsage();
  process.exit(0);
}
const QUIET = argv.includes("--quiet");
const NO_MCP = argv.includes("--no-mcp");

function printUsage() {
  process.stdout.write(
    [
      "Usage: node scripts/dev-all.mjs [flags]",
      "",
      "  Spawns the SPA + MCP + audit-tail in one terminal with prefixed,",
      "  colour-coded output. Ctrl+C tears all children down cleanly.",
      "",
      "Flags:",
      "  --quiet     drop the audit-tail child (just SPA + MCP)",
      "  --no-mcp    drop the MCP child (just SPA + audit)",
      "  --help      print this and exit",
      "",
    ].join("\n"),
  );
}

// ---------------------------------------------------------------------------
// ANSI / TTY
// ---------------------------------------------------------------------------
const TTY = !!process.stdout.isTTY;
const ANSI = {
  reset: TTY ? "\x1b[0m" : "",
  cyan: TTY ? "\x1b[36m" : "",
  magenta: TTY ? "\x1b[35m" : "",
  yellow: TTY ? "\x1b[33m" : "",
  green: TTY ? "\x1b[32m" : "",
  red: TTY ? "\x1b[31m" : "",
  dim: TTY ? "\x1b[2m" : "",
  bold: TTY ? "\x1b[1m" : "",
};

const LABEL_WIDTH = 6; // "web   " / "mcp   " / "audit "

function tsNow() {
  const d = new Date();
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

function paint(color, label, line) {
  const padded = label.padEnd(LABEL_WIDTH, " ");
  return `${color}[${padded}]${ANSI.reset} ${ANSI.dim}${tsNow()}${ANSI.reset}  ${line}`;
}

function emit(color, label, line) {
  process.stdout.write(paint(color, label, line) + "\n");
}

function emitMeta(line) {
  process.stdout.write(`${ANSI.bold}[dev:all]${ANSI.reset} ${line}\n`);
}

// ---------------------------------------------------------------------------
// Audit pretty-print
// ---------------------------------------------------------------------------
function prettyAudit(line) {
  // Best-effort parse — partial lines (during rotation) fall through.
  if (!line.startsWith("{")) return line;
  let j;
  try {
    j = JSON.parse(line);
  } catch {
    return line;
  }
  const ts = (j.ts ?? "").toString().slice(11, 19) || "??:??:??";
  const tool = (j.tool ?? "?").toString();
  const decision = (j.decision ?? "?").toString();
  const dur = j.duration_ms != null ? `${j.duration_ms}ms` : "—";
  const tier = j.tier ? `tier=${j.tier}` : "";
  const decColor =
    decision === "allow" ? ANSI.green : decision === "deny" ? ANSI.red : "";
  return `${ts}  ${tool}  ${decColor}${decision}${ANSI.reset}  ${dur}${tier ? "  " + ANSI.dim + tier + ANSI.reset : ""}`;
}

// ---------------------------------------------------------------------------
// Line splitter — child stdout/stderr → individual lines
// ---------------------------------------------------------------------------
function makeLineEmitter(onLine) {
  let buf = "";
  return (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).replace(/\r$/, "");
      buf = buf.slice(idx + 1);
      if (line.length > 0) onLine(line);
    }
  };
}

// ---------------------------------------------------------------------------
// Audit log path setup
// ---------------------------------------------------------------------------
const AUDIT_PATH = join(homedir(), ".markview-brain", "audit.log.jsonl");

function ensureAuditFile() {
  // `tail -F` errors on a missing file. Touch it so tail starts cleanly.
  // We do NOT write a sample row — that would pollute the forensic log.
  if (!existsSync(AUDIT_PATH)) {
    try {
      mkdirSync(dirname(AUDIT_PATH), { recursive: true });
    } catch {
      /* ignore — parent dir may already exist or be unwritable */
    }
    try {
      const fd = openSync(AUDIT_PATH, "a");
      closeSync(fd);
    } catch (err) {
      emitMeta(
        `${ANSI.yellow}warn${ANSI.reset} could not touch audit log at ${AUDIT_PATH}: ${err.message}`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Child-process supervisor
// ---------------------------------------------------------------------------
const children = new Map();

function spawnChild(name, color, cmd, args, opts = {}) {
  const child = spawn(cmd, args, {
    cwd: opts.cwd ?? ROOT,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const onLine = (line) => {
    if (name === "audit") {
      emit(color, name, prettyAudit(line));
    } else {
      emit(color, name, line);
    }
  };

  child.stdout.on("data", makeLineEmitter(onLine));
  child.stderr.on("data", makeLineEmitter(onLine));

  child.on("exit", (code, signal) => {
    const entry = children.get(name);
    if (!entry) return;
    entry.exitCode = code;
    entry.exitSignal = signal;
    entry.alive = false;
    if (entry.tearingDown) return;

    const expected =
      signal === "SIGTERM" || signal === "SIGKILL" || code === 0;
    if (!expected) {
      emitMeta(
        `${ANSI.red}${name} died${ANSI.reset} (code=${code} signal=${signal ?? "—"}). Press R to respawn, anything else exits.`,
      );
      promptRestart(name).then((shouldRestart) => {
        if (shouldRestart) {
          emitMeta(`respawning ${name}`);
          children.delete(name);
          spawnChild(name, color, cmd, args, opts);
        } else {
          emitMeta("teardown — child died and respawn declined");
          tearDownAll(1);
        }
      });
    }
  });

  children.set(name, {
    child,
    name,
    color,
    cmd,
    args,
    opts,
    alive: true,
    tearingDown: false,
    exitCode: null,
    exitSignal: null,
  });
  return child;
}

function promptRestart(_name) {
  return new Promise((resolveP) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      // Non-TTY (e.g. piped/CI) — don't prompt, just decline.
      resolveP(false);
      return;
    }
    const wasRaw = stdin.isRaw;
    stdin.setRawMode?.(true);
    stdin.resume();
    const onData = (buf) => {
      const ch = buf.toString("utf8");
      stdin.removeListener("data", onData);
      stdin.setRawMode?.(wasRaw);
      stdin.pause();
      resolveP(ch === "r" || ch === "R");
    };
    stdin.on("data", onData);
  });
}

// ---------------------------------------------------------------------------
// Teardown
// ---------------------------------------------------------------------------
let tearingDown = false;
function tearDownAll(exitCode = 0) {
  if (tearingDown) return;
  tearingDown = true;

  for (const entry of children.values()) {
    entry.tearingDown = true;
    if (entry.alive) {
      try {
        entry.child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
    }
  }

  // Wait up to 5s for graceful exit, then SIGKILL.
  const deadline = Date.now() + 5000;
  const tick = setInterval(() => {
    const stillAlive = [...children.values()].some((e) => e.alive);
    if (!stillAlive) {
      clearInterval(tick);
      finalReport(exitCode);
    } else if (Date.now() >= deadline) {
      clearInterval(tick);
      for (const entry of children.values()) {
        if (entry.alive) {
          try {
            entry.child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }
      }
      // Give SIGKILL a beat to land.
      setTimeout(() => finalReport(exitCode), 250);
    }
  }, 100);
}

function finalReport(exitCode) {
  const parts = [];
  for (const e of children.values()) {
    const code = e.exitCode != null ? `code=${e.exitCode}` : `signal=${e.exitSignal ?? "—"}`;
    parts.push(`${e.name}=${code}`);
  }
  emitMeta(`stopped (${parts.join(" ")})`);
  process.exit(exitCode);
}

process.on("SIGINT", () => {
  emitMeta("SIGINT — tearing down children");
  tearDownAll(0);
});
process.on("SIGTERM", () => {
  emitMeta("SIGTERM — tearing down children");
  tearDownAll(0);
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
emitMeta(
  `booting${QUIET ? " (--quiet)" : ""}${NO_MCP ? " (--no-mcp)" : ""} — Ctrl+C to stop`,
);

spawnChild("web", ANSI.cyan, "bun", ["run", "dev"]);

if (!NO_MCP) {
  spawnChild("mcp", ANSI.magenta, "bun", ["run", "dev:mcp"]);
}

if (!QUIET) {
  ensureAuditFile();
  spawnChild("audit", ANSI.yellow, "tail", ["-F", AUDIT_PATH]);
}
