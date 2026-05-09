// SPDX-License-Identifier: Apache-2.0

// KVKKBanner — slim audit-status banner for the DavaKasası page.
//
// Themis's rule: the audit log is the home page. The banner makes that
// promise visible without scrolling — every KVKK-mode page renders this
// strip above the orbit so the lawyer can prove compliance to their bar
// association in 30 seconds.
//
// Polls `GET /api/audit?limit=1` every 5 s to surface the running total +
// timestamp of the most recent action. Bilingual: Turkish primary (the
// regulator reads Turkish), English in the tooltip (because cross-border
// review may need the translation).

import { Show, createResource, createSignal, onCleanup } from "solid-js";
import { api } from "../../lib/api";

interface AuditRow {
  ts: string;
  tool: string;
  decision: "allow" | "deny";
}

interface AuditResponse {
  rows: AuditRow[];
  total: number;
  hasMore: boolean;
}

const MCP_ORIGIN = "http://localhost:5417";
const REFRESH_MS = 5000;

async function fetchAuditHead(): Promise<AuditResponse | null> {
  // limit=1 — we only need the total + the most recent row's timestamp.
  // The 5 s poll is intentional: the AuditLog component below the orbit
  // refreshes on the same cadence, so the banner and the table never
  // visibly disagree.
  const u = new URL("/api/audit", MCP_ORIGIN);
  u.searchParams.set("limit", "1");
  try {
    const r = await api(u.toString(), { headers: { accept: "application/json" } });
    if (!r.ok) return null;
    return (await r.json()) as AuditResponse;
  } catch {
    // MCP unreachable — banner shows the offline state. Don't throw.
    return null;
  }
}

function formatTime(iso: string | undefined): string {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString("tr-TR", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return iso;
  }
}

export default function KVKKBanner(props: { auditAnchor?: string }) {
  const [tick, setTick] = createSignal(0);
  const [data] = createResource(tick, () => fetchAuditHead());

  const interval = setInterval(() => setTick((n) => n + 1), REFRESH_MS);
  onCleanup(() => clearInterval(interval));

  const total = () => data()?.total ?? 0;
  const last = () => data()?.rows?.[0];

  // The TR-primary message + EN tooltip: KVKK requires the regulator-facing
  // text to be Turkish first. The tooltip carries the EN translation for
  // any cross-border audit reviewer.
  return (
    <div
      class="kvkk-banner"
      role="status"
      aria-live="polite"
      title={`${total()} actions recorded · last: ${formatTime(last()?.ts)} · KVKK profile active`}
    >
      <span class="kvkk-banner__seal" aria-hidden="true">⚖</span>
      <span class="kvkk-banner__text">
        <strong>{total()} işlem kayıtlı</strong>
        <span class="kvkk-banner__sep"> · </span>
        <span>son: {formatTime(last()?.ts)}</span>
      </span>
      <span class="kvkk-banner__pill" title="KVKK profile · attorney-client privileged content stays local">
        KVKK
      </span>
      <Show when={last()?.decision === "deny"}>
        <span class="kvkk-banner__deny" title="last action was denied">
          son işlem: red
        </span>
      </Show>
      <a
        class="kvkk-banner__link"
        href={props.auditAnchor ?? "#kvkk-audit"}
        title="jump to the embedded audit log"
      >
        kayıtları gör →
      </a>
    </div>
  );
}
