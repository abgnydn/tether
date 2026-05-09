// SPDX-License-Identifier: Apache-2.0

// Apollo+Hermes — topbar that sits above the vault + chat.
// Brand mark left, workspace switcher next to it, backend chip + settings cog right.
// Mirrors the OLD MarkView vault-topbar shape (sticky, blurred near-black bar) but
// strips the in-vault controls — those live in VaultExperience now.
//
// Hephaestus 2026-04-26: replaced the `globalThis.__markview_storage` probe with
// the real WorkspacesManager-backed switcher. Multi-workspace shipped.

import { A } from "@solidjs/router";
import WorkspaceSwitcher from "./topbar/WorkspaceSwitcher";

type BackendStatus = "ok" | "loading" | "off";

interface TopbarProps {
  /** Backend chip label. e.g. "WebLLM", "Anthropic", "Zero-TVM". */
  backendLabel?: string;
  /** Backend chip status. */
  backendStatus?: BackendStatus;
  /** Optional — fires after the user switches workspaces, so the host page
   *  can re-fetch its derived data (chat history, search index). */
  onSwitchWorkspace?: (workspaceId: string) => void;
}

export default function Topbar(props: TopbarProps) {
  const status = (): BackendStatus => props.backendStatus ?? "off";
  const statusGlyph = () =>
    status() === "ok" ? "✓" : status() === "loading" ? "•••" : "✕";

  return (
    <header class="mv-topbar">
      <A href="/chat" class="mv-topbar__brand" aria-label="markview">
        <span class="mv-topbar__brand-mark" aria-hidden>
          <span class="mv-topbar__brand-dot" />
        </span>
        <span class="mv-topbar__brand-name">markview</span>
      </A>

      <span class="mv-topbar__sep" aria-hidden>/</span>

      <WorkspaceSwitcher onSwitch={props.onSwitchWorkspace} />

      <div class="mv-topbar__spacer" />

      <span
        class={`mv-topbar__chip mv-topbar__chip--${status()}`}
        title={`backend: ${props.backendLabel ?? "none"} (${status()})`}
      >
        <span class="mv-topbar__chip-dot" aria-hidden />
        <span>{props.backendLabel ?? "no backend"}</span>
        <span class="mv-topbar__chip-glyph" aria-hidden>{statusGlyph()}</span>
      </span>

      <A href="/settings" class="mv-topbar__cog" aria-label="settings" title="settings">
        {/* gear svg, sized to match the workspace text */}
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden>
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
        </svg>
      </A>
    </header>
  );
}
