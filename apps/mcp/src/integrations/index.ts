// SPDX-License-Identifier: Apache-2.0

/**
 * Iris's integration barrel — every external-service stdio MCP wrapper that
 * markview-brain orchestrates.
 *
 * Per `_pantheon/iris.md`: each integration runs as ITS OWN child stdio MCP
 * process. The `IntegrationOrchestrator` manages spawn/respawn lifecycles;
 * crashes are isolated per-integration.
 */

export {
  IntegrationOrchestrator,
  IntegrationOfflineError,
  BaseIntegration,
} from "./_orchestrator.ts";
export type {
  IntegrationConfig,
  ChildToolDescriptor,
  ToolApprovalOverride,
  ToolDisplayHint,
  ToolDisplayHintOverride,
  ChildLike,
  SpawnFn,
} from "./_orchestrator.ts";

export { SlackIntegration } from "./slack.ts";
export type { SlackIntegrationOptions } from "./slack.ts";

export { GmailIntegration } from "./gmail.ts";
export type { GmailIntegrationOptions } from "./gmail.ts";
