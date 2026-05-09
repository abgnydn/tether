<!-- SPDX-License-Identifier: Apache-2.0 -->

## What this PR does

<!-- 1–3 sentences. Why first, what second. -->

## Linked issue

<!-- Closes #123 -->

## Persona

<!-- Hephaestus / Hephaestus-Backend / Talos / Iris / Themis / Asclepius / Aegis -->

## Checklist

- [ ] `bun run typecheck` is green across all 9 workspaces
- [ ] Unit tests added for new logic (or existing tests updated)
- [ ] e2e test added if a user-visible surface changed (`apps/web/e2e/`)
- [ ] [`INDEX.md`](../INDEX.md) updated if a surface, kernel, adapter, tool, or ingest format moved/added/removed
- [ ] No path under `~/Documents/` anywhere in code, scripts, configs, tests, or docs
- [ ] No new dependencies without justification in the PR body
- [ ] If a WGSL kernel: `getCompilationInfo()` + `pushErrorScope("validation")` + output-range sanity check all wired
- [ ] If a Veil adapter: secret-tier eligibility hard-blocked at construction (where applicable)
- [ ] If `/setup` touched: tested on the OS in question, refuses to run if `$HOME` contains `Documents`
- [ ] SPDX-License-Identifier headers added to new source files

## Test plan

<!-- Bulleted list of what you ran locally to convince yourself this works. -->

## Screenshots / clips

<!-- If a surface changed. Drop into `screenshots/` if it's a canonical reference. -->

## Notes for reviewers

<!-- Anything load-bearing, anything you're unsure about, anything the diff hides. -->
