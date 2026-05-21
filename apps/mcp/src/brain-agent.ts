// SPDX-License-Identifier: Apache-2.0

/**
 * BrainAgentSupervisor — persistent `claude -p` subprocess.
 *
 * Mirrors the pattern from
 * `~/Downloads/html-in-canvas/server/claude-temple-loop.mjs`. Two things that
 * file taught us:
 *
 *   1. The `ready` deadlock. `claude -p --input-format stream-json` does NOT
 *      emit `system/init` until you push the FIRST stdin message. If you gate
 *      `send()` on init-seen, you wait forever. Fix: use an `alive` flag set
 *      on `proc.spawn` (the OS-level event that fires the moment the binary
 *      starts), not on init. We follow that exactly.
 *
 *   2. Restart safety. On `proc.exit`, in-flight calls reject with a structured
 *      error so the SSE handler can emit `{type: 'error'}` to the browser
 *      EventSource. We respawn with exponential backoff (1s, 2s, 4s, 8s, 16s,
 *      capped 30s; reset on first successful turn).
 *
 * Public surface: `send(message): AsyncIterable<AgentEvent>`. The SSE handler
 * iterates this and pushes one `data: <json>\n\n` per event. Aborting the
 * iterator (via `for-await` break) cancels the in-flight turn — we kill the
 * subprocess; the supervisor restarts it on the next `send()` call.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import * as path from "node:path";
import * as os from "node:os";

import { loadPersona } from "./persona.ts";

// ---------------------------------------------------------------------------
// Public event surface
// ---------------------------------------------------------------------------

export type AgentEvent =
  | { type: "token"; text: string }
  | { type: "tool_use"; name: string; args: unknown }
  | { type: "tool_result"; name: string; result: unknown }
  | { type: "done"; reason: string }
  | { type: "error"; message: string }
  /**
   * Emitted by the supervisor when it DETECTS a mid-turn subprocess crash and
   * has already auto-respawned. Distinct from `error + recoverable: true`,
   * which means "your turn might still complete, retry": `agent_recovered`
   * means "your turn is definitively gone, the SPA should ask the user
   * whether to resend".
   *
   * Carries the user message that was lost, plus the wall-clock ISO timestamp
   * at which the crash was detected. The chat-sse layer forwards this verbatim
   * to the browser; the SPA renders a restoration banner.
   */
  | { type: "agent_recovered"; message: string; lostAt: string };

/**
 * Public event surface for the supervisor's pub/sub bus (separate from the
 * per-turn `send()` async iterator). Glaucus's `/api/brain/events` SSE route
 * subscribes here so live tool-use activity can pulse the orbit's doc nodes.
 *
 * The EventEmitter is a thin pass-through: every `tool_use` parsed from the
 * `claude -p` stream-json output is BOTH pushed onto the active turn's queue
 * (the existing path) AND emitted on this bus. Subscribers are observers
 * only — they cannot influence the turn.
 */
export interface ToolUsePulse {
  /** Tool name (e.g. `mcp__markview-brain__search_docs`). */
  tool: string;
  /** Best-effort doc ids extracted from the tool's args. Empty when the tool
   *  doesn't reference docs (e.g. `Bash`, `list_documents`). */
  docIds: string[];
  /** Pid of the live `claude -p` child that emitted the tool_use. */
  pid?: number;
  /** Wall-clock unix-ms when the supervisor saw the event. */
  ts: number;
}

export type SupervisorBusEvents = {
  tool_use: [ToolUsePulse];
};

/**
 * Per-doc summary kept by the supervisor's in-memory registry. Populated by
 * the same tool_use parse that fires the pub/sub bus, so the orbit's docs
 * layer has data to render even before the SPA opens an SSE connection.
 *
 * `sessions` is the unique, recent set of pids that touched the doc — capped
 * at MAX_SESSIONS_PER_DOC entries (most-recent first) so a runaway agent
 * can't grow the registry without bound.
 */
export interface DocSummary {
  id: string;
  title: string;
  /** Wall-clock unix-ms of the most recent activity in this doc. */
  lastTouched: number;
  /** Recent claude-session pids (as strings) that touched this doc. */
  sessions: string[];
}

/**
 * Per-session summary aggregated over the registry. `lastTouched` is the
 * max touch time across every doc this pid has touched; `title` is a
 * human-readable label derived from the pid (until claude-p exposes a
 * stable session label we can latch onto).
 */
export interface SessionSummary {
  id: string;
  title: string;
  lastTouched: number;
}

const MAX_SESSIONS_PER_DOC = 8;

