// SPDX-License-Identifier: Apache-2.0

// ZeroTVMCard — the in-product showcase card for the experimental Zero-TVM
// secret-tier chat backend. Renders the verbatim copy from VEIL.md §5; numbers
// are sourced from ~/Documents/GitHub/zero-tvm/README.md + BENCH.md (2026-04-26
// snapshot). If a number changes upstream, update this card to match — never
// the other way around.
//
// Mounted inside Settings.tsx (Hestia owns that route). The parent passes
// `visible: boolean` from a "Show experimental backends" feature flag so the
// card never surprises a user who hasn't opted in.
//
// Click on the repo link → opens github.com/abgnydn/zero-tvm in a new tab.
//
// Visual brief (Talos's spec):
//   - cosmic-violet card on the same dark backdrop as the rest of Settings
//   - monospace numbers (--font-mono) so the comparison reads like a benchmark
//   - "⚠ Experimental" tag pinned at the bottom
//   - Comparison table: WebLLM (TVM) on the left, Zero-TVM on the right
//
// Tokens consumed (defined in apps/web/src/styles/tokens.css):
//   --bg-card, --border, --border-strong, --text, --text-dim, --text-muted,
//   --accent, --accent-soft, --accent-strong, --cyan, --yellow,
//   --radius, --radius-sm, --font-heading, --font-mono

import { Show } from "solid-js";

export interface ZeroTVMCardProps {
  /**
   * Gated by Settings.tsx's "Show experimental backends" feature flag.
   * Talos's rule: no surprise UI. If `false`, render nothing.
   */
  visible: boolean;
}

const REPO_URL = "https://github.com/abgnydn/zero-tvm";

/**
 * Verbatim card copy from VEIL.md §5. Kept as static JSX so the literal
 * comparison numbers are searchable in the codebase.
 */
