// SPDX-License-Identifier: Apache-2.0

// DavaKasası — the regulated-domain sibling deployment.
//
// What used to live here was a brand-skin marketing card. Themis's first
// canonization replaces it with the actual product surface: the same vault
// engine, locked into TR locale, wrapped in the KVKK profile, with the
// audit log embedded inline as the home page (Themis's rule — the audit is
// not a settings tab, it's the surface).
//
// Layout, top to bottom:
//   1. KVKKBanner   — slim audit-status strip ({N} işlem · son: {time}).
//   2. VaultExperience — the full orbit, locked to `tr` locale, brand
//      `davakasasi`, kvkkMode flag set so the engine knows to thread the
//      KVKK overrides where needed.
//   3. <hr> + heading.
//   4. AuditLog — embedded inline. Not a separate route. Always visible.
//
// The KVKK approval modal itself is mounted at the app shell level (next to
// the standard PermissionModal); when the WS frame carries `kvkk: true`
// the SPA renders KVKKApprovalModal instead. This route only owns the
// page-level surface — banner + vault + inline audit.

import VaultExperience from "../components/vault/VaultExperience";
import AuditLog from "../components/AuditLog";
import KVKKBanner from "../components/davakasasi/KVKKBanner";
import KVKKConsentExport from "../components/davakasasi/KVKKConsentExport";
import DataAccessRequest from "../components/davakasasi/DataAccessRequest";
import DataDeletionRequest from "../components/davakasasi/DataDeletionRequest";

export default function Davakasasi() {
  return (
    <section class="davakasasi-page">
      {/* 1. Audit-status banner — Themis's persistent compliance strip. */}
      <KVKKBanner auditAnchor="#kvkk-audit" />

      {/* 2. The product surface. forceLocale='tr' is the KVKK locale lock;
             brand='davakasasi' switches the wordmark, palette, and tint
             labels to the legal-privilege vocabulary. */}
      <div class="davakasasi-page__stage">
        <VaultExperience brand="davakasasi" forceLocale="tr" />
      </div>

      {/* 3. PDF consent-log export — the bar-association-grade companion
             to the JSONL export below. Themis's rule: a regulator may
             demand this on 24-hour notice, so it sits ABOVE the audit
             table where the lawyer can find it without scrolling past
             the orbit. */}
      <div class="davakasasi-page__consent-export">
        <KVKKConsentExport />
      </div>

      {/* 4. KVKK Madde 11(b)+(c) Subject Access Request surface. Sits
             between the consent export (Madde 12 audit) and the
             deletion flow (Madde 11(d/e/f)) — that's the natural order
             a lawyer walks the client through: "here are the consents
             we logged → here is everything we hold about you → if you
             demand it, here is the erasure". */}
      <div class="davakasasi-page__access-request" id="kvkk-sar">
        <DataAccessRequest />
      </div>

      {/* 5. KVKK Madde 11 right-to-be-forgotten surface. Sits AFTER the
             access-request block (lawyers show data before erasing it;
             erasure is rarer and more destructive). Two-stage
             confirmation modal + typed `SİL` token gates the engine call. */}
      <div class="davakasasi-page__deletion-request" id="kvkk-deletion">
        <DataDeletionRequest />
      </div>

      {/* 6. Heading + embedded audit log. The id="kvkk-audit" anchor
             matches the banner's "kayıtları gör →" link. */}
      <div class="davakasasi-page__audit" id="kvkk-audit">
        <header class="davakasasi-page__audit-head">
          <h2 class="davakasasi-page__audit-title">
            Denetim kayıtları
            <span class="davakasasi-page__audit-title-en"> / Audit log</span>
          </h2>
          <p class="davakasasi-page__audit-sub">
            Her okuma, yazma ve gönderim burada. KVKK profilinde önbellek
            yok — her kayıt, gerçek bir izin anına denk düşer.
            <span class="davakasasi-page__audit-sub-en">
              {" "}/ Every read, write, and send is here. KVKK profile
              disables the cache — every row is a real consent moment.
            </span>
          </p>
        </header>
        <AuditLog />
      </div>
    </section>
  );
}