export interface BrainAgentOptions {
  /** Path to the persona file. Defaults to `~/brain/agents/brain.md`. */
  personaPath?: string;
  /** cwd for the subprocess. Defaults to `~/brain`. */
  cwd?: string;
  /** Override the `claude` binary. Defaults to `claude` on PATH. */
  claudeBin?: string;
  /** Tools to allow on the subprocess. Defaults to spec list. */
  allowedTools?: string;
  /** Inject a custom spawner — used by the unit test to mock the binary. */
  spawnFn?: typeof spawn;
}

const DEFAULT_ALLOWED_TOOLS = "Read,Edit,Write,Bash,Glob,Grep,mcp__markview-brain__*";

// ---------------------------------------------------------------------------
// Stream-json message shapes (subset we actually consume)
// ---------------------------------------------------------------------------

interface StreamJsonAssistantContent {
  type?: string;
  text?: string;
  name?: string;
  input?: unknown;
  id?: string;
  tool_use_id?: string;
  content?: unknown;
}
interface StreamJsonMsg {
  type: string;
  subtype?: string;
  session_id?: string;
  message?: { role?: string; content?: StreamJsonAssistantContent[] };
  is_error?: boolean;
  result?: string;
}

// ---------------------------------------------------------------------------
// Per-turn state
// ---------------------------------------------------------------------------

interface PendingTurn {
  push: (e: AgentEvent) => void;
  finish: () => void;
  fail: (reason: string) => void;
  /** Latest tool_use id → name map, so we can label tool_result events. */
  toolNames: Map<string, string>;
  done: boolean;
  /** Wall-clock ms of the last event activity. Watchdog reads this. */
  lastActivityMs: number;
  /** True once the supervisor's finally has run for this turn (idempotency). */
  released: boolean;
}

/**
 * Watchdog interval — how often to check whether the in-flight turn has
 * gone silent. 60s of silence triggers an auto force-release with a logged
 * warning. See WATCHDOG_TIMEOUT_MS rationale in forceReleasePending().
 */
const WATCHDOG_POLL_MS = 5_000;
const WATCHDOG_TIMEOUT_MS = 60_000;

// ---------------------------------------------------------------------------
// Supervisor
// ---------------------------------------------------------------------------

export class BrainAgentSupervisor {
  private proc: ChildProcess | null = null;
  private buffer = "";
  private alive = false;
  private started = false;
  private shuttingDown = false;
  private restartAttempt = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private pending: PendingTurn | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  /**
   * The most recent user message we accepted via `send()`. Set on every
   * `send()` call; cleared on `done` reason="ok" (i.e. a clean turn) AND on
   * explicit dismissal via `clearLastUserMessage()`.
   *
   * On a mid-turn subprocess crash, this is INTENTIONALLY kept so the SPA
   * can ask "your last question was lost — resume?" via
   * `GET /api/brain/last-message`. Asclepius's rule: never silently restore.
   */
  private lastUserMessage: string | null = null;
  private lastUserMessageAt: string | null = null;
  /**
   * Wall-clock ISO of the most recent crash that lost a turn. Set ONLY when
   * we detect a mid-turn crash and emit `agent_recovered`. Read by the
   * `last-message` route to populate the banner's "lost N min ago" line.
   */
  private lostAt: string | null = null;

  /**
   * Wall-clock ms timestamp of the most-recent successful spawn. Read by
   * `getSupervisorStatus()` to compute uptime. Reset to `null` on `proc.exit`
   * so a dead child reports 0 uptime instead of a stale value.
   */
  private spawnedAt: number | null = null;
  /**
   * Rolling count of subprocess exits-then-respawns since process start. Used
   * by `/api/health/system` to flag unhealthy supervisors (>5 restarts in the
   * last hour → status warn). The full restart timeline isn't kept here —
   * that lives in stderr; we just track the count for cheap surfacing.
   */
  private restartCount = 0;
  /**
   * Sliding window of restart timestamps (unix-ms) within the last hour.
   * Trimmed on every restart so the array stays bounded under abuse.
   */
  private restartWindow: number[] = [];

  private readonly personaPath: string;
  private readonly cwd: string;
  private readonly claudeBin: string;
  private readonly allowedTools: string;
  private readonly spawnFn: typeof spawn;

  /**
   * Pub/sub bus for live supervisor activity. The chat-SSE turn iterator
   * is unaffected — this bus fires IN ADDITION to the per-turn queue, so
   * external observers (e.g. `/api/brain/events` SSE route) can light up
   * doc-pulses in the orbit without holding a reference to the turn's
   * AsyncIterator.
   *
   * The bus is created at construction time (no late-binding hazard) and
   * uses `setMaxListeners(0)` so a stack of SSE clients cannot trip Node's
   * default 10-listener leak warning. We never mutate this — `subscribe()`
   * returns an `off()` callable that detaches cleanly on client disconnect.
   */
  private readonly bus: EventEmitter = (() => {
    const e = new EventEmitter();
    e.setMaxListeners(0);
    return e;
  })();

