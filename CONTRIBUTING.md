<!-- SPDX-License-Identifier: Apache-2.0 -->

# Contributing to markview-brain

Thanks for showing up. Keep PRs small and the diff focused — easier review, faster merge.

## File an issue

- **Bug?** Use [`bug_report`](.github/ISSUE_TEMPLATE/bug_report.md). Browser + version, WebGPU (`navigator.gpu`) yes/no, repro, expected vs actual.
- **Feature?** Use [`feature_request`](.github/ISSUE_TEMPLATE/feature_request.md). Pick the persona that owns it.
- **Security?** Email — don't file publicly.

## Send a PR

1. Fork, branch `<persona>/<slug>` off `main` — e.g. `talos/zero-tvm-int8-pack`.
2. `bun install && bun run typecheck && bun run test` must pass before push.
3. Use the [PR template](.github/PULL_REQUEST_TEMPLATE.md). Tick every box that applies.
4. Update [`INDEX.md`](INDEX.md) if you add, move, or remove a surface, kernel, adapter, or tool — the inventory is truth.
5. Never commit a path under `~/Documents/` — TCC trips and `/setup` refuses to run.

## Kernel discipline

Every WGSL kernel ships with three diagnostics — no exceptions:

1. `module.getCompilationInfo()` after `createShaderModule` — surfaces compile errors the pipeline API silently swallows.
2. `device.pushErrorScope("validation")` around encoder + submit — catches runtime validation errors.
3. **Output-range sanity check** on partials vs a CPU oracle on a small slice — last-resort detector for "kernel didn't write."

Avoid `select<bool>` (browsers diverge) — use `if/else`. Don't shadow struct fields with loop vars. Padding sentinel `-1e30`, never `-3.4028235e38` (rounds past `FLT_MIN`).

## The `_pantheon/` convention

New specialist domain → canonize the persona at [`_pantheon/<name>.md`](_pantheon/). Existing files are templates (Zeus, Talos, Hestia, Iris, Themis, Asclepius). Reserved names — Selene, Argos, Nike, Glaucus — are claimable: pick one whose myth fits, commit the file with the first PR that uses it.

## License

By contributing you agree your work ships under [Apache-2.0](LICENSE). Add `SPDX-License-Identifier: Apache-2.0` to new source files.
