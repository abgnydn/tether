// SPDX-License-Identifier: Apache-2.0

/**
 * markview-brain MCP server entry — Hono on Bun + dual transport.
 *
 * Layout:
 *   - HTTP   on :5417/health  (probe)
 *   - WS     on :5417/ws      (MCP JSON-RPC for the SPA)
 *   - stdio                    (MCP JSON-RPC for Claude Code)
 *
 * Both transports share one ToolRegistry. Every dispatch hits the AuditLog.
 * Read tools (this stream) honour the PathPolicy; write/session/Bash tools
 * land in future streams behind the same gate.
 */
import { Hono } from "hono";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

import { ToolRegistry } from "./registry.ts";
import { AuditLog, defaultAuditPath } from "./audit.ts";
import { defaultPolicy } from "./path-allowlist.ts";
import { startStdioTransport } from "./transport-stdio.ts";
import { createWsHandler } from "./transport-ws.ts";
import { PermissionGate } from "./permission.ts";
import { BrainAgentSupervisor } from "./brain-agent.ts";
import { createChatSseHandler } from "./chat-sse.ts";
import {
  createGetLastMessageHandler,
  createPostLastMessageHandler,
} from "./last-message.ts";
import { createAuditHealthHandler } from "./audit-health.ts";
import { createAuditAggregateRouter } from "./audit-aggregate-route.ts";
import { createBrainDocsRouter } from "./brain-docs-route.ts";
import { createSystemHealthRouter } from "./system-health.ts";
import { getCurrentVaultPath } from "./request-ctx.ts";
import { workspaceMiddleware } from "./workspace-middleware.ts";
import { writeWorkspaceRegistry } from "./workspace-paths.ts";

import { register as registerListDocuments } from "./tools/list_documents.ts";
import { register as registerGetDocument } from "./tools/get_document.ts";
import { register as registerSearchDocs } from "./tools/search_docs.ts";
import { register as registerGetHeadings } from "./tools/get_headings.ts";
import { register as registerGetLinks } from "./tools/get_links.ts";
import { register as registerGetTables } from "./tools/get_tables.ts";
import { register as registerGetCodeBlocks } from "./tools/get_code_blocks.ts";
import { register as registerGetMathBlocks } from "./tools/get_math_blocks.ts";
import { register as registerGetMermaid } from "./tools/get_mermaid_diagrams.ts";
import { register as registerGetGlossary } from "./tools/get_glossary.ts";
import { register as registerGetFrontmatter } from "./tools/get_frontmatter.ts";
import { register as registerGetRelated } from "./tools/get_related_docs.ts";
import { register as registerGetStats } from "./tools/get_stats.ts";

import { register as registerCreateDocument } from "./tools/create_document.ts";
import { register as registerUpdateDocument } from "./tools/update_document.ts";
import { register as registerRenameDocument } from "./tools/rename_document.ts";
import { register as registerDeleteDocument } from "./tools/delete_document.ts";
import { register as registerMergeDocuments } from "./tools/merge_documents.ts";
import { register as registerSaveToVault } from "./tools/save_to_vault.ts";

import { register as registerAuditSearch } from "./tools/audit_search.ts";
import { register as registerAuditExport } from "./tools/audit_export.ts";
import { register as registerAuditAggregate } from "./tools/audit_aggregate.ts";
import { register as registerAnalyzeReadingLevel } from "./tools/analyze_reading_level.ts";
import { register as registerGenerateToc } from "./tools/generate_toc.ts";
import { register as registerRenderDocument } from "./tools/render_document.ts";
import { register as registerShareDocument } from "./tools/share_document.ts";
import { register as registerValidateWorkspace } from "./tools/validate_workspace.ts";

// Graph-extras (5) — ported from OLD repo's `apps/mcp/src/index.ts` lines
// ~1880–2046. Operate over the in-memory adjacency built once per server
// run, cached by max-mtime across vault .md files.
import { register as registerGetCommunities } from "./tools/get_communities.ts";
import { register as registerGetEgoGraph } from "./tools/get_ego_graph.ts";
import { register as registerGetRelatedWithinHops } from "./tools/get_related_within_hops.ts";
import { register as registerGetShortestPath } from "./tools/get_shortest_path.ts";
import { register as registerGetVaultHubs } from "./tools/get_vault_hubs.ts";

import { SessionsSupervisor } from "./sessions-supervisor.ts";
import { register as registerListSessions } from "./tools/list_sessions.ts";
import { register as registerSpawnSession } from "./tools/spawn_session.ts";
import { register as registerSendToSession } from "./tools/send_to_session.ts";
import { register as registerKillSession } from "./tools/kill_session.ts";
import { register as registerSummonTemple } from "./tools/summon_temple.ts";
import { register as registerDismissTemple } from "./tools/dismiss_temple.ts";
import { register as registerBash } from "./tools/bash.ts";

