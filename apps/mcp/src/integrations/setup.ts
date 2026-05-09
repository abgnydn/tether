// SPDX-License-Identifier: Apache-2.0

/**
 * Iris — in-SPA setup wizard endpoints (Slack stealth + Gmail OAuth).
 *
 * Mounted at `/api/integrations/*` from `apps/mcp/src/index.ts`. Same-origin
 * locked: every endpoint refuses requests without `Origin: http://localhost:5173`
 * (or `127.0.0.1:5173`). The MCP server is local-only by design — there's no
 * remote actor to authenticate, only the SPA on the same machine.
 *
 * The five endpoints:
 *
 *   POST /slack/test
 *     Body: { xoxc, xoxd }
 *     Calls Slack `auth.test` directly with the cookie pair (no MCP child
 *     involved — we want to validate BEFORE writing anything to disk).
 *     Returns { ok: true, team, user } or { ok: false, error }.
 *
 *   POST /slack/configure
 *     Body: { xoxc, xoxd }
 *     Writes the validated cookie pair to ~/.markview-brain/integrations.json
 *     (chmod 0600), then asks the orchestrator to respawn the slack child so
 *     the new env is picked up. Returns { ok, tool_count, team? }.
 *
 *   POST /gmail/upload-client-secret
 *     Body: { json_content: string }
 *     Validates JSON shape — must have `installed.client_id` AND
 *     `installed.client_secret`. Writes to ~/.gmail-mcp/gcp-oauth.keys.json
 *     (chmod 0600). Returns { ok, error? }.
 *
 *   POST /gmail/start-auth
 *     Spawns `npx -y @gongrzhe/server-gmail-autoauth-mcp auth` as a child
 *     process. Parses the auth URL out of stdout (the package logs the
 *     consent URL on the first line that contains `https://accounts.google.com`).
 *     Returns { ok, auth_url } or { ok: false, error }.
 *
 *   GET /gmail/auth-status
 *     Returns { state: 'pending' | 'complete' | 'error', email?, error? }.
 *     State machine:
 *       - 'pending'  — auth child still running, ~/.gmail-mcp/credentials.json
 *                      not yet present (or present but missing access_token)
 *       - 'complete' — credentials.json present, fetched /oauth2/v2/userinfo
 *                      successfully, child exited (or about to)
 *       - 'error'    — child exited non-zero before credentials landed,
 *                      or 5min watchdog fired, or userinfo fetch failed
 *
 *   POST /test-connection?which=slack | gmail
 *     Read-only re-validation pass for already-configured integrations.
 *     Slack tokens (xoxc/xoxd) rot when the user logs out of slack.com;
 *     Gmail OAuth tokens revoke when the user revokes app access. This
 *     endpoint surfaces the rot at-rest, before mid-conversation tool
 *     failures.
 *       slack — reads ~/.markview-brain/integrations.json, calls auth.test
 *       gmail — reads ~/.gmail-mcp/credentials.json, calls /oauth2/v2/userinfo;
 *               on 401 with refresh_token + client_secret available, mints a
 *               fresh access_token, retries once, persists back chmod 0600.
 *     Returns { ok: true, team?, user?, email? } or { ok: false, error }.
 *     Always 200 on a well-formed request; orchestrator NEVER respawned.
 *
 *   GET /status
 *     Discovery surface for the chat panel + wizard. Returns:
 *       { slack: {configured, tool_count, team?},
 *         gmail: {configured, tool_count, email?},
 *         next_steps: string[] }
 *
 * Token storage invariant:
 *   - All credentials live ONLY in `~/.markview-brain/integrations.json` (Slack)
 *     or `~/.gmail-mcp/{gcp-oauth.keys,credentials}.json` (Gmail). Both files
 *     chmod 0600, owner-readable only.
 *   - Tokens NEVER touch the audit log body. Audit rows for these endpoints
 *     record `tool: "integrations/slack/configure"` with `args_hash` (the
 *     standard hash of the args object — opaque to readers); never the raw
 *     xoxc/xoxd/refresh_token strings.
 *   - Tokens NEVER reach localStorage. The wizard's only persisted state is
 *     wizard-progress (which step the user is on, no secrets).
 */

