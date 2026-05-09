// SPDX-License-Identifier: Apache-2.0

// DataAccessRequest — Themis's KVKK Madde 11(b)+(c) Subject Access surface.
//
// What this is
// ============
//
// The companion to DataDeletionRequest. KVKK Madde 11 grants the data
// subject not only the right to demand erasure (b/c/d, covered by the
// deletion flow) but also:
//
//   - Madde 11(b): the right to LEARN whether their personal data is
//                  being processed
//   - Madde 11(c): the right to OBTAIN INFORMATION about the
//                  processing — purposes, recipients, retention, the
//                  data controller's identity
//
// Today the lawyer has a delete button. They have no "show me what we
// have on this subject" button. This component is that button. It
// sits between `<KVKKConsentExport />` and `<DataDeletionRequest />`
// on the governance page so the natural order a lawyer walks the
// client through is:
//
//   1. Export consents (the audit log of approvals)
//   2. Show held data (this component — the SAR snapshot)
//   3. Delete (only if the subject demands it)
//
// Read-only — no two-stage SİL token
// ===================================
//
// Unlike deletion, SAR is read-only. There is no irreversible side
// effect, so there's no two-stage confirm modal. The lawyer fills the
// form, picks PDF or JSON, picks TR or EN (PDF cover language only),
// and clicks "Yürüt". The engine returns a SARRecord; the
// acknowledgement panel surfaces audit_row_id + sha256 with
// copy-to-clipboard, plus a download button for the chosen format.
//
// Live wiring not done here
// =========================
//
// The on-submit path uses a placeholder context that returns empty
// matches. The pure-function engine (`packages/veil/kvkk-sar.ts`) is
// the load-bearing deliverable; the live Dexie / Yjs / consent-store
// wiring is owned by Hephaestus 3 in a separate stream (the same
// stream that's wiring the deletion adapter). Keeping the streams
// separate keeps test surfaces clean.
//
// PII discipline
// ==============
//
// Same rules as DataDeletionRequest: TC kimlik input is controlled
// but never logged in plaintext. The acknowledgement displays
// audit_row_id + sha256, NOT the TC. Console placeholders truncate
// the subject id to a 4-char prefix.

import {
  Show,
  createMemo,
  createSignal,
} from "solid-js";
import {
  executeKVKKSAR,
  formatSARPdf,
  sarPdfFilename,
  sarJsonFilename,
  type SARContext,
  type SARRequest,
  type SARRecord,
} from "@markview/veil";
import "./DataAccessRequest.css";

const SETTINGS_LAWYER_KEY = "davakasasi.lawyer-name";

// ---- Subject-id validation (mirrors DataDeletionRequest) ------------------

function validateTCKimlik(tc: string): { ok: boolean; reason: string } {
  if (!/^[1-9]\d{10}$/.test(tc)) {
    return {
      ok: false,
      reason:
        "TC 11 hane olmalı, ilk hane 0 olamaz / Must be 11 digits, first non-zero",
    };
  }
  const digits = tc.split("").map((c) => Number(c));
  const oddSum =
    (digits[0] ?? 0) +
    (digits[2] ?? 0) +
    (digits[4] ?? 0) +
    (digits[6] ?? 0) +
    (digits[8] ?? 0);
  const evenSum =
    (digits[1] ?? 0) +
    (digits[3] ?? 0) +
    (digits[5] ?? 0) +
    (digits[7] ?? 0);
  const c10 = ((oddSum * 7 - evenSum) % 10 + 10) % 10;
  if (c10 !== (digits[9] ?? -1)) {
    return {
      ok: false,
      reason: "TC kimlik checksum (10) hatalı / TC checksum (10) mismatch",
    };
  }
  const sum10 = digits.slice(0, 10).reduce<number>((acc, d) => acc + d, 0);
  const c11 = sum10 % 10;
  if (c11 !== (digits[10] ?? -1)) {
    return {
      ok: false,
      reason: "TC kimlik checksum (11) hatalı / TC checksum (11) mismatch",
    };
  }
  return { ok: true, reason: "" };
}

