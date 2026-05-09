// SPDX-License-Identifier: Apache-2.0

/**
 * save_to_vault — drop a snippet from a chat into the vault.
 *
 * Approval: ask-then-cache 15m.
 *
 * The "I'm reading something interesting, save it" tool. Takes raw content
 * + a suggested filename + a suggested location, frontmatters it correctly
 * (basic-memory aligned, per ~/brain/.brain/CLAUDE.md), and saves.
 *
 * Filename safety:
 *   - Strips anything outside [a-zA-Z0-9 _-].
 *   - Collapses runs of spaces/hyphens into a single hyphen.
 *   - Caps to 60 chars.
 *   - Prefixes with `YYYY-MM-DD-` so the brain stays date-sortable.
 *   - Appends `.md` if the caller didn't.
 *
 * Location:
 *   - If `location` is set, the file lands at `<location>/<filename>`.
 *   - Default is `inbox/` (the user's PARA convention).
 *   - Location must be inside the path allowlist; otherwise we refuse
 *     before any frontmatter is generated.
 *
 * Frontmatter schema (matches ~/brain/.brain/CLAUDE.md "atomic note format"):
 *   ```
 *   title:        derived from `title`, fallback to filename stem
 *   type:         "note" (overridable via `type` arg)
 *   tags:         from `tags` arg (string array OR comma-separated string)
 *   sensitivity:  from `sensitivity` arg, defaults to "private" (per
 *                 ~/.brain/CLAUDE.md "When in doubt: private")
 *   created:      today (YYYY-MM-DD)
 *   source:       optional `url` arg, preserved verbatim
 *   captured:     ISO timestamp at write time
 *   tool:         "markview-brain"
 *   ```
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import { getDocStats, jsonResult, errorResult } from "./_shared.ts";
import { hashContent } from "./_write_shared.ts";

function safeFilename(input: string): string {
  const base = input
    .replace(/[^a-zA-Z0-9 _\-.]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 60)
    .replace(/^-+|-+$/g, "");
  return base || "untitled";
}

function ensureMdExt(name: string): string {
  return /\.md$/i.test(name) ? name : `${name}.md`;
}

function todayISODate(): string {
  return new Date().toISOString().split("T")[0] ?? "";
}

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "save_to_vault",
    {
      type: "object",
      properties: {
        title: { type: "string", description: "Title for the note (used in frontmatter and H1)." },
        content: { type: "string", description: "Raw markdown body to save." },
        filename: {
          type: "string",
          description:
            "Suggested filename (slug). Will be sanitised + date-prefixed. .md appended if missing.",
        },
        location: {
          type: "string",
          description:
            'Suggested vault-relative folder, e.g. "inbox" or "research-vault/resources/raw". Defaults to "inbox".',
        },
        url: { type: "string", description: "Optional source URL — captured in frontmatter." },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of tag strings. Comma-separated string also accepted.",
        },
        sensitivity: {
          type: "string",
          enum: ["public", "internal", "private", "secret"],
          description:
            'Sensitivity tier for routing. Defaults to "private" — escalate before saving anything sensitive.',
        },
        type: {
          type: "string",
          description: 'Atomic-note type. Defaults to "note".',
        },
      },
      required: ["title", "content"],
    },
    'Save a chat snippet to the vault with proper frontmatter. Defaults to ~/brain/inbox/<date>-<slug>.md with sensitivity=private. The "drop a snippet" tool.',
    async (args) => {
      const title = String(args.title);
      const body = String(args.content);
      const url = typeof args.url === "string" ? args.url : "";
      const sensitivity = typeof args.sensitivity === "string" ? args.sensitivity : "private";
      const type = typeof args.type === "string" ? args.type : "note";
      const filenameRaw =
        typeof args.filename === "string" && args.filename.trim().length > 0
          ? args.filename
          : title;
      const location =
        typeof args.location === "string" && args.location.trim().length > 0
          ? args.location
          : "inbox";

      let tags: string[] = [];
      if (Array.isArray(args.tags)) {
        tags = (args.tags as unknown[]).filter((t): t is string => typeof t === "string");
      } else if (typeof args.tags === "string") {
        tags = (args.tags as string)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      }

      const date = todayISODate();
      const slug = safeFilename(filenameRaw);
      const filename = ensureMdExt(`${date}-${slug}`);
      const relPath = path.posix.join(location, filename);

      // PathPolicy.resolveSafe with mustExist:false realpaths the PARENT;
      // for a brand-new location like `inbox/` the parent might not exist
      // yet. Create it first (still vault-relative — the absolute join
      // happens inside the policy resolver, which catches escapes).
      const tentativeAbs = path.isAbsolute(relPath)
        ? relPath
        : path.resolve(opts.vaultPath, relPath);
      try {
        fs.mkdirSync(path.dirname(tentativeAbs), { recursive: true });
      } catch {
        // resolver below will surface the clearer error
      }

      let safeAbs: string;
      try {
        safeAbs = opts.policy.resolveSafe(relPath, opts.vaultPath, { mustExist: false });
      } catch (err) {
        if (err instanceof PathDeniedError) return errorResult(err.message);
        throw err;
      }
      if (fs.existsSync(safeAbs)) {
        return errorResult(`File already exists: ${relPath}. Pick a different filename.`);
      }

      // Frontmatter — basic-memory aligned, sensitivity-defaulting, ISO times.
      const fmLines: string[] = ["---"];
      fmLines.push(`title: "${title.replace(/"/g, '\\"')}"`);
      fmLines.push(`type: ${type}`);
      if (tags.length > 0) {
        fmLines.push(`tags: [${tags.map((t) => `"${t.replace(/"/g, '\\"')}"`).join(", ")}]`);
      }
      fmLines.push(`sensitivity: ${sensitivity}`);
      fmLines.push(`created: ${date}`);
      if (url) fmLines.push(`source: "${url}"`);
      fmLines.push(`captured: "${new Date().toISOString()}"`);
      fmLines.push(`tool: "markview-brain"`);
      fmLines.push("---", "");

      // If the body already has its own H1 or frontmatter, don't double-add.
      const hasOwnFm = body.startsWith("---");
      const hasOwnH1 = body.startsWith("# ");
      const finalContent = hasOwnFm
        ? body // user already framed it; respect their structure (frontmatter wins)
        : hasOwnH1
          ? `${fmLines.join("\n")}${body}`
          : `${fmLines.join("\n")}# ${title}\n\n${body}`;

      fs.mkdirSync(path.dirname(safeAbs), { recursive: true });
      fs.writeFileSync(safeAbs, finalContent, "utf-8");

      const stats = getDocStats(finalContent);
      const after_hash = await hashContent(finalContent);

      return jsonResult({
        saved: relPath,
        absolutePath: safeAbs,
        bytes: Buffer.byteLength(finalContent, "utf-8"),
        ...stats,
        sensitivity,
        tags,
        before_hash: null,
        after_hash,
      });
    },
    { approval: "ask-15m" }
  );
}
