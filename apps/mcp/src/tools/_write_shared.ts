// SPDX-License-Identifier: Apache-2.0

/**
 * Shared helpers for write-side tools.
 *
 *  - `hashContent`: SHA-256 over the on-disk content, used for audit forensics.
 *  - `trashDir`: lazy `~/.markview-brain/trash/` setup.
 *  - `renameBackupDir`: lazy `~/.markview-brain/rename-backups/<ts>/` per-call.
 *  - `escapeRegex`: tiny utility for substring → regex with no metas.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

export async function hashContent(content: string): Promise<string> {
  const buf = new TextEncoder().encode(content);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256:${hex.slice(0, 16)}`;
}

export function ensureTrashDir(): string {
  const dir = path.join(os.homedir(), ".markview-brain", "trash");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function renameBackupDir(): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = path.join(os.homedir(), ".markview-brain", "rename-backups", ts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** "2026-04-26T10-15-22-031Z-projects-zero-tvm.md" — flatten path for trash. */
export function trashLeafName(relPath: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const flat = relPath.replace(/[/\\]/g, "__");
  return `${ts}-${flat}`;
}
