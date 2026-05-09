// SPDX-License-Identifier: Apache-2.0

/**
 * Asclepius — top-level resilience banner.
 *
 * Polls `/api/health/system` every 60s and renders banners when probes fail.
 * Mounted ABOVE the chat panel (not inside it) — claude-binary missing is an
 * APP-level concern, not a chat-specific one. Idempotent: when all probes
 * return ok/warn/none, this component renders `null`.
 *
 * Two banners (in priority order):
 *
 *   1. claude_binary error: "Claude CLI not found at <path>. The brain agent
 *      can't run without it."  Buttons: [Install instructions] [Recheck].
 *   2. audit_log_writable error: "Audit log write failures observed (<n>)."
 *      Buttons: [Open audit settings] (no-op for this stream — TODO upstream).
 *
 * Polling cadence: 60s. NOT faster — a health endpoint that hammers the
 * system is the opposite of resilience. ok→error transitions pulse the
 * banner briefly to draw attention; error→ok fades cleanly.
 */
import { Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import "../styles/system-health-banner.css";

const ENDPOINT = "/api/health/system";
const POLL_MS = 60_000;

type HealthStatus = "ok" | "warn" | "error" | "none";

interface HealthCheck {
  name: string;
  status: HealthStatus;
  value?: unknown;
  version?: string | null;
  elapsed_ms: number;
  message?: string | null;
}

interface HealthResponse {
  ok: boolean;
  checks: HealthCheck[];
  elapsed_ms_total: number;
  ts: number;
}

const INSTALL_DOCS_URL = "https://docs.anthropic.com/claude-code";
const INSTALL_CMD = "curl -fsSL https://claude.ai/install.sh | bash";

export default function SystemHealthBanner() {
  const [report, setReport] = createSignal<HealthResponse | null>(null);
  const [pulse, setPulse] = createSignal(false);
  const [showInstallModal, setShowInstallModal] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  let pollTimer: number | null = null;

  const claudeCheck = createMemo(() =>
    report()?.checks.find((c) => c.name === "claude_binary"),
  );
  const auditCheck = createMemo(() =>
    report()?.checks.find((c) => c.name === "audit_log_writable"),
  );

  const fetchHealth = async () => {
    try {
      const res = await fetch(ENDPOINT, {
        method: "GET",
        // Same-origin Origin header is auto-set by the browser; nothing else
        // needed here. AbortController is overkill for a 5s-budgeted endpoint.
      });
      if (!res.ok) return;
      const next = (await res.json()) as HealthResponse;
      const prev = report();
      setReport(next);
      // ok→error transition: pulse briefly to draw attention.
      if (prev && prev.ok && !next.ok) {
        setPulse(true);
        window.setTimeout(() => setPulse(false), 1500);
      }
    } catch {
      // Network blip — keep the previous state. Banner stays as-is.
    }
  };

  onMount(() => {
    void fetchHealth();
    pollTimer = window.setInterval(() => void fetchHealth(), POLL_MS);
  });

  onCleanup(() => {
    if (pollTimer != null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  });

  const recheck = () => {
    void fetchHealth();
  };

  const copyInstallCmd = async () => {
    try {
      await navigator.clipboard.writeText(INSTALL_CMD);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard might be blocked; fall back to a manual select hint.
      setCopied(false);
    }
  };

  // Render nothing on the happy path. `none` and `warn` for non-Claude probes
  // are quiet by design — this banner is for "you can't use the app" issues.
  const claudeBroken = createMemo(
    () => claudeCheck()?.status === "error",
  );
  const auditBroken = createMemo(
    () => auditCheck()?.status === "error",
  );
  const visible = createMemo(() => claudeBroken() || auditBroken());

  return (
    <Show when={visible()}>
      <div
        class="mv-syshealth"
        classList={{ "mv-syshealth--pulse": pulse() }}
        role="alert"
        aria-live="polite"
      >
        <Show when={claudeBroken()}>
          <div class="mv-syshealth__row mv-syshealth__row--error">
            <div class="mv-syshealth__body">
              <div class="mv-syshealth__title">
                Claude CLI not found
                <Show when={(claudeCheck()?.value as string | null) ?? null}>
                  {(p) => (
                    <span class="mv-syshealth__path"> at {p() as string}</span>
                  )}
                </Show>
                .
              </div>
              <div class="mv-syshealth__detail">
                The brain agent can&apos;t run without it.
              </div>
            </div>
            <div class="mv-syshealth__actions">
              <button
                type="button"
                class="mv-syshealth__btn mv-syshealth__btn--primary"
                onClick={() => setShowInstallModal(true)}
              >
                Install instructions
              </button>
              <button
                type="button"
                class="mv-syshealth__btn"
                onClick={recheck}
              >
                Recheck
              </button>
            </div>
          </div>
        </Show>
        <Show when={auditBroken()}>
          <div class="mv-syshealth__row mv-syshealth__row--warn">
            <div class="mv-syshealth__body">
              <div class="mv-syshealth__title">Audit log not durable</div>
              <div class="mv-syshealth__detail">
                {auditCheck()?.message ?? "write failures observed"}
              </div>
            </div>
            <div class="mv-syshealth__actions">
              <button
                type="button"
                class="mv-syshealth__btn"
                onClick={() => {
                  // TODO(asclepius): wire when settings stream lands an
                  // audit-config tab. Today this is a placeholder so the
                  // user knows where to look.
                  // eslint-disable-next-line no-console
                  console.warn(
                    "[system-health] audit settings UI not yet implemented; " +
                      "see ~/.markview-brain/audit.log.jsonl directly",
                  );
                }}
              >
                Open audit settings
              </button>
            </div>
          </div>
        </Show>
      </div>

      <Show when={showInstallModal()}>
        <div
          class="mv-syshealth-modal__backdrop"
          onClick={() => setShowInstallModal(false)}
          role="presentation"
        >
          <div
            class="mv-syshealth-modal"
            role="dialog"
            aria-label="Install Claude CLI"
            onClick={(e) => e.stopPropagation()}
          >
            <div class="mv-syshealth-modal__title">Install Claude CLI</div>
            <p class="mv-syshealth-modal__body">
              Run this command in your terminal:
            </p>
            <div class="mv-syshealth-modal__cmd-row">
              <code class="mv-syshealth-modal__cmd">{INSTALL_CMD}</code>
              <button
                type="button"
                class="mv-syshealth__btn"
                onClick={() => void copyInstallCmd()}
              >
                {copied() ? "Copied!" : "Copy"}
              </button>
            </div>
            <p class="mv-syshealth-modal__hint">
              After installing, click{" "}
              <strong>Recheck</strong> on the banner to confirm.
            </p>
            <div class="mv-syshealth-modal__actions">
              <a
                class="mv-syshealth__btn"
                href={INSTALL_DOCS_URL}
                target="_blank"
                rel="noopener noreferrer"
              >
                Open docs
              </a>
              <button
                type="button"
                class="mv-syshealth__btn mv-syshealth__btn--primary"
                onClick={() => setShowInstallModal(false)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      </Show>
    </Show>
  );
}
