#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
//
// check-bundle-size.mjs — enforce per-artifact bundle budgets after `bun run build`.
//
// Reads scripts/bundle-budget.json. For each entry:
//   - resolves the glob against the repo root (scaffold/)
//   - measures raw bytes via fs.stat
//   - measures gzipped bytes via zlib.gzipSync(file).length
//   - compares against maxBytes / maxBytesGzipped
//   - prints a coloured PASS/FAIL line per file
//
// Exit codes:
//   0 — all budgets pass (or --report-only, regardless of result)
//   1 — at least one budget exceeded
//   2 — config/glob/IO error (bad config, no files matched a budget)
//
// Flags:
//   --report-only   print the table + always exit 0 (for advisory PR comments)
//
// Always emits a `### Bundle sizes` markdown table to stdout at the end so a
// CI step can `tee` it into a file and post it as a PR comment.

import { readFile, stat, readdir } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, "..");
const CONFIG_PATH = join(__dirname, "bundle-budget.json");

const args = process.argv.slice(2);
const REPORT_ONLY = args.includes("--report-only");

// Tiny ANSI helpers (no chalk dependency — keep this script zero-deps).
const NO_COLOR = process.env.NO_COLOR || !process.stdout.isTTY;
const c = {
  red: (s) => (NO_COLOR ? s : `\x1b[31m${s}\x1b[0m`),
  green: (s) => (NO_COLOR ? s : `\x1b[32m${s}\x1b[0m`),
  yellow: (s) => (NO_COLOR ? s : `\x1b[33m${s}\x1b[0m`),
  dim: (s) => (NO_COLOR ? s : `\x1b[2m${s}\x1b[0m`),
};

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

// Minimal glob: expand a `path/with/*-pattern.ext` into matching files.
// Supports `*` (any non-slash chars) in the LAST segment only — that's all our
// budgets need (Vite-hashed `index-*.js`). Multi-segment globs would need
// recursion; we deliberately keep it small.
async function expandGlob(pattern) {
  const abs = resolve(REPO_ROOT, pattern);
  // Fast path: no wildcard.
  if (!pattern.includes("*")) {
    try {
      const s = await stat(abs);
      return s.isFile() ? [abs] : [];
    } catch {
      return [];
    }
  }
  const dir = dirname(abs);
  const base = abs.slice(dir.length + 1); // last segment
  if (base.includes(sep)) {
    throw new Error(`glob wildcards only supported in the final segment: ${pattern}`);
  }
  // Build a regexp from the basename pattern: escape regex chars, then * → .*
  const reSrc =
    "^" +
    base.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") +
    "$";
  const re = new RegExp(reSrc);
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  return entries.filter((e) => re.test(e)).map((e) => join(dir, e));
}

async function main() {
  let configRaw;
  try {
    configRaw = await readFile(CONFIG_PATH, "utf8");
  } catch (e) {
    console.error(c.red(`[ERR] cannot read ${CONFIG_PATH}: ${e.message}`));
    process.exit(2);
  }
  let config;
  try {
    config = JSON.parse(configRaw);
  } catch (e) {
    console.error(c.red(`[ERR] cannot parse ${CONFIG_PATH}: ${e.message}`));
    process.exit(2);
  }
  if (!Array.isArray(config.budgets)) {
    console.error(c.red(`[ERR] ${CONFIG_PATH} missing "budgets" array`));
    process.exit(2);
  }

  const failures = [];
  /** @type {{label: string, file: string, raw: number, gz: number, maxRaw: number, maxGz: number}[]} */
  const rows = [];

  for (const b of config.budgets) {
    const { label, glob, maxBytes, maxBytesGzipped } = b;
    if (!label || !glob || !Number.isFinite(maxBytes) || !Number.isFinite(maxBytesGzipped)) {
      console.error(c.red(`[ERR] malformed budget entry: ${JSON.stringify(b)}`));
      process.exit(2);
    }
    const files = await expandGlob(glob);
    if (files.length === 0) {
      console.error(c.yellow(`[WARN] no files matched glob "${glob}" for "${label}"`));
      console.error(c.dim(`       (did you run \`bun run build\` first?)`));
      // Treat empty-match as a config/IO failure unless --report-only.
      if (!REPORT_ONLY) {
        failures.push({ label, reason: `no files matched glob ${glob}` });
      }
      continue;
    }
    for (const file of files) {
      const buf = await readFile(file);
      const raw = buf.length;
      const gz = gzipSync(buf).length;
      const rawOK = raw <= maxBytes;
      const gzOK = gz <= maxBytesGzipped;
      const rel = relative(REPO_ROOT, file);
      rows.push({ label, file: rel, raw, gz, maxRaw: maxBytes, maxGz: maxBytesGzipped });
      const pctRaw = ((raw / maxBytes) * 100).toFixed(0);
      const pctGz = ((gz / maxBytesGzipped) * 100).toFixed(0);
      if (rawOK && gzOK) {
        console.log(
          c.green(`[OK]   ${label} (${rel})`) +
            `  ${fmtBytes(raw)} / ${fmtBytes(maxBytes)} (${pctRaw}%, gzipped ${fmtBytes(gz)} / ${fmtBytes(maxBytesGzipped)} = ${pctGz}%)`,
        );
      } else {
        const parts = [];
        if (!rawOK) parts.push(`raw ${fmtBytes(raw)} > ${fmtBytes(maxBytes)}`);
        if (!gzOK) parts.push(`gzipped ${fmtBytes(gz)} > ${fmtBytes(maxBytesGzipped)}`);
        console.log(c.red(`[FAIL] ${label} (${rel})  ${parts.join("; ")}`));
        failures.push({ label, file: rel, reason: parts.join("; ") });
      }
    }
  }

  // Markdown table — always emitted so CI can capture it.
  console.log("");
  console.log("### Bundle sizes");
  console.log("");
  console.log("| artifact | file | raw | gzipped | budget (raw) | budget (gz) | % raw | % gz | status |");
  console.log("|---|---|---:|---:|---:|---:|---:|---:|:---:|");
  for (const r of rows) {
    const rawOK = r.raw <= r.maxRaw;
    const gzOK = r.gz <= r.maxGz;
    const ok = rawOK && gzOK;
    const pctRaw = ((r.raw / r.maxRaw) * 100).toFixed(0);
    const pctGz = ((r.gz / r.maxGz) * 100).toFixed(0);
    console.log(
      `| ${r.label} | \`${r.file}\` | ${fmtBytes(r.raw)} | ${fmtBytes(r.gz)} | ${fmtBytes(r.maxRaw)} | ${fmtBytes(r.maxGz)} | ${pctRaw}% | ${pctGz}% | ${ok ? "OK" : "FAIL"} |`,
    );
  }
  console.log("");
  if (failures.length === 0) {
    console.log(c.green(`All ${rows.length} artifact(s) within budget.`));
  } else {
    console.log(c.red(`${failures.length} budget violation(s).`));
  }

  if (REPORT_ONLY) {
    process.exit(0);
  }
  process.exit(failures.length > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(c.red(`[ERR] ${e.stack || e.message}`));
  process.exit(2);
});
