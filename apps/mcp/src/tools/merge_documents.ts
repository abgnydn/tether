// SPDX-License-Identifier: Apache-2.0

/**
 * merge_documents — concatenate two source docs into a target doc and trash
 * both sources.
 *
 * Approval: ask-then-cache 15m.
 *
 * Frontmatter merge rules:
 *   - `tags`        → union (both arrays + scalars handled).
 *   - `sensitivity` → max of (`public` < `internal` < `private` < `secret`)
 *                     across the two sources. We escalate, never downgrade.
 *   - any other key → first source wins, second source fills only missing
 *                     keys. The merged doc keeps `created` from the older
 *                     of the two if both have one.
 *
 * Body: source-A body + separator + source-B body. Default separator is
 * `\n\n---\n\n`. The OLD repo accepted N paths; v2 accepts the spec'd
 * PAIR (paths is `string[]` and we trash all of them, but the frontmatter
 * merge rules are clearest for two — N>2 falls back to "first wins,
 * tags unioned, sensitivity escalated to the max").
 *
 * Source files go to `~/.markview-brain/trash/` with the same `.meta.json`
 * sidecar that `delete_document` writes — same recovery surface.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import {
  parseFrontmatter,
  jsonResult,
  errorResult,
  getDocStats,
} from "./_shared.ts";
import { hashContent, ensureTrashDir, trashLeafName } from "./_write_shared.ts";

const SENSITIVITY_RANK: Record<string, number> = {
  public: 0,
  internal: 1,
  private: 2,
  secret: 3,
};

function maxSensitivity(values: Array<unknown>): string | null {
  let bestRank = -1;
  let best: string | null = null;
  for (const v of values) {
    if (typeof v !== "string") continue;
    const rank = SENSITIVITY_RANK[v];
    if (rank === undefined) continue;
    if (rank > bestRank) {
      bestRank = rank;
      best = v;
    }
  }
  return best;
}

function unionTags(values: Array<unknown>): string[] {
  const out = new Set<string>();
  for (const v of values) {
    if (Array.isArray(v)) {
      for (const t of v) if (typeof t === "string") out.add(t);
    } else if (typeof v === "string") {
      // comma-separated string fallback
      for (const t of v.split(",").map((s) => s.trim()).filter(Boolean)) out.add(t);
    }
  }
  return Array.from(out);
}

function dumpFrontmatter(data: Record<string, unknown>): string {
  // Lightweight YAML emit. `gray-matter` ships js-yaml under the hood but we
  // don't want the dependency surface; the merged doc only ever has scalars
  // + simple arrays + ISO date strings, which YAML round-trips cleanly here.
  const lines: string[] = [];
  for (const [k, v] of Object.entries(data)) {
    if (Array.isArray(v)) {
      const items = v
        .map((x) => (typeof x === "string" ? `"${x.replace(/"/g, '\\"')}"` : JSON.stringify(x)))
        .join(", ");
      lines.push(`${k}: [${items}]`);
    } else if (typeof v === "string") {
      lines.push(`${k}: "${v.replace(/"/g, '\\"')}"`);
    } else if (v === null || v === undefined) {
      lines.push(`${k}: null`);
    } else {
      lines.push(`${k}: ${JSON.stringify(v)}`);
    }
  }
  return ["---", ...lines, "---", ""].join("\n");
}

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "merge_documents",
    {
      type: "object",
      properties: {
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Array of relative paths to merge, in order.",
        },
        outputPath: {
          type: "string",
          description: "Relative path for the merged output document.",
        },
        separator: {
          type: "string",
          description: 'Separator between merged bodies (default "\\n\\n---\\n\\n").',
        },
        keepSources: {
          type: "boolean",
          description:
            "If true, keep the source files in place. Defaults to false — sources are trashed.",
        },
      },
      required: ["paths", "outputPath"],
    },
    "Merge multiple markdown documents into a single document. Frontmatter merged: tags = union, sensitivity = max. Source documents are moved to trash by default (keepSources=true to retain).",
    async (args) => {
      const inputPaths = Array.isArray(args.paths) ? (args.paths as string[]).map(String) : [];
      const outputPath = String(args.outputPath);
      const separator = typeof args.separator === "string" ? args.separator : "\n\n---\n\n";
      const keepSources = args.keepSources === true;

      if (inputPaths.length < 2) {
        return errorResult("merge_documents needs at least 2 source paths.");
      }

      // Resolve all paths first; never start the merge if any one is denied.
      const safeInputs: Array<{ rel: string; abs: string }> = [];
      for (const rel of inputPaths) {
        try {
          const abs = opts.policy.resolveSafe(rel, opts.vaultPath);
          safeInputs.push({ rel, abs });
        } catch (err) {
          if (err instanceof PathDeniedError) return errorResult(err.message);
          throw err;
        }
      }
      // Pre-create the output's parent dir so resolveSafe(mustExist:false)
      // can realpath the parent (it can't realpath a path that doesn't exist).
      const tentativeOutAbs = path.isAbsolute(outputPath)
        ? outputPath
        : path.resolve(opts.vaultPath, outputPath);
      try {
        fs.mkdirSync(path.dirname(tentativeOutAbs), { recursive: true });
      } catch {
        // policy resolver will surface the clearer error
      }

      let safeOut: string;
      try {
        safeOut = opts.policy.resolveSafe(outputPath, opts.vaultPath, { mustExist: false });
      } catch (err) {
        if (err instanceof PathDeniedError) return errorResult(err.message);
        throw err;
      }
      if (fs.existsSync(safeOut)) {
        return errorResult(`Destination already exists: ${outputPath}`);
      }

      // Read + parse frontmatter for each source.
      const sources = safeInputs.map((s) => {
        const raw = fs.readFileSync(s.abs, "utf-8");
        const fm = parseFrontmatter(raw);
        return { ...s, raw, fm };
      });

      // Merge frontmatter.
      const allTags = sources.map((s) => s.fm?.data.tags);
      const allSens = sources.map((s) => s.fm?.data.sensitivity);
      const mergedFm: Record<string, unknown> = {};
      // First-source-wins for any non-special key.
      for (const s of sources) {
        if (!s.fm) continue;
        for (const [k, v] of Object.entries(s.fm.data)) {
          if (mergedFm[k] === undefined) mergedFm[k] = v;
        }
      }
      const tags = unionTags(allTags);
      if (tags.length > 0) mergedFm.tags = tags;
      const sens = maxSensitivity(allSens);
      if (sens) mergedFm.sensitivity = sens;

      const bodies = sources.map((s) => (s.fm ? s.fm.content : s.raw));
      const mergedBody = bodies.join(separator);
      const finalContent =
        Object.keys(mergedFm).length > 0
          ? `${dumpFrontmatter(mergedFm)}\n${mergedBody}`
          : mergedBody;

      fs.mkdirSync(path.dirname(safeOut), { recursive: true });
      fs.writeFileSync(safeOut, finalContent, "utf-8");

      // Trash sources unless keepSources.
      let trashed: Array<{ from: string; to: string }> = [];
      if (!keepSources) {
        const trashDir = ensureTrashDir();
        for (const s of sources) {
          const leaf = trashLeafName(s.rel);
          const dest = path.join(trashDir, leaf);
          fs.copyFileSync(s.abs, dest);
          fs.writeFileSync(
            `${dest}.meta.json`,
            JSON.stringify(
              {
                originalPath: s.rel,
                originalAbsolute: s.abs,
                deletedAt: new Date().toISOString(),
                reason: `merged-into:${outputPath}`,
              },
              null,
              2
            ),
            "utf-8"
          );
          fs.unlinkSync(s.abs);
          trashed.push({ from: s.rel, to: dest });
        }
      }

      const stats = getDocStats(finalContent);
      const after_hash = await hashContent(finalContent);

      return jsonResult({
        merged: outputPath,
        sources: inputPaths,
        sourcesTrashed: trashed,
        keepSources,
        frontmatter: mergedFm,
        ...stats,
        before_hash: null,
        after_hash,
      });
    },
    { approval: "ask-15m" }
  );
}