// Iris — comms integrations (Slack, Gmail). Each runs as ITS OWN stdio MCP
// child process. The orchestrator manages spawn/respawn/kill lifecycles.
import {
  IntegrationOrchestrator,
  SlackIntegration,
  GmailIntegration,
} from "./integrations/index.ts";
import {
  createSetupRouter,
  readPersistedIntegrations,
} from "./integrations/setup.ts";

const SERVER_NAME = "markview-brain";
const SERVER_VERSION = "0.1.0";
const PORT = Number(process.env.PORT ?? 5417);

// Only the launchd-managed supervisor instance should spawn the brain-agent
// `claude -p` subprocess, the Iris stdio MCP children, and the Bun HTTP/WS
// listener. When this same module is loaded as a stdio MCP child by a
// different `claude` process, MARKVIEW_BRAIN_ROLE is unset → we register
// tools and serve stdio JSON-RPC only. Without this gate, every spawned
// `claude -p` recursively re-loads markview-brain via its own MCP config and
// triggers another brain-agent spawn → unbounded fork chain.
const IS_SUPERVISOR = process.env.MARKVIEW_BRAIN_ROLE === "supervisor";

// ---------------------------------------------------------------------------
// Vault path resolution
// ---------------------------------------------------------------------------
const rawVault = process.env.VAULT_PATH ?? path.join(os.homedir(), "brain");
const VAULT_PATH = expandHome(rawVault);
if (!fs.existsSync(VAULT_PATH)) {
  console.error(`[mcp] FATAL: VAULT_PATH does not exist: ${VAULT_PATH}`);
  console.error(`[mcp] Set $VAULT_PATH or create the directory before starting.`);
  process.exit(1);
}
const realVaultPath = fs.realpathSync(VAULT_PATH);

// ---------------------------------------------------------------------------
// Audit log + path policy + permission gate
// ---------------------------------------------------------------------------
const audit = new AuditLog(defaultAuditPath());
const policy = defaultPolicy(realVaultPath);
const permissionGate = new PermissionGate();

// ---------------------------------------------------------------------------
// Tool registry — read tools (13) + write tools (6, behind PermissionGate)
// ---------------------------------------------------------------------------
const registry = new ToolRegistry();

// Per-request `vaultPath` via Proxy + AsyncLocalStorage. Tool files
// closure-capture this `toolOpts` at registration time and read
// `opts.vaultPath` as a static property; the Proxy's `get` trap returns the
// value bound by the workspace middleware (or the WS frame handler) so each
// HTTP request / WS frame routes to the correct workspace's vault without
// touching any tool file. See `request-ctx.ts` for the ALS handle.
const baseToolOpts = { vaultPath: realVaultPath, policy };
const toolOpts: { vaultPath: string; policy: typeof policy } = new Proxy(
  baseToolOpts,
  {
    get(target, prop, recv) {
      if (prop === "vaultPath") {
        return getCurrentVaultPath(target.vaultPath);
      }
      return Reflect.get(target, prop, recv);
    },
  },
) as typeof baseToolOpts;
registerListDocuments(registry, toolOpts);
registerGetDocument(registry, toolOpts);
registerSearchDocs(registry, toolOpts);
registerGetHeadings(registry, toolOpts);
registerGetLinks(registry, toolOpts);
registerGetFrontmatter(registry, toolOpts);
registerGetCodeBlocks(registry, toolOpts);
registerGetMathBlocks(registry, toolOpts);
registerGetMermaid(registry, toolOpts);
registerGetTables(registry, toolOpts);
registerGetGlossary(registry, toolOpts);
registerGetRelated(registry, toolOpts);
registerGetStats(registry, toolOpts);

// Audit search — read-only forensic query over the in-memory audit ring.
// Approval: 'auto'. Tier: internal (returns audit metadata). Secret-tier
// rows are server-side redacted before they leave the handler.
registerAuditSearch(registry, { audit });

// Audit export — filtered streaming export (jsonl|csv) of audit rows. Reuses
// the same filters as audit_search, defaults to redacting secret-tier bodies
// (with an env-token unredact path), and audits its own export. Approval:
// 'auto' (read-only by default; the file destination writes under
// ~/.markview-brain/exports/ with chmod 0600 and is path-traversal guarded).
// Tier: 'internal' — the act of exporting is metadata; rows it returns may
// be private/secret but the act itself is not Veil-sensitive.
registerAuditExport(registry, { audit });

// Audit aggregate — group-by + percentile metrics over the durable JSONL log.
// Disk-streaming, body-free (only counts + stats; never preview text).
// Approval: 'auto' (read-only). Tier: 'internal' (audit metadata).
registerAuditAggregate(registry, { audit });

