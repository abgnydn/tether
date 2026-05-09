#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Cross-checks the MCP tool count claim across 4 docs against the
// actual file count under scaffold/apps/mcp/src/tools/. Fails CI if any
// doc has drifted. Plain Node ESM, no deps.

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const scaffoldRoot = resolve(here, "..");
const toolsDir = join(scaffoldRoot, "apps", "mcp", "src", "tools");

const actual = readdirSync(toolsDir).filter(
  (f) => f.endsWith(".ts") && !f.startsWith("_") && !f.endsWith(".test.ts"),
).length;

const num = (m) => (m ? Number(m[1]) : null);
const docs = [
  {
    label: "scaffold/README.md",
    file: join(scaffoldRoot, "README.md"),
    extract: (t) => [
      num(t.match(/\*\*(\d+)\s+MCP\s+tools\*\*/)),
      num(t.match(/MCP server\s*[·-]\s*(\d+)\s+tools/)),
    ],
  },
  {
    label: "INDEX.md",
    file: join(repoRoot, "INDEX.md"),
    extract: (t) => [
      num(t.match(/(\d+)\s+MCP\s+tools\s+\(\d+\s+vault\/system/)),
      num(t.match(/###\s+MCP server\s+\((\d+)\s+MCP\s+tools/)),
    ],
  },
  {
    label: "LAUNCH_POST.md",
    file: join(repoRoot, "LAUNCH_POST.md"),
    extract: (t) => [num(t.match(/(\d+)-tool\s+MCP\s+server/))],
  },
  {
    label: "REPRODUCIBILITY.md",
    file: join(repoRoot, "REPRODUCIBILITY.md"),
    extract: (t) => [
      num(t.match(/###\s+(\d+)\s+MCP\s+tools/)),
      num(t.match(/"(\d+)-tool\s+MCP\s+server"/)),
    ],
  },
];

// scaffold/README.md is in-repo + required; other 3 are meta planning
// artifacts at parent dir, skipped silently when absent (e.g. CI checkout).
const errors = [];
const checked = [];
for (const doc of docs) {
  const required = doc.label === "scaffold/README.md";
  if (!existsSync(doc.file)) {
    if (required) errors.push(`${doc.label}: file not found at ${doc.file}`);
    continue;
  }
  const claims = doc.extract(readFileSync(doc.file, "utf8")).filter((n) => n != null);
  if (claims.length === 0) {
    errors.push(`${doc.label}: no tool-count claim found (regex did not match)`);
    continue;
  }
  for (const claim of claims) {
    if (claim !== actual) errors.push(`${doc.label}: claims ${claim}, actual is ${actual}`);
  }
  checked.push(doc.label);
}

if (errors.length > 0) {
  console.error("tool-count drift detected:");
  for (const e of errors) console.error("  - " + e);
  console.error(`\nactual tool count: ${actual} files in ${toolsDir}`);
  process.exit(1);
}
console.log(`tool-count claims consistent: ${actual} (checked: ${checked.join(", ")})`);
