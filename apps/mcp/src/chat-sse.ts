// SPDX-License-Identifier: Apache-2.0

// Supervisor cwd is bound at supervisor spawn time; for per-workspace tool
// dispatch, the toolOpts Proxy in index.ts handles it via AsyncLocalStorage.
// For per-workspace agent context (memory, recent files), a workspace switch
// from the SPA must explicitly trigger respawnSupervisor() — exposed but not
// auto-fired in v1.
/**
 * Hono route — `POST /api/brain/chat`.
 *
 * Body: `{ message: string, history?: Msg[] }`.
 * Returns: `text/event-stream` (SSE) with JSON payloads.
 *
 * Wire format (one message per `data: <json>\n\n` frame):
 *   { type: 'tier',         tier: 'public'|'internal'|'private'|'secret', escalated: boolean }   // first
 *   { type: 'token',        text: '…' }
 *   { type: 'tool_use',     name: '…', args: {…} }
 *   { type: 'tool_result',  name: '…', result: {…} }
 *   { type: 'error',        message: '…' }
 *   { type: 'done',         reason: '…' }                                                         // last
 *
 * Veil routing happens BEFORE the brain agent sees the message:
 *   - public/internal:  passthrough; tag the SSE with the tier badge.
 *   - private:          cohort-blend, send the real Msg through; remote-only
 *                        adapters never see raw private (that's enforced inside
 *                        the adapter, not here).
 *   - secret:           fail closed with a friendly SSE error event — never
 *                        forward to the brain agent. Frontend tells the user to
 *                        switch to a local-only backend.
 *
 * Audit: one row per chat turn, tagged `transport: sse-internal`.
 */
import type { Context } from "hono";
import type { BrainAgentSupervisor, AgentEvent } from "./brain-agent.ts";
import type { AuditLog } from "./audit.ts";
import { truncateForAudit } from "./audit.ts";
import { routeMessage, VeilRoutingError } from "@markview/veil";
import type { Ctx as VeilCtx, Msg as VeilMsg } from "@markview/veil";

export interface ChatSseOptions {
  supervisor: BrainAgentSupervisor;
  audit: AuditLog;
  /** Optional Veil routing context. When omitted, we run the heuristic-only path. */
  veilCtx?: VeilCtx;
}

interface ChatRequestBody {
  message?: unknown;
  history?: VeilMsg[];
}

/**
 * Hono handler factory. Bind it onto your app:
 *   app.post('/api/brain/chat', createChatSseHandler({ supervisor, audit, veilCtx }));
 */
