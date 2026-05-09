// SPDX-License-Identifier: Apache-2.0
//
// gen-third-party.mjs — emit THIRD-PARTY-LICENSES.md.
//
// Walks every workspace package.json (apps/web, apps/mcp, packages/*),
// resolves only runtime `dependencies` (NOT `devDependencies`, NOT
// `peerDependencies`) transitively, reads each resolved package's
// metadata + LICENSE text, and writes a single markdown artifact at
// the scaffold root.
//
// Resolution: for each package, walk up the directory tree from the
// importing workspace looking for `node_modules/<name>/package.json`.
// This handles bun's symlink farm (everything resolves to the same
// physical copy under .bun/<pkg>@<ver>/node_modules/<pkg>) without
// us having to know the layout.
//
// devDependencies are deliberately out of scope — they don't ship in
// the deployed bundle, so they don't need third-party attribution
// under Apache-2.0 §4(d).

import { readFileSync, readdirSync, writeFileSync, statSync, realpathSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");

const WORKSPACE_PKGS = [
  "apps/web",
  "apps/mcp",
  "packages/core",
  "packages/ingest",
  "packages/kernels",
  "packages/storage",
  "packages/veil",
  "packages/viewer",
];

// ---------- helpers ----------

function readJSON(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function safeStat(p) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

// Find LICENSE-ish file inside a package directory (case-insensitive,
// glob over typical filenames).
function findLicenseFile(pkgDir) {
  let entries;
  try {
    entries = readdirSync(pkgDir);
  } catch {
    return null;
  }
  const candidates = entries.filter((e) =>
    /^(license|licence|copying|copyright)(\.(md|txt|markdown))?$/i.test(e)
  );
  // Prefer LICENSE > LICENSE.md > LICENSE.txt > others
  candidates.sort((a, b) => {
    const score = (n) => {
      const lc = n.toLowerCase();
      if (lc === "license" || lc === "licence") return 0;
      if (/\.md$/i.test(n)) return 1;
      if (/\.txt$/i.test(n)) return 2;
      return 3;
    };
    return score(a) - score(b);
  });
  return candidates[0] ? join(pkgDir, candidates[0]) : null;
}

// Resolve <name> by walking up from <fromDir>, looking for
// node_modules/<name>/package.json. Returns the package.json path or null.
function resolvePkgJson(name, fromDir) {
  let dir = fromDir;
  while (true) {
    const candidate = join(dir, "node_modules", name, "package.json");
    if (safeStat(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// Normalize a repository URL to https form.
function normalizeRepo(repo) {
  if (!repo) return null;
  let url = typeof repo === "string" ? repo : repo.url;
  if (!url) return null;
  url = url.replace(/^git\+/, "");
  url = url.replace(/^git:\/\//, "https://");
  url = url.replace(/^ssh:\/\/git@/, "https://");
  url = url.replace(/^git@github\.com:/, "https://github.com/");
  url = url.replace(/\.git$/, "");
  return url;
}

// ---------- collect ----------

// Skip workspace packages (the ones in this repo).
const WORKSPACE_NAMES = new Set();
for (const ws of WORKSPACE_PKGS) {
  try {
    const pj = readJSON(join(ROOT, ws, "package.json"));
    WORKSPACE_NAMES.add(pj.name);
  } catch {}
}

// Map of name -> { version, license, repository, homepage, licenseText, pkgDir }
const seen = new Map();
// Map of name@version -> info, in case the same package has multiple
// versions hoisted in different node_modules subtrees.
const seenVersioned = new Map();

function visit(name, fromDir) {
  if (WORKSPACE_NAMES.has(name)) return;
  // Cheap dedup by name+fromDir to avoid revisiting in cycles.
  const pjPath = resolvePkgJson(name, fromDir);
  if (!pjPath) {
    // Couldn't resolve — record it so manual review surfaces.
    if (!seen.has(name)) {
      seen.set(name, {
        name,
        version: "unknown",
        license: null,
        repository: null,
        homepage: null,
        licenseText: null,
        unresolved: true,
      });
    }
    return;
  }

  let pj;
  try {
    pj = readJSON(pjPath);
  } catch {
    return;
  }
  const key = `${pj.name}@${pj.version}`;
  if (seenVersioned.has(key)) return;

  // realpath through bun's symlink farm so transitive deps resolve to
  // sibling packages under .bun/<pkg>@<ver>/node_modules/.
  let pkgDir = dirname(pjPath);
  try {
    pkgDir = realpathSync(pkgDir);
  } catch {}
  const licenseFile = findLicenseFile(pkgDir);
  let licenseText = null;
  if (licenseFile) {
    try {
      licenseText = readFileSync(licenseFile, "utf8");
    } catch {}
  }

  // Normalize license field (could be string, object {type, url}, or array).
  let license = pj.license;
  if (license && typeof license === "object" && !Array.isArray(license)) {
    license = license.type || license.name || null;
  } else if (Array.isArray(license)) {
    license = license.map((l) => (typeof l === "string" ? l : l.type)).join(" OR ");
  } else if (!license && Array.isArray(pj.licenses)) {
    license = pj.licenses.map((l) => l.type).join(" OR ");
  }

  const info = {
    name: pj.name,
    version: pj.version,
    license: license || null,
    repository: normalizeRepo(pj.repository),
    homepage: pj.homepage || null,
    licenseText,
    pkgDir,
    unresolved: false,
  };
  seenVersioned.set(key, info);
  // For the per-name map, prefer first-seen (deduplicates the bar chart).
  if (!seen.has(pj.name)) seen.set(pj.name, info);

  // Recurse into runtime dependencies only.
  for (const dep of Object.keys(pj.dependencies || {})) {
    visit(dep, pkgDir);
  }
}

// Roots: each workspace's runtime `dependencies`, skipping workspace:* refs.
for (const ws of WORKSPACE_PKGS) {
  const wsDir = join(ROOT, ws);
  let pj;
  try {
    pj = readJSON(join(wsDir, "package.json"));
  } catch {
    continue;
  }
  const deps = pj.dependencies || {};
  for (const [name, spec] of Object.entries(deps)) {
    if (typeof spec === "string" && spec.startsWith("workspace:")) continue;
    if (WORKSPACE_NAMES.has(name)) continue;
    visit(name, wsDir);
  }
}

// ---------- report ----------

const all = [...seenVersioned.values()].sort((a, b) =>
  a.name.localeCompare(b.name) || a.version.localeCompare(b.version)
);

// License distribution (one count per name@version).
const dist = new Map();
for (const info of all) {
  const key = info.license || "UNKNOWN";
  dist.set(key, (dist.get(key) || 0) + 1);
}
const distSorted = [...dist.entries()].sort((a, b) => b[1] - a[1]);
const maxCount = Math.max(1, ...distSorted.map(([, n]) => n));
const BAR_WIDTH = 24;
function bar(n) {
  const w = Math.max(1, Math.round((n / maxCount) * BAR_WIDTH));
  return "█".repeat(w);
}

// Manual-review entries.
const manual = all.filter(
  (i) =>
    i.unresolved ||
    !i.license ||
    /^(UNLICENSED|null)$/i.test(String(i.license)) ||
    /^SEE LICENSE/i.test(String(i.license))
);

// ---------- emit ----------

const out = [];
out.push("<!-- SPDX-License-Identifier: Apache-2.0 -->");
out.push("");
out.push("# Third-party licenses");
out.push("");
out.push(
  `Generated by \`scripts/gen-third-party.mjs\` from the runtime \`dependencies\` of every workspace under \`apps/\` and \`packages/\`. \`devDependencies\` and \`peerDependencies\` are deliberately excluded — they do not ship in the deployed bundle.`
);
out.push("");
out.push(`**Total: ${all.length} runtime packages.**`);
out.push("");
out.push("## License distribution");
out.push("");
out.push("```");
const padName = Math.max(...distSorted.map(([k]) => k.length));
for (const [lic, n] of distSorted) {
  out.push(`${lic.padEnd(padName)}  ${bar(n)} ${n}`);
}
out.push("```");
out.push("");

if (manual.length > 0) {
  out.push("## Manual review needed");
  out.push("");
  out.push(
    "These packages reported `null`, `UNLICENSED`, `SEE LICENSE IN ...`, or could not be resolved. A human should verify each before distribution."
  );
  out.push("");
  for (const i of manual) {
    out.push(
      `- **${i.name}@${i.version}** — license: \`${i.license || "null"}\`${
        i.unresolved ? " (unresolved)" : ""
      }`
    );
  }
  out.push("");
} else {
  out.push("## Manual review needed");
  out.push("");
  out.push("None — every runtime dependency reports a recognized license.");
  out.push("");
}

out.push("## Packages");
out.push("");

for (const info of all) {
  out.push(`## ${info.name}@${info.version}`);
  out.push("");
  out.push(`- License: ${info.license || "null"}`);
  if (info.repository) out.push(`- Source: ${info.repository}`);
  if (info.homepage && info.homepage !== info.repository)
    out.push(`- Homepage: ${info.homepage}`);
  out.push("");
  if (info.licenseText) {
    // Indent every line by 4 spaces — that turns the block into a markdown
    // indent-code-block, so any `##`/`---`/triple-backtick inside the
    // upstream LICENSE text won't be interpreted as our document's
    // structure. Trailing whitespace stripped to keep diff-noise low.
    const indented = info.licenseText
      .replace(/\s+$/g, "")
      .split("\n")
      .map((l) => "    " + l)
      .join("\n");
    out.push(indented);
  } else {
    const where = info.repository
      ? info.repository
      : info.homepage
      ? info.homepage
      : "upstream package";
    out.push(`License text not bundled — see ${where}.`);
  }
  out.push("");
}

const path = join(ROOT, "THIRD-PARTY-LICENSES.md");
writeFileSync(path, out.join("\n"));

// Final stderr summary (CI-friendly).
process.stderr.write(
  `wrote ${path}\n` +
    `  packages: ${all.length}\n` +
    `  manual-review: ${manual.length}\n` +
    `  top licenses: ${distSorted
      .slice(0, 5)
      .map(([k, n]) => `${k}=${n}`)
      .join(" ")}\n`
);
