// SPDX-License-Identifier: Apache-2.0

// WorkspaceSwitcher — dropdown for the topbar workspace slot.
//
// Renders the active workspace as a pill (mv-topbar__workspace) and, when
// clicked, opens a menu with: every registered workspace + a "+ New
// workspace" CTA. Per-row hover reveals "Rename" + "Delete" inline actions.
// Renames happen inline (the row morphs into a text input). Deletes ask for
// confirm (a single tap-tap-to-confirm pattern — no extra modal).
//
// Reactivity: subscribes to WorkspacesManager change events so a create or
// rename in any tab / from elsewhere in the app refreshes the dropdown
// without a manual prop poke.

import {
  For,
  Show,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from "solid-js";
import {
  getWorkspacesManager,
  type Workspace,
} from "@markview/storage";
import WorkspaceCreateModal from "./WorkspaceCreateModal";

export interface WorkspaceSwitcherProps {
  /** Optional — fires after the active workspace changes. The default
   *  behavior (reload-the-active-store via the resolver) already handles the
   *  vault hook; this hook is here for callers that need to imperatively
   *  re-fetch (e.g. the chat panel resetting its history). */
  onSwitch?: (workspaceId: string) => void;
}

export default function WorkspaceSwitcher(props: WorkspaceSwitcherProps) {
  const mgr = getWorkspacesManager();

  // Local mirrors so Solid sees changes — the manager itself is non-reactive.
  const [tick, setTick] = createSignal(0);
  const [open, setOpen] = createSignal(false);
  const [showCreate, setShowCreate] = createSignal(false);
  const [renamingId, setRenamingId] = createSignal<string | null>(null);
  const [renameDraft, setRenameDraft] = createSignal("");
  const [confirmDeleteId, setConfirmDeleteId] = createSignal<string | null>(
    null,
  );

  const workspaces = createMemo<Workspace[]>(() => {
    void tick(); // depend on the change-tick
    return mgr.list();
  });
  const activeId = createMemo<string | null>(() => {
    void tick();
    return mgr.getActiveId();
  });
  const active = createMemo<Workspace | null>(() => {
    const id = activeId();
    if (!id) return null;
    return workspaces().find((w) => w.id === id) ?? workspaces()[0] ?? null;
  });

  // Subscribe to lifecycle events.
  let off: (() => void) | undefined;
  onMount(() => {
    // Lazy init — manager is safe to init repeatedly (idempotent).
    void mgr.init().then(() => setTick((n) => n + 1));
    off = mgr.subscribe(() => setTick((n) => n + 1));
  });
  onCleanup(() => off?.());

  // Click-outside to close.
  let rootEl: HTMLDivElement | undefined;
  const onDocClick = (e: MouseEvent) => {
    if (!rootEl) return;
    if (!rootEl.contains(e.target as Node)) {
      setOpen(false);
      setRenamingId(null);
      setConfirmDeleteId(null);
    }
  };
  onMount(() => document.addEventListener("mousedown", onDocClick));
  onCleanup(() => document.removeEventListener("mousedown", onDocClick));

  // ─── actions ──────────────────────────────────────────────────────────────

  async function switchTo(id: string) {
    if (id === activeId()) {
      setOpen(false);
      return;
    }
    await mgr.setActiveId(id);
    setOpen(false);
    props.onSwitch?.(id);
  }

  function startRename(w: Workspace) {
    setRenamingId(w.id);
    setRenameDraft(w.name);
    setConfirmDeleteId(null);
  }

  async function commitRename(id: string) {
    const next = renameDraft().trim();
    const cur = workspaces().find((w) => w.id === id);
    if (!cur) {
      setRenamingId(null);
      return;
    }
    if (next.length === 0 || next === cur.name) {
      setRenamingId(null);
      return;
    }
    try {
      await mgr.rename(id, next);
    } finally {
      setRenamingId(null);
    }
  }

  function startDelete(id: string) {
    setConfirmDeleteId(id);
    setRenamingId(null);
  }

  async function confirmDelete(id: string) {
    try {
      await mgr.delete(id, { wipeData: true });
    } catch {
      /* show-stopper messages surface in the manager log; UI stays open */
    } finally {
      setConfirmDeleteId(null);
    }
  }

  // ─── empty-state fallback (no workspaces yet) ─────────────────────────────

  const isEmpty = () => workspaces().length === 0;

  // ─── render ───────────────────────────────────────────────────────────────

  return (
    <>
      <div class="mv-topbar__workspace-wrap" ref={rootEl}>
        <button
          type="button"
          class="mv-topbar__workspace"
          aria-haspopup="listbox"
          aria-expanded={open()}
          onClick={() => setOpen((v) => !v)}
        >
          <span>
            {active()?.name ?? (isEmpty() ? "no workspace" : "select…")}
          </span>
          <span class="mv-topbar__caret" aria-hidden>
            ▾
          </span>
        </button>

        <Show when={open()}>
          <ul class="mv-topbar__menu" role="listbox">
            <For each={workspaces()}>
              {(w) => (
                <li class="mv-ws-row">
                  <Show
                    when={renamingId() === w.id}
                    fallback={
                      <Show
                        when={confirmDeleteId() === w.id}
                        fallback={
                          <>
                            <button
                              type="button"
                              class="mv-topbar__menu-item mv-ws-row__select"
                              role="option"
                              aria-selected={w.id === activeId()}
                              onClick={() => void switchTo(w.id)}
                              title={`Switch to ${w.name}`}
                            >
                              {w.name}
                            </button>
                            <span class="mv-ws-row__actions">
                              <button
                                type="button"
                                class="mv-ws-row__action"
                                onClick={() => startRename(w)}
                                title="Rename"
                              >
                                rename
                              </button>
                              <button
                                type="button"
                                class="mv-ws-row__action mv-ws-row__action--danger"
                                onClick={() => startDelete(w.id)}
                                title="Delete"
                                disabled={workspaces().length <= 1}
                              >
                                delete
                              </button>
                            </span>
                          </>
                        }
                      >
                        <span class="mv-ws-row__confirm">
                          <span class="mv-ws-row__confirm-text">
                            delete "{w.name}"?
                          </span>
                          <button
                            type="button"
                            class="mv-ws-row__action mv-ws-row__action--danger"
                            onClick={() => void confirmDelete(w.id)}
                          >
                            yes, drop data
                          </button>
                          <button
                            type="button"
                            class="mv-ws-row__action"
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            cancel
                          </button>
                        </span>
                      </Show>
                    }
                  >
                    <form
                      class="mv-ws-row__rename"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void commitRename(w.id);
                      }}
                    >
                      <input
                        autofocus
                        type="text"
                        class="mv-ws-row__rename-input"
                        value={renameDraft()}
                        onInput={(e) =>
                          setRenameDraft(e.currentTarget.value)
                        }
                        onBlur={() => void commitRename(w.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") setRenamingId(null);
                        }}
                      />
                    </form>
                  </Show>
                </li>
              )}
            </For>

            <li class="mv-ws-row mv-ws-row--cta">
              <button
                type="button"
                class="mv-topbar__menu-item mv-ws-row__cta"
                onClick={() => {
                  setShowCreate(true);
                  setOpen(false);
                }}
              >
                + New workspace…
              </button>
            </li>
          </ul>
        </Show>
      </div>

      <Show when={showCreate()}>
        <WorkspaceCreateModal
          onCreated={(ws) => {
            setShowCreate(false);
            void mgr.setActiveId(ws.id).then(() => props.onSwitch?.(ws.id));
          }}
          onClose={() => setShowCreate(false)}
        />
      </Show>
    </>
  );
}