// Write side — every one of these registers with `approval: 'ask-15m'`. The
// PermissionGate fires a WS frame to the SPA modal before the handler runs.
registerCreateDocument(registry, toolOpts);
registerUpdateDocument(registry, toolOpts);
registerRenameDocument(registry, toolOpts);
registerDeleteDocument(registry, toolOpts);
registerMergeDocuments(registry, toolOpts);
registerSaveToVault(registry, toolOpts);

// Analyze + export side — 5 tools that complete the OLD MarkView surface:
//   - analyze_reading_level  : auto      (read-only Flesch-Kincaid)
//   - generate_toc           : auto      (handler self-prompts on inline mode)
//   - render_document        : auto      (compute-only by default)
//   - share_document         : ask-15m   (publishes to R2 — explicit click)
//   - validate_workspace     : auto      (read-only)
// These bring the registered tool count to 24.
registerAnalyzeReadingLevel(registry, toolOpts);
registerGenerateToc(registry, toolOpts);
registerRenderDocument(registry, toolOpts);
registerShareDocument(registry, toolOpts);
registerValidateWorkspace(registry, toolOpts);

// Graph-extras — 5 tools that bring the registered count to 29 (before
// sessions/temple/Bash). Every one is read-only; approval is auto. They
// build a single in-memory adjacency cached by max-mtime, so first call is
// a few hundred ms on a 2k-doc vault and subsequent calls are <50 ms.
//   - get_communities         : auto  (label propagation)
//   - get_ego_graph           : auto  (induced subgraph within K hops)
//   - get_related_within_hops : auto  (BFS + hop/edge-weight scoring)
//   - get_shortest_path       : auto  (BFS, returns null if unreachable)
//   - get_vault_hubs          : auto  (top-N inbound degree)
registerGetCommunities(registry, toolOpts);
registerGetEgoGraph(registry, toolOpts);
registerGetRelatedWithinHops(registry, toolOpts);
registerGetShortestPath(registry, toolOpts);
registerGetVaultHubs(registry, toolOpts);

// ---------------------------------------------------------------------------
// Sessions supervisor + 7 system-control tools (list/spawn/send/kill, summon/
// dismiss temple, bash). Approval modes:
//   - list_sessions          : auto
//   - spawn_session          : ask-15m  (cwd-allowlisted)
//   - send_to_session        : ask-15m  (per-message)
//   - kill_session           : always-ask, never-cache
//   - summon_temple          : ask-15m
//   - dismiss_temple         : ask-15m
//   - bash                   : always-ask, never-cache
// The PermissionGate enforces caching policy automatically based on the
// per-tool approval mode (see registry.ts dispatch).
// ---------------------------------------------------------------------------
const sessionsSupervisor = new SessionsSupervisor();
// Same Proxy pattern as `toolOpts` above so session/temple/bash tools also
// read the per-request workspace's vaultPath (e.g. `spawn_session` cwd
// resolves under the active workspace's folder).
const baseSessionsToolOpts = {
  vaultPath: realVaultPath,
  policy,
  supervisor: sessionsSupervisor,
};
const sessionsToolOpts: typeof baseSessionsToolOpts = new Proxy(
  baseSessionsToolOpts,
  {
    get(target, prop, recv) {
      if (prop === "vaultPath") {
        return getCurrentVaultPath(target.vaultPath);
      }
      return Reflect.get(target, prop, recv);
    },
  },
) as typeof baseSessionsToolOpts;
registerListSessions(registry, sessionsToolOpts);
registerSpawnSession(registry, sessionsToolOpts);
registerSendToSession(registry, sessionsToolOpts);
registerKillSession(registry, sessionsToolOpts);
registerSummonTemple(registry, sessionsToolOpts);
registerDismissTemple(registry, sessionsToolOpts);
registerBash(registry, toolOpts);

// ---------------------------------------------------------------------------
// Iris — IntegrationOrchestrator (Slack, Gmail). Each integration spawns its
// OWN stdio MCP child. Children that fail their handshake stay offline (the
// orchestrator schedules backoff respawns); markview-brain itself stays up.
// Manual setup required ONCE before tools appear:
//   - Slack:   export SLACK_MCP_XOXC_TOKEN + SLACK_MCP_XOXD_TOKEN  (stealth)
//              or                SLACK_MCP_XOXP_TOKEN              (user OAuth)
//   - Gmail:   ~/.gmail-mcp/gcp-oauth.keys.json  (Google Cloud OAuth client)
//              then run `npx @gongrzhe/server-gmail-autoauth-mcp auth` once.
// See integrations/{slack,gmail}.ts header comments for full details.
// ---------------------------------------------------------------------------
const integrationOrchestrator = new IntegrationOrchestrator();
const enableSlack = process.env.IRIS_DISABLE_SLACK !== "1";
const enableGmail = process.env.IRIS_DISABLE_GMAIL !== "1";

