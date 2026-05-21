// SPDX-License-Identifier: Apache-2.0

// markview-brain v2 Veil — privacy layer (sensitivity routing + cohort blending + adapters).
// Per Talos's VEIL.md spec; canonized 2026-04-26 in _pantheon/talos.md.

// Interface + tier algebra + errors
export {
  type Tier,
  type TierScores,
  type PIIKind,
  type PIISpan,
  type ToolCall,
  type ToolSchema,
  type Msg,
  type ChatOpts,
  type Token,
  type BackendCapabilities,
  type VeilBackend,
  BackendUnsupported,
  VeilRoutingError,
  VeilInvariantViolation,
  argmaxTier,
  tierMargin,
  tierRank,
  maxTier,
  bumpTier,
} from "./interface";

// Heuristic classifier (warm-up path, replaced by WebLLM after init)
export {
  classifyTierHeuristic,
  detectPIIHeuristic,
  classifyTierArgmax,
  unsupported,
} from "./classifier";

// Phase 8 cohort blender (k-anon)
export {
  cohortBlend,
  flattenCohort,
  type VaultRef,
  type VaultNeighbor,
  type CohortBlendOpts,
  type CohortPlan,
} from "./cohort";

// Router (input-side checkpoint, fetch-side checkpoint, hard invariants)
export {
  routeMessage,
  type Ctx,
  type RouteResult,
} from "./router";

// Adapter — WebLLM (in-browser, default zero-install backend)
export {
  WebLLMAdapter,
  type WebLLMAdapterOpts,
} from "./webllm";

// Adapter — Anthropic (remote; hard-blocks secret + raw private at constructor + chat entry)
export {
  AnthropicAdapter,
  type AnthropicSettings,
  type AnthropicAdapterOpts,
  type SecretGuard,
} from "./anthropic";

// Adapter — Zero-TVM (the experimental, secret-tier-eligible showcase backend;
// wraps github.com/abgnydn/zero-tvm via a git submodule. See zerotvm.ts for the
// one-time setup command and ZeroTVMCard.tsx for the in-product showcase copy.)
export {
  ZeroTVMAdapter,
  ZERO_TVM_DESCRIPTION,
  splitForCompleteAPI,
  type ZeroTVMAdapterOpts,
} from "./zerotvm";

// Adapter — OpenAI-compat HTTP (lingua-franca local-server backend; covers
// Ollama, LM Studio, llamafile, vLLM, llama.cpp via the /v1 surface)
export {
  OpenAICompatAdapter,
  type OpenAICompatAdapterOpts,
} from "./openai-compat";

// Adapter — transformers.js (in-tab embed + zero-shot tier classifier + NER
// for PII; chat is intentionally unsupported — that's WebLLM's lane)
export {
  TransformersJSAdapter,
  TRANSFORMERS_JS_DEFAULTS,
  type TransformersJSAdapterOpts,
  type InitProgressEvent,
} from "./transformers-js";