export function createChatSseHandler(opts: ChatSseOptions) {
  return async (c: Context): Promise<Response> => {
    let body: ChatRequestBody;
    try {
      body = (await c.req.json()) as ChatRequestBody;
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const message = typeof body.message === "string" ? body.message : "";
    if (!message.trim()) {
      return c.json({ error: "message must be a non-empty string" }, 400);
    }

    const turnStart = performance.now();
    const turnId = `sse_${crypto.randomUUID().slice(0, 8)}`;

    // Set up the SSE stream. We use `controller.enqueue` so each event flushes
    // immediately — Hono / Bun's Response wrapper handles back-pressure.
    const encoder = new TextEncoder();
    const writeEvent = (
      controller: ReadableStreamDefaultController<Uint8Array>,
      event: Record<string, unknown>,
    ) => {
      const payload = `data: ${JSON.stringify(event)}\n\n`;
      try {
        controller.enqueue(encoder.encode(payload));
      } catch {
        // Stream already closed — caller went away. Ignore.
      }
    };

    const supervisor = opts.supervisor;
    const audit = opts.audit;
    const veilCtx = opts.veilCtx;

    let aborted = false;
    let agentIter: AsyncIterator<AgentEvent> | null = null;

    // Accumulator for streamed `token` events — concatenated and stored as
    // `reply_preview` on the audit row at end-of-turn (truncated to ~2 KB).
    // Even partial replies on error paths get stored — better than empty for
    // forensics.
    const replyBuffer: string[] = [];

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        // ---- Veil routing (BEFORE the agent sees anything) -----------------
        let tier: "public" | "internal" | "private" | "secret" = "public";
        let escalated = false;
        let outboundMessage = message;

        if (veilCtx) {
          try {
            const route = await routeMessage(message, veilCtx);
            tier = route.tier;
            escalated = route.escalated;

            // First event: the tier badge so the SPA can render it inline.
            writeEvent(controller, { type: "tier", tier, escalated });

            if (tier === "secret") {
              // Hard invariant: secret never goes to the brain agent (which is
              // a remote-capable Claude subprocess). Fail closed.
              writeEvent(controller, {
                type: "error",
                message:
                  "this content is secret-tier; route to local backend manually",
              });
              writeEvent(controller, { type: "done", reason: "secret-tier-blocked" });
              controller.close();
              const secretTrunc = truncateForAudit(message);
              await audit.append({
                ts: new Date().toISOString(),
                tool: "brain_chat",
                args_hash: `sha256:${turnId}`,
                decision: "deny",
                reason: "secret-tier-blocked",
                duration_ms: Math.round(performance.now() - turnStart),
                transport: "sse-internal",
                client_id: turnId,
                // Forensics: outbound was never sent for secret-tier, so we
                // store the ORIGINAL user message instead of the cohort-blended
                // outbound. The privacy invariant is preserved because the
                // brain never received this text — but we need to know what
                // the user TRIED to say. `audit_search` redacts this preview
                // before returning the row to a caller; the metadata
                // (tier='secret', full_hash) stays visible.
                message_preview: secretTrunc.preview,
                tier,
                full_hash: secretTrunc.full_hash,
                session_id: turnId,
              });
              return;
            }

            // Private: send the cohort-blended real message. Public/internal:
            // passthrough.
            if (route.transformedInput.length > 0) {
              const last = route.transformedInput[route.transformedInput.length - 1];
              if (last && typeof last.content === "string") {
                outboundMessage = last.content;
              }
            }
          } catch (err) {
            const reason = err instanceof VeilRoutingError ? err.message : (err as Error).message;
            writeEvent(controller, { type: "error", message: `veil routing failed: ${reason}` });
            writeEvent(controller, { type: "done", reason: "veil-error" });
            controller.close();
            const veilErrTrunc = truncateForAudit(message);
            await audit.append({
              ts: new Date().toISOString(),
              tool: "brain_chat",
              args_hash: `sha256:${turnId}`,
              decision: "deny",
              reason: `veil-error: ${reason}`,
              duration_ms: Math.round(performance.now() - turnStart),
              transport: "sse-internal",
              client_id: turnId,
              // Veil errored before transformation — outbound is the raw
              // input. Store it so forensics can see what triggered the
              // routing failure.
              message_preview: veilErrTrunc.preview,
              tier,
              full_hash: veilErrTrunc.full_hash,
              session_id: turnId,
            });
            return;
          }
        } else {
          // No Veil wired — emit a default `internal`-tier badge so the SPA's
          // tier UI doesn't break. The MCP server still runs.
          writeEvent(controller, { type: "tier", tier, escalated: false });
        }

        // ---- Brain agent dispatch -----------------------------------------
        // Asclepius rule: at most ONE silent retry on transient subprocess
        // crashes. The supervisor's exit handler already pushes an `error`
        // event then a synthesized completion; if that happens BEFORE any
        // `token`/`tool_use` event flowed downstream, we treat the turn as
        // never-having-started and try once more after a 500ms backoff.
        //
        // After that, surface a `recoverable: true` error to the SPA so the
        // user sees a retry button, not a silent magic loop. (Asclepius:
        // "Never silently retry without telling the user — a retry the user
        // didn't see is a debugging mystery later.")
        const dispatchOnce = async (): Promise<{
          forwardedAny: boolean;
          transientError: string | null;
        }> => {
          let forwardedAny = false;
          let transientError: string | null = null;
          const iter = supervisor.send(outboundMessage);
          agentIter = iter[Symbol.asyncIterator]();
          while (true) {
            const next = await agentIter.next();
            if (aborted) {
              // Tell the supervisor to abort by closing the iterator.
              await agentIter.return?.();
              break;
            }
            if (next.done) break;
            const evt = next.value;
            // Detect "transient" — supervisor said error before forwarding any
            // real content. Examples: "subprocess exited (code=...)", "stdin
            // write failed", "brain agent failed to spawn within 5s".
            if (evt.type === "error" && !forwardedAny) {
              transientError = evt.message;
              // Drain to `done` then bail; do NOT forward this error to the
              // client yet — we'll either retry or surface it as recoverable.
              while (true) {
                const drain = await agentIter.next();
                if (drain.done) break;
                if (drain.value.type === "done") break;
              }
              await agentIter.return?.();
              break;
            }
            forwardedAny = true;
            // Accumulate tokens for the audit row's `reply_preview`. Anything
            // typed back gets recorded — partial replies on later error paths
            // still land in the audit log.
            if (evt.type === "token" && typeof (evt as { text?: unknown }).text === "string") {
              replyBuffer.push((evt as { text: string }).text);
            }
            writeEvent(controller, evt);
            if (evt.type === "done") {
              // CRITICAL: explicitly close the supervisor's async generator
              // so its `finally` block runs and clears the `pending` slot.
              // Without this, the supervisor stays "in flight" forever and
              // the next turn bounces with reason: "busy".
              await agentIter.return?.();
              break;
            }
          }
          return { forwardedAny, transientError };
        };

        try {
          const first = await dispatchOnce();
          if (first.transientError && !aborted) {
            console.error(
              `[chat-sse] transient supervisor error "${first.transientError}" — retrying once after 500ms`,
            );
            await new Promise((r) => setTimeout(r, 500));
            if (!aborted) {
              const second = await dispatchOnce();
              if (second.transientError && !aborted) {
                // Both attempts failed. Surface as recoverable so the SPA
                // shows a retry button under the error.
                writeEvent(controller, {
                  type: "error",
                  message: second.transientError,
                  recoverable: true,
                });
                writeEvent(controller, { type: "done", reason: "agent-error" });
              }
            }
          }
        } catch (err) {
          writeEvent(controller, {
            type: "error",
            message: (err as Error).message,
            recoverable: true,
          });
          writeEvent(controller, { type: "done", reason: "agent-error" });
        } finally {
          try {
            controller.close();
          } catch {
            /* already closed */
          }
          const outboundTrunc = truncateForAudit(outboundMessage);
          const replyTrunc = truncateForAudit(replyBuffer.join(""));
          await audit.append({
            ts: new Date().toISOString(),
            tool: "brain_chat",
            args_hash: `sha256:${turnId}`,
            decision: aborted ? "deny" : "allow",
            reason: aborted ? "client-disconnect" : null,
            duration_ms: Math.round(performance.now() - turnStart),
            transport: "sse-internal",
            client_id: turnId,
            // Privacy invariant: store the POST-Veil outbound (cohort-blended
            // for `private`, raw for `public`/`internal`) — never the raw
            // user input on private-tier. See audit.ts header for rationale.
            message_preview: outboundTrunc.preview,
            // Reply: whatever streamed back. Empty string on error paths
            // before any token flowed; partial on mid-stream errors.
            reply_preview: replyTrunc.preview,
            tier,
            // full_hash anchors the message_preview source. The reply hash
            // is stored implicitly via the truncation marker on long replies.
            full_hash: outboundTrunc.full_hash,
            session_id: turnId,
          });
        }
      },

      // The browser closing the EventSource (or `fetch` AbortController firing)
      // surfaces here. Set the abort flag and let the start() loop drain.
      cancel(_reason) {
        aborted = true;
        // Best-effort: kick the iterator so it unblocks if it's waiting.
        agentIter?.return?.().catch(() => undefined);
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  };
}
