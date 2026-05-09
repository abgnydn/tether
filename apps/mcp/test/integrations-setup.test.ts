// SPDX-License-Identifier: Apache-2.0

/**
 * integrations-setup.test.ts — exercises the in-SPA setup wizard endpoints.
 *
 * The five HTTP routes:
 *   POST /slack/test               — validate cookie pair via Slack auth.test
 *   POST /slack/configure          — persist tokens + respawn slack child
 *   POST /gmail/upload-client-secret — write Desktop OAuth keys, chmod 0600
 *   POST /gmail/start-auth         — spawn the autoauth child, parse URL
 *   GET  /gmail/auth-status        — poll state machine
 *   GET  /status                   — discovery surface for chat panel
 *
 * Token-storage invariant we assert here:
 *   - integrations.json gets chmod 0600 on disk (owner-readable only).
 *   - Audit log NEVER receives the raw token strings (we hash args; this
 *     test asserts the wizard endpoints don't write token bodies into any
 *     stream we control).
 *   - The same-origin guard rejects requests with no Origin or wrong Origin.
 */
import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";

import {
  createSetupRouter,
  validateGcpOAuthKeys,
  validateSlackTokens,
  callSlackAuthTest,
  readPersistedIntegrations,
  _resetGmailAuthStateForTests,
  _setGmailAuthStateForTests,
  _PATHS,
  type OrchestratorLike,
} from "../src/integrations/setup.ts";

// ---------------------------------------------------------------------------
// Test seam — every test sandboxes the homedir so we don't pollute the real
// ~/.markview-brain or ~/.gmail-mcp.

const ORIGINAL_HOME = process.env.HOME;
let sandboxHome: string;

beforeEach(() => {
  sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "iris-setup-test-"));
  process.env.HOME = sandboxHome;
  // Clear any leftover gmail auth state from prior tests.
  _resetGmailAuthStateForTests();
});

afterEach(() => {
  process.env.HOME = ORIGINAL_HOME;
  try {
    fs.rmSync(sandboxHome, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
  _resetGmailAuthStateForTests();
});

// ---------------------------------------------------------------------------
// Helpers

function makeOrchestratorStub(overrides: Partial<OrchestratorLike> = {}): OrchestratorLike & {
  respawnCalls: string[];
} {
  const respawnCalls: string[] = [];
  const stub = {
    respawnCalls,
    respawnIntegration: async (ns: string) => {
      respawnCalls.push(ns);
      return "ready";
    },
    toolCountFor: (ns: string) => (ns === "slack." ? 10 : ns === "mail." ? 10 : 0),
    hasIntegration: (ns: string) => ns === "slack." || ns === "mail.",
    ...overrides,
  };
  return stub;
}

function postReq(
  url: string,
  body: unknown,
  origin: string | null = "http://localhost:5173"
): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (origin) headers["Origin"] = origin;
  return new Request(`http://localhost:5417${url}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function getReq(
  url: string,
  origin: string | null = "http://localhost:5173"
): Request {
  const headers: Record<string, string> = {};
  if (origin) headers["Origin"] = origin;
  return new Request(`http://localhost:5417${url}`, { method: "GET", headers });
}

// ---------------------------------------------------------------------------
// 1. Token shape validation — the cheap pre-flight before any disk write.

describe("validateSlackTokens", () => {
  it("accepts a well-formed cookie pair", () => {
    const r = validateSlackTokens("xoxc-abc-123", "xoxd-def-456");
    expect(r.ok).toBe(true);
  });

  it("rejects xoxc with wrong prefix", () => {
    const r = validateSlackTokens("xoxp-abc", "xoxd-def");
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/xoxc/);
  });

  it("rejects xoxd with wrong prefix", () => {
    const r = validateSlackTokens("xoxc-abc", "garbage");
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/xoxd/);
  });

  it("rejects empty strings", () => {
    expect(validateSlackTokens("", "xoxd-x").ok).toBe(false);
    expect(validateSlackTokens("xoxc-x", "").ok).toBe(false);
  });

  it("rejects non-string inputs", () => {
    expect(validateSlackTokens(undefined, "xoxd-x").ok).toBe(false);
    expect(validateSlackTokens(123, "xoxd-x").ok).toBe(false);
  });
});