  /**
   * Per-doc registry. Populated on every `tool_use` parse (see
   * `recordToolUse()`). The orbit's docs layer reads this via `/api/brain/docs`
   * — without it the satellites can't render until the first SSE pulse arrives,
   * which is poor UX.
   *
   * Keyed by docId. Values carry the most recent touch time and a capped list
   * of recent pids so the orbit can color-code docs by which session is using
   * them. We never drop entries (the registry is bounded by the user's vault
   * size, which is tiny by design); only sessions per doc are capped.
   */
  private readonly docRegistry: Map<string, DocSummary> = new Map();

  /**
   * Best-effort docId → title cache. Most MCP tool_use payloads carry the
   * path verbatim in args, which is the same string the orbit displays. When
   * we don't have a title we fall back to the docId itself in `listKnownDocs`.
   *
   * TODO: when the supervisor is wired to the live MCP `list_documents` /
   * `get_document` tools, the cache could be populated from frontmatter
   * `title` fields rather than relying purely on the args inline.
   */
  private readonly docTitles: Map<string, string> = new Map();

  constructor(opts: BrainAgentOptions = {}) {
    this.personaPath = opts.personaPath ?? path.join(os.homedir(), "brain", "agents", "brain.md");
    this.cwd = opts.cwd ?? path.join(os.homedir(), "brain");
    this.claudeBin = opts.claudeBin ?? "claude";
    this.allowedTools = opts.allowedTools ?? DEFAULT_ALLOWED_TOOLS;
    this.spawnFn = opts.spawnFn ?? spawn;
  }

