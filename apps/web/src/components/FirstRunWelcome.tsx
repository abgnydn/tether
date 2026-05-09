// SPDX-License-Identifier: Apache-2.0

// First-run welcome (Hestia).
//
// Three steps:
//   1. pick your notes folder    → calls requestVaultDir()
//   2. run setup so I auto-start → shows the curl line + copy button
//   3. all set                    → dismiss; sets localStorage flag
//
// Skip via `?skip-welcome=1`. Shows once per browser profile.

import { Show, createSignal, onMount } from "solid-js";
import { requestVaultDir } from "@markview/storage";

const FLAG_KEY = "markview.firstRunCompleted";
const SETUP_LINE_MAC_LINUX = "curl markview.app/setup | bash";
const SETUP_LINE_WINDOWS = "irm markview.app/setup.ps1 | iex";

function detectShellLine(): string {
  if (typeof navigator === "undefined") return SETUP_LINE_MAC_LINUX;
  const ua = (navigator.userAgent || "").toLowerCase();
  if (ua.includes("windows")) return SETUP_LINE_WINDOWS;
  return SETUP_LINE_MAC_LINUX;
}

interface FirstRunWelcomeProps {
  /** Test hook — force-show even if the flag is set. */
  forceOpen?: boolean;
  /** Test hook — skip the first-run flag entirely. */
  onDismiss?: () => void;
}

export default function FirstRunWelcome(props: FirstRunWelcomeProps = {}) {
  const [open, setOpen] = createSignal(false);
  const [step, setStep] = createSignal<1 | 2 | 3>(1);
  const [vaultName, setVaultName] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [copied, setCopied] = createSignal(false);

  onMount(() => {
    if (props.forceOpen) {
      setOpen(true);
      return;
    }
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("skip-welcome") === "1") {
      window.localStorage.setItem(FLAG_KEY, "1");
      return;
    }
    const done = window.localStorage.getItem(FLAG_KEY);
    if (!done) setOpen(true);
  });

  const dismiss = () => {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(FLAG_KEY, "1");
    }
    setOpen(false);
    props.onDismiss?.();
  };

  const onPickFolder = async () => {
    setError(null);
    try {
      const handle = await requestVaultDir({ mode: "readwrite" });
      setVaultName(handle.name);
      setStep(2);
    } catch (e) {
      setError((e as Error).message || "folder pick failed");
    }
  };

  const setupLine = () => detectShellLine();
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(setupLine());
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <Show when={open()}>
      <div class="hestia-welcome__backdrop" role="presentation">
        <div
          class="hestia-welcome__panel"
          role="dialog"
          aria-modal="true"
          aria-labelledby="hestia-welcome-title"
        >
          <div class="hestia-welcome__eyebrow">first run</div>
          <h2 id="hestia-welcome-title" class="hestia-welcome__title">
            Welcome home.
          </h2>
          <p class="hestia-welcome__sub">Three small things, then the hearth is yours.</p>

          <ol class="hestia-welcome__steps" aria-current="step">
            <li classList={{ active: step() === 1, done: step() > 1 }}>pick your notes folder</li>
            <li classList={{ active: step() === 2, done: step() > 2 }}>run setup so I auto-start</li>
            <li classList={{ active: step() === 3 }}>all set</li>
          </ol>

          <Show when={step() === 1}>
            <div class="hestia-welcome__step">
              <p class="hestia-welcome__copy">
                I'll only read what you point at. The grant lives in your browser, not on our server.
              </p>
              <button
                type="button"
                class="hestia-welcome__primary"
                onClick={() => void onPickFolder()}
              >
                pick folder
              </button>
              <Show when={error()}>
                <div class="hestia-welcome__error">{error()}</div>
              </Show>
            </div>
          </Show>

          <Show when={step() === 2}>
            <div class="hestia-welcome__step">
              <p class="hestia-welcome__copy">
                Vault: <code>{vaultName() ?? "—"}</code>. Run this once so the brain starts at login.
              </p>
              <div class="hestia-welcome__cmd">
                <code>{setupLine()}</code>
                <button
                  type="button"
                  class="hestia-welcome__copybtn"
                  onClick={() => void onCopy()}
                >
                  {copied() ? "copied" : "copy"}
                </button>
              </div>
              <p class="hestia-welcome__hint">
                Installs to <code>~/.markview-brain/</code>. Uninstall any time:
                <br />
                <code>curl markview.app/setup | bash -s -- --uninstall</code>
              </p>
              <div class="hestia-welcome__row">
                <button
                  type="button"
                  class="hestia-welcome__ghost"
                  onClick={() => setStep(3)}
                >
                  done — next
                </button>
              </div>
            </div>
          </Show>

          <Show when={step() === 3}>
            <div class="hestia-welcome__step">
              <p class="hestia-welcome__copy">
                Hearth lit. Talk to the brain in <code>/chat</code>; audit every move in
                <code>{" /settings"}</code>.
              </p>
              <button
                type="button"
                class="hestia-welcome__primary"
                onClick={dismiss}
              >
                let me in
              </button>
            </div>
          </Show>

          <button
            type="button"
            class="hestia-welcome__skip"
            onClick={dismiss}
            aria-label="skip welcome"
          >
            skip
          </button>
        </div>
      </div>
    </Show>
  );
}
