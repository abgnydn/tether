// SPDX-License-Identifier: Apache-2.0

/**
 * SessionsSupervisor — owns the lifecycle of spawned Claude Code sessions
 * and the temple subprocesses (relay + loop).
 *
 * Why a supervisor:
 *   - `spawn_session` returns a PID, but the PID is the kid the user can
 *     `send_to_session` and `kill_session` against later. We need a place
 *     to remember which PIDs we own (vs the dozens of `claudectl --json`
 *     reports for the user's own sessions) and where their fifo/meta files
 *     live.
 *   - `summon_temple` is idempotent — we need to know whether the relay
 *     and the loop are already up. PID files at
 *     `~/.markview-brain/run/temple-{relay,loop}.pid` are the source of
 *     truth so a server restart doesn't double-spawn.
 *   - On clean shutdown the supervisor SIGTERMs every PID it owns; on a
 *     crash the PID files survive and the next boot reattaches.
 *
 * Layout under ~/.markview-brain/:
 *   sessions/<pid>/
 *     meta.json         { cwd, initialPrompt, started_at, fifo_path }
 *     <pid>.fifo        named-pipe for send_to_session writes
 *   run/
 *     temple-relay.pid  current relay PID (deleted on clean shutdown)
 *     temple-loop.pid   current loop PID
 *   logs/
 *     temple-relay.log  stdout+stderr tee of the relay
 *     temple-loop.log   stdout+stderr tee of the loop
 *
 * The supervisor is a singleton — a module-scope instance is fine since
 * the MCP process is one-per-user. Tests inject their own via the same
 * constructor.
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const HOME = os.homedir();
const STATE_ROOT = path.join(HOME, ".markview-brain");
const SESSIONS_DIR = path.join(STATE_ROOT, "sessions");
const RUN_DIR = path.join(STATE_ROOT, "run");
const LOGS_DIR = path.join(STATE_ROOT, "logs");

export interface SessionMeta {
  pid: number;
  cwd: string;
  initialPrompt?: string;
  started_at: string;
  fifo_path: string;
}

export interface TempleStatus {
  relayPid: number | null;
  loopPid: number | null;
  relayUp: boolean;
  loopUp: boolean;
}

export interface SessionsSupervisorOptions {
  /** Override for tests — defaults to node from PATH. */
  nodeBin?: string;
  /** Override the relay script path (tests only). */
  relayScript?: string;
  /** Override the temple-loop script path (tests only). */
  loopScript?: string;
  /** Inject a custom spawner for tests. */
  spawnFn?: typeof spawn;
}

export class SessionsSupervisor {
  private sessions = new Map<number, SessionMeta>();
  private nodeBin: string;
  private relayScript: string;
  private loopScript: string;
  private spawnFn: typeof spawn;
  private stopped = false;

  constructor(opts: SessionsSupervisorOptions = {}) {
    this.nodeBin = opts.nodeBin ?? "node";
    this.relayScript =
      opts.relayScript ??
      path.join(HOME, "Downloads", "html-in-canvas", "server", "ora-relay.mjs");
    this.loopScript =
      opts.loopScript ??
      path.join(HOME, "Downloads", "html-in-canvas", "server", "claude-temple-loop.mjs");
    this.spawnFn = opts.spawnFn ?? spawn;

    // Ensure dirs exist on construction. Cheap and idempotent.
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    fs.mkdirSync(RUN_DIR, { recursive: true });
    fs.mkdirSync(LOGS_DIR, { recursive: true });
  }

  // -------------------------------------------------------------------------
  // Spawned-session bookkeeping
  // -------------------------------------------------------------------------

  /**
   * Register a freshly spawned session. Creates the meta dir + meta.json +
   * a FIFO under the session dir. The FIFO is created lazily — on macOS the
   * `mkfifo` binary is in coreutils-or-system; we shell out via Bun.spawnSync
   * if available, else fall back to a regular file (send_to_session will
   * append to it and the wrapper polls).
   */
  registerSession(meta: Omit<SessionMeta, "fifo_path" | "started_at">): SessionMeta {
    const sessionDir = path.join(SESSIONS_DIR, String(meta.pid));
    fs.mkdirSync(sessionDir, { recursive: true });
    const fifoPath = path.join(sessionDir, `${meta.pid}.fifo`);
    if (!fs.existsSync(fifoPath)) {
      try {
        // Bun has Bun.spawnSync; fall back to child_process.spawnSync via require.
        const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
        const res = spawnSync("mkfifo", [fifoPath]);
        if (res.status !== 0 && !fs.existsSync(fifoPath)) {
          // Fallback: empty regular file.
          fs.writeFileSync(fifoPath, "");
        }
      } catch {
        fs.writeFileSync(fifoPath, "");
      }
    }
    const full: SessionMeta = {
      pid: meta.pid,
      cwd: meta.cwd,
      initialPrompt: meta.initialPrompt,
      started_at: new Date().toISOString(),
      fifo_path: fifoPath,
    };
    fs.writeFileSync(path.join(sessionDir, "meta.json"), JSON.stringify(full, null, 2));
    this.sessions.set(meta.pid, full);
    return full;
  }