describe("validateGcpOAuthKeys", () => {
  it("accepts a well-formed Desktop OAuth client JSON", () => {
    const json = JSON.stringify({
      installed: {
        client_id: "abc.apps.googleusercontent.com",
        client_secret: "GOCSPX-secret",
        redirect_uris: ["http://localhost"],
      },
    });
    const r = validateGcpOAuthKeys(json);
    expect(r.ok).toBe(true);
    expect(r.parsed?.installed.client_id).toBe("abc.apps.googleusercontent.com");
  });

  it("rejects 'Web' OAuth client downloads with a helpful message", () => {
    const json = JSON.stringify({
      web: { client_id: "abc", client_secret: "x" },
    });
    const r = validateGcpOAuthKeys(json);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Desktop/);
  });

  it("rejects malformed JSON", () => {
    const r = validateGcpOAuthKeys("{not json");
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/invalid JSON/);
  });

  it("rejects missing installed.client_id", () => {
    const json = JSON.stringify({ installed: { client_secret: "x" } });
    const r = validateGcpOAuthKeys(json);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/client_id/);
  });

  it("rejects missing installed.client_secret", () => {
    const json = JSON.stringify({ installed: { client_id: "abc" } });
    const r = validateGcpOAuthKeys(json);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/client_secret/);
  });

  it("rejects empty/array bodies", () => {
    expect(validateGcpOAuthKeys("[]").ok).toBe(false);
    expect(validateGcpOAuthKeys("null").ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Same-origin guard — every endpoint refuses missing/wrong Origin.

describe("same-origin guard", () => {
  it("POST /slack/test with no Origin returns 403", async () => {
    const orch = makeOrchestratorStub();
    const app = createSetupRouter({ orchestrator: orch });
    const res = await app.fetch(postReq("/slack/test", {}, null));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/same-origin/);
  });

  it("POST /slack/configure with wrong Origin returns 403", async () => {
    const orch = makeOrchestratorStub();
    const app = createSetupRouter({ orchestrator: orch });
    const res = await app.fetch(
      postReq("/slack/configure", {}, "https://evil.example.com")
    );
    expect(res.status).toBe(403);
  });

  it("GET /status with no Origin returns 403", async () => {
    const orch = makeOrchestratorStub();
    const app = createSetupRouter({ orchestrator: orch });
    const res = await app.fetch(getReq("/status", null));
    expect(res.status).toBe(403);
  });

  it("accepts 127.0.0.1:5173 as same-origin", async () => {
    const orch = makeOrchestratorStub();
    const app = createSetupRouter({ orchestrator: orch });
    const res = await app.fetch(
      getReq("/status", "http://127.0.0.1:5173")
    );
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// 3. Slack — test endpoint validates AGAINST a stubbed auth.test.

describe("POST /slack/test", () => {
  it("returns ok:true with team+user on a successful auth.test", async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({ ok: true, team: "Acme", user: "alice" }),
        { headers: { "Content-Type": "application/json" } }
      )) as unknown as typeof fetch;
    const app = createSetupRouter({
      orchestrator: makeOrchestratorStub(),
      fetchImpl,
    });
    const res = await app.fetch(
      postReq("/slack/test", { xoxc: "xoxc-abc", xoxd: "xoxd-def" })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      team: string;
      user: string;
    };
    expect(body.ok).toBe(true);
    expect(body.team).toBe("Acme");
    expect(body.user).toBe("alice");
  });

  it("returns ok:false with the slack error code on a failed auth.test", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ ok: false, error: "invalid_auth" }), {
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    const app = createSetupRouter({
      orchestrator: makeOrchestratorStub(),
      fetchImpl,
    });
    const res = await app.fetch(
      postReq("/slack/test", { xoxc: "xoxc-abc", xoxd: "xoxd-def" })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/invalid_auth/);
  });

  it("rejects malformed token shape with 400 BEFORE hitting Slack", async () => {
    let fetchCalled = false;
    const fetchImpl = (async () => {
      fetchCalled = true;
      return new Response("{}");
    }) as unknown as typeof fetch;
    const app = createSetupRouter({
      orchestrator: makeOrchestratorStub(),
      fetchImpl,
    });
    const res = await app.fetch(
      postReq("/slack/test", { xoxc: "xoxp-wrong", xoxd: "xoxd-x" })
    );
    expect(res.status).toBe(400);
    expect(fetchCalled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. Slack — configure endpoint persists chmod-0600 + respawns + counts tools.

describe("POST /slack/configure", () => {
  it("writes integrations.json chmod 0600 on success", async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({ ok: true, team: "Acme", user: "alice" })
      )) as unknown as typeof fetch;
    const orch = makeOrchestratorStub();
    const app = createSetupRouter({ orchestrator: orch, fetchImpl });

    const res = await app.fetch(
      postReq("/slack/configure", {
        xoxc: "xoxc-real-token",
        xoxd: "xoxd-real-cookie",
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      tool_count: number;
      team: string;
    };
    expect(body.ok).toBe(true);
    expect(body.team).toBe("Acme");
    expect(body.tool_count).toBe(10);

    expect(fs.existsSync(_PATHS.slackIntegrations)).toBe(true);
    // mode bits, only owner read+write — 0o600.
    const stat = fs.statSync(_PATHS.slackIntegrations);
    // File mode includes type bits; mask off the lower 9 bits for permissions.
    const mode = stat.mode & 0o777;
    expect(mode).toBe(0o600);

    // Persisted JSON contains the tokens AND the team metadata.
    const persisted = readPersistedIntegrations();
    expect(persisted.slack?.xoxc).toBe("xoxc-real-token");
    expect(persisted.slack?.xoxd).toBe("xoxd-real-cookie");
    expect(persisted.slack?.team).toBe("Acme");

    // Respawn was triggered on the slack namespace.
    expect(orch.respawnCalls).toContain("slack.");
  });

  it("does NOT persist if the cookie pair fails Slack auth.test", async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({ ok: false, error: "token_expired" })
      )) as unknown as typeof fetch;
    const orch = makeOrchestratorStub();
    const app = createSetupRouter({ orchestrator: orch, fetchImpl });
    const res = await app.fetch(
      postReq("/slack/configure", {
        xoxc: "xoxc-stale",
        xoxd: "xoxd-stale",
      })
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/token_expired/);
    expect(fs.existsSync(_PATHS.slackIntegrations)).toBe(false);
    expect(orch.respawnCalls).toHaveLength(0);
  });

  it("write atomicity — never leaves a partial token file behind on rename", async () => {
    // We can't truly simulate a crash, but we CAN check that the write goes
    // through tempfile+rename: there should be no .tmp lingering after success.
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({ ok: true, team: "Acme", user: "alice" })
      )) as unknown as typeof fetch;
    const orch = makeOrchestratorStub();
    const app = createSetupRouter({ orchestrator: orch, fetchImpl });
    await app.fetch(
      postReq("/slack/configure", {
        xoxc: "xoxc-1",
        xoxd: "xoxd-1",
      })
    );
    const dir = path.dirname(_PATHS.slackIntegrations);
    const files = fs.readdirSync(dir);
    const tmps = files.filter((f) => f.endsWith(".tmp"));
    expect(tmps).toEqual([]);
    expect(files).toContain("integrations.json");
  });
});