function validateMatterId(id: string): { ok: boolean; reason: string } {
  if (!/^[A-Za-z0-9_\-:.]{3,128}$/.test(id)) {
    return {
      ok: false,
      reason:
        "Dosya kimliği 3-128 karakter, harf/rakam/-/_/:/. olmalı / Matter id 3-128 chars",
    };
  }
  return { ok: true, reason: "" };
}

function readLawyerName(): string {
  try {
    return (localStorage.getItem(SETTINGS_LAWYER_KEY) ?? "").trim();
  } catch {
    return "";
  }
}

// ---- Placeholder SAR context (live wiring is Hephaestus 3's stream) -------

function makePlaceholderContext(): SARContext {
  return {
    async findDocsBySubject(id, kind) {
      console.warn(
        `[DataAccessRequest] TODO: wire findDocsBySubject — id=${id.slice(0, 4)}... kind=${kind}`,
      );
      return [];
    },
    async findConsentRecords(id) {
      console.warn(
        `[DataAccessRequest] TODO: wire findConsentRecords — id=${id.slice(0, 4)}...`,
      );
      return [];
    },
    async appendAuditRow(_row) {
      console.warn(
        "[DataAccessRequest] TODO: wire appendAuditRow — placeholder id returned",
      );
      return `placeholder-sar-${Date.now()}`;
    },
  };
}

// ---- Download helpers -----------------------------------------------------

async function downloadPDF(record: SARRecord, language: "tr" | "en") {
  const doc = await formatSARPdf(record, { language });
  doc.save(sarPdfFilename(record.request.requested_at));
}

