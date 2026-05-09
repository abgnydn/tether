// SPDX-License-Identifier: Apache-2.0

/**
 * SlackIntegration — wraps `korotovsky/slack-mcp-server` as a child stdio MCP
 * process under the markview-brain umbrella.
 *
 * MANUAL SETUP (one-time, before this integration works):
 *   1. Choose an auth mode in korotovsky's docs:
 *        a) STEALTH (zero workspace-admin involvement; fragile to web rotations):
 *             - Open Slack in a browser, F12 → Application → Cookies → grab
 *               `xoxc-…` (xoxc) and `d=…` (xoxd) values.
 *             - Export them as env:
 *                 export SLACK_MCP_XOXC_TOKEN="xoxc-…"
 *                 export SLACK_MCP_XOXD_TOKEN="xoxd-…"
 *        b) USER OAUTH (xoxp): register an internal Slack app, install it to
 *           your workspace, copy the User OAuth token:
 *                 export SLACK_MCP_XOXP_TOKEN="xoxp-…"
 *   2. (Optional) Pre-cache the npm package so cold-start isn't a 30s npm
 *      download:
 *           npx -y korotovsky/slack-mcp-server --help
 *   3. (Optional) If you've installed the binary yourself (e.g. via `bun add
 *      -g`), point markview-brain at it:
 *           export SLACK_MCP_PATH="/abs/path/to/slack-mcp-server"
 *      Otherwise we shell out to `npx -y korotovsky/slack-mcp-server`.
 *   4. Boot markview-brain — Slack tools appear under `slack.*` once the
 *      child process completes its handshake (~1–3s).
 *
 * Veil sensitivity defaults (per `_pantheon/iris.md` Rules):
 *   - DMs and group DMs   → `private`  (force cohort-blend before remote LLM)
 *   - Public channels     → `internal`
 *   - These are tagged on the BODY by Veil's classifier; we don't tag them
 *     here. We DO mark send-actions as `always-ask` so even the brain agent
 *     can't auto-publish.
 *
 * Tool surface (verbatim, with `slack.` prefix). The CHILD-side names are
 * korotovsky's; we rename a few for readability:
 *   slack.search_messages   ← conversations_search_messages   (auto)
 *   slack.read_channel      ← conversations_history           (auto)
 *   slack.read_thread       ← conversations_replies           (auto)
 *   slack.list_dms          ← conversations_list_dms          (auto, if exposed)
 *   slack.send_message      ← conversations_add_message       (always-ask)
 *   slack.add_reaction      ← reactions_add                   (ask-15m)
 *   slack.remove_reaction   ← reactions_remove                (ask-15m)
 *   slack.list_channels     ← channels_list                   (auto)
 *   slack.list_users        ← users_search                    (auto)
 *   slack.mark_read         ← conversations_mark              (ask-15m)
 *
 * Gaps (per Iris's "do not invent" rule): korotovsky exposes search-by-query,
 * history-by-page, and reactions, but does NOT expose:
 *   - canvas read/write     — not in the community server's tool list.
 *   - file upload           — same.
 *   - presence/status set   — same.
 * If the user asks for those, fail loudly rather than fake them.
 */

import { BaseIntegration, type IntegrationConfig } from "./_orchestrator.ts";

const DEFAULT_COMMAND = ["npx", "-y", "korotovsky/slack-mcp-server"];

export interface SlackIntegrationOptions {
  /** Override the spawn command. Use SLACK_MCP_PATH env to point at a local binary. */
  command?: string[];
  /** Extra env passed to the child. Use this to inject SLACK_MCP_XOX* tokens in tests. */
  env?: Record<string, string>;
  /** Working directory for the child. */
  cwd?: string;
}

export class SlackIntegration extends BaseIntegration {
  constructor(opts: SlackIntegrationOptions = {}) {
    const command =
      opts.command ??
      (process.env.SLACK_MCP_PATH ? [process.env.SLACK_MCP_PATH] : DEFAULT_COMMAND);

    const config: IntegrationConfig = {
      namespace: "slack.",
      label: "slack",
      command,
      env: opts.env,
      cwd: opts.cwd,
      // Iris's send/edit-action rule: anything that publishes is always-ask
      // (cache:never via the registry's 'always-ask' approval mode). Reactions
      // and read-marks are ask-15m — they're public but lower-blast-radius
      // than a message.
      approvalOverrides: [
        { match: "conversations_add_message", approval: "always-ask" },
        { match: "reactions_add", approval: "ask-15m" },
        { match: "reactions_remove", approval: "ask-15m" },
        { match: "conversations_mark", approval: "ask-15m" },
      ],
      // Stable, readable surface names. Child names are korotovsky's.
      rename: {
        conversations_search_messages: "search_messages",
        conversations_history: "read_channel",
        conversations_replies: "read_thread",
        conversations_list_dms: "list_dms",
        conversations_add_message: "send_message",
        conversations_mark: "mark_read",
        reactions_add: "add_reaction",
        reactions_remove: "remove_reaction",
        channels_list: "list_channels",
        users_search: "list_users",
      },
      // Whitelist — keeps the toolbelt focused on what the brain agent
      // actually needs. korotovsky also ships usergroups_*, which we hide for
      // now (gap noted; revisit when a use case arrives).
      include: [
        "conversations_search_messages",
        "conversations_history",
        "conversations_replies",
        "conversations_list_dms",
        "conversations_add_message",
        "conversations_mark",
        "reactions_add",
        "reactions_remove",
        "channels_list",
        "users_search",
      ],
      // Iris — chat-panel render hint. The Solid SlackThreadCard mounts on
      // any tool whose name starts with `slack.`; this annotation lets
      // non-chat-panel MCP clients (e.g. raw `tools/list` consumers) know
      // the canonical renderer. Description tail gets `[display:slack-thread]`.
      defaultDisplayHint: "slack-thread",
    };
    super(config);
  }
}