// Iris setup wizard — pull persisted Slack tokens from
// ~/.markview-brain/integrations.json into process.env BEFORE constructing
// the SlackIntegration. The integration reads SLACK_MCP_XOXC_TOKEN /
// SLACK_MCP_XOXD_TOKEN from process.env at child-spawn time; setting them
// here lets the user configure once via the wizard and have it stick across
// server restarts. Existing env values (set by the user manually) WIN — we
// don't overwrite an explicit env-based config with the persisted file.
const persistedIntegrations = readPersistedIntegrations();
if (persistedIntegrations.slack) {
  if (!process.env.SLACK_MCP_XOXC_TOKEN) {
    process.env.SLACK_MCP_XOXC_TOKEN = persistedIntegrations.slack.xoxc;
  }
  if (!process.env.SLACK_MCP_XOXD_TOKEN) {
    process.env.SLACK_MCP_XOXD_TOKEN = persistedIntegrations.slack.xoxd;
  }
}

if (enableSlack) integrationOrchestrator.register(new SlackIntegration());
if (enableGmail) integrationOrchestrator.register(new GmailIntegration());
// Fire-and-forget — startAll is allSettled, never throws. Tools register on
// the shared registry as each child finishes its handshake.
// Supervisor-only: stdio children must not spawn the Slack/Gmail stdio MCPs.
if (IS_SUPERVISOR) {
  void integrationOrchestrator.startAll(registry).catch((err) => {
    console.error(`[iris] startAll error: ${(err as Error).message}`);
  });
}

// ---------------------------------------------------------------------------
// Hono HTTP app
// ---------------------------------------------------------------------------
const app = new Hono();

// Workspace middleware — resolves `X-Workspace-Id` header, looks up the
// vaultPath via ~/.markview-brain/workspaces.json, and binds both into a
// per-request AsyncLocalStorage scope so tool dispatch reads the per-request
// vaultPath via the Proxy on `toolOpts`. Mounted on `/api/*` so the chat-SSE,
// audit, sessions, last-message, and integration setup endpoints all run
// with a workspace context.
app.use(
  "/api/*",
  workspaceMiddleware({ defaultWorkspaceId: "default" }),
);

app.get("/health", (c) =>
  c.json({
    ok: true,
    service: SERVER_NAME,
    version: SERVER_VERSION,
    port: PORT,
    vaultPath: realVaultPath,
    tools: registry.list().length,
  })
);

app.get("/ws", (c) => c.text("upgrade required", 426));

app.get("/tools", (c) => c.json({ tools: registry.list() }));

// ---------------------------------------------------------------------------
// /api/workspaces/sync — SPA mirrors its workspace registry to disk
// ---------------------------------------------------------------------------
// The SPA's WorkspacesManager is browser-only, but the local MCP server needs
// to know `id -> vaultPath` to resolve incoming `X-Workspace-Id` headers.
// On every workspace mutation (create/rename/delete/setFolderPath), the SPA
// POSTs the full registry here; we write it atomically to
// `~/.markview-brain/workspaces.json` (chmod 0644) and invalidate the
// in-memory cache so subsequent requests see the new mapping immediately.
//
// Auth: same-origin (no CORS, no token) — mirroring Iris's setup pattern. The
// MCP server is a localhost-only process; only the SPA on :5173 (or the
// loopback launcher) can hit this.
app.post("/api/workspaces/sync", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const list = (body as { workspaces?: unknown })?.workspaces;
  if (!Array.isArray(list)) {
    return c.json(
      { error: "expected { workspaces: [{id, vaultPath}, ...] }" },
      400,
    );
  }
  const safe = list
    .filter(
      (w): w is { id: string; vaultPath: string } =>
        !!w &&
        typeof (w as { id?: unknown }).id === "string" &&
        typeof (w as { vaultPath?: unknown }).vaultPath === "string",
    )
    .map((w) => ({ id: w.id, vaultPath: w.vaultPath }));
  try {
    await writeWorkspaceRegistry(safe);
  } catch (err) {
    return c.json(
      { error: `write failed: ${(err as Error).message}` },
      500,
    );
  }
  return c.json({ ok: true, count: safe.length });
});

// ---------------------------------------------------------------------------
// /api/integrations — Iris in-SPA setup wizard endpoints
// ---------------------------------------------------------------------------
// Mounts under /api/integrations/* — five POST endpoints + one GET status:
//   POST /slack/test
//   POST /slack/configure
//   POST /gmail/upload-client-secret
//   POST /gmail/start-auth
//   GET  /gmail/auth-status
//   GET  /status
//
// All endpoints same-origin gated (Origin: localhost:5173). The MCP server
// is local-only by design, so origin-check is sufficient defense — there's
// no remote actor to authenticate.
app.route(
  "/api/integrations",
  createSetupRouter({ orchestrator: integrationOrchestrator })
);