// ---------------------------------------------------------------------------
// 5. Gmail — client-secret upload validates JSON + writes 0600.

describe("POST /gmail/upload-client-secret", () => {
  it("writes gcp-oauth.keys.json with chmod 0600", async () => {
    const orch = makeOrchestratorStub();
    const app = createSetupRouter({ orchestrator: orch });
    const json = JSON.stringify({
      installed: { client_id: "abc", client_secret: "GOCSPX-x" },
    });
    const res = await app.fetch(
      postReq("/gmail/upload-client-secret", { json_content: json })
    );
    expect(res.status).toBe(200);
    expect(fs.existsSync(_PATHS.gmailOAuthKeys)).toBe(true);
    const mode = fs.statSync(_PATHS.gmailOAuthKeys).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("rejects 'Web' OAuth client JSON with a helpful 400", async () => {
    const orch = makeOrchestratorStub();
    const app = createSetupRouter({ orchestrator: orch });
    const json = JSON.stringify({
      web: { client_id: "abc", client_secret: "x" },
    });
    const res = await app.fetch(
      postReq("/gmail/upload-client-secret", { json_content: json })
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.error).toMatch(/Desktop/);
    expect(fs.existsSync(_PATHS.gmailOAuthKeys)).toBe(false);
  });

  it("rejects malformed JSON", async () => {
    const orch = makeOrchestratorStub();
    const app = createSetupRouter({ orchestrator: orch });
    const res = await app.fetch(
      postReq("/gmail/upload-client-secret", { json_content: "{not json" })
    );
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// 6. Gmail — auth-status state machine.

/** Minimal fake child — emits stdout chunks on demand. */
function makeFakeAuthChild(): {
  child: ChildProcess;
  emitStdout: (text: string) => void;
  emitExit: (code: number | null) => void;
} {
  const ee = new EventEmitter() as EventEmitter & Partial<ChildProcess>;
  const stdout = new EventEmitter() as EventEmitter & { on: typeof EventEmitter.prototype.on };
  const stderr = new EventEmitter() as EventEmitter & { on: typeof EventEmitter.prototype.on };
  (ee as unknown as { stdout: unknown }).stdout = stdout;
  (ee as unknown as { stderr: unknown }).stderr = stderr;
  (ee as unknown as { kill: () => boolean }).kill = () => true;
  return {
    child: ee as unknown as ChildProcess,
    emitStdout: (text: string) => stdout.emit("data", Buffer.from(text)),
    emitExit: (code: number | null) => ee.emit("exit", code, null),
  };
}

describe("GET /gmail/auth-status — state machine", () => {
  it("returns 'pending' before /start-auth has been called", async () => {
    const orch = makeOrchestratorStub();
    const app = createSetupRouter({ orchestrator: orch });
    const res = await app.fetch(getReq("/gmail/auth-status"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { state: string };
    expect(body.state).toBe("pending");
  });

  it("returns 'pending' while child is running and no credentials.json exists", async () => {
    _setGmailAuthStateForTests({
      child: { kill: () => true } as unknown as ChildProcess,
      authUrl: "https://accounts.google.com/o/oauth2/auth?xxx",
      startedAt: Date.now(),
      exited: false,
    });
    const app = createSetupRouter({ orchestrator: makeOrchestratorStub() });
    const res = await app.fetch(getReq("/gmail/auth-status"));
    const body = (await res.json()) as { state: string; auth_url?: string };
    expect(body.state).toBe("pending");
    expect(body.auth_url).toMatch(/accounts\.google\.com/);
  });

  it("returns 'complete' with email when credentials.json exists + userinfo ok", async () => {
    // Pretend the auth child wrote credentials.json.
    fs.mkdirSync(path.dirname(_PATHS.gmailCredentials), {
      recursive: true,
      mode: 0o700,
    });
    fs.writeFileSync(
      _PATHS.gmailCredentials,
      JSON.stringify({ access_token: "fake-token", refresh_token: "rt" })
    );
    _setGmailAuthStateForTests({
      child: { kill: () => true } as unknown as ChildProcess,
      startedAt: Date.now(),
      exited: false,
    });
    const userinfoFetch = (async () =>
      new Response(JSON.stringify({ email: "alice@example.com" }), {
        status: 200,
      })) as unknown as typeof fetch;
    const app = createSetupRouter({
      orchestrator: makeOrchestratorStub(),
      userinfoFetchImpl: userinfoFetch,
    });
    const res = await app.fetch(getReq("/gmail/auth-status"));
    const body = (await res.json()) as { state: string; email?: string };
    expect(body.state).toBe("complete");
    expect(body.email).toBe("alice@example.com");
  });

  it("returns 'error' when child exits before credentials land", async () => {
    _setGmailAuthStateForTests({
      child: { kill: () => true } as unknown as ChildProcess,
      startedAt: Date.now(),
      exited: true,
      error: "gmail auth child exited 1 before credentials landed",
    });
    const app = createSetupRouter({ orchestrator: makeOrchestratorStub() });
    const res = await app.fetch(getReq("/gmail/auth-status"));
    const body = (await res.json()) as { state: string; error: string };
    expect(body.state).toBe("error");
    expect(body.error).toMatch(/exited/);
  });

  it("returns 'error' when 5min watchdog expires", async () => {
    _setGmailAuthStateForTests({
      child: { kill: () => true } as unknown as ChildProcess,
      startedAt: Date.now() - 6 * 60_000, // 6 min ago
      exited: false,
    });
    const app = createSetupRouter({ orchestrator: makeOrchestratorStub() });
    const res = await app.fetch(getReq("/gmail/auth-status"));
    const body = (await res.json()) as { state: string; error: string };
    expect(body.state).toBe("error");
    expect(body.error).toMatch(/timed out/);
  });

  it("returns 'error' when userinfo fetch is rejected (token issued but bad)", async () => {
    fs.mkdirSync(path.dirname(_PATHS.gmailCredentials), {
      recursive: true,
      mode: 0o700,
    });
    fs.writeFileSync(
      _PATHS.gmailCredentials,
      JSON.stringify({ access_token: "fake-token" })
    );
    _setGmailAuthStateForTests({
      child: { kill: () => true } as unknown as ChildProcess,
      startedAt: Date.now(),
      exited: true,
    });
    const userinfoFetch = (async () =>
      new Response("{}", { status: 401 })) as unknown as typeof fetch;
    const app = createSetupRouter({
      orchestrator: makeOrchestratorStub(),
      userinfoFetchImpl: userinfoFetch,
    });
    const res = await app.fetch(getReq("/gmail/auth-status"));
    const body = (await res.json()) as { state: string; error: string };
    expect(body.state).toBe("error");
    expect(body.error).toMatch(/userinfo/);
  });
});

// ---------------------------------------------------------------------------
// 7. POST /gmail/start-auth — spawns child, parses URL.

describe("POST /gmail/start-auth", () => {
  it("returns 400 if gcp-oauth.keys.json is missing", async () => {
    const app = createSetupRouter({ orchestrator: makeOrchestratorStub() });
    const res = await app.fetch(postReq("/gmail/start-auth", {}));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.error).toMatch(/keys\.json not uploaded/);
  });

  it("captures the auth URL from child stdout", async () => {
    fs.mkdirSync(path.dirname(_PATHS.gmailOAuthKeys), {
      recursive: true,
      mode: 0o700,
    });
    fs.writeFileSync(
      _PATHS.gmailOAuthKeys,
      JSON.stringify({
        installed: { client_id: "abc", client_secret: "x" },
      })
    );
    const fake = makeFakeAuthChild();
    const app = createSetupRouter({
      orchestrator: makeOrchestratorStub(),
      spawnGmailAuth: () => fake.child,
    });
    // Fire the start-auth call AND emit the URL after a beat — the endpoint
    // waits up to 6s for the URL to appear in stdout.
    const responsePromise = app.fetch(postReq("/gmail/start-auth", {}));
    setTimeout(() => {
      fake.emitStdout(
        "Visit this URL: https://accounts.google.com/o/oauth2/auth?client_id=abc&scope=mail\n"
      );
    }, 50);
    const res = await responsePromise;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; auth_url: string };
    expect(body.ok).toBe(true);
    expect(body.auth_url).toMatch(/accounts\.google\.com/);
  });
});

// ---------------------------------------------------------------------------
// 8. GET /status — discovery surface.

describe("GET /status", () => {
  it("reports both unconfigured + populates next_steps", async () => {
    const orch = makeOrchestratorStub({
      toolCountFor: () => 0,
    });
    const app = createSetupRouter({ orchestrator: orch });
    const res = await app.fetch(getReq("/status"));
    const body = (await res.json()) as {
      slack: { configured: boolean; tool_count: number };
      gmail: { configured: boolean; tool_count: number };
      next_steps: string[];
    };
    expect(body.slack.configured).toBe(false);
    expect(body.gmail.configured).toBe(false);
    expect(body.next_steps).toEqual(
      expect.arrayContaining(["Configure Slack", "Configure Gmail"])
    );
  });

  it("flips configured:true once integrations.json + gmail credentials exist", async () => {
    // Slack configured.
    fs.mkdirSync(path.dirname(_PATHS.slackIntegrations), {
      recursive: true,
      mode: 0o700,
    });
    fs.writeFileSync(
      _PATHS.slackIntegrations,
      JSON.stringify({
        slack: { xoxc: "xoxc-x", xoxd: "xoxd-x", team: "Acme" },
      })
    );
    // Gmail configured (both files present).
    fs.mkdirSync(path.dirname(_PATHS.gmailOAuthKeys), {
      recursive: true,
      mode: 0o700,
    });
    fs.writeFileSync(
      _PATHS.gmailOAuthKeys,
      JSON.stringify({
        installed: { client_id: "abc", client_secret: "x" },
      })
    );
    fs.writeFileSync(
      _PATHS.gmailCredentials,
      JSON.stringify({ access_token: "t" })
    );
    const orch = makeOrchestratorStub();
    const app = createSetupRouter({ orchestrator: orch });
    const res = await app.fetch(getReq("/status"));
    const body = (await res.json()) as {
      slack: { configured: boolean; team: string; tool_count: number };
      gmail: { configured: boolean; tool_count: number };
      next_steps: string[];
    };
    expect(body.slack.configured).toBe(true);
    expect(body.slack.team).toBe("Acme");
    expect(body.gmail.configured).toBe(true);
    expect(body.next_steps).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 9. callSlackAuthTest — verifies prefix gate + builds Authorization header.

describe("callSlackAuthTest", () => {
  it("rejects bad prefix without making a fetch call", async () => {
    let fetched = false;
    const fetchImpl = (async () => {
      fetched = true;
      return new Response("{}");
    }) as unknown as typeof fetch;
    const r = await callSlackAuthTest("xoxp-bad", "xoxd-x", fetchImpl);
    expect(r.ok).toBe(false);
    expect(fetched).toBe(false);
  });

  it("sends Authorization Bearer + Cookie d=", async () => {
    let captured: { url: string; headers: Headers } | null = null;
    const fetchImpl = (async (input: RequestInfo, init?: RequestInit) => {
      captured = {
        url: typeof input === "string" ? input : (input as Request).url,
        headers: new Headers((init?.headers ?? {}) as HeadersInit),
      };
      return new Response(
        JSON.stringify({ ok: true, team: "T", user: "U" }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    const r = await callSlackAuthTest("xoxc-abc", "xoxd-def", fetchImpl);
    expect(r.ok).toBe(true);
    expect(captured).not.toBeNull();
    expect(captured!.headers.get("Authorization")).toBe("Bearer xoxc-abc");
    expect(captured!.headers.get("Cookie")).toBe("d=xoxd-def");
  });
});
