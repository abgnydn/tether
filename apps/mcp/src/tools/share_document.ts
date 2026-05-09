// SPDX-License-Identifier: Apache-2.0

/**
 * share_document — render the doc, upload to R2, return a short share URL.
 *
 * Pipeline:
 *   1. Read the markdown from the vault.
 *   2. Render it to standalone HTML via `_render_helpers`. Wikilinks go
 *      inert (single-doc mode — only this one document is published, so
 *      the rest of the vault isn't reachable).
 *   3. Generate a 12-char base62 share id.
 *   4. PUT the html to R2 at `<id>` in the `markview-shares` bucket. The
 *      `/share/:id` Worker (already shipped) reads this on incoming GET.
 *      We use the R2 S3-compat endpoint signed via `aws4fetch` (Cloudflare
 *      docs and the worker SDK both recommend this for non-Worker callers).
 *   5. Return `{ id, url: "https://markview.app/share/<id>" }`.
 *
 * R2 over S3-compat vs wrangler-style:
 *   - The MCP server runs as a long-lived Bun process under a launchd
 *     plist. It has no Worker binding — `wrangler kv put`-style would shell
 *     out to an external CLI which isn't installed in non-dev environments.
 *   - `aws4fetch` is a 6 KB ESM lib that signs S3 V4 requests with
 *     fetch-only deps. The SAME credentials the user already configured
 *     for the share Worker (R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET) work.
 *   - Cloudflare publishes the S3-compat endpoint as
 *     `https://<account>.r2.cloudflarestorage.com` — accept that, sign,
 *     PUT. Done. No bun-side dep on the wrangler binary.
 *
 * Approval: ask-15m (sharing IS publishing — needs explicit click).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import {
  parseFrontmatter,
  jsonResult,
  errorResult,
} from "./_shared.ts";
import { renderStandaloneHtml } from "./_render_helpers.ts";
import { hashContent } from "./_write_shared.ts";

const SHARE_BUCKET = "markview-shares";
const SHARE_HOST = "https://markview.app";

/** 12-char base62 (no `O0Il1` confusion-pair removal — the share Worker
 *  matches `[A-Za-z0-9._~-]{1,128}` so we're well within scope). */
function generateShareId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const out: string[] = [];
  const buf = new Uint8Array(12);
  crypto.getRandomValues(buf);
  for (let i = 0; i < 12; i++) {
    out.push(alphabet[buf[i]! % alphabet.length]!);
  }
  return out.join("");
}

interface R2Env {
  endpoint: string;
  accessKeyId: string;
  secret: string;
  /** Optional override — defaults to `markview-shares`. */
  bucket?: string;
}

function readR2Env(): R2Env {
  const endpoint = process.env.R2_ENDPOINT ?? "";
  const accessKeyId = process.env.R2_ACCESS_KEY_ID ?? "";
  const secret = process.env.R2_SECRET ?? "";
  if (!endpoint || !accessKeyId || !secret) {
    throw new Error(
      [
        "R2 credentials missing. To enable share_document, set:",
        "  export R2_ENDPOINT='https://<account-id>.r2.cloudflarestorage.com'",
        "  export R2_ACCESS_KEY_ID='<r2-access-key-id>'",
        "  export R2_SECRET='<r2-secret-access-key>'",
        "Generate the keys at https://dash.cloudflare.com/<account>/r2/api-tokens.",
      ].join("\n"),
    );
  }
  return { endpoint, accessKeyId, secret, bucket: process.env.R2_BUCKET ?? SHARE_BUCKET };
}

/**
 * Upload `body` to `<bucket>/<key>` via the R2 S3-compat endpoint signed
 * with AWS Sig v4. `aws4fetch` is a tiny pure-ESM lib that handles the
 * canonical-request + string-to-sign + HMAC chain.
 *
 * Test-mode override: when `globalThis.__MV_R2_FETCH__` is set we use that
 * fetch implementation instead of `globalThis.fetch`. Lets the test suite
 * stub the network without monkey-patching `fetch`.
 */
