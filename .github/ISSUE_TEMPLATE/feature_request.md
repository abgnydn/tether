---
name: Feature request
about: A surface, tool, kernel, adapter, or polish you want shipped
title: "[feat] "
labels: ["enhancement", "triage"]
---

<!-- SPDX-License-Identifier: Apache-2.0 -->

## What

<!-- One sentence: the feature. -->

## Why

<!-- The problem it solves. Concrete user moment, not an abstraction. -->

## How (rough)

<!-- Optional. Sketch the approach or the hardest part. -->

## Which persona owns this?

Pick the specialist whose domain this lands in (see `_pantheon/`):

- [ ] **Hephaestus** — frontend SPA, surfaces, brand
- [ ] **Hephaestus-Backend** — MCP server, tools, sessions
- [ ] **Talos** — Zero-TVM, hand-forged WGSL showcases
- [ ] **Iris** — Slack / Gmail / comms integrations
- [ ] **Themis** — KVKK, governance, audit, DavaKasası
- [ ] **Asclepius** — resilience, supervisor, error recovery
- [ ] **Aegis** — handoff, docs, pitch, public-facing

## Scope hints

- [ ] Browser-only (no MCP changes)
- [ ] MCP tool addition (specify approval class: auto / ask-15m / always-ask)
- [ ] New WGSL kernel (must ship with `getCompilationInfo` + `pushErrorScope` + range check)
- [ ] New Veil adapter (must hard-block secret-tier at construction)
- [ ] DavaKasası-only (TR locale, KVKK profile)
- [ ] Touches `/setup` (must NOT install under `~/Documents/`)

## Acceptance

<!-- How we know it's done. Copy-pasteable test or click sequence. -->