  /** Boot the supervisor. Idempotent. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.shuttingDown = false;
    this.startWatchdog();
    void this.spawnClaude();
  }

  /** Tear down the supervisor. Sends SIGTERM, refuses respawn. */
  async stop(): Promise<void> {
    this.shuttingDown = true;
    this.started = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.pending) {
      this.pending.fail("supervisor stopping");
      this.pending = null;
    }
    const p = this.proc;
    this.proc = null;
    this.alive = false;
    if (p && !p.killed) {
      try {
        p.kill("SIGTERM");
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Operator escape hatch — bound to `POST /api/brain/release`. Clears the
   * `pending` slot regardless of state and SIGTERMs the subprocess so the
   * supervisor respawns clean for the next turn. Used by:
   *   1. The "force release" link in the chat header (manual recovery).
   *   2. The 60s silence watchdog (automatic recovery).
   *
   * Returns `true` if there was actually something to release; `false` if
   * the supervisor was already idle. Both are safe — the caller can ignore
   * the return value, this is a recovery action not a destructive one.
   */
  forceReleasePending(): boolean {
    const hadPending = this.pending !== null;
    if (this.pending && !this.pending.released) {
      try {
        this.pending.fail("force-released");
      } catch {
        /* ignore */
      }
      this.pending.released = true;
    }
    this.pending = null;

    // SIGTERM the subprocess regardless of state. Even if the supervisor
    // looked idle, a stuck child is the most common cause of a phantom
    // pending slot (the iterator drained, but claude-p never sent `result`).
    const p = this.proc;
    this.proc = null;
    this.alive = false;
    if (p && !p.killed) {
      try {
        p.kill("SIGTERM");
      } catch {
        /* ignore */
      }
    }
    if (hadPending) {
      console.error("[brain-agent] forceReleasePending — cleared pending slot + SIGTERM'd subprocess");
    }
    return hadPending;
  }

  /**
   * Returns the most recent user message we accepted, IF it was lost to a
   * crash (i.e. a `lostAt` timestamp is set). Returns `{ message: null,
   * lostAt: null }` once the SPA dismisses, once the turn finishes cleanly,
   * or if we never had a message.
   *
   * The SPA calls this on mount AND after seeing an `agent_recovered` SSE
   * event. The mount-time call covers the case where the user refreshed the
   * page DURING the crash (so they never saw the SSE event). The latter
   * covers the case where the SPA was open and got the event live.
   */
  getLastUserMessage(): { message: string | null; lostAt: string | null } {
    // Only surface the message if we have a crash timestamp — a fresh send
    // that's still in flight should NOT show up as "lost".
    if (this.lostAt === null) {
      return { message: null, lostAt: null };
    }
    return { message: this.lastUserMessage, lostAt: this.lostAt };
  }

  /**
   * Snapshot of the supervisor's lifecycle for `/api/health/system`.
   *
   * Fields:
   *   - `pid`         — current child pid, or `null` if no child is alive.
   *   - `uptime_ms`   — ms since the most-recent successful spawn, or `null`
   *                     if no child is alive.
   *   - `restarts`    — total exits-then-respawns since process start.
   *   - `restartsLastHour` — count within the last 60 minutes (the health
   *                     route's `>5 in last hour → warn` threshold reads this).
   *
   * Pure read; never throws. Safe to call from concurrent probes.
   */
  getSupervisorStatus(): {
    pid: number | null;
    uptime_ms: number | null;
    restarts: number;
    restartsLastHour: number;
  } {
    const HOUR_MS = 60 * 60 * 1000;
    const now = Date.now();
    const recent = this.restartWindow.filter((t) => now - t <= HOUR_MS).length;
    const pid = this.alive && this.proc?.pid ? this.proc.pid : null;
    const uptime_ms =
      this.spawnedAt !== null ? Math.max(0, now - this.spawnedAt) : null;
    return {
      pid,
      uptime_ms,
      restarts: this.restartCount,
      restartsLastHour: recent,
    };
  }

  /**
   * Clear the recovered-message state. Called by:
   *   1. The Dismiss button on the restoration banner.
   *   2. A clean `done` event on a subsequent turn (handled in send()).
   * Idempotent.
   */
  clearLastUserMessage(): void {
    this.lastUserMessage = null;
    this.lastUserMessageAt = null;
    this.lostAt = null;
  }

  /**
   * Subscribe to the supervisor's pub/sub bus. Returns an `off()` callable
   * that detaches the listener — callers MUST invoke it on cleanup (e.g.
   * SSE client disconnect) so the listener list doesn't grow unbounded
   * across long-running browser tabs.
   *
   * Listener errors are caught and logged on stderr — a single buggy
   * subscriber must not poison the bus for everyone else.
   */
  onToolUse(listener: (pulse: ToolUsePulse) => void): () => void {
    const wrapped = (pulse: ToolUsePulse) => {
      try {
        listener(pulse);
      } catch (err) {
        console.error(
          `[brain-agent.bus] listener threw: ${(err as Error).message}`,
        );
      }
    };
    this.bus.on("tool_use", wrapped);
    return () => {
      this.bus.off("tool_use", wrapped);
    };
  }

  /**
   * Snapshot of every doc the supervisor has seen referenced by a tool_use,
   * sorted by `lastTouched` descending (most-recent first). The orbit's docs
   * layer reads this via `/api/brain/docs` to seed satellite rendering.
   *
   * Pure read, never throws. Each entry's `sessions` array is a defensive
   * copy so downstream callers can't mutate the registry by mistake.
   */
  listKnownDocs(): DocSummary[] {
    const out: DocSummary[] = [];
    for (const v of this.docRegistry.values()) {
      out.push({
        id: v.id,
        title: v.title,
        lastTouched: v.lastTouched,
        sessions: v.sessions.slice(),
      });
    }
    out.sort((a, b) => b.lastTouched - a.lastTouched);
    return out;
  }

  /**
   * Snapshot of every session pid the supervisor has tracked across docs,
   * sorted by `lastTouched` descending. The events SSE heartbeat ships this
   * so the orbit's satellite layer can render session avatars even before
   * the first tool_use frame.
   *
   * Title resolution: `claude-{lastFourOfPid}` — until claude-p exposes a
   * stable session label we can latch onto via `system/init`, the pid suffix
   * is the most stable human-readable handle.
   */
  currentSessions(): SessionSummary[] {
    const byPid = new Map<string, number>();
    for (const v of this.docRegistry.values()) {
      for (const pid of v.sessions) {
        const prev = byPid.get(pid) ?? 0;
        if (v.lastTouched > prev) byPid.set(pid, v.lastTouched);
      }
    }
    const out: SessionSummary[] = [];
    for (const [pid, lastTouched] of byPid.entries()) {
      const suffix = pid.length >= 4 ? pid.slice(-4) : pid;
      out.push({ id: pid, title: `claude-${suffix}`, lastTouched });
    }
    out.sort((a, b) => b.lastTouched - a.lastTouched);
    return out;
  }

  /**
   * Test-only seam. Drives the same registry-update + bus-emit path the
   * stream-json parser uses, so unit tests can verify `listKnownDocs()` /
   * `currentSessions()` / SSE pulse behaviour without spawning a real
   * `claude -p` subprocess. The `_` prefix flags it as internal.
   *
   * Production code MUST NOT call this — there's no guard, but a code review
   * grep for `_emitToolUseForTests` should turn up only test files.
   */
  _emitToolUseForTests(pulse: ToolUsePulse, opts?: { title?: string }): void {
    if (opts?.title && pulse.docIds.length > 0) {
      for (const id of pulse.docIds) {
        if (!this.docTitles.has(id)) this.docTitles.set(id, opts.title);
      }
    }
    this.recordToolUse(pulse);
    this.bus.emit("tool_use", pulse);
  }

  /**
   * Internal: roll a single `tool_use` pulse into the per-doc registry.
   *
   * For each docId in the pulse:
   *   - upsert the entry, refreshing `lastTouched`
   *   - prepend the pid (as string) into `sessions`, dedup, cap at
   *     MAX_SESSIONS_PER_DOC
   *   - resolve the title from the cache, falling back to the docId itself
   *
   * No-op when `pulse.docIds` is empty (e.g. a `Bash` call). The pub/sub bus
   * fan-out happens at the call site; this method is registry-only.
   */
  private recordToolUse(pulse: ToolUsePulse): void {
    if (pulse.docIds.length === 0) return;
    const pidStr = pulse.pid !== undefined ? String(pulse.pid) : null;
    for (const id of pulse.docIds) {
      const existing = this.docRegistry.get(id);
      const title = this.docTitles.get(id) ?? existing?.title ?? id;
      let sessions: string[];
      if (pidStr === null) {
        sessions = existing?.sessions.slice() ?? [];
      } else {
        const prev = existing?.sessions ?? [];
        const next = [pidStr, ...prev.filter((p) => p !== pidStr)];
        sessions = next.slice(0, MAX_SESSIONS_PER_DOC);
      }
      this.docRegistry.set(id, {
        id,
        title,
        lastTouched: pulse.ts,
        sessions,
      });
    }
  }

  /**
   * Watchdog. Polls every WATCHDOG_POLL_MS; if a turn has been pending for
   * WATCHDOG_TIMEOUT_MS without ANY event flowing, auto-force-release.
   *
   * Why a watchdog and not a per-turn setTimeout: the subprocess can send a
   * burst of events, then go quiet during a long tool call, then resume.
   * Each event resets `lastActivityMs`, so the watchdog only fires on TRUE
   * silence — which is the only signal of a stuck supervisor.
   */
  private startWatchdog(): void {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(() => {
      const p = this.pending;
      if (!p || p.done) return;
      const silentMs = Date.now() - p.lastActivityMs;
      if (silentMs >= WATCHDOG_TIMEOUT_MS) {
        console.error(
          `[brain-agent] WATCHDOG: pending turn silent for ${Math.round(silentMs / 1000)}s — force-releasing`,
        );
        this.forceReleasePending();
      }
    }, WATCHDOG_POLL_MS);
    // Don't keep the event loop alive purely for the watchdog.
    this.watchdogTimer.unref?.();
  }

  /**
   * Send one user message and yield AgentEvents until the turn finishes.
   *
   * On crash mid-turn: emits `{type: 'error', message: …}` then `{type: 'done'}`.
   * The next `send()` call relaunches if the subprocess hasn't already.
   *
   * On consumer break (e.g. SSE client disconnect): we kill the subprocess,
   * which forces a fresh spawn for the next caller. This is the abort path.
   */
  async *send(message: string): AsyncIterable<AgentEvent> {
    if (!this.started) this.start();

    // Wait briefly for spawn() to land. We do NOT wait for system/init —
    // that would re-introduce the deadlock the temple-loop fix solved.
    if (!this.alive) {
      const ok = await this.waitForAlive(5_000);
      if (!ok) {
        yield { type: "error", message: "brain agent failed to spawn within 5s" };
        yield { type: "done", reason: "spawn-timeout" };
        return;
      }
    }

    if (this.pending) {
      yield { type: "error", message: "another turn is in flight" };
      yield { type: "done", reason: "busy" };
      return;
    }

    // Track the latest user message for crash-resume. We set this BEFORE
    // dispatching so a crash mid-turn (handled by proc.exit) has a value to
    // surface via `agent_recovered`. The accompanying `lostAt` is set ONLY
    // if a crash actually happens; a clean `done` clears both.
    //
    // NOTE: a fresh send while a previous lost message is still marked
    // (lostAt set) supersedes the previous one — the user effectively chose
    // to move on. We clear lostAt here; the caller can call
    // `clearLastUserMessage()` separately for explicit dismissal.
    this.lastUserMessage = message;
    this.lastUserMessageAt = new Date().toISOString();
    this.lostAt = null;

    // Reload persona fresh (per spec; agent may have edited it last turn).
    let persona: string;
    try {
      persona = await loadPersona(this.personaPath);
    } catch (err) {
      yield { type: "error", message: `persona load failed: ${(err as Error).message}` };
      yield { type: "done", reason: "persona-error" };
      return;
    }

    // Set up the queue + promise chain that lets stdout-handler push events
    // into our async iterator.
    const queue: AgentEvent[] = [];
    let resolveWaiter: (() => void) | null = null;
    const pending: PendingTurn = {
      push: (e) => {
        queue.push(e);
        pending.lastActivityMs = Date.now();
        if (resolveWaiter) {
          resolveWaiter();
          resolveWaiter = null;
        }
      },
      finish: () => {
        pending.done = true;
        pending.lastActivityMs = Date.now();
        if (resolveWaiter) {
          resolveWaiter();
          resolveWaiter = null;
        }
      },
      fail: (reason) => {
        queue.push({ type: "error", message: reason });
        pending.done = true;
        pending.lastActivityMs = Date.now();
        if (resolveWaiter) {
          resolveWaiter();
          resolveWaiter = null;
        }
      },
      toolNames: new Map(),
      done: false,
      lastActivityMs: Date.now(),
      released: false,
    };
    this.pending = pending;

    // Push the user turn. We prepend the (freshly-loaded) persona as a
    // synthetic system note inside the user content — `--append-system-prompt`
    // is set once at spawn for structural rules; this lets the agent self-edit
    // brain.md and have the next turn pick it up.
    const turn = {
      type: "user" as const,
      message: {
        role: "user" as const,
        content: [
          { type: "text", text: `# brain persona (live, from ${this.personaPath})\n\n${persona}\n\n---\n\n${message}` },
        ],
      },
    };

    try {
      this.proc?.stdin?.write(JSON.stringify(turn) + "\n");
    } catch (err) {
      this.pending = null;
      yield { type: "error", message: `stdin write failed: ${(err as Error).message}` };
      yield { type: "done", reason: "stdin-error" };
      return;
    }

    try {
      while (true) {
        if (queue.length === 0 && !pending.done) {
          await new Promise<void>((resolve) => {
            resolveWaiter = resolve;
          });
        }
        const next = queue.shift();
        if (next) {
          yield next;
          if (next.type === "done") return;
          continue;
        }
        if (pending.done) {
          // No final `done` was emitted — synthesize one so the consumer can finalize.
          yield { type: "done", reason: "stream-end" };
          return;
        }
      }
    } finally {
      // Idempotent cleanup. This finally can run after:
      //   (a) natural completion — `done` event yielded, then chat-sse called
      //       agentIter.return() to let the generator unwind.
      //   (b) consumer break — SSE client disconnected mid-stream.
      //   (c) forceReleasePending() ran (manual button or watchdog) and
      //       already cleared this.pending + SIGTERM'd. We must not double-kill.
      //
      // Calling this finally twice (e.g. agentIter.return() called from both
      // the `done` branch AND the `cancel` branch in chat-sse) must be safe.
      if (pending.released) {
        // Path (c): already released by force/watchdog. Nothing to do.
        return;
      }
      pending.released = true;

      const wasInFlight = this.pending === pending && !pending.done;
      // Only clear our slot if it still points at THIS turn — defensive
      // against the supervisor having already moved on.
      if (this.pending === pending) {
        this.pending = null;
      }
      if (wasInFlight && !this.shuttingDown) {
        // Abort: kill the child; supervisor will respawn.
        const p = this.proc;
        this.proc = null;
        this.alive = false;
        if (p && !p.killed) {
          try {
            p.kill("SIGTERM");
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async spawnClaude(): Promise<void> {
    if (this.shuttingDown) return;

    const persona = await loadPersona(this.personaPath).catch(() => "(persona missing — please recreate)");
    const systemAppend = `You are the user's persistent brain agent (markview-brain v2).

You read and write notes in the brain-vault at ${path.dirname(this.personaPath).replace(os.homedir(), "~")}/...
Your live persona is loaded fresh into every user turn — see the first content
block. You may edit ${this.personaPath.replace(os.homedir(), "~")} with the Edit tool;
the next turn will pick up the change.

You have the full markview-brain MCP toolbelt available as mcp__markview-brain__*
(read tools today, write/session/temple/Bash in upcoming spawns). Recursion is
allowed — you can call your own MCP.

Output format: stream-json. Reply naturally as the assistant; the surrounding
SSE pipe converts assistant text + tool_use events into UI tokens for the user.

${persona}`;

    // Strip MARKVIEW_BRAIN_ROLE from the child env. The supervisor sets this
    // to "supervisor" via launchd; the spawned `claude -p` will load the
    // markview-brain MCP via its own config, and that stdio-loaded MCP must
    // boot WITHOUT the supervisor flag — otherwise the child MCP also spawns
    // its own brain-agent and the chain forks unbounded. The IS_SUPERVISOR
    // gate in index.ts is the primary defense; this is belt-and-suspenders
    // against accidental env inheritance.
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.MARKVIEW_BRAIN_ROLE;

    const proc = this.spawnFn(
      this.claudeBin,
      [
        "-p",
        "--verbose",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--permission-mode",
        "bypassPermissions",
        "--allowed-tools",
        this.allowedTools,
        "--append-system-prompt",
        systemAppend,
      ],
      { stdio: ["pipe", "pipe", "pipe"], cwd: this.cwd, env: childEnv },
    );

    this.proc = proc;
    this.buffer = "";

    // CRITICAL: set `alive` on `spawn`, NOT on system/init.
    // claude-stream-json doesn't emit init until first stdin push, so any
    // gate on init-seen would deadlock. See claude-temple-loop.mjs comment.
    proc.on("spawn", () => {
      this.alive = true;
      this.restartAttempt = 0;
      this.spawnedAt = Date.now();
      console.error(`[brain-agent] spawned (pid=${proc.pid}) — first reply slow (init runs together)`);
    });

    proc.stdout?.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString();
      let nl: number;
      while ((nl = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        let msg: StreamJsonMsg;
        try {
          msg = JSON.parse(line) as StreamJsonMsg;
        } catch {
          continue;
        }
        this.handleStreamMessage(msg);
      }
    });

    proc.stderr?.on("data", (d: Buffer) => {
      const s = d.toString().trim();
      if (s) console.error(`[brain-agent.err] ${s.slice(0, 240)}`);
    });

    proc.on("exit", (code) => {
      const wasAlive = this.alive;
      this.alive = false;
      this.spawnedAt = null;
      // Track restart cadence for `getSupervisorStatus()`. We bump on EVERY
      // exit (not just clean ones) — `/api/health/system` cares about
      // instability, not exit-code semantics. Trim the sliding window to the
      // last hour so the count is bounded under prolonged thrashing.
      const now = Date.now();
      this.restartCount += 1;
      this.restartWindow.push(now);
      const HOUR_MS = 60 * 60 * 1000;
      this.restartWindow = this.restartWindow.filter((t) => now - t <= HOUR_MS);
      if (this.proc === proc) this.proc = null;

      // Mid-turn crash detection. If `pending` is set when the subprocess
      // exits, the in-flight turn died with the child. We push an
      // `agent_recovered` event (Asclepius's "the turn is gone, ask the
      // user") into the queue BEFORE failing it so the SSE handler can
      // forward it to the SPA.
      //
      // We DON'T emit when shutting down — the SPA is going away too. We DON'T
      // emit when a forceRelease cleared `this.pending` first (this.pending is
      // already null by the time we get here in that path).
      if (this.pending) {
        if (!this.shuttingDown && this.lastUserMessage !== null) {
          const lostAt = new Date().toISOString();
          this.lostAt = lostAt;
          try {
            this.pending.push({
              type: "agent_recovered",
              message: this.lastUserMessage,
              lostAt,
            });
          } catch {
            /* queue may already be torn down */
          }
        }
        this.pending.fail(`subprocess exited (code=${code})`);
        this.pending.finish();
        this.pending = null;
      }

      if (this.shuttingDown || !this.started) {
        console.error(`[brain-agent] exited (code=${code}) — not respawning (shutting down)`);
        return;
      }

      this.restartAttempt = wasAlive ? 1 : this.restartAttempt + 1;
      const backoffMs = Math.min(30_000, 1000 * Math.pow(2, this.restartAttempt - 1));
      const jittered = backoffMs + Math.floor(Math.random() * 500);
      console.error(`[brain-agent] exited (code=${code}) — respawn in ${jittered}ms (attempt ${this.restartAttempt})`);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        void this.spawnClaude();
      }, jittered);
    });

    proc.on("error", (err) => {
      console.error(`[brain-agent] spawn error: ${err.message}`);
    });
  }

  private handleStreamMessage(msg: StreamJsonMsg): void {
    const pending = this.pending;

    // System init — informational; we don't gate on it.
    if (msg.type === "system" && msg.subtype === "init") {
      console.error(`[brain-agent] session init (session=${msg.session_id?.slice(0, 8) ?? "?"})`);
      return;
    }

    // Assistant turn: text deltas → token events; tool_use → tool_use events.
    if (msg.type === "assistant" && Array.isArray(msg.message?.content)) {
      for (const c of msg.message.content) {
        if (!c || typeof c !== "object") continue;
        if (c.type === "text" && typeof c.text === "string") {
          pending?.push({ type: "token", text: c.text });
          continue;
        }
        if (c.type === "tool_use" && typeof c.name === "string") {
          if (c.id) pending?.toolNames.set(c.id, c.name);
          pending?.push({ type: "tool_use", name: c.name, args: c.input ?? {} });
          // Pub/sub fan-out: extract any doc ids referenced by the tool's
          // args so subscribers (the orbit's pulse rings) can light up the
          // touched docs. Best-effort — `extractDocIds` returns [] when the
          // tool doesn't reference docs (e.g. `Bash`).
          const docIds = extractDocIdsFromToolInput(c.input);
          // Best-effort title cache update: most MCP tools carry the path
          // verbatim in args (which doubles as the title). When a `title`
          // field is also present (rare but possible) we prefer it.
          updateTitleCache(this.docTitles, c.input, docIds);
          const pulse: ToolUsePulse = {
            tool: c.name,
            docIds,
            pid: this.proc?.pid,
            ts: Date.now(),
          };
          this.recordToolUse(pulse);
          this.bus.emit("tool_use", pulse);
          continue;
        }
      }
      return;
    }

    // User turn (echo containing tool_result blocks from the agent's recursive
    // MCP calls). We surface them as tool_result events.
    if (msg.type === "user" && Array.isArray(msg.message?.content)) {
      for (const c of msg.message.content) {
        if (!c || typeof c !== "object") continue;
        if (c.type === "tool_result") {
          const id = typeof c.tool_use_id === "string" ? c.tool_use_id : "";
          const name = pending?.toolNames.get(id) ?? "tool";
          pending?.push({ type: "tool_result", name, result: c.content ?? null });
        }
      }
      return;
    }

    // Final result for this turn.
    if (msg.type === "result") {
      const reason = msg.is_error ? "error" : "ok";
      if (msg.is_error) {
        pending?.push({ type: "error", message: msg.result ?? "agent reported error" });
      }
      pending?.push({ type: "done", reason });
      pending?.finish();
      // A clean turn supersedes any prior lost-message state — the user got
      // their answer, no banner needed. We DON'T clear on `is_error` because
      // the user might want to retry the original prompt.
      if (!msg.is_error) {
        this.lastUserMessage = null;
        this.lastUserMessageAt = null;
        this.lostAt = null;
      }
      return;
    }
  }

  private waitForAlive(timeoutMs: number): Promise<boolean> {
    if (this.alive) return Promise.resolve(true);
    return new Promise((resolve) => {
      const start = Date.now();
      const check = () => {
        if (this.alive) return resolve(true);
        if (Date.now() - start >= timeoutMs) return resolve(false);
        setTimeout(check, 50);
      };
      check();
    });
  }
}

/**
 * Best-effort doc-id extraction from a tool_use input blob. The MCP tools
 * vary in field naming (`id`, `doc_id`, `path`, `from`, `to`, `ids`); we
 * walk a shallow allowlist plus pluralized array variants so the orbit can
 * light up any tool that names a doc, without taking a dependency on the
 * full registry shape.
 *
 * Anything we can't classify returns []. The pulse still fires with `tool`
 * + `pid` + `ts` so the chat UI can show "claude is doing X" even when the
 * orbit doesn't have a node to highlight.
 *
 * Exported only for the unit test in `brain-events-route.test.ts`.
 */
export function extractDocIdsFromToolInput(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const obj = input as Record<string, unknown>;
  const out = new Set<string>();
  const SCALAR_FIELDS = ["id", "doc_id", "path", "from", "to", "source", "target"];
  for (const f of SCALAR_FIELDS) {
    const v = obj[f];
    if (typeof v === "string" && v.length > 0) out.add(v);
  }
  const ARRAY_FIELDS = ["ids", "doc_ids", "paths"];
  for (const f of ARRAY_FIELDS) {
    const v = obj[f];
    if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === "string" && item.length > 0) out.add(item);
      }
    }
  }
  return [...out];
}

/**
 * Best-effort title cache update from a tool_use input blob. Called from the
 * stream-json parser whenever we extract docIds; we look for a `title` field
 * (rare — `merge_documents` carries one) and fall back to using the docId
 * itself as title when nothing better is available. Existing entries are
 * NOT overwritten — once we have a title for a doc, we keep it stable until
 * an explicit re-tool fires with a fresher one.
 *
 * Exported only for the unit test.
 */
export function updateTitleCache(
  cache: Map<string, string>,
  input: unknown,
  docIds: string[],
): void {
  if (docIds.length === 0) return;
  let inlineTitle: string | null = null;
  if (input && typeof input === "object") {
    const obj = input as Record<string, unknown>;
    if (typeof obj.title === "string" && obj.title.length > 0) {
      inlineTitle = obj.title;
    }
  }
  for (const id of docIds) {
    if (cache.has(id)) continue;
    cache.set(id, inlineTitle ?? id);
  }
}