  getSession(pid: number): SessionMeta | undefined {
    if (this.sessions.has(pid)) return this.sessions.get(pid);
    // Fall back to disk in case we restarted between spawn and lookup.
    const metaPath = path.join(SESSIONS_DIR, String(pid), "meta.json");
    if (fs.existsSync(metaPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as SessionMeta;
        this.sessions.set(pid, raw);
        return raw;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  forgetSession(pid: number): void {
    this.sessions.delete(pid);
    const sessionDir = path.join(SESSIONS_DIR, String(pid));
    try {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  }

  trackedPids(): number[] {
    return Array.from(this.sessions.keys());
  }

  // -------------------------------------------------------------------------
  // Temple supervision
  // -------------------------------------------------------------------------

  private relayPidFile = path.join(RUN_DIR, "temple-relay.pid");
  private loopPidFile = path.join(RUN_DIR, "temple-loop.pid");
  private relayLogPath = path.join(LOGS_DIR, "temple-relay.log");
  private loopLogPath = path.join(LOGS_DIR, "temple-loop.log");

  templeStatus(): TempleStatus {
    const relayPid = readPidFile(this.relayPidFile);
    const loopPid = readPidFile(this.loopPidFile);
    return {
      relayPid,
      loopPid,
      relayUp: relayPid !== null && pidAlive(relayPid),
      loopUp: loopPid !== null && pidAlive(loopPid),
    };
  }

  /**
   * Idempotent spawn. If both PIDs are alive, no-op and return the current
   * status. If one is missing, spawn just that one. Returns the post-spawn
   * status.
   */
  async summonTemple(): Promise<TempleStatus> {
    const before = this.templeStatus();

    if (!before.relayUp) {
      // Stale pid file? Clean it and respawn.
      if (fs.existsSync(this.relayPidFile)) {
        try { fs.unlinkSync(this.relayPidFile); } catch { /* ignore */ }
      }
      if (fs.existsSync(this.relayScript)) {
        const pid = this.spawnDetached(this.relayScript, this.relayLogPath);
        if (pid !== null) fs.writeFileSync(this.relayPidFile, String(pid));
      }
    }
    if (!before.loopUp) {
      if (fs.existsSync(this.loopPidFile)) {
        try { fs.unlinkSync(this.loopPidFile); } catch { /* ignore */ }
      }
      if (fs.existsSync(this.loopScript)) {
        const pid = this.spawnDetached(this.loopScript, this.loopLogPath);
        if (pid !== null) fs.writeFileSync(this.loopPidFile, String(pid));
      }
    }

    return this.templeStatus();
  }

  /**
   * Idempotent dismiss. SIGTERM both, escalate to SIGKILL after 2s. No-op if
   * already down. PID files are removed.
   */
  async dismissTemple(): Promise<TempleStatus> {
    const before = this.templeStatus();
    const targets: number[] = [];
    if (before.relayPid !== null && before.relayUp) targets.push(before.relayPid);
    if (before.loopPid !== null && before.loopUp) targets.push(before.loopPid);

    for (const pid of targets) {
      try { process.kill(pid, "SIGTERM"); } catch { /* gone */ }
    }
    // Escalation pass after 2s
    await sleep(2000);
    for (const pid of targets) {
      if (pidAlive(pid)) {
        try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
      }
    }
    for (const pf of [this.relayPidFile, this.loopPidFile]) {
      if (fs.existsSync(pf)) {
        try { fs.unlinkSync(pf); } catch { /* ignore */ }
      }
    }
    return this.templeStatus();
  }

  /**
   * Spawn a detached `node <script>` and tee stdout+stderr to a log file.
   * Returns the child PID, or null on failure. The child is detached + unref'd
   * so it survives the supervisor's parent if needed; the supervisor stops
   * tracking it via the PID file mechanism.
   */
  private spawnDetached(script: string, logPath: string): number | null {
    try {
      const out = fs.openSync(logPath, "a");
      const err = fs.openSync(logPath, "a");
      const child = this.spawnFn(this.nodeBin, [script], {
        detached: true,
        stdio: ["ignore", out, err],
        cwd: path.dirname(script),
      });
      child.unref();
      return child.pid ?? null;
    } catch (e) {
      console.error(`[supervisor] spawn failed for ${script}: ${(e as Error).message}`);
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Shutdown
  // -------------------------------------------------------------------------

  /**
   * Send SIGTERM to every tracked spawned session. Temple subprocesses are
   * intentionally NOT killed — they are user-summoned and may legitimately
   * outlive this MCP process. Use dismissTemple() for those.
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const pid of this.sessions.keys()) {
      try { process.kill(pid, "SIGTERM"); } catch { /* ignore */ }
    }
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

export function readPidFile(p: string): number | null {
  if (!fs.existsSync(p)) return null;
  try {
    const raw = fs.readFileSync(p, "utf-8").trim();
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function pidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    // Signal 0 is the standard "is this PID alive" probe — sends nothing,
    // just checks permissions and existence. Throws ESRCH if dead.
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // EPERM means the PID exists but we don't own it — counts as "alive".
    return code === "EPERM";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export const STATE_PATHS = {
  SESSIONS_DIR,
  RUN_DIR,
  LOGS_DIR,
};
