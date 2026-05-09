// SPDX-License-Identifier: Apache-2.0

// WorkspaceCreateModal — small overlay for the "+ New workspace" flow.
//
// Two fields: a name input + a "Pick folder" button that calls
// requestVaultDir(). Submitting calls WorkspacesManager.create(name, handle)
// and emits a workspace-change event so the topbar re-renders. Both pieces
// are independent — you CAN create a workspace without a folder yet (the
// user can attach one later from the vault pane), but the picker must run
// inside the same user-gesture click that opened it.
//
// Visual brief: matches the cosmic-violet card style used elsewhere
// (Settings, FirstRunWelcome). Trap-focus + Esc-to-cancel; the submit
// button stays disabled until the name is non-empty.

import {
  Show,
  createSignal,
  onCleanup,
  onMount,
} from "solid-js";
import {
  fsAccessSupported,
  getWorkspacesManager,
  requestVaultDir,
  type VaultDirHandle,
  type Workspace,
} from "@markview/storage";

export interface WorkspaceCreateModalProps {
  /** Called with the freshly created workspace on success. The parent
   *  typically calls `setActiveId(workspace.id)` right after. */
  onCreated: (workspace: Workspace) => void;
  /** Called when the user dismisses the modal (Esc / backdrop / cancel). */
  onClose: () => void;
}

export default function WorkspaceCreateModal(
  props: WorkspaceCreateModalProps,
) {
  const [name, setName] = createSignal("");
  const [folder, setFolder] = createSignal<VaultDirHandle | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  let nameInput: HTMLInputElement | undefined;

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && !busy()) props.onClose();
  };

  onMount(() => {
    document.addEventListener("keydown", onKey);
    // Defer focus until after the modal mounts.
    queueMicrotask(() => nameInput?.focus());
  });
  onCleanup(() => document.removeEventListener("keydown", onKey));

  async function pickFolder() {
    if (!fsAccessSupported()) {
      setError("File System Access not supported in this browser.");
      return;
    }
    setError(null);
    try {
      const handle = await requestVaultDir();
      setFolder(handle);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // User aborts the picker → no error toast.
      if (!/Abort|cancel/i.test(msg)) setError(msg);
    }
  }

  async function submit(e?: Event) {
    e?.preventDefault();
    const trimmed = name().trim();
    if (!trimmed || busy()) return;
    setBusy(true);
    setError(null);
    try {
      const mgr = getWorkspacesManager();
      await mgr.init();
      const ws = await mgr.create(trimmed, folder());
      props.onCreated(ws);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <div
      class="mv-ws-modal__backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy()) props.onClose();
      }}
    >
      <div
        class="mv-ws-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mv-ws-modal-title"
      >
        <header class="mv-ws-modal__header">
          <h2 id="mv-ws-modal-title" class="mv-ws-modal__title">
            New workspace
          </h2>
          <p class="mv-ws-modal__lede">
            Each workspace owns its own folder + its own browser DB. Pick
            "personal" + "work" and switch between them from the topbar.
          </p>
        </header>

        <form class="mv-ws-modal__form" onSubmit={submit}>
          <label class="mv-ws-modal__label">
            <span>Name</span>
            <input
              ref={nameInput}
              type="text"
              class="mv-ws-modal__input"
              placeholder="personal"
              value={name()}
              onInput={(e) => setName(e.currentTarget.value)}
              maxLength={64}
              disabled={busy()}
            />
          </label>

          <div class="mv-ws-modal__folder">
            <span class="mv-ws-modal__label-text">Folder</span>
            <Show
              when={folder()}
              fallback={
                <button
                  type="button"
                  class="mv-ws-modal__folder-btn"
                  onClick={pickFolder}
                  disabled={busy() || !fsAccessSupported()}
                >
                  Pick folder…
                </button>
              }
            >
              <span class="mv-ws-modal__folder-name">
                {folder()!.name}
              </span>
              <button
                type="button"
                class="mv-ws-modal__folder-change"
                onClick={pickFolder}
                disabled={busy()}
              >
                change
              </button>
            </Show>
          </div>

          <Show when={!fsAccessSupported()}>
            <p class="mv-ws-modal__hint">
              Folder picker needs Chrome / Edge 86+. You can still create a
              workspace without one — attach a folder later from the vault.
            </p>
          </Show>

          <Show when={error()}>
            <p class="mv-ws-modal__error">{error()}</p>
          </Show>

          <div class="mv-ws-modal__actions">
            <button
              type="button"
              class="mv-ws-modal__btn mv-ws-modal__btn--ghost"
              onClick={props.onClose}
              disabled={busy()}
            >
              Cancel
            </button>
            <button
              type="submit"
              class="mv-ws-modal__btn mv-ws-modal__btn--primary"
              disabled={busy() || name().trim().length === 0}
            >
              {busy() ? "Creating…" : "Create workspace"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