export default function ZeroTVMCard(props: ZeroTVMCardProps) {
  return (
    <Show when={props.visible}>
      <article class="zero-tvm-card" data-testid="zero-tvm-card">
        <header class="zero-tvm-card__header">
          <span class="zero-tvm-card__eyebrow">experimental backend</span>
          <h2 class="zero-tvm-card__headline">
            Run Phi-3 in your tab on hand-written WGSL kernels — no compiler,
            no framework.
          </h2>
        </header>

        <p class="zero-tvm-card__lede">
          Most browser LLMs ship a TVM-autotuned compiler that emits 85 WGSL
          kernels and a WASM scheduler to drive them.{" "}
          <strong>Zero-TVM replaces that whole stack</strong> with 10
          hand-written kernel roles (27 WGSL files counting subgroup/tiled/int8
          variants) and ~2,000 lines of TypeScript — using the same
          Phi-3-mini-q4f16_1 weights.
        </p>

        <div class="zero-tvm-card__table-wrap">
          <table class="zero-tvm-card__table">
            <thead>
              <tr>
                <th scope="col" class="zero-tvm-card__th-metric">&nbsp;</th>
                <th scope="col">WebLLM (TVM)</th>
                <th scope="col" class="zero-tvm-card__th-ours">Zero-TVM</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">Unique WGSL kernels</th>
                <td>85</td>
                <td class="zero-tvm-card__num zero-tvm-card__ours">
                  10 roles / 27 files
                </td>
              </tr>
              <tr>
                <th scope="row">Total WGSL lines</th>
                <td>12,962 (generated)</td>
                <td class="zero-tvm-card__num zero-tvm-card__ours">
                  3,078 (hand-written)
                </td>
              </tr>
              <tr>
                <th scope="row">Dispatches per decode step</th>
                <td>342</td>
                <td class="zero-tvm-card__num zero-tvm-card__ours">
                  228 (f16 KV) / 260 (int8 KV)
                </td>
              </tr>
              <tr>
                <th scope="row">Decode throughput (M2 Pro)</th>
                <td class="zero-tvm-card__num zero-tvm-card__theirs">
                  51.5 tok/s
                </td>
                <td class="zero-tvm-card__num">
                  42.14 tok/s — 22% behind, honest
                </td>
              </tr>
              <tr>
                <th scope="row">Runtime</th>
                <td>TVM &rarr; WASM scheduler</td>
                <td class="zero-tvm-card__ours">
                  Plain TypeScript, no runtime
                </td>
              </tr>
              <tr>
                <th scope="row">Tokenizer</th>
                <td>Bundled from WebLLM</td>
                <td class="zero-tvm-card__ours">
                  BPE from scratch (<code>tokenizer.ts</code>)
                </td>
              </tr>
              <tr>
                <th scope="row">JS bundle (chat, excl. weights)</th>
                <td class="zero-tvm-card__num">5.9 MB / 2.1 MB gz</td>
                <td class="zero-tvm-card__num zero-tvm-card__ours">
                  157 kB / 33 kB gz
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <p class="zero-tvm-card__honest">
          <strong>The honest gap:</strong> Zero-TVM is ~22% slower decode than
          WebLLM's autotuned compiler on identical hardware and identical weight
          bytes. The wins are everywhere else:{" "}
          <strong>8.4&times; fewer kernels</strong>,{" "}
          <strong>4.2&times; fewer WGSL lines</strong>,{" "}
          <strong>38&times; smaller JS bundle</strong>, no compiler in the loop.
          Every FLOP the model executes is in a file you can open.
        </p>

        <p class="zero-tvm-card__why">
          <strong>Why we ship this as the secret-tier chat option:</strong>{" "}
          when content is sensitive enough to never leave your device, the
          engine running it should also be one you can audit end-to-end.
          Zero-TVM is that engine.
        </p>

        <a
          class="zero-tvm-card__link"
          href={REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="zero-tvm-card-link"
        >
          github.com/abgnydn/zero-tvm{" "}
          <em>— this is our research.</em>
        </a>

        <footer class="zero-tvm-card__footer">
          <span class="zero-tvm-card__experimental" aria-label="Experimental">
            &#9888; Experimental
          </span>
          <span class="zero-tvm-card__caveat">
            research-grade. Phi-3-mini only. Requires WebGPU +{" "}
            <code>shader-f16</code> (Chrome/Edge 120+). May have edge cases on
            unusual Unicode in the BPE tokenizer.
          </span>
        </footer>

        <style>{ZERO_TVM_CARD_CSS}</style>
      </article>
    </Show>
  );
}

// ---- Scoped CSS ----------------------------------------------------------
//
// Inlined so the card is self-contained — it can mount inside any panel
// without the host having to import a stylesheet. All hues come from the
// shared design tokens defined in styles/tokens.css.

const ZERO_TVM_CARD_CSS = `
.zero-tvm-card {
  background: var(--bg-card);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  padding: 24px 24px 20px;
  margin: 0;
  color: var(--text);
  font-family: var(--font-body);
  box-shadow: 0 0 0 1px rgba(167, 139, 250, 0.08), 0 24px 60px -20px rgba(167, 139, 250, 0.15);
  backdrop-filter: blur(12px);
}

.zero-tvm-card__header {
  margin-bottom: 16px;
}

.zero-tvm-card__eyebrow {
  display: inline-block;
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--accent-strong);
  background: var(--accent-soft);
  padding: 3px 8px;
  border-radius: var(--radius-sm);
  margin-bottom: 10px;
}

.zero-tvm-card__headline {
  font-family: var(--font-heading);
  font-size: 20px;
  line-height: 1.3;
  font-weight: 600;
  margin: 0;
  background: linear-gradient(120deg, var(--text) 0%, var(--accent-strong) 100%);
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  color: transparent;
}

.zero-tvm-card__lede {
  font-size: 14px;
  line-height: 1.6;
  color: var(--text-dim);
  margin: 0 0 18px;
}

.zero-tvm-card__lede strong {
  color: var(--text);
}

.zero-tvm-card__table-wrap {
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  margin-bottom: 18px;
}

.zero-tvm-card__table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

.zero-tvm-card__table thead th {
  background: rgba(167, 139, 250, 0.06);
  color: var(--text-dim);
  font-family: var(--font-mono);
  font-weight: 500;
  font-size: 11px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  text-align: left;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
}

.zero-tvm-card__table thead th.zero-tvm-card__th-ours {
  color: var(--accent-strong);
}

.zero-tvm-card__table tbody th {
  text-align: left;
  font-weight: 500;
  color: var(--text-dim);
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  font-family: var(--font-body);
}

.zero-tvm-card__table tbody td {
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  color: var(--text);
  font-size: 13px;
}

.zero-tvm-card__table tbody tr:last-child th,
.zero-tvm-card__table tbody tr:last-child td {
  border-bottom: none;
}

.zero-tvm-card__num {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}

.zero-tvm-card__ours {
  color: var(--accent-strong);
  font-weight: 600;
}

.zero-tvm-card__theirs {
  color: var(--cyan);
  font-weight: 600;
}

.zero-tvm-card__honest,
.zero-tvm-card__why {
  font-size: 14px;
  line-height: 1.6;
  color: var(--text-dim);
  margin: 0 0 14px;
}

.zero-tvm-card__honest strong,
.zero-tvm-card__why strong {
  color: var(--text);
}

.zero-tvm-card__link {
  display: inline-block;
  font-family: var(--font-mono);
  font-size: 13px;
  color: var(--accent-strong);
  text-decoration: none;
  margin-bottom: 16px;
  border-bottom: 1px dashed var(--accent-soft);
  padding-bottom: 2px;
  transition: color 120ms ease, border-color 120ms ease;
}

.zero-tvm-card__link:hover,
.zero-tvm-card__link:focus-visible {
  color: var(--text);
  border-color: var(--accent-strong);
  outline: none;
}

.zero-tvm-card__link em {
  color: var(--text-muted);
  font-style: normal;
  font-size: 12px;
}

.zero-tvm-card__footer {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: baseline;
  padding-top: 14px;
  border-top: 1px dashed var(--border);
  font-size: 12px;
  color: var(--text-muted);
}

.zero-tvm-card__experimental {
  font-family: var(--font-mono);
  font-weight: 600;
  color: var(--yellow);
  letter-spacing: 0.04em;
}

.zero-tvm-card__caveat {
  flex: 1 1 240px;
  line-height: 1.5;
}

.zero-tvm-card code {
  font-family: var(--font-mono);
  background: rgba(255, 255, 255, 0.04);
  padding: 1px 4px;
  border-radius: 4px;
  font-size: 0.9em;
}
`;