function downloadJSON(record: SARRecord) {
  // Pretty-printed; JSON labels are always EN per the spec.
  const blob = new Blob([JSON.stringify(record, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = sarJsonFilename(record.request.requested_at);
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// ---- Component ------------------------------------------------------------

interface Props {
  /** Test seam: callers may inject a custom SAR context. */
  contextProvider?: () => SARContext;
}

export default function DataAccessRequest(props: Props) {
  // ---- Form state ---------------------------------------------------------
  const [subjectKind, setSubjectKind] = createSignal<"tc" | "matter">("tc");
  const [subjectId, setSubjectId] = createSignal("");
  const [format, setFormat] = createSignal<"pdf" | "json">("pdf");
  const [language, setLanguage] = createSignal<"tr" | "en">("tr");

  // ---- Submission state ---------------------------------------------------
  const [busy, setBusy] = createSignal(false);
  const [result, setResult] = createSignal<SARRecord | null>(null);
  const [errorMsg, setErrorMsg] = createSignal("");

  // ---- Validation ---------------------------------------------------------
  const subjectValidation = createMemo(() => {
    const id = subjectId().trim();
    if (id.length === 0) return { ok: false, reason: "" };
    return subjectKind() === "tc"
      ? validateTCKimlik(id)
      : validateMatterId(id);
  });

  const formValid = createMemo(() => {
    return subjectId().trim().length > 0 && subjectValidation().ok;
  });

  const onSubmit = async () => {
    if (!formValid() || busy()) return;
    setBusy(true);
    setErrorMsg("");
    setResult(null);
    try {
      const req: SARRequest = {
        subject_id: subjectId().trim(),
        subject_kind: subjectKind(),
        requested_by: readLawyerName() || "[lawyer-name-not-set]",
        requested_at: Date.now(),
        format: format(),
        language: language(),
      };
      const ctx = props.contextProvider?.() ?? makePlaceholderContext();
      const record = await executeKVKKSAR(req, ctx);
      setResult(record);
    } catch (err) {
      setErrorMsg(
        `Talep tamamlanamadı / request did not complete: ${(err as Error).message}`,
      );
    } finally {
      setBusy(false);
    }
  };

  const copyToClipboard = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // silent fallback
    }
  };

  const onDownload = async () => {
    const rec = result();
    if (!rec) return;
    try {
      if (rec.request.format === "pdf") {
        await downloadPDF(rec, rec.request.language);
      } else {
        downloadJSON(rec);
      }
    } catch (err) {
      setErrorMsg(`İndirme başarısız / download failed: ${(err as Error).message}`);
    }
  };

  return (
    <section
      class="kvkk-sar"
      data-testid="kvkk-sar-request"
      aria-labelledby="kvkk-sar-title"
    >
      <header class="kvkk-sar__head">
        <h2 id="kvkk-sar-title" class="kvkk-sar__title">
          Veri erişim talebi (KVKK Madde 11(b)(c))
          <span class="kvkk-sar__title-en">
            {" "}/ Subject access request (KVKK Article 11(b)(c))
          </span>
        </h2>
        <p class="kvkk-sar__sub">
          Veri sahibinin "hakkımda ne tutuyorsunuz?" talebine cevap üretir.
          Tutulan belgeler, onay geçmişi, işleme amaçları ve veri
          sorumlusu bilgileri tek bir kayıtta toplanır.
          <span class="kvkk-sar__sub-en">
            {" "}/ Answers the data subject's "what do you hold about
            me?" demand. Bundles held documents, consent history,
            processing purposes, and controller info into a single
            forensic record.
          </span>
        </p>
      </header>

      <div class="kvkk-sar__row">
        <span class="kvkk-sar__label">
          Kimlik türü / Subject identifier kind:
        </span>
        <div class="kvkk-sar__radio-row" role="radiogroup">
          <label class="kvkk-sar__radio-label">
            <input
              type="radio"
              name="sar-subject-kind"
              value="tc"
              checked={subjectKind() === "tc"}
              onChange={() => {
                setSubjectKind("tc");
                setSubjectId("");
              }}
            />
            <span>TC kimlik no / TC ID</span>
          </label>
          <label class="kvkk-sar__radio-label">
            <input
              type="radio"
              name="sar-subject-kind"
              value="matter"
              checked={subjectKind() === "matter"}
              onChange={() => {
                setSubjectKind("matter");
                setSubjectId("");
              }}
            />
            <span>Dosya / Matter id</span>
          </label>
        </div>
      </div>

      <div class="kvkk-sar__row">
        <label class="kvkk-sar__label" for="kvkk-sar-subject-id">
          {subjectKind() === "tc"
            ? "TC kimlik no (11 hane) / TC ID (11 digits):"
            : "Dosya kimliği / Matter id:"}
        </label>
        <input
          id="kvkk-sar-subject-id"
          class="kvkk-sar__input"
          data-testid="kvkk-sar-subject-id"
          type={subjectKind() === "tc" ? "tel" : "text"}
          inputmode={subjectKind() === "tc" ? "numeric" : "text"}
          autocomplete="off"
          spellcheck={false}
          maxlength={subjectKind() === "tc" ? 11 : 128}
          value={subjectId()}
          placeholder={
            subjectKind() === "tc" ? "12345678901" : "matter-2026-001"
          }
          onInput={(e) => setSubjectId(e.currentTarget.value)}
        />
        <Show when={subjectId().trim().length > 0 && !subjectValidation().ok}>
          <p class="kvkk-sar__hint kvkk-sar__hint--error">
            {subjectValidation().reason}
          </p>
        </Show>
      </div>

      <div class="kvkk-sar__row kvkk-sar__row--inline">
        <span class="kvkk-sar__label">Format:</span>
        <div class="kvkk-sar__radio-row" role="radiogroup">
          <label class="kvkk-sar__radio-label">
            <input
              type="radio"
              name="sar-format"
              value="pdf"
              checked={format() === "pdf"}
              onChange={() => setFormat("pdf")}
            />
            <span>PDF (baroya teslim / for the bar)</span>
          </label>
          <label class="kvkk-sar__radio-label">
            <input
              type="radio"
              name="sar-format"
              value="json"
              checked={format() === "json"}
              onChange={() => setFormat("json")}
            />
            <span>JSON (veri taşınabilirliği / data portability)</span>
          </label>
        </div>
      </div>

      <Show when={format() === "pdf"}>
        <div class="kvkk-sar__row kvkk-sar__row--inline">
          <span class="kvkk-sar__label">Dil / Language (PDF cover):</span>
          <div class="kvkk-sar__radio-row" role="radiogroup">
            <label class="kvkk-sar__radio-label">
              <input
                type="radio"
                name="sar-language"
                value="tr"
                checked={language() === "tr"}
                onChange={() => setLanguage("tr")}
              />
              <span>Türkçe (varsayılan / default)</span>
            </label>
            <label class="kvkk-sar__radio-label">
              <input
                type="radio"
                name="sar-language"
                value="en"
                checked={language() === "en"}
                onChange={() => setLanguage("en")}
              />
              <span>English (cross-border subjects)</span>
            </label>
          </div>
        </div>
      </Show>

      <Show when={readLawyerName().length === 0}>
        <div class="kvkk-sar__warn" role="status">
          <strong>Avukat adı ayarlardan boş / Lawyer name not set.</strong>{" "}
          Talep yine de yürütülür; denetim kaydı `[lawyer-name-not-set]`
          olarak işaretlenir. / The request still executes; the audit row
          marks `[lawyer-name-not-set]`.
        </div>
      </Show>

      <div class="kvkk-sar__action-row">
        <button
          type="button"
          class="kvkk-sar__btn"
          data-testid="kvkk-sar-submit"
          disabled={!formValid() || busy()}
          onClick={() => void onSubmit()}
        >
          <Show when={!busy()} fallback={<>Yürütülüyor... / Executing...</>}>
            Yürüt / Execute
          </Show>
        </button>
      </div>

      <Show when={errorMsg()}>
        <p class="kvkk-sar__error" role="alert">
          {errorMsg()}
        </p>
      </Show>

      <Show when={result()}>
        {(rec) => (
          <div
            class="kvkk-sar__ack"
            data-testid="kvkk-sar-ack"
            role="status"
            aria-live="polite"
          >
            <h3 class="kvkk-sar__ack-title">
              Talep alındı / Request acknowledged
            </h3>
            <p class="kvkk-sar__ack-sub">
              Bu kayıt baroya veya KVKK Kurumu'na ibraz için
              saklanmalıdır.
              <span class="kvkk-sar__ack-sub-en">
                {" "}/ Retain for the bar association or KVKK Kurumu.
              </span>
            </p>
            <dl class="kvkk-sar__ack-grid">
              <dt>Audit row id:</dt>
              <dd>
                <code>{rec().audit_row_id}</code>
                <button
                  type="button"
                  class="kvkk-sar__copy"
                  onClick={() => void copyToClipboard(rec().audit_row_id)}
                  aria-label="Copy audit row id"
                >
                  Kopyala / Copy
                </button>
              </dd>
              <dt>Kayıt sha256 / Record sha256:</dt>
              <dd>
                <code>{rec().sha256}</code>
                <button
                  type="button"
                  class="kvkk-sar__copy"
                  onClick={() => void copyToClipboard(rec().sha256)}
                  aria-label="Copy record sha256"
                >
                  Kopyala / Copy
                </button>
              </dd>
              <dt>Eşleşen belge / Matched documents:</dt>
              <dd>{rec().documents.length}</dd>
              <dt>Onay anı / Consent moments:</dt>
              <dd>{rec().consent_records.length}</dd>
              <dt>İşleme amacı / Processing purposes:</dt>
              <dd>{rec().processing_purposes.length}</dd>
            </dl>
            <div class="kvkk-sar__download-row">
              <button
                type="button"
                class="kvkk-sar__download"
                data-testid="kvkk-sar-download"
                onClick={() => void onDownload()}
              >
                {rec().request.format === "pdf"
                  ? "PDF indir / Download PDF"
                  : "JSON indir / Download JSON"}
              </button>
            </div>
          </div>
        )}
      </Show>
    </section>
  );
}
