// SPDX-License-Identifier: Apache-2.0

/**
 * GmailIntegration — wraps `GongRzhe/Gmail-MCP-Server` as a child stdio MCP
 * process under the markview-brain umbrella.
 *
 * MANUAL SETUP (one-time, before this integration works):
 *   1. Create a Google Cloud project and enable the Gmail API.
 *   2. Configure OAuth consent + create a Desktop OAuth client. Download
 *      the JSON to:
 *           ~/.gmail-mcp/gcp-oauth.keys.json
 *      (Gmail-MCP-Server's standard path. Markview-brain never reads this
 *      file. The child server reads it, runs the OAuth flow on first launch,
 *      and writes a refresh token to `~/.gmail-mcp/credentials.json`.)
 *   3. Run the OAuth flow ONCE so credentials.json exists:
 *           npx -y @gongrzhe/server-gmail-autoauth-mcp auth
 *      (or the equivalent for whatever fork you're pinning — the package
 *      name on npm has shifted over the project's lifetime; check the README).
 *   4. (Optional) If you want a different binary path, set:
 *           export GMAIL_MCP_PATH="/abs/path/to/gmail-mcp-server"
 *      Otherwise we shell out to `npx -y @gongrzhe/server-gmail-autoauth-mcp`.
 *   5. Boot markview-brain — Gmail tools appear under `mail.*` once the
 *      child completes its handshake (~1–3s).
 *
 * Credentials never touch markview-brain. They live in `~/.gmail-mcp/`.
 *
 * Veil sensitivity defaults:
 *   - Inbox messages → `private` (force cohort-blend before any remote LLM).
 *   - Sent / Drafts  → `private` (treat outbound just like inbound).
 *   - These tags happen at body-classification time in Veil's router; this
 *     wrapper just marks `mail.send` as `always-ask` so the brain agent
 *     can't auto-publish without a UI confirm.
 *
 * Tool surface (verbatim, with `mail.` prefix). Child names from
 * Gmail-MCP-Server's README:
 *   mail.search        ← search_emails           (auto)
 *   mail.read          ← read_email              (auto)
 *   mail.read_thread   ← search_emails q=thread:…  (auto, see GAP below)
 *   mail.send          ← send_email              (always-ask)
 *   mail.draft         ← draft_email             (ask-15m)
 *   mail.list_labels   ← list_email_labels       (auto)
 *   mail.add_label     ← modify_email            (ask-15m)
 *   mail.remove_label  ← modify_email            (ask-15m)
 *   mail.archive       ← modify_email            (ask-15m, removes INBOX label)
 *   mail.delete        ← delete_email            (always-ask)
 *
 * Gaps (per Iris's "do not invent" rule):
 *   - GongRzhe/Gmail-MCP-Server has NO native `read_thread` tool. Caller has
 *     to use `search` with `q:thread:<id>` and concatenate results. We
 *     register a `mail.read_thread` ONLY if the upstream child reports it;
 *     otherwise the surface is just whatever the child exposes.
 *   - No native unsubscribe / filter editor / vacation-responder tools — if
 *     a user asks, fail loudly.
 */

import { BaseIntegration, type IntegrationConfig } from "./_orchestrator.ts";

// The npm package name has rotated through forks (`@gongrzhe/server-gmail-autoauth-mcp`,
// `@gongrzhe/gmail-mcp-server`, etc). We default to the autoauth fork because
// it's the one that handles the OAuth flow inside the server itself; users
// can override with GMAIL_MCP_PATH if they pinned a different one.
const DEFAULT_COMMAND = ["npx", "-y", "@gongrzhe/server-gmail-autoauth-mcp"];

export interface GmailIntegrationOptions {
  /** Override the spawn command. Use GMAIL_MCP_PATH env to point at a local binary. */
  command?: string[];
  /** Extra env passed to the child. Tests inject `GMAIL_MCP_OAUTH_PATH` here. */
  env?: Record<string, string>;
  /** Working directory for the child. */
  cwd?: string;
}

export class GmailIntegration extends BaseIntegration {
  constructor(opts: GmailIntegrationOptions = {}) {
    const command =
      opts.command ??
      (process.env.GMAIL_MCP_PATH ? [process.env.GMAIL_MCP_PATH] : DEFAULT_COMMAND);

    const config: IntegrationConfig = {
      namespace: "mail.",
      label: "gmail",
      command,
      env: opts.env,
      cwd: opts.cwd,
      // Send + delete are publish-class actions: always-ask, never cache.
      // Drafts and label edits are ask-15m (the user has time to roll back).
      approvalOverrides: [
        { match: "send_email", approval: "always-ask" },
        { match: "delete_email", approval: "always-ask" },
        { match: "draft_email", approval: "ask-15m" },
        { match: "modify_email", approval: "ask-15m" },
        { match: "batch_modify_emails", approval: "ask-15m" },
        { match: "batch_delete_emails", approval: "always-ask" },
      ],
      // Surface names. We expose the tools on `mail.*`.
      rename: {
        search_emails: "search",
        read_email: "read",
        send_email: "send",
        draft_email: "draft",
        list_email_labels: "list_labels",
        modify_email: "modify_labels",
        delete_email: "delete",
        download_attachment: "download_attachment",
        batch_modify_emails: "batch_modify_labels",
        batch_delete_emails: "batch_delete",
      },
      // Whitelist — same idea as Slack: focus the toolbelt. Read filters,
      // create filters, etc. exist in upstream but are noisy.
      include: [
        "search_emails",
        "read_email",
        "send_email",
        "draft_email",
        "list_email_labels",
        "modify_email",
        "delete_email",
        "download_attachment",
        "batch_modify_emails",
        "batch_delete_emails",
      ],
      // Iris — chat-panel render hint. The Solid EmailPreviewCard mounts on
      // any tool whose name starts with `mail.`. Description tail gets
      // `[display:email-preview]` so non-chat-panel clients can also pick a
      // sensible renderer.
      defaultDisplayHint: "email-preview",
    };
    super(config);
  }
}