// ---------------------------------------------------------------------------
// /api/audit — paginated read of the JSONL audit log (Hestia)
// ---------------------------------------------------------------------------
// The audit-log viewer in the SPA reads from this. Pure read of
// `defaultAuditPath()`, no mutation. Returns the LATEST rows first
// (tail-first), so a default `?limit=200&offset=0` shows what just happened.
//
// Query params:
//   limit    : number (default 200, max 1000)
//   offset   : number (default 0)
//   tool     : string (filter by exact tool name)
//   decision : 'allow' | 'deny'
//
// Response: { rows: AuditRow[], total: number, hasMore: boolean }

// ---------------------------------------------------------------------------
// /api/audit/health — Argos's forensic-observability primitive.
// ---------------------------------------------------------------------------
// Same-origin gated (mirrors Iris's /api/integrations/setup pattern). Returns
// the durable-log health snapshot: ring fill, live file size + age, rotation
// count, write failures, last write timestamp, and last recovery stats. The
// SPA's audit viewer polls this so the operator can spot a wedged log path
// before it silently rots through a 24h window.
//
// `status: 'degraded'` if write_failures > 0, live_log_bytes > 95% of cap,
// or process is hot but last_write_ts > 24h old.
//
// Mount BEFORE the catch-all `/api/audit` (Hono matches in registration
// order; the `/api/audit/health` path needs to win over a generic prefix).
app.get(
  "/api/audit/health",
  createAuditHealthHandler({ audit, ringCapacity: 10_000 }),
);

// ---------------------------------------------------------------------------
// /api/audit/aggregate — same-origin Hono sub-app proxying `aggregateAudit()`.
// ---------------------------------------------------------------------------
// Thin HTTP wrapper around the same surface the `audit_aggregate` MCP tool
// exposes — lets the SPA's audit-charts UI call group-by + percentile
// aggregation without going through the JSON-RPC envelope. Read-only;
// never writes. Same-origin gated. See `audit-aggregate-route.ts` header
// for the wire shape.
//
// Mount BEFORE the catch-all `/api/audit` (Hono matches in registration
// order; the `/api/audit/aggregate` path needs to win over the generic
// prefix).
app.route("/api/audit/aggregate", createAuditAggregateRouter({ audit }));

app.get("/api/audit", (c) => {
  const auditPath = defaultAuditPath();
  const limitRaw = Number(c.req.query("limit") ?? 200);
  const offsetRaw = Number(c.req.query("offset") ?? 0);
  const limit = Math.min(
    Math.max(1, Number.isFinite(limitRaw) ? limitRaw : 200),
    1000
  );
  const offset = Math.max(0, Number.isFinite(offsetRaw) ? offsetRaw : 0);
  const filterTool = c.req.query("tool");
  const filterDecision = c.req.query("decision");

  if (!fs.existsSync(auditPath)) {
    return c.json({ rows: [], total: 0, hasMore: false });
  }

  // Read entire file. The MCP server is local; audit.log rotates at 64 MB.
  // For larger logs we'd switch to a tail-from-end seek; v2 keeps it simple.
  let raw: string;
  try {
    raw = fs.readFileSync(auditPath, "utf-8");
  } catch (err) {
    return c.json(
      { error: `audit-read-failed: ${(err as Error).message}` },
      500
    );
  }

  const lines = raw.split("\n").filter((l) => l.length > 0);
  const all: Record<string, unknown>[] = [];
  // Reverse so newest-first.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (filterTool && row.tool !== filterTool) continue;
      if (filterDecision && row.decision !== filterDecision) continue;
      all.push(row);
    } catch {
      // Malformed line; skip.
    }
  }

  const total = all.length;
  const slice = all.slice(offset, offset + limit);
  return c.json({
    rows: slice,
    total,
    hasMore: offset + slice.length < total,
  });
});

