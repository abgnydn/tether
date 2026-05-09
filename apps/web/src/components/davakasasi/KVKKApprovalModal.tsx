// SPDX-License-Identifier: Apache-2.0

// KVKKApprovalModal — Themis's specialized PermissionModal for DavaKasası.
//
// The standard PermissionModal (apps/web/src/components/PermissionModal.tsx)
// has Allow / Deny. KVKK demands more friction:
//
//   1. The lawyer must TYPE the document permalink as confirmation. That
//      forces them to LOOK at the doc id — copying the modal's prompt off
//      muscle memory is no longer enough. (KVKK Madde 10 — the data subject
//      must be informed before processing; here the *lawyer* must see what
//      they're authorizing.)
//   2. The body cites KVKK Madde 6 (özel nitelikli kişisel veri) and
//      Articles 9–10 (cross-border transfer, notification). Special-category
//      data is the default assumption for attorney-client privileged
//      content; surfacing the article in the modal closes the
//      "I-didn't-know-it-was-special-category" defense.
//   3. Bilingual: Turkish primary, English secondary, in matched pairs.
//      The regulator reads Turkish; the lawyer's bar may want EN evidence.
//
// This is a SECOND modal — the standard PermissionModal stays unchanged for
// non-KVKK deployments. Both modals share the WS protocol; the SPA picks
// which to render based on the `kvkk: true` flag on the approval_request
// frame.

import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";

export interface KVKKPermissionRequest {
  id: string;
  toolName: string;
  /** Pretty-printed args summary (truncated by caller). */
  argsSummary: string;
  /**
   * The document permalink the user must type to confirm. For tools that
   * touch a single document this is the doc's permalink. For tools without
   * a single-doc anchor (e.g. workspace-wide validators) the caller should
   * pass the tool name itself — the typing requirement still forces a beat
   * of attention before approval.
   */
  confirmToken: string;
  /**
   * Whether this approval involves processing of special-category personal
   * data (KVKK Madde 6). Defaults to true under KVKK mode — case files
   * routinely contain health, criminal, religious, biometric data of the
   * client. The caller may set false for clearly non-special categories.
   */
  specialCategory?: boolean;
}

interface Props {
  request: KVKKPermissionRequest | null;
  onDecide: (id: string, decision: "allow" | "deny") => void;
}

export default function KVKKApprovalModal(props: Props) {
  let allowBtn: HTMLButtonElement | undefined;
  let denyBtn: HTMLButtonElement | undefined;
  let inputRef: HTMLInputElement | undefined;

  const [typed, setTyped] = createSignal("");

  const matches = createMemo(() => {
    const r = props.request;
    if (!r) return false;
    return typed().trim() === r.confirmToken.trim();
  });

  // Reset the typed-confirmation field on every new request.
  createEffect(() => {
    const req = props.request;
    if (!req) return;
    setTyped("");
    queueMicrotask(() => inputRef?.focus());

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        // Esc denies. KVKK: a closed modal is a denied prompt — we never
        // assume consent from absence.
        props.onDecide(req.id, "deny");
        return;
      }
      // No tab-trap ping-pong here — the focus ring naturally cycles
      // through input → deny → allow because there are exactly three
      // focusable elements, and the user needs to TYPE before they can
      // tab to Allow anyway.
    };
    document.addEventListener("keydown", onKey);
    onCleanup(() => document.removeEventListener("keydown", onKey));
  });

  const onAllow = (req: KVKKPermissionRequest) => {
    if (!matches()) return;
    props.onDecide(req.id, "allow");
  };

  const onDeny = (req: KVKKPermissionRequest) => {
    props.onDecide(req.id, "deny");
  };

  return (
    <Show when={props.request}>
      {(req) => (
        <div class="kvkk-perm__backdrop" role="presentation">
          <div
            class="kvkk-perm__panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby="kvkk-perm-title"
          >
            <div class="kvkk-perm__eyebrow">KVKK · DavaKasası</div>
            <h3 id="kvkk-perm-title" class="kvkk-perm__title">
              Belge paylaşma onayı
              <span class="kvkk-perm__title-en">/ Document sharing consent</span>
            </h3>

            <p class="kvkk-perm__lede">
              Yapay zeka, bu çağrıyla aşağıdaki aracı çalıştırmak için izin istiyor.
              Onayınız bu tek çağrı için geçerlidir; KVKK profilinde önbellek yoktur.
            </p>
            <p class="kvkk-perm__lede kvkk-perm__lede--en">
              The AI is requesting permission to invoke the tool below.
              Your consent is good for THIS call only — KVKK profile disables the cache.
            </p>

            <div class="kvkk-perm__call">
              <span class="kvkk-perm__tool">{req().toolName}</span>
              <span class="kvkk-perm__paren">(</span>
              <span class="kvkk-perm__args">{req().argsSummary}</span>
              <span class="kvkk-perm__paren">)</span>
            </div>

            <div class="kvkk-perm__confirm">
              <label class="kvkk-perm__confirm-label" for="kvkk-confirm-input">
                Onaylamak için belge kimliğini yazın:
                <span class="kvkk-perm__confirm-label-en">
                  / Type the document id to confirm:
                </span>
              </label>
              <code class="kvkk-perm__token">{req().confirmToken}</code>
              <input
                ref={(el) => (inputRef = el)}
                id="kvkk-confirm-input"
                type="text"
                class="kvkk-perm__input"
                classList={{ "kvkk-perm__input--match": matches() }}
                value={typed()}
                placeholder={req().confirmToken}
                autocomplete="off"
                autocapitalize="off"
                spellcheck={false}
                onInput={(e) => setTyped(e.currentTarget.value)}
                aria-describedby="kvkk-perm-confirm-hint"
              />
              <Show when={!matches() && typed().length > 0}>
                <div id="kvkk-perm-confirm-hint" class="kvkk-perm__confirm-hint">
                  Yazılan kimlik eşleşmiyor / id does not match
                </div>
              </Show>
            </div>

            <Show when={req().specialCategory !== false}>
              <div class="kvkk-perm__article" role="note">
                <strong>KVKK Madde 6</strong> /
                <strong> Articles 9–10</strong> —
                özel nitelikli kişisel veri / special-category personal data.
                Bu çağrı sağlık, ceza, biyometrik ya da müvekkil-avukat gizli
                içerik kapsamına girebilir; onayınız bu işlemin kaydını
                bağlayıcı kılar.
              </div>
            </Show>

            <div class="kvkk-perm__row">
              <button
                ref={(el) => (denyBtn = el)}
                type="button"
                class="kvkk-perm__btn kvkk-perm__btn--deny"
                onClick={() => onDeny(req())}
              >
                Reddet / Deny
              </button>
              <button
                ref={(el) => (allowBtn = el)}
                type="button"
                class="kvkk-perm__btn kvkk-perm__btn--allow"
                disabled={!matches()}
                onClick={() => onAllow(req())}
              >
                Onayla / Allow
              </button>
            </div>

            <div class="kvkk-perm__footer">
              Onay her çağrı için tazedir; bu pencerenin kapatılması reddetme
              sayılır. / Consent is fresh per call; closing this dialog counts
              as a denial.
            </div>
          </div>
        </div>
      )}
    </Show>
  );
}