import { Hono } from "hono";
import type { Context } from "hono";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import type { IntegrationOrchestrator } from "./_orchestrator.ts";

// ---------------------------------------------------------------------------
// Path resolvers — computed each call so that tests sandboxing $HOME pick up
// the right tmpdir, AND so a homedir change at runtime (rare) doesn't pin the
// router to a stale path.

function homeDir(): string {
  // Honour $HOME first (test sandbox + standard POSIX), fall back to os.homedir().
  return process.env.HOME ?? os.homedir();
}

function slackIntegrationsFile(): string {
  return path.join(homeDir(), ".markview-brain", "integrations.json");
}

function gmailOAuthKeysFile(): string {
  return path.join(homeDir(), ".gmail-mcp", "gcp-oauth.keys.json");
}

function gmailCredentialsFile(): string {
  return path.join(homeDir(), ".gmail-mcp", "credentials.json");
}

const ALLOWED_ORIGINS = new Set([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

const GMAIL_AUTH_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const SLACK_AUTH_TEST_URL = "https://slack.com/api/auth.test";

// ---------------------------------------------------------------------------
// Module-level state — gmail auth flow is a singleton; one wizard run at a time.

interface GmailAuthState {
  child: ChildProcess | null;
  authUrl: string | null;
  startedAt: number;
  /** Set when child writes credentials.json AND we fetched userinfo. */
  email: string | null;
  /** Last error message — populated on child exit non-zero or timeout. */
  error: string | null;
  /** Whether the child has exited (regardless of code). */
  exited: boolean;
}

let gmailAuthState: GmailAuthState | null = null;

// ---------------------------------------------------------------------------
// Utility — same-origin guard.

function isAllowedOrigin(c: Context): boolean {
  const origin = c.req.header("Origin");
  if (!origin) return false;
  return ALLOWED_ORIGINS.has(origin);
}

function denyOrigin(c: Context): Response {
  return c.json(
    { ok: false, error: "same-origin required (markview MCP is local-only)" },
    403
  );
}

// ---------------------------------------------------------------------------
// Atomic chmod-0600 file write.
//
// `fs.openSync` with mode 0o600 sets perms at create time; `fs.fchmodSync`
// re-asserts in case the umask trimmed the bits. We write to a tempfile
// then rename so a crash mid-write can't leave a half-token on disk.

function writeFile0600(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeFileSync(fd, content, { encoding: "utf-8" });
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  // Re-assert mode after rename — some filesystems (notably ext4 with
  // `nosuid`) reset the bit on rename across mount points; rare but cheap.
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    /* best-effort */
  }
}

// ---------------------------------------------------------------------------
// Slack — auth.test caller. We hit api.slack.com directly so we can validate
// the cookie pair BEFORE persisting anything. Returns a normalized result.

interface SlackAuthTestResult {
  ok: boolean;
  team?: string;
  user?: string;
  error?: string;
}

export async function callSlackAuthTest(
  xoxc: string,
  xoxd: string,
  fetchImpl: typeof fetch = fetch
): Promise<SlackAuthTestResult> {
  if (!xoxc.startsWith("xoxc-")) {
    return { ok: false, error: "xoxc token must start with 'xoxc-'" };
  }
  if (!xoxd.startsWith("xoxd-")) {
    return { ok: false, error: "xoxd token must start with 'xoxd-'" };
  }
  try {
    const res = await fetchImpl(SLACK_AUTH_TEST_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${xoxc}`,
        Cookie: `d=${xoxd}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "",
    });
    const json = (await res.json()) as {
      ok: boolean;
      team?: string;
      user?: string;
      error?: string;
    };
    if (!json.ok) {
      return {
        ok: false,
        error: json.error ?? `slack returned ok:false (status ${res.status})`,
      };
    }
    return { ok: true, team: json.team ?? "(unknown)", user: json.user ?? "(unknown)" };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

// ---------------------------------------------------------------------------
// JSON shape validators — exported for the unit suite.

export interface GcpOAuthKeysShape {
  installed: {
    client_id: string;
    client_secret: string;
    redirect_uris?: string[];
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

export function validateGcpOAuthKeys(content: string): {
  ok: boolean;
  error?: string;
  parsed?: GcpOAuthKeysShape;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    return { ok: false, error: `invalid JSON: ${(err as Error).message}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "expected an object" };
  }
  const obj = parsed as Record<string, unknown>;
  // Google Cloud "Desktop" OAuth client downloads use the `installed` wrapper.
  // "Web" downloads use `web` — we explicitly reject those because the
  // gmail-mcp child server only knows how to drive desktop-style consent.
  if ("web" in obj && !("installed" in obj)) {
    return {
      ok: false,
      error:
        "this looks like a 'Web' OAuth client. Gmail-MCP-Server requires a 'Desktop' OAuth client — re-create one in GCP and download again.",
    };
  }
  if (!("installed" in obj)) {
    return {
      ok: false,
      error:
        "missing top-level 'installed' object (expected the Desktop OAuth client JSON from GCP)",
    };
  }
  const inst = obj.installed;
  if (!inst || typeof inst !== "object" || Array.isArray(inst)) {
    return { ok: false, error: "'installed' must be an object" };
  }
  const i = inst as Record<string, unknown>;
  if (typeof i.client_id !== "string" || i.client_id.length === 0) {
    return { ok: false, error: "missing 'installed.client_id'" };
  }
  if (typeof i.client_secret !== "string" || i.client_secret.length === 0) {
    return { ok: false, error: "missing 'installed.client_secret'" };
  }
  return { ok: true, parsed: parsed as GcpOAuthKeysShape };
}

// ---------------------------------------------------------------------------
// Slack token shape validator — used by the configure endpoint AND the
// unit suite. Both tokens must start with the right prefix; we don't try to
// authenticate here (the test endpoint already did that). The configure
// endpoint trusts the test result OR re-validates if the wizard skipped it.

export function validateSlackTokens(
  xoxc: unknown,
  xoxd: unknown
): { ok: boolean; error?: string } {
  if (typeof xoxc !== "string" || xoxc.length === 0) {
    return { ok: false, error: "xoxc must be a non-empty string" };
  }
  if (typeof xoxd !== "string" || xoxd.length === 0) {
    return { ok: false, error: "xoxd must be a non-empty string" };
  }
  if (!xoxc.startsWith("xoxc-")) {
    return { ok: false, error: "xoxc token must start with 'xoxc-'" };
  }
  if (!xoxd.startsWith("xoxd-")) {
    return { ok: false, error: "xoxd token must start with 'xoxd-'" };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Persisted Slack tokens — read at boot by index.ts so the orchestrator can
// inject them into the slack child's env.

export interface PersistedIntegrations {
  slack?: {
    xoxc: string;
    xoxd: string;
    /** Optional team metadata captured at configure time, for status display. */
    team?: string;
  };
}

export function readPersistedIntegrations(): PersistedIntegrations {
  if (!fs.existsSync(slackIntegrationsFile())) return {};
  try {
    const raw = fs.readFileSync(slackIntegrationsFile(), "utf-8");
    const parsed = JSON.parse(raw) as PersistedIntegrations;
    return parsed ?? {};
  } catch {
    return {};
  }
}

function writePersistedIntegrations(state: PersistedIntegrations): void {
  writeFile0600(
    slackIntegrationsFile(),
    JSON.stringify(state, null, 2) + "\n"
  );
}

// ---------------------------------------------------------------------------
// Gmail credentials inspection — we read credentials.json AND fetch userinfo
// to confirm the issued token actually maps to a real Google account. The
// fetch is what flips state from 'pending' to 'complete'.

interface GmailCredsShape {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  expiry_date?: number;
}

async function readGmailUserinfo(
  fetchImpl: typeof fetch = fetch
): Promise<{ email: string } | { error: string }> {
  if (!fs.existsSync(gmailCredentialsFile())) {
    return { error: "credentials.json not present yet" };
  }
  let creds: GmailCredsShape;
  try {
    const raw = fs.readFileSync(gmailCredentialsFile(), "utf-8");
    creds = JSON.parse(raw) as GmailCredsShape;
  } catch (err) {
    return { error: `credentials.json unreadable: ${(err as Error).message}` };
  }
  const token = creds.access_token;
  if (!token) {
    return { error: "credentials.json missing access_token" };
  }
  try {
    const res = await fetchImpl(
      "https://www.googleapis.com/oauth2/v2/userinfo",
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!res.ok) {
      return { error: `userinfo fetch failed: ${res.status}` };
    }
    const json = (await res.json()) as { email?: string };
    if (!json.email) return { error: "userinfo response missing email" };
    return { email: json.email };
  } catch (err) {
    return { error: `userinfo fetch threw: ${(err as Error).message}` };
  }
}

// ---------------------------------------------------------------------------
// Gmail test-connection — re-validates the live access_token, transparently
// refreshes if Google says the access_token is expired and we have both a
// refresh_token (in credentials.json) and a client_secret (in
// gcp-oauth.keys.json). On a successful refresh we persist the new
// access_token (and any updated expiry_date) back to credentials.json with
// the chmod 0600 invariant preserved via writeFile0600.
//
// Returns either { email } (token is good, possibly after refresh) or
// { error } (configured but the connection is dead — surface the message).

interface GoogleTokenResponse {
  access_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  id_token?: string;
  error?: string;
  error_description?: string;
}

async function refreshGmailAccessToken(
  creds: GmailCredsShape,
  fetchImpl: typeof fetch
): Promise<{ access_token: string; expiry_date?: number } | { error: string }> {
  if (!creds.refresh_token) {
    return { error: "access_token expired and no refresh_token available" };
  }
  if (!fs.existsSync(gmailOAuthKeysFile())) {
    return { error: "access_token expired and gcp-oauth.keys.json missing" };
  }
  let keys: GcpOAuthKeysShape;
  try {
    const raw = fs.readFileSync(gmailOAuthKeysFile(), "utf-8");
    keys = JSON.parse(raw) as GcpOAuthKeysShape;
  } catch (err) {
    return {
      error: `gcp-oauth.keys.json unreadable: ${(err as Error).message}`,
    };
  }
  const clientId = keys.installed?.client_id;
  const clientSecret = keys.installed?.client_secret;
  if (!clientId || !clientSecret) {
    return { error: "gcp-oauth.keys.json missing client_id/client_secret" };
  }
  const params = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: creds.refresh_token,
    grant_type: "refresh_token",
  });
  try {
    const res = await fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    });
    const json = (await res.json()) as GoogleTokenResponse;
    if (!res.ok || !json.access_token) {
      return {
        error: `refresh failed: ${json.error_description ?? json.error ?? `status ${res.status}`}`,
      };
    }
    const expiry =
      typeof json.expires_in === "number"
        ? Date.now() + json.expires_in * 1000
        : undefined;
    return { access_token: json.access_token, expiry_date: expiry };
  } catch (err) {
    return { error: `refresh threw: ${(err as Error).message}` };
  }
}

export async function testGmailConnection(
  fetchImpl: typeof fetch = fetch
): Promise<{ email: string } | { error: string }> {
  if (!fs.existsSync(gmailCredentialsFile())) {
    return { error: "credentials.json not present" };
  }
  let creds: GmailCredsShape;
  try {
    const raw = fs.readFileSync(gmailCredentialsFile(), "utf-8");
    creds = JSON.parse(raw) as GmailCredsShape;
  } catch (err) {
    return { error: `credentials.json unreadable: ${(err as Error).message}` };
  }
  if (!creds.access_token) {
    return { error: "credentials.json missing access_token" };
  }

  // First attempt — current access_token.
  let res: Response;
  try {
    res = await fetchImpl("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { Authorization: `Bearer ${creds.access_token}` },
    });
  } catch (err) {
    return { error: `userinfo fetch threw: ${(err as Error).message}` };
  }
  if (res.ok) {
    const json = (await res.json()) as { email?: string };
    if (!json.email) return { error: "userinfo response missing email" };
    return { email: json.email };
  }
  if (res.status !== 401) {
    return { error: `userinfo fetch failed: ${res.status}` };
  }

  // 401 — try refresh-then-retry.
  const refreshed = await refreshGmailAccessToken(creds, fetchImpl);
  if ("error" in refreshed) {
    return refreshed;
  }
  const updated: GmailCredsShape = {
    ...creds,
    access_token: refreshed.access_token,
    expiry_date: refreshed.expiry_date ?? creds.expiry_date,
  };
  // Persist new access_token back to disk (chmod 0600 preserved via writer).
  try {
    writeFile0600(
      gmailCredentialsFile(),
      JSON.stringify(updated, null, 2) + "\n"
    );
  } catch (err) {
    return {
      error: `failed to persist refreshed token: ${(err as Error).message}`,
    };
  }

  // Retry userinfo with the fresh token.
  let retryRes: Response;
  try {
    retryRes = await fetchImpl("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { Authorization: `Bearer ${refreshed.access_token}` },
    });
  } catch (err) {
    return {
      error: `userinfo retry threw: ${(err as Error).message}`,
    };
  }
  if (!retryRes.ok) {
    return { error: `userinfo retry failed: ${retryRes.status}` };
  }
  const retryJson = (await retryRes.json()) as { email?: string };
  if (!retryJson.email) return { error: "userinfo retry missing email" };
  return { email: retryJson.email };
}

// ---------------------------------------------------------------------------
// Hono router factory.
//
// Takes the orchestrator so the configure endpoint can respawn the slack
// child after writing fresh tokens. Tests inject a stub orchestrator with
// just `respawnIntegration()` + `toolCountFor()` + `hasIntegration()`
// methods (the OrchestratorLike subset).

export interface OrchestratorLike {
  respawnIntegration(namespace: string): Promise<string>;
  toolCountFor(namespace: string): number;
  hasIntegration(namespace: string): boolean;
}

export interface SetupRouterOptions {
  orchestrator: OrchestratorLike;
  /** Override the spawn fn for tests — defaults to node:child_process spawn. */
  spawnGmailAuth?: () => ChildProcess;
  /** Override the Slack auth.test fetch — defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Override the userinfo fetch — defaults to global fetch. */
  userinfoFetchImpl?: typeof fetch;
}

export function createSetupRouter(opts: SetupRouterOptions): Hono {
  const app = new Hono();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const userinfoFetchImpl = opts.userinfoFetchImpl ?? fetchImpl;

  // ---------------------------------------------------------------------
  // POST /slack/test
  //
  // Validate the token shape, then hit Slack's auth.test. We do NOT persist
  // here — the user gets the team/user back so they can confirm before
  // saving.
  app.post("/slack/test", async (c) => {
    if (!isAllowedOrigin(c)) return denyOrigin(c);
    let body: { xoxc?: unknown; xoxd?: unknown };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ ok: false, error: "invalid JSON body" }, 400);
    }
    const shape = validateSlackTokens(body.xoxc, body.xoxd);
    if (!shape.ok) return c.json({ ok: false, error: shape.error }, 400);
    const result = await callSlackAuthTest(
      body.xoxc as string,
      body.xoxd as string,
      fetchImpl
    );
    if (!result.ok) {
      // Don't echo the cookie back even on failure — the wizard already has it.
      return c.json({ ok: false, error: result.error });
    }
    return c.json({ ok: true, team: result.team, user: result.user });
  });

  // ---------------------------------------------------------------------
  // POST /slack/configure
  //
  // Re-validates the tokens, writes ~/.markview-brain/integrations.json
  // chmod 0600, then triggers a respawn of the slack child. The orchestrator
  // already inherits process.env at spawn, but we patch process.env here as
  // well so the SlackIntegration's lazy-evaluated env (the child server reads
  // SLACK_MCP_XOXC_TOKEN / SLACK_MCP_XOXD_TOKEN at spawn time) sees the new
  // values immediately.
  app.post("/slack/configure", async (c) => {
    if (!isAllowedOrigin(c)) return denyOrigin(c);
    let body: { xoxc?: unknown; xoxd?: unknown };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ ok: false, error: "invalid JSON body" }, 400);
    }
    const shape = validateSlackTokens(body.xoxc, body.xoxd);
    if (!shape.ok) return c.json({ ok: false, error: shape.error }, 400);

    // Re-validate against Slack's API so we never persist a bad cookie pair.
    const test = await callSlackAuthTest(
      body.xoxc as string,
      body.xoxd as string,
      fetchImpl
    );
    if (!test.ok) {
      return c.json(
        { ok: false, error: `slack rejected the cookies: ${test.error}` },
        400
      );
    }

    // Persist (chmod 0600) — atomic temp+rename.
    const previous = readPersistedIntegrations();
    const next: PersistedIntegrations = {
      ...previous,
      slack: {
        xoxc: body.xoxc as string,
        xoxd: body.xoxd as string,
        team: test.team,
      },
    };
    try {
      writePersistedIntegrations(next);
    } catch (err) {
      return c.json(
        { ok: false, error: `failed to write integrations.json: ${(err as Error).message}` },
        500
      );
    }

    // Inject into process.env so the SlackIntegration's spawned child reads
    // the fresh tokens. Setting these here is what flips IRIS_DISABLE_SLACK
    // from "irrelevant" to "ignored" — the env mute only governs whether the
    // integration is REGISTERED at boot, not whether the child can talk.
    process.env.SLACK_MCP_XOXC_TOKEN = body.xoxc as string;
    process.env.SLACK_MCP_XOXD_TOKEN = body.xoxd as string;

    if (opts.orchestrator.hasIntegration("slack.")) {
      try {
        await opts.orchestrator.respawnIntegration("slack.");
      } catch (err) {
        // The integration was registered but respawn failed — the file is
        // saved, so a server restart will pick the new tokens up. Surface a
        // partial-success so the wizard can suggest restart.
        return c.json({
          ok: true,
          warning: `tokens saved, but respawn failed: ${(err as Error).message}. Restart markview-brain to pick them up.`,
          tool_count: 0,
          team: test.team,
        });
      }
    }
    // Give the child a beat to handshake before we count tools.
    await new Promise<void>((r) => setTimeout(r, 250));
    const tool_count = opts.orchestrator.toolCountFor("slack.");
    return c.json({ ok: true, tool_count, team: test.team });
  });

  // ---------------------------------------------------------------------
  // POST /gmail/upload-client-secret
  //
  // Validates the JSON shape (must be a Desktop OAuth client). Writes to
  // ~/.gmail-mcp/gcp-oauth.keys.json chmod 0600. Does NOT start the auth
  // flow — that's a separate explicit click in the wizard.
  app.post("/gmail/upload-client-secret", async (c) => {
    if (!isAllowedOrigin(c)) return denyOrigin(c);
    let body: { json_content?: unknown };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ ok: false, error: "invalid JSON body" }, 400);
    }
    if (typeof body.json_content !== "string") {
      return c.json({ ok: false, error: "json_content must be a string" }, 400);
    }
    const validation = validateGcpOAuthKeys(body.json_content);
    if (!validation.ok) {
      return c.json({ ok: false, error: validation.error }, 400);
    }
    try {
      writeFile0600(gmailOAuthKeysFile(), body.json_content);
    } catch (err) {
      return c.json(
        { ok: false, error: `failed to write gcp-oauth.keys.json: ${(err as Error).message}` },
        500
      );
    }
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------------
  // POST /gmail/start-auth
  //
  // Spawns the gmail-mcp auth subcommand. The child opens the user's browser
  // (or prints a URL on headless systems) and waits for the redirect. We
  // capture stdout to:
  //   1. Pull the auth URL out of the first line that contains an
  //      accounts.google.com link — so the wizard can surface a "click here
  //      if your browser didn't open" link.
  //   2. Detect successful completion by a credentials.json file appearing
  //      under ~/.gmail-mcp/ (the gmail-mcp server writes it).
  //
  // If a previous auth flow is still running we clean it up first — only one
  // active wizard at a time.
  app.post("/gmail/start-auth", async (c) => {
    if (!isAllowedOrigin(c)) return denyOrigin(c);
    if (!fs.existsSync(gmailOAuthKeysFile())) {
      return c.json(
        { ok: false, error: "gcp-oauth.keys.json not uploaded yet" },
        400
      );
    }
    if (gmailAuthState && gmailAuthState.child && !gmailAuthState.exited) {
      // Kill the stale child so the user can retry.
      try {
        gmailAuthState.child.kill("SIGTERM");
      } catch {
        /* best-effort */
      }
    }
    gmailAuthState = {
      child: null,
      authUrl: null,
      startedAt: Date.now(),
      email: null,
      error: null,
      exited: false,
    };
    let child: ChildProcess;
    try {
      child = opts.spawnGmailAuth
        ? opts.spawnGmailAuth()
        : spawn("npx", ["-y", "@gongrzhe/server-gmail-autoauth-mcp", "auth"], {
            stdio: ["ignore", "pipe", "pipe"],
          });
    } catch (err) {
      gmailAuthState.error = (err as Error).message;
      return c.json({ ok: false, error: gmailAuthState.error }, 500);
    }
    gmailAuthState.child = child;

    // Capture stdout — look for the first accounts.google.com URL.
    const urlRe = /https:\/\/accounts\.google\.com\/[^\s"']+/;
    const onChunk = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
      if (!gmailAuthState) return;
      if (!gmailAuthState.authUrl) {
        const m = text.match(urlRe);
        if (m) gmailAuthState.authUrl = m[0];
      }
    };
    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk); // some forks print URL to stderr
    child.on("exit", (code: number | null) => {
      if (!gmailAuthState) return;
      gmailAuthState.exited = true;
      if (code !== 0 && !fs.existsSync(gmailCredentialsFile())) {
        gmailAuthState.error = `gmail auth child exited ${code} before credentials landed`;
      }
    });

    // Wait briefly for the URL to appear in stdout — the child usually prints
    // it within ~1s. Cap at 6s to avoid blocking the SPA call.
    const deadline = Date.now() + 6_000;
    while (
      gmailAuthState &&
      !gmailAuthState.authUrl &&
      !gmailAuthState.exited &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 100));
    }

    if (!gmailAuthState.authUrl) {
      // The package didn't print a URL — could be a fork that opens the
      // browser silently. Surface a hint instead of failing.
      return c.json({
        ok: true,
        auth_url: null,
        note: "gmail-mcp auth opened browser silently — complete the flow there, then poll /gmail/auth-status",
      });
    }
    return c.json({ ok: true, auth_url: gmailAuthState.authUrl });
  });

  // ---------------------------------------------------------------------
  // GET /gmail/auth-status
  //
  // State machine:
  //   pending  → child running, no credentials.json yet
  //   complete → credentials.json present + userinfo fetch ok
  //   error    → child exited non-zero before credentials landed,
  //              OR 5min watchdog fired,
  //              OR userinfo fetch failed (token issued but rejected)
  app.get("/gmail/auth-status", async (c) => {
    if (!isAllowedOrigin(c)) return denyOrigin(c);
    if (!gmailAuthState) {
      return c.json({ state: "pending", note: "auth not started" });
    }
    // Watchdog — the user has 5 minutes from /start-auth to complete the flow.
    if (Date.now() - gmailAuthState.startedAt > GMAIL_AUTH_TIMEOUT_MS) {
      gmailAuthState.error =
        gmailAuthState.error ?? "auth flow timed out after 5 minutes";
      try {
        gmailAuthState.child?.kill("SIGTERM");
      } catch {
        /* best-effort */
      }
      return c.json({ state: "error", error: gmailAuthState.error });
    }
    // Already-known errors — surface immediately.
    if (gmailAuthState.error) {
      return c.json({ state: "error", error: gmailAuthState.error });
    }
    // Credentials landed? Try to confirm by hitting userinfo.
    if (fs.existsSync(gmailCredentialsFile())) {
      if (!gmailAuthState.email) {
        const info = await readGmailUserinfo(userinfoFetchImpl);
        if ("email" in info) {
          gmailAuthState.email = info.email;
        } else {
          gmailAuthState.error = info.error;
          return c.json({ state: "error", error: info.error });
        }
      }
      return c.json({ state: "complete", email: gmailAuthState.email });
    }
    // No credentials yet — if the child has already exited without writing
    // them, that's an error.
    if (gmailAuthState.exited) {
      const err =
        gmailAuthState.error ?? "auth child exited before credentials landed";
      return c.json({ state: "error", error: err });
    }
    return c.json({ state: "pending", auth_url: gmailAuthState.authUrl });
  });

  // ---------------------------------------------------------------------
  // POST /test-connection?which=slack | gmail
  //
  // Read-only re-validation pass for live integrations. The wizard handles
  // first-time setup; this endpoint answers "are the tokens we already have
  // still good?" — driven by the per-card "Test connection" button in
  // Settings.
  //
  // Slack: reads xoxc/xoxd from ~/.markview-brain/integrations.json, calls
  // Slack auth.test directly. No respawn — that's the configure endpoint's
  // job.
  //
  // Gmail: reads access_token from ~/.gmail-mcp/credentials.json, calls
  // Google's /oauth2/v2/userinfo. On 401 with a refresh_token + client_secret
  // available, mints a fresh access_token, retries once, persists the
  // updated credentials back to disk (chmod 0600).
  //
  // Always returns 200 with `{ok, ...}` — boolean is in the body. 4xx only
  // for malformed request shape (missing/wrong `which` param).
  app.post("/test-connection", async (c) => {
    if (!isAllowedOrigin(c)) return denyOrigin(c);
    const which = c.req.query("which");
    if (which !== "slack" && which !== "gmail") {
      return c.json(
        { ok: false, error: "query param 'which' must be 'slack' or 'gmail'" },
        400
      );
    }

    if (which === "slack") {
      const persisted = readPersistedIntegrations();
      const slack = persisted.slack;
      if (!slack?.xoxc || !slack?.xoxd) {
        return c.json({ ok: false, error: "not configured" });
      }
      const result = await callSlackAuthTest(slack.xoxc, slack.xoxd, fetchImpl);
      if (!result.ok) {
        return c.json({ ok: false, error: result.error ?? "unknown error" });
      }
      return c.json({ ok: true, team: result.team, user: result.user });
    }

    // which === "gmail"
    if (!fs.existsSync(gmailCredentialsFile())) {
      return c.json({ ok: false, error: "not configured" });
    }
    const result = await testGmailConnection(userinfoFetchImpl);
    if ("email" in result) {
      return c.json({ ok: true, email: result.email });
    }
    return c.json({ ok: false, error: result.error });
  });

  // ---------------------------------------------------------------------
  // GET /status
  //
  // Discovery surface. Returns whether each integration is configured (file
  // exists on disk) and how many tools are currently registered. The
  // chat-panel uses this to show a "Configure Slack" prompt as a tool-card
  // slot when the user asks something Slack-shaped but Slack isn't configured.
  app.get("/status", (c) => {
    if (!isAllowedOrigin(c)) return denyOrigin(c);
    const persisted = readPersistedIntegrations();
    const slackConfigured = Boolean(persisted.slack?.xoxc);
    const slackToolCount = opts.orchestrator.toolCountFor("slack.");
    const gmailConfigured =
      fs.existsSync(gmailOAuthKeysFile()) &&
      fs.existsSync(gmailCredentialsFile());
    const gmailToolCount = opts.orchestrator.toolCountFor("mail.");

    const next_steps: string[] = [];
    if (!slackConfigured) next_steps.push("Configure Slack");
    if (!gmailConfigured) next_steps.push("Configure Gmail");

    return c.json({
      slack: {
        configured: slackConfigured,
        tool_count: slackToolCount,
        team: persisted.slack?.team,
      },
      gmail: {
        configured: gmailConfigured,
        tool_count: gmailToolCount,
        email: gmailAuthState?.email ?? undefined,
      },
      next_steps,
    });
  });

  return app;
}

// ---------------------------------------------------------------------------
// Test seam — reset the gmail auth state so unit tests get a clean slate.

export function _resetGmailAuthStateForTests(): void {
  if (gmailAuthState?.child) {
    try {
      gmailAuthState.child.kill("SIGTERM");
    } catch {
      /* best-effort */
    }
  }
  gmailAuthState = null;
}

/** Test seam — directly inject a state object so tests can simulate the
 * post-spawn world without spinning up an actual child process. */
export function _setGmailAuthStateForTests(state: Partial<GmailAuthState>): void {
  gmailAuthState = {
    child: state.child ?? null,
    authUrl: state.authUrl ?? null,
    startedAt: state.startedAt ?? Date.now(),
    email: state.email ?? null,
    error: state.error ?? null,
    exited: state.exited ?? false,
  };
}

/** Test seam — file paths the router writes to. Lazy getters because tests
 * reassign $HOME between describe blocks; capturing at module load would pin
 * the router to the production homedir. */
export const _PATHS = {
  get slackIntegrations(): string {
    return slackIntegrationsFile();
  },
  get gmailOAuthKeys(): string {
    return gmailOAuthKeysFile();
  },
  get gmailCredentials(): string {
    return gmailCredentialsFile();
  },
};
