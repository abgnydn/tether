---
name: Bug report
about: Something broken in the browser, kernels, MCP server, or `/setup`
title: "[bug] "
labels: ["bug", "triage"]
---

<!-- SPDX-License-Identifier: Apache-2.0 -->

## Summary

<!-- One sentence: what broke. -->

## Reproducible steps

1.
2.
3.

## Expected

<!-- What should have happened. -->

## Actual

<!-- What did happen. Paste the error, console output, or screenshot. -->

## Environment

- markview-brain version / commit:
- OS + version: <!-- macOS 14.5 / Ubuntu 24.04 / Windows 11 23H2 -->
- Browser + version: <!-- Chrome 132 / Safari TP 192 / Firefox Nightly -->
- Bun version (`bun --version`): <!-- if dev/build issue -->

## WebGPU support

- [ ] `navigator.gpu` is defined in this browser
- [ ] `await navigator.gpu.requestAdapter()` returned a real adapter (not null)
- [ ] WebGPU was actively in use when the bug fired (`/dev/notes`, `/temple`, etc.)
- [ ] Not applicable — this is a non-WebGPU bug (MCP, ingest, viewer, brand, install)

## Vault state

- [ ] Empty / demo data
- [ ] Real vault, < 100 docs
- [ ] Real vault, 100–10k docs
- [ ] Real vault, > 10k docs

## Console / kernel diagnostics

<!-- For WebGPU bugs, paste:
     - getCompilationInfo() messages from createShaderModule
     - any pushErrorScope("validation") output
     - the failing dispatch's wgsize + bind layout if known
-->

```
<paste here>
```

## Anything else

<!-- Hunches, related issues, recent changes you made. -->