async function uploadToR2(env: R2Env, key: string, body: string, contentType: string): Promise<string> {
  // Lazy import to keep the module non-fatal when R2 creds are unset and
  // the user only ever calls render_document.
  const { AwsClient } = await import("aws4fetch");
  const client = new AwsClient({
    accessKeyId: env.accessKeyId,
    secretAccessKey: env.secret,
    service: "s3",
    region: "auto", // Cloudflare R2 ignores region; "auto" is the convention.
  });
  const bucket = env.bucket ?? SHARE_BUCKET;
  const url = `${env.endpoint.replace(/\/$/, "")}/${encodeURIComponent(bucket)}/${encodeURIComponent(key)}`;
  const fetchImpl =
    (globalThis as unknown as { __MV_R2_FETCH__?: typeof fetch }).__MV_R2_FETCH__ ?? fetch;
  // aws4fetch's `client.fetch` signs and dispatches in one call. We instead
  // build a signed Request and hand it to whichever fetch is active so the
  // test stub can intercept.
  const signed = await client.sign(url, {
    method: "PUT",
    body,
    headers: {
      "content-type": contentType,
      "cache-control": "public, max-age=3600",
    },
  });
  const res = await fetchImpl(signed.url, {
    method: "PUT",
    headers: signed.headers,
    body,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`R2 upload failed: ${res.status} ${res.statusText} — ${text.slice(0, 200)}`);
  }
  return url;
}

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "share_document",
    {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path to the document to share." },
        title: { type: "string", description: "Optional title override for the shared page." },
        theme: {
          type: "string",
          enum: ["light", "dark"],
          description: "Default theme for the rendered page (reader can toggle).",
        },
      },
      required: ["path"],
    },
    "Render a doc to standalone HTML and publish it to R2. Returns { id, url } where the URL points at https://markview.app/share/<id>. Approval: ask-15m.",
    async (args) => {
      const filePath = String(args.path);
      const titleArg = typeof args.title === "string" ? args.title : undefined;
      const theme = (args.theme === "light" ? "light" : "dark") as "light" | "dark";

      let safe: string;
      try {
        safe = opts.policy.resolveSafe(filePath, opts.vaultPath);
      } catch (err) {
        if (err instanceof PathDeniedError) return errorResult(err.message);
        throw err;
      }

      let content: string;
      try {
        content = fs.readFileSync(safe, "utf-8");
      } catch (err) {
        return errorResult(`Could not read ${filePath}: ${(err as Error).message}`);
      }

      // Title resolution — same precedence as render_document.
      const fm = parseFrontmatter(content);
      const fmTitle = fm && typeof fm.data["title"] === "string" ? (fm.data["title"] as string) : undefined;
      const body = fm?.content ?? content;
      const h1Match = body.match(/^#\s+(.+?)\s*$/m);
      const h1Title = h1Match?.[1]?.trim();
      const baseName = path.basename(filePath, path.extname(filePath));
      const title = titleArg || h1Title || fmTitle || baseName;

      // Wikilink resolution — single-doc publication mode. We can't reach
      // the rest of the vault from a public R2 object, so every wikilink
      // goes inert with the "linked note not shared" tooltip.
      const html = renderStandaloneHtml(body, {
        title,
        theme,
        resolveWikilink: () => ({ resolved: false }),
      });

      const id = generateShareId();
      let r2Env: R2Env;
      try {
        r2Env = readR2Env();
      } catch (err) {
        return errorResult((err as Error).message);
      }

      try {
        await uploadToR2(r2Env, id, html, "text/html; charset=utf-8");
      } catch (err) {
        return errorResult(`Failed to publish share: ${(err as Error).message}`);
      }

      const url = `${SHARE_HOST}/share/${id}`;
      const docPathHash = (await hashContent(filePath)).slice(0, 19);
      return jsonResult({
        id,
        url,
        title,
        bytes: Buffer.byteLength(html, "utf-8"),
        bucket: r2Env.bucket ?? SHARE_BUCKET,
        docPathHash,
      });
    },
    { approval: "ask-15m" },
  );
}