// ---------------------------------------------------------------------------
// /api/sessions — thin claudectl --json shim for the /sessions route.
// ---------------------------------------------------------------------------
// Mirrors the same logic as the `list_sessions` tool (which is registered
// with `approval: 'auto'` because it's a metadata read), but exposes it as
// a same-origin HTTP GET so the SPA's <SessionsLive /> can poll it every
// 5 s without standing up a JSON-RPC client. The brain-agent SSE path is
// way too heavy for this — claudectl --json is already cheap.
//
// Failure surface:
//   - claudectl missing      → 503 with installHint payload
//   - claudectl non-zero     → 200 with { sessions: [], warning }
//   - parse failure          → 200 with { sessions: [], warning }
//
// The brain-agent's own claude-p subprocess is filtered out (same rule as
// the tool) so the fleet view never lists itself.
app.get("/api/sessions", async (c) => {
  const claudectl = "/opt/homebrew/bin/claudectl";
  if (!fs.existsSync(claudectl)) {
    return c.json(
      {
        sessions: [],
        unreachable: true,
        installHint: "brew install claudectl",
        message: `claudectl not found at ${claudectl}`,
      },
      503
    );
  }
  // Use Bun.spawn so we don't block the event loop. spawnSync would still work
  // (claudectl is fast) but async keeps the audit endpoint pattern consistent.
  let stdout = "";
  let stderr = "";
  let exitCode: number | null = null;
  try {
    const proc = (Bun as unknown as {
      spawn: (cmd: string[], opts: Record<string, unknown>) => {
        stdout: ReadableStream;
        stderr: ReadableStream;
        exited: Promise<number>;
        kill: () => void;
      };
    }).spawn([claudectl, "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const timeout = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        /* already dead */
      }
    }, 5000);
    [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    exitCode = await proc.exited;
    clearTimeout(timeout);
  } catch (err) {
    return c.json(
      {
        sessions: [],
        warning: `claudectl spawn failed: ${(err as Error).message}`,
      },
      200
    );
  }
  if (exitCode !== 0 && !stdout) {
    return c.json({
      sessions: [],
      warning: `claudectl exited ${exitCode}: ${stderr.slice(0, 200)}`,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (e) {
    return c.json({
      sessions: [],
      warning: `claudectl output was not JSON: ${(e as Error).message}`,
    });
  }
  const arr = Array.isArray(parsed) ? parsed : [];
  const ourPid = process.pid;
  const filtered = arr.filter((s) => {
    if (typeof s !== "object" || s === null) return false;
    const pid = (s as { pid?: number }).pid;
    return pid !== ourPid;
  });
  return c.json({ sessions: filtered, count: filtered.length });
});

// ---------------------------------------------------------------------------
// /api/audit/append — Themis KVKK Madde 11 deletion-row sink (Hephaestus-3)
// ---------------------------------------------------------------------------
// The DataDeletionRequest UI calls Themis's `executeKVKKDeletion(req, ctx)`
// engine; the live `ctx.appendAuditRow(row)` adapter (in
// `@markview/storage/kvkk-deletion-adapter`) POSTs the row here so it lands
// in the durable JSONL log alongside every other audited operation.
//
// Same-origin guarded: a remote actor must not be able to forge KVKK audit
// rows even on a misconfigured firewall. We accept Origin: localhost:5173
// or 127.0.0.1:5173 (the SPA dev server) — mirroring Iris's pattern.
//
// Shape contract: the body is Themis's `AuditRow` from
// `@markview/veil/kvkk-deletion`, which is WIDER than the audit log's
// internal AuditRow (decision: 'allowed' | 'error' vs 'allow' | 'deny';
// no transport / duration_ms / approval_decision). We map at the boundary:
//   - decision: 'allowed' -> 'allow'; 'error' -> 'deny' (the engine names
//     partial-failure rows 'error' but the durable log uses 'deny' for
//     anything non-allow).
//   - transport: 'sse-internal' (the adapter is an in-process call from
//     the SPA via the local API; the brain agent stdio surface is not in
//     play here).
//   - duration_ms: 0 (the engine pre-computed the durations across its
//     four phases; a single number on the audit row would lose detail.
//     Forensic readers correlate via args_hash to the engine's record).
//   - reason carries the engine's bilingual / error-decorated reason
//     verbatim (it's already PII-safe — Themis's engine guarantees it).
const KVKK_AUDIT_ALLOWED_ORIGINS = new Set([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);
app.post("/api/audit/append", async (c) => {
  const origin = c.req.header("Origin");
  if (!origin || !KVKK_AUDIT_ALLOWED_ORIGINS.has(origin)) {
    return c.json(
      { error: "same-origin required (markview MCP is local-only)" },
      403,
    );
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  if (!body || typeof body !== "object") {
    return c.json({ error: "expected AuditRow object" }, 400);
  }
  const row = body as Record<string, unknown>;
  // Required-field validation — fail closed. The forensic value of an
  // audit row is zero if any of these are missing.
  const requiredStringFields = [
    "ts",
    "tool",
    "args_hash",
    "decision",
    "reason",
    "tier",
    "message_preview",
    "reply_preview",
    "client_id",
  ];
  for (const f of requiredStringFields) {
    if (typeof row[f] !== "string" || (row[f] as string).length === 0) {
      return c.json({ error: `missing or empty field: ${f}` }, 400);
    }
  }
  if (typeof row.documents_deleted_count !== "number") {
    return c.json(
      { error: "missing or non-numeric: documents_deleted_count" },
      400,
    );
  }
  // Tool gate — only KVKK-deletion rows accepted on this endpoint. Other
  // audit subsystems use audit.append directly via in-process calls.
  if (row.tool !== "kvkk_delete") {
    return c.json(
      { error: `unsupported tool on this endpoint: ${String(row.tool)}` },
      400,
    );
  }
  const decisionRaw = String(row.decision);
  if (decisionRaw !== "allowed" && decisionRaw !== "error") {
    return c.json(
      { error: `invalid decision: ${decisionRaw} (expected allowed|error)` },
      400,
    );
  }
  const decisionForLog: "allow" | "deny" =
    decisionRaw === "allowed" ? "allow" : "deny";

  // Synthesize the row id ourselves — the audit log has no id field, but
  // the adapter's contract requires an opaque id token the UI can copy
  // for the bar association. Use a high-entropy `kvkk-delete-` prefix so
  // a future audit_search filter can find them.
  const auditId = `kvkk-delete-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  audit.append({
    ts: String(row.ts),
    tool: "kvkk_delete",
    args_hash: String(row.args_hash),
    decision: decisionForLog,
    reason: String(row.reason),
    duration_ms: 0,
    transport: "sse-internal",
    client_id: String(row.client_id),
    message_preview: String(row.message_preview),
    reply_preview: String(row.reply_preview),
    tier: row.tier as "internal",
    session_id: auditId,
  });
  return c.json({ id: auditId });
});

// Raw export — same file, served as `application/x-ndjson` so a click in the
// SPA downloads the JSONL verbatim.
app.get("/api/audit/export", (c) => {
  const auditPath = defaultAuditPath();
  if (!fs.existsSync(auditPath)) {
    return c.body("", 200, { "content-type": "application/x-ndjson" });
  }
  const raw = fs.readFileSync(auditPath, "utf-8");
  return c.body(raw, 200, {
    "content-type": "application/x-ndjson",
    "content-disposition": 'attachment; filename="markview-audit.jsonl"',
  });
});

// ---------------------------------------------------------------------------
// Brain agent supervisor + chat SSE endpoint
// ---------------------------------------------------------------------------
const brainAgent = new BrainAgentSupervisor({
  personaPath: path.join(realVaultPath, "agents", "brain.md"),
  cwd: realVaultPath,
});
// Supervisor-only: stdio children of another `claude` must not start the
// brain-agent subprocess. Without this, the spawned `claude -p` re-loads
// markview-brain via its own MCP config and recursively spawns another brain
// agent → fork bomb.
if (IS_SUPERVISOR) brainAgent.start();

app.post(
  "/api/brain/chat",
  createChatSseHandler({
    supervisor: brainAgent,
    audit,
    // veilCtx omitted in v1 — Veil adapters live in the SPA / Settings panel;
    // the SSE handler emits a default `internal`-tier badge until wired.
  })
);

// ---------------------------------------------------------------------------
// /api/brain/docs + /api/brain/events — Glaucus's orbit-pulse pair.
// ---------------------------------------------------------------------------
// `/docs` is a same-origin GET returning `{ docs: BrainDocSummary[] }`. v1
// ships an empty body until the supervisor maintains a per-doc registry;
// the SPA hook (`use-brain-docs.ts`) renders zero-state without erroring.
//
// `/events` is a same-origin SSE stream that emits `{ type: 'pulse', docIds,
// pids, tool, ts }` whenever the brain-agent supervisor sees a `tool_use`
// in the live `claude -p` stream-json output. The orbit subscribes via
// EventSource and pulses doc nodes on each frame.
//
// Both endpoints are loopback-only by design; the Origin allowlist is the
// same one used by `/api/integrations/*`, `/api/audit/health`, and the
// KVKK audit-append sink.
app.route(
  "/api/brain",
  createBrainDocsRouter({ supervisor: brainAgent }),
);

// ---------------------------------------------------------------------------
// Operator escape hatch — POST /api/brain/release
// ---------------------------------------------------------------------------
// The chat header's "force release" link calls this. NOT approval-gated:
// this is a recovery action (clear stuck slot + SIGTERM child for respawn),
// not a destructive one. Idempotent — calling it on an idle supervisor
// returns { released: false } and does nothing harmful.
app.post("/api/brain/release", (c) => {
  const released = brainAgent.forceReleasePending();
  return c.json({ released });
});

// ---------------------------------------------------------------------------
// Crash-resume — GET/POST /api/brain/last-message
// ---------------------------------------------------------------------------
// The SPA queries this on mount AND after seeing an `agent_recovered` SSE
// event so it can render a "your last question was lost — resume?" banner.
// POST with `{ action: 'dismiss' }` clears the saved message server-side.
// See last-message.ts header for the threat model (loopback-only in v1).
app.get(
  "/api/brain/last-message",
  createGetLastMessageHandler({ supervisor: brainAgent }),
);
app.post(
  "/api/brain/last-message",
  createPostLastMessageHandler({ supervisor: brainAgent }),
);

// ---------------------------------------------------------------------------
// /api/health/system — Asclepius's self-test endpoint.
// ---------------------------------------------------------------------------
// 8 probes: claude_binary, audit_log_writable, supervisor_alive,
// vault_path_accessible, wgsl_kernels_compile (warn, browser-only),
// embedding_model_loaded, integrations_slack, integrations_gmail.
// Per-probe 2s timeout via Promise.race; total budget 5s. Same-origin gated.
// See system-health.ts header for the wire shape and threat model.
app.route(
  "/api/health/system",
  createSystemHealthRouter({
    audit,
    supervisor: brainAgent,
    vaultPath: realVaultPath,
  }),
);

const shutdown = async (sig: NodeJS.Signals) => {
  console.error(
    `[mcp] received ${sig} — shutting down brain agent + sessions + integrations`
  );
  await Promise.allSettled([
    brainAgent.stop(),
    sessionsSupervisor.stop(),
    integrationOrchestrator.stopAll(),
  ]);
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

// ---------------------------------------------------------------------------
// stdio transport (Claude Code consumption)
// ---------------------------------------------------------------------------
startStdioTransport({
  registry,
  audit,
  vaultPath: realVaultPath,
  serverName: SERVER_NAME,
  serverVersion: SERVER_VERSION,
  permissionGate,
});

// ---------------------------------------------------------------------------
// Bun.serve with WS upgrade
// ---------------------------------------------------------------------------
const wsHandler = createWsHandler({
  registry,
  audit,
  vaultPath: realVaultPath,
  serverName: SERVER_NAME,
  serverVersion: SERVER_VERSION,
  permissionGate,
});

declare const Bun:
  | undefined
  | {
      serve: (opts: unknown) => { port: number };
    };

// HTTP/WS listener runs only on the supervisor instance (set via the launchd
// plist's MARKVIEW_BRAIN_ROLE=supervisor env var). Stdio MCP children loaded
// by other `claude` processes serve JSON-RPC over stdio and skip Bun.serve —
// avoids $PORT contention with the dev server (5417) and is half the recursion
// gate (the other half is on the brain-agent + integrations side above).
if (typeof Bun !== "undefined" && IS_SUPERVISOR) {
  Bun.serve({
    port: PORT,
    // Brain-agent SSE streams can stay open for the duration of a long
    // claude-p reply (cold start ~15-30s, complex tool-use turns longer).
    // Bun's DEFAULT 10s idleTimeout hangs up mid-stream → the abort path
    // SIGTERMs the subprocess, forcing a respawn for the next turn (which
    // is exactly the "stuck busy" failure mode this hardening pass fights).
    //
    // Bun.serve caps idleTimeout at 255 seconds (the runtime errors with
    // "expects idleTimeout to be 255 or less" if you pass higher). 255s is
    // ≈ 4.25 min — comfortably above any realistic claude-p turn including
    // tool-heavy chains. For the rare turn that actually exceeds 255s of
    // wall-clock SILENCE, the supervisor's 60s watchdog fires first and
    // surfaces a recoverable error before the socket level ever cares.
    //
    // Heartbeats inside the SSE stream (token/tool_use events) ALSO reset
    // the idle counter — silence is what triggers timeout, not duration —
    // so a chatty 10-minute turn stays alive on its own event stream.
    idleTimeout: 255,
    fetch(req: Request, server: { upgrade: (r: Request, opts?: unknown) => boolean }) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        if (server.upgrade(req, { data: {} })) return undefined;
        return new Response("upgrade failed", { status: 400 });
      }
      return app.fetch(req);
    },
    websocket: {
      open(ws: { send: (m: string) => void; data?: { clientId?: string } }) {
        wsHandler.open(ws);
      },
      message(
        ws: { send: (m: string) => void; data?: { clientId?: string } },
        data: string | ArrayBuffer | Uint8Array
      ) {
        wsHandler.message(ws, data);
      },
      close(ws: { send: (m: string) => void; data?: { clientId?: string } }) {
        wsHandler.close(ws);
      },
    },
  });
  console.log(
    `[mcp] ${SERVER_NAME}@${SERVER_VERSION} listening http://localhost:${PORT} ws://localhost:${PORT}/ws · vault=${realVaultPath} · ${registry.list().length} tools`
  );
} else if (!IS_SUPERVISOR) {
  // stderr only — stdout is the JSON-RPC channel.
  console.error(
    `[mcp] ${SERVER_NAME}@${SERVER_VERSION} stdio-only · vault=${realVaultPath} · ${registry.list().length} tools`
  );
} else {
  console.error("[mcp] Bun runtime required. Run with: bun run dev:mcp");
}

function expandHome(p: string): string {
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  if (p === "~") return os.homedir();
  return p;
}

// NB: deliberately no `export default app` — Bun's auto-serve detection would
// see a Hono app on the default export and try to bind the port a second time
// after our explicit `Bun.serve` has already taken it.
export { app, registry };
