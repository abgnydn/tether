// SPDX-License-Identifier: Apache-2.0

/**
 * Hono route — `GET/POST /api/brain/last-message`.
 *
 * Asclepius's crash-resume affordance for the SPA. The supervisor tracks the
 * most recent user message we accepted, and — IF that message was lost to a
 * mid-turn subprocess crash — exposes it here so the browser can offer a
 * "your last question was lost — resume?" banner.
 *
 * Wire shape:
 *   GET  /api/brain/last-message
 *     →  { message: string | null, lostAt: ISOString | null }
 *
 *   POST /api/brain/last-message  body: { action: 'dismiss' }
 *     →  { dismissed: true }
 *
 * Read semantics:
 *   - `message` is null when nothing was lost (clean state, fresh server).
 *   - `lostAt` is the wall-clock ISO of the crash detection, used by the SPA
 *     to render "lost N min ago".
 *
 * Threat model (v1, loopback only):
 *   This endpoint exposes the user's most recent question to anyone with
 *   access to the loopback HTTP server. We're explicitly assuming a single
 *   trusted user on a developer machine — the same model as every other
 *   `/api/*` route on this server. A future hardening pass should attach a
 *   per-session token (set by the SPA on first load, returned in a cookie,
 *   verified here) before exposing this on a non-loopback transport.
 */
import type { Context } from "hono";
import type { BrainAgentSupervisor } from "./brain-agent.ts";

export interface LastMessageOptions {
  supervisor: BrainAgentSupervisor;
}

interface DismissBody {
  action?: unknown;
}

/**
 * Hono GET handler. Bind:
 *   app.get('/api/brain/last-message', createGetLastMessageHandler({ supervisor }));
 */
export function createGetLastMessageHandler(opts: LastMessageOptions) {
  return (c: Context): Response => {
    const { message, lostAt } = opts.supervisor.getLastUserMessage();
    return c.json({ message, lostAt });
  };
}

/**
 * Hono POST handler. Body: `{ action: 'dismiss' }`. Any other action shape is
 * a 400 — the route is intentionally narrow to leave room for future actions
 * (e.g. `'resume'` if we ever decide to auto-resend, which today we DO NOT).
 */
export function createPostLastMessageHandler(opts: LastMessageOptions) {
  return async (c: Context): Promise<Response> => {
    let body: DismissBody;
    try {
      body = (await c.req.json()) as DismissBody;
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    if (body.action !== "dismiss") {
      return c.json(
        { error: "unknown action; expected { action: 'dismiss' }" },
        400,
      );
    }
    opts.supervisor.clearLastUserMessage();
    return c.json({ dismissed: true });
  };
}
