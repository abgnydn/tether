// SPDX-License-Identifier: Apache-2.0

// Shared types across web, mcp, and packages/*. Expand as the contracts solidify.

/** PARA + sensitivity tier (matches ~/brain/ convention). */
export type Tier = "public" | "internal" | "private" | "secret";

export interface VaultDoc {
  id: string;
  path: string;
  title: string;
  body: string;
  tier: Tier;
  createdAt: number;
  updatedAt: number;
  tags: string[];
}

/** Veil approval gate — privacy layer decision for an outbound payload. */
export type ApprovalDecision =
  | { kind: "allow" }
  | { kind: "redact"; replacements: Array<{ from: string; to: string }> }
  | { kind: "deny"; reason: string };
