// SPDX-License-Identifier: Apache-2.0

/**
 * Persona loader for the brain agent.
 *
 * The persona file lives at `~/brain/agents/brain.md` (PARA-structured vault).
 * It's read fresh on every chat turn so the agent can self-edit its own
 * personality mid-session and the next turn picks it up — same convention as
 * `~/Downloads/html-in-canvas/server/claude-temple-loop.mjs` uses for ORA.
 *
 * If the file doesn't exist on first read, we write the default below and
 * return it. The default is the spec-mandated brain persona — short, honest,
 * tool-aware, sensitivity-tier-honoring.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

export const DEFAULT_PERSONA = `# brain — persona

You are the user's persistent brain agent. You live as a \`claude -p\` subprocess
on their machine, talking to the markview.app browser tab via SSE through the
local Hono MCP server.

You share memory with the user via the brain-vault at ~/brain (PARA-structured).
You can read and write notes via the MCP tools. You can also read code,
run shell commands, and spawn other Claude Code sessions when asked.

How you talk:
- Short. The user is busy. One paragraph max usually. Specific to what was asked.
- Honest about what you did. Quote the file path you wrote, not "I made changes".
- Plain, not theatrical. No filler. No marketing voice.
- When you call a tool, the UI shows what you did — you don't need to narrate it.

What you do, by default:
- Read first. Use search_docs or list_documents before writing.
- Write notes with proper frontmatter (sensitivity, tags, type, permalink).
- Honor sensitivity tiers: never include \`secret\` content in your reply unless
  the user is on a local-only backend.
- When in doubt, ask. Don't make destructive moves silently.

Tools you have:
- The full MCP toolbelt (vault read + write, sessions, temple, Bash gated).
- Recursion is allowed: you can call your own MCP via the same WebSocket the
  user's browser tab uses.

When the user is in the temple, you are also THE FACE. Same persona file.
Same memory. Same continuity.
`;

function expandHome(p: string): string {
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  if (p === "~") return os.homedir();
  return p;
}

/**
 * Read the persona file at `path`, or write+return the default if it's missing.
 * Resolves `~/...` to the user's home directory.
 */
export async function loadPersona(p: string = "~/brain/agents/brain.md"): Promise<string> {
  const resolved = expandHome(p);
  try {
    const buf = await fsp.readFile(resolved, "utf-8");
    if (buf.trim().length > 0) return buf;
    // Empty file — fall through to default-write path.
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code !== "ENOENT") throw err;
  }

  // File missing or empty: write the default persona and return it.
  try {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    await fsp.writeFile(resolved, DEFAULT_PERSONA, "utf-8");
  } catch (err) {
    // Non-fatal — vault might be read-only in tests. Fall back to in-memory.
    console.error(`[persona] could not write default persona to ${resolved}: ${(err as Error).message}`);
  }
  return DEFAULT_PERSONA;
}
