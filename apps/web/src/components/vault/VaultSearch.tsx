// SPDX-License-Identifier: Apache-2.0

// VaultSearch — debounced search box.
//
// Onchange → 200ms debounce → store.searchDocs (which today is the CPU TF-IDF
// path; once embeddings are populated we switch to the WGSL cosineSim+topK
// chain transparently — see `runSearchOverVault` in this file for the future
// hook-up sketch).
//
// Emits a `Set<docId>` of matching ids on every settled query. Empty set ⇒
// "no filter active" (orbit shows all nodes at full glow). Non-empty set ⇒
// orbit dims non-matchers.
//
// We do NOT block re-renders on the search promise. If a faster query arrives
// while an earlier one is still resolving, we drop the older result.

import { createSignal, onCleanup } from "solid-js";
import type { UseVault } from "./useVault";
import { t } from "./i18n";

interface VaultSearchProps {
  vault: UseVault;
  /** Called with the doc-id set every time the query settles. Empty set
   *  means "no active filter." */
  onMatches: (ids: Set<string>) => void;
  /** Optional callback fired with the raw query string (for the topbar
   *  badge / debugging). */
  onQuery?: (q: string) => void;
}

const DEBOUNCE_MS = 200;
const TOP_K = 32;

export function VaultSearch(props: VaultSearchProps) {
  const [query, setQuery] = createSignal("");
  const [busy, setBusy] = createSignal(false);

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Monotonically increasing query id — drops late results. */
  let queryEpoch = 0;

  async function runSearch(q: string) {
    const myEpoch = ++queryEpoch;
    if (q.trim().length === 0) {
      setBusy(false);
      props.onMatches(new Set());
      return;
    }
    setBusy(true);
    try {
      const ids = await props.vault.search(q, TOP_K);
      // Late-arriving result for an older query — discard.
      if (myEpoch !== queryEpoch) return;
      props.onMatches(ids);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("[vault-search] failed:", err);
      if (myEpoch === queryEpoch) props.onMatches(new Set());
    } finally {
      if (myEpoch === queryEpoch) setBusy(false);
    }
  }

  function onInput(e: Event) {
    const value = (e.currentTarget as HTMLInputElement).value;
    setQuery(value);
    props.onQuery?.(value);
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void runSearch(value);
    }, DEBOUNCE_MS);
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      setQuery("");
      props.onQuery?.("");
      props.onMatches(new Set());
      if (debounceTimer) clearTimeout(debounceTimer);
    }
  }

  onCleanup(() => {
    if (debounceTimer) clearTimeout(debounceTimer);
  });

  return (
    <div class="vault-search">
      <span class="vault-search__icon" aria-hidden="true">
        ⌕
      </span>
      <input
        type="search"
        class="vault-search__input"
        value={query()}
        placeholder={t("search_placeholder")}
        spellcheck={false}
        autocomplete="off"
        onInput={onInput}
        onKeyDown={onKeyDown}
        data-testid="vault-search-input"
      />
      <span
        class="vault-search__status"
        classList={{ "is-busy": busy() }}
        aria-hidden="true"
      >
        {busy() ? "…" : ""}
      </span>
    </div>
  );
}
