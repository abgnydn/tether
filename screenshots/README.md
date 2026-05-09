<!-- SPDX-License-Identifier: Apache-2.0 -->

# Canonical screenshots

Drop the captures listed below into this folder so the public README and the launch post can reference them. Capture them by running `pitch/DEMO_SCRIPT.md` and stopping at each cue. PNG, ≥1600 px wide, light-on-dark cosmic-violet palette intact.

| filename                | route                       | what to capture |
|-------------------------|-----------------------------|-----------------|
| `01-vault-orbit.png`    | `/?skip-welcome=1`          | 3D orbit rotating with 20 demo notes glowing — drag-drop hint visible |
| `02-chat-panel.png`     | `/chat`                     | Right rail mid-stream — tier badge top, 2–3 tool-call cards, partial answer |
| `03-temple.png`         | `/temple`                   | Camera flown into the face-of-stars; activations pulsing |
| `04-davakasasi.png`     | `/davakasasi`               | TR locale, ₺500/ay pill visible, audit log home with recent tool calls |
| `05-dev-notes-bench.png`| `/dev/notes`                | cosineSim + topK kernel bench results panel after a 1M-doc run |
| `06-settings-panel.png` | settings drawer (any route) | Backends tab open, Veil adapter picker visible, Zero-TVM card mounted |

## Capture rules

- Browser chrome cropped out (use Chrome's "Capture full size screenshot" via DevTools > … > Run command).
- No personal vault content — use the demo seed (`?skip-welcome=1` then "Try with demo data").
- Cosmic-violet `#07070c` background should not be color-shifted by display profile; verify on an sRGB monitor before commit.
- `02-chat-panel.png`: classifier should land on `internal` for the demo prompt `find my notes about veil` — if it goes `private`, re-run.
