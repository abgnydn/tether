// SPDX-License-Identifier: Apache-2.0

// DataDeletionRequest — Themis's KVKK Madde 11 right-to-be-forgotten surface.
//
// What this is
// ============
//
// KVKK Madde 11 grants a Turkish data subject the right to demand the
// erasure of personal data the controller (the lawyer) holds about
// them. Today the lawyer has no surface to handle that demand: the
// audit log records reads, the consent-export PDF documents
// approvals, but there is no way to turn a written demand letter into
// an actual erasure operation backed by a forensic record.
//
// This component is that surface. It sits on `/davakasasi/governance`
// (mounted via the `Davakasasi.tsx` route, after the
// `<KVKKConsentExport />` block). The lawyer fills in the subject
// identifier, picks a Madde 11 ground, optionally types a free-text
// justification, walks through a two-stage confirmation modal, and on
// success sees the audit-row id + sha256 of the deletion record with
// copy-to-clipboard buttons. The bar association requires both for the
// case file.
//
// Live-storage wiring is intentionally NOT done here
// ==================================================
//
// The on-submit path in this component prints a `console.warn` and
// returns a deterministic mock record. The pure-function deletion
// engine (`packages/veil/kvkk-deletion.ts`) is the load-bearing
// deliverable; live wiring to Dexie / Yjs / embedding storage / the
// audit log is owned by Hephaestus 2/3 (workspace + history specialty)
// in a separate stream. That decoupling is deliberate — the engine has
// 13 specs around it, the storage layer has its own; mixing the two
// streams would smear the test surface.
//
// PII discipline
// ==============
//
// The TC kimlik input is CONTROLLED (it must be — the user types into
// it) but it never leaves the SPA's own memory: it gets passed to
// `executeKVKKDeletion`, which hashes it into the args_hash and never
// puts it into the audit row's plaintext fields. The acknowledgement
// surface displays the audit_row_id and the record's sha256, NOT the
// TC. We deliberately avoid logging the raw TC in any developer
// console — even the placeholder warning is constructed with a
// truncated identifier prefix.

import {
  Show,
  createMemo,
  createSignal,
  onCleanup,
  createEffect,
} from "solid-js";
import {
  executeKVKKDeletion,
  type DeletionContext,
  type DeletionRequest,
  type DeletionRecord,
  type KVKKGrounds,
} from "@markview/veil";
import "./DataDeletionRequest.css";

const SETTINGS_LAWYER_KEY = "davakasasi.lawyer-name";

const FREE_TEXT_CAP = 200;

const CONFIRM_TOKEN = "SİL";

/** Bilingual labels for the grounds dropdown. Keep in sync with the engine's enum. */
const GROUNDS_LABELS: Record<KVKKGrounds, string> = {
  madde_11_d_amac_disi: "Madde 11(d) — Amaç dışı kullanım / Use beyond purpose",
  madde_11_e_suresi_dolmus: "Madde 11(e) — Süresi dolmuş veri / Expired data",
  madde_11_f_mesru_olmayan: "Madde 11(f) — İşlemenin meşru olmadığı / Unlawful processing",
  diger: "Diğer / Other (free text required)",
};

const GROUNDS_ORDER: KVKKGrounds[] = [
  "madde_11_d_amac_disi",
  "madde_11_e_suresi_dolmus",
  "madde_11_f_mesru_olmayan",
  "diger",
];

// ---- TC kimlik validation -------------------------------------------------

/**
 * Format-only TC kimlik validator. KVKK published a checksum algorithm
 * (digit10 = ((sum of d1+d3+d5+d7+d9)*7 - (d2+d4+d6+d8)) mod 10;
 * digit11 = (sum of d1..d10) mod 10) — we implement that. If a future
 * caller would prefer permissive validation we expose `validateTCFormat`.
 */
function validateTCKimlik(tc: string): { ok: boolean; reason: string } {
  if (!/^[1-9]\d{10}$/.test(tc)) {
    return {
      ok: false,
      reason: "TC 11 hane olmalı, ilk hane 0 olamaz / Must be 11 digits, first non-zero",
    };
  }
  const digits = tc.split("").map((c) => Number(c));
  if (digits.length !== 11 || digits.some((d) => Number.isNaN(d))) {
    return { ok: false, reason: "Sayı dışı karakter / Non-digit character" };
  }
  // Checksum 10: ((d1+d3+d5+d7+d9)*7 - (d2+d4+d6+d8)) mod 10.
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
  // Checksum 11: sum of d1..d10 mod 10.
  const sum10 = digits
    .slice(0, 10)
    .reduce<number>((acc, d) => acc + d, 0);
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
  // Filing slug — letters / digits / dash / underscore, 3-128 chars.
  if (!/^[A-Za-z0-9_\-:.]{3,128}$/.test(id)) {
    return {
      ok: false,
      reason:
        "Dosya kimliği 3-128 karakter, harf/rakam/-/_/:/. olmalı / Matter id 3-128 chars, alphanumerics + - _ : .",
    };
  }
  return { ok: true, reason: "" };
}

// ---- Settings reads (lawyer name) -----------------------------------------

function readLawyerName(): string {
  try {
    return (localStorage.getItem(SETTINGS_LAWYER_KEY) ?? "").trim();
  } catch {
    return "";
  }
}

// ---- Mock deletion context (placeholder until live wiring) ----------------

/**
 * The placeholder context the SPA uses today. Logs to console with the
 * subject-id PREFIX redacted (only the first 4 chars + `...` are
 * surfaced in the warn) and returns deterministic mock data so the UI
 * can render the acknowledgement surface end-to-end. Hephaestus 2/3
 * replaces this with a real Dexie + Yjs context.
 */
function makePlaceholderContext(): DeletionContext {
  return {
    async findDocsBySubject(id, kind) {
      console.warn(
        `[DataDeletionRequest] TODO: wire findDocsBySubject — id=${id.slice(0, 4)}... kind=${kind}`,
      );
      return [];
    },
    async tombstoneDoc(docId) {
      console.warn(
        `[DataDeletionRequest] TODO: wire tombstoneDoc — docId=${docId}`,
      );
    },
    async removeEmbeddings(docIds) {
      console.warn(
        `[DataDeletionRequest] TODO: wire removeEmbeddings — n=${docIds.length}`,
      );
      return 0;
    },
    async appendAuditRow(_row) {
      console.warn(
        "[DataDeletionRequest] TODO: wire appendAuditRow — placeholder id returned",
      );
      // Deterministic placeholder id so the acknowledgement renders.
      return `placeholder-audit-${Date.now()}`;
    },
  };
}

// ---- Component ------------------------------------------------------------

interface Props {
  /**
   * Test seam: callers may inject a custom deletion context (e.g. a
   * spy) instead of the placeholder. Production callers omit this.
   */
  contextProvider?: () => DeletionContext;
}

export default function DataDeletionRequest(props: Props) {
  // ---- Form state ---------------------------------------------------------
  const [subjectKind, setSubjectKind] = createSignal<"tc" | "matter">("tc");
  const [subjectId, setSubjectId] = createSignal("");
  const [grounds, setGrounds] = createSignal<KVKKGrounds>("madde_11_d_amac_disi");
  const [freeText, setFreeText] = createSignal("");

  // ---- Modal state --------------------------------------------------------
  const [modalOpen, setModalOpen] = createSignal(false);
  const [confirmTyped, setConfirmTyped] = createSignal("");

  // ---- Submission state ---------------------------------------------------
  const [busy, setBusy] = createSignal(false);
  const [result, setResult] = createSignal<DeletionRecord | null>(null);
  const [errorMsg, setErrorMsg] = createSignal("");

  // ---- Validation ---------------------------------------------------------
  const subjectValidation = createMemo(() => {
    const id = subjectId().trim();
    if (id.length === 0) {
      return { ok: false, reason: "" }; // empty isn't an error, just unfilled
    }
    return subjectKind() === "tc"
      ? validateTCKimlik(id)
      : validateMatterId(id);
  });

  const freeTextRequired = createMemo(() => grounds() === "diger");
  const freeTextOk = createMemo(() => {
    if (!freeTextRequired()) return true;
    return freeText().trim().length > 0;
  });

  const formValid = createMemo(() => {
    return (
      subjectId().trim().length > 0 &&
      subjectValidation().ok &&
      freeTextOk()
    );
  });

  const confirmMatches = createMemo(() => confirmTyped() === CONFIRM_TOKEN);

  // ---- Modal lifecycle: focus + Esc dismiss --------------------------------
  let confirmInputRef: HTMLInputElement | undefined;
  createEffect(() => {
    if (modalOpen()) {
      // Focus the typing field on open.
      queueMicrotask(() => confirmInputRef?.focus());
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          closeModal();
        }
      };
      window.addEventListener("keydown", onKey);
      onCleanup(() => window.removeEventListener("keydown", onKey));
    }
  });

  const openModal = () => {
    if (!formValid()) return;
    setErrorMsg("");
    setResult(null);
    setConfirmTyped("");
    setModalOpen(true);
  };

  const closeModal = () => {
    if (busy()) return;
    setModalOpen(false);
    setConfirmTyped("");
  };

  const onSubmit = async () => {
    if (!confirmMatches() || busy()) return;
    setBusy(true);
    setErrorMsg("");
    try {
      const req: DeletionRequest = {
        subject_id: subjectId().trim(),
        subject_kind: subjectKind(),
        grounds: grounds(),
        free_text: freeText().slice(0, FREE_TEXT_CAP) || undefined,
        requested_by: readLawyerName() || "[lawyer-name-not-set]",
        requested_at: Date.now(),
      };
      const ctx = props.contextProvider?.() ?? makePlaceholderContext();
      const record = await executeKVKKDeletion(req, ctx);
      setResult(record);
      setModalOpen(false);
    } catch (err) {
      const partial = (err as Error & { record?: DeletionRecord }).record;
      if (partial) {
        // Partial-state failure: still show the record (the audit row
        // was appended) but flag the error.
        setResult(partial);
      }
      setErrorMsg(
        `Silme tamamlanamadı / deletion did not complete: ${(err as Error).message}`,
      );
      setModalOpen(false);
    } finally {
      setBusy(false);
    }
  };

  const copyToClipboard = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Browser without clipboard permission — silent fallback.
    }
  };

  return (
    <section
      class="kvkk-deletion"
      data-testid="kvkk-deletion-request"
      aria-labelledby="kvkk-deletion-title"
    >
      <header class="kvkk-deletion__head">
        <h2 id="kvkk-deletion-title" class="kvkk-deletion__title">
          Veri silme talebi (KVKK Madde 11)
          <span class="kvkk-deletion__title-en">
            {" "}/ Data deletion request (KVKK Article 11)
          </span>
        </h2>
        <p class="kvkk-deletion__sub">
          Veri sahibinin talebiyle, ilgili kişisel verileri kalıcı olarak
          siler ve baroya teslim edilebilir bir kayıt üretir.
          <span class="kvkk-deletion__sub-en">
            {" "}/ On the data subject's demand, permanently erase the
            relevant personal data and produce a bar-association-ready
            record.
          </span>
        </p>
      </header>

      <div class="kvkk-deletion__row">
        <span class="kvkk-deletion__label">
          Kimlik türü / Subject identifier kind:
        </span>
        <div class="kvkk-deletion__radio-row" role="radiogroup">
          <label class="kvkk-deletion__radio-label">
            <input
              type="radio"
              name="subject-kind"
              value="tc"
              checked={subjectKind() === "tc"}
              onChange={() => {
                setSubjectKind("tc");
                setSubjectId("");
              }}
            />
            <span>TC kimlik no / TC ID</span>
          </label>
          <label class="kvkk-deletion__radio-label">
            <input
              type="radio"
              name="subject-kind"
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

      <div class="kvkk-deletion__row">
        <label class="kvkk-deletion__label" for="kvkk-deletion-subject-id">
          {subjectKind() === "tc"
            ? "TC kimlik no (11 hane) / TC ID (11 digits):"
            : "Dosya kimliği / Matter id:"}
        </label>
        <input
          id="kvkk-deletion-subject-id"
          class="kvkk-deletion__input"
          data-testid="kvkk-deletion-subject-id"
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
        <Show
          when={
            subjectId().trim().length > 0 && !subjectValidation().ok
          }
        >
          <p class="kvkk-deletion__hint kvkk-deletion__hint--error">
            {subjectValidation().reason}
          </p>
        </Show>
      </div>

      <div class="kvkk-deletion__row">
        <label class="kvkk-deletion__label" for="kvkk-deletion-grounds">
          Dayanak / Grounds:
        </label>
        <select
          id="kvkk-deletion-grounds"
          class="kvkk-deletion__select"
          data-testid="kvkk-deletion-grounds"
          value={grounds()}
          onChange={(e) => setGrounds(e.currentTarget.value as KVKKGrounds)}
        >
          {GROUNDS_ORDER.map((g) => (
            <option value={g}>{GROUNDS_LABELS[g]}</option>
          ))}
        </select>
      </div>

      <div class="kvkk-deletion__row">
        <label class="kvkk-deletion__label" for="kvkk-deletion-free-text">
          Açıklama / Free text
          <Show when={freeTextRequired()}>
            <span class="kvkk-deletion__required"> *</span>
          </Show>
          <span class="kvkk-deletion__cap">
            {" "}({freeText().length}/{FREE_TEXT_CAP})
          </span>
          :
        </label>
        <textarea
          id="kvkk-deletion-free-text"
          class="kvkk-deletion__textarea"
          data-testid="kvkk-deletion-free-text"
          rows="3"
          maxlength={FREE_TEXT_CAP}
          value={freeText()}
          placeholder={
            freeTextRequired()
              ? "Diğer dayanak için açıklama zorunludur. / Required for 'Other'."
              : "İsteğe bağlı / Optional"
          }
          onInput={(e) => setFreeText(e.currentTarget.value)}
        />
      </div>

      <Show when={readLawyerName().length === 0}>
        <div class="kvkk-deletion__warn" role="status">
          <strong>Avukat adı ayarlardan boş / Lawyer name not set.</strong>{" "}
          Talep yine de yürütülür; denetim kaydı `[lawyer-name-not-set]`
          olarak işaretlenir. / The request still executes; the audit
          row marks `[lawyer-name-not-set]`.
        </div>
      </Show>

      <div class="kvkk-deletion__action-row">
        <button
          type="button"
          class="kvkk-deletion__btn"
          data-testid="kvkk-deletion-open-modal"
          disabled={!formValid() || busy()}
          onClick={openModal}
        >
          Talebi yürüt / Execute request
        </button>
      </div>

      <Show when={errorMsg()}>
        <p class="kvkk-deletion__error" role="alert">
          {errorMsg()}
        </p>
      </Show>

      <Show when={result()}>
        {(rec) => (
          <div
            class="kvkk-deletion__ack"
            data-testid="kvkk-deletion-ack"
            role="status"
            aria-live="polite"
          >
            <h3 class="kvkk-deletion__ack-title">
              Talep alındı / Request acknowledged
            </h3>
            <p class="kvkk-deletion__ack-sub">
              Aşağıdaki kayıt, baro veya KVKK Kurumu'na ibraz için
              saklanmalıdır.
              <span class="kvkk-deletion__ack-sub-en">
                {" "}/ Retain the record below for the bar association
                or KVKK Kurumu.
              </span>
            </p>
            <dl class="kvkk-deletion__ack-grid">
              <dt>Audit row id:</dt>
              <dd>
                <code>{rec().audit_row_id}</code>
                <button
                  type="button"
                  class="kvkk-deletion__copy"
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
                  class="kvkk-deletion__copy"
                  onClick={() => void copyToClipboard(rec().sha256)}
                  aria-label="Copy record sha256"
                >
                  Kopyala / Copy
                </button>
              </dd>
              <dt>Silinen belge / Documents deleted:</dt>
              <dd>{rec().documents_deleted.length}</dd>
              <dt>Yjs tombstones:</dt>
              <dd>{rec().yjs_tombstones_emitted}</dd>
              <dt>Embedding satırı / Embedding rows:</dt>
              <dd>{rec().embedding_rows_removed}</dd>
            </dl>
          </div>
        )}
      </Show>

      <Show when={modalOpen()}>
        <div
          class="kvkk-deletion__modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="kvkk-deletion-modal-title"
          data-testid="kvkk-deletion-modal"
        >
          <div class="kvkk-deletion__modal">
            <h3
              id="kvkk-deletion-modal-title"
              class="kvkk-deletion__modal-title"
            >
              Bu işlem geri alınamaz
              <span class="kvkk-deletion__modal-title-en">
                {" "}/ This action is irreversible
              </span>
            </h3>
            <p class="kvkk-deletion__modal-body">
              KVKK Madde 11 uyarınca veri sahibinin talebiyle, eşleşen tüm
              kişisel veriler kalıcı olarak silinecek; Yjs tombstone
              yayılacak ve audit kaydı oluşturulacak.
              <span class="kvkk-deletion__modal-body-en">
                {" "}/ Per KVKK Article 11, on the subject's demand, all
                matching personal data will be hard-deleted; a Yjs
                tombstone will be emitted and an audit row appended.
              </span>
            </p>
            <p class="kvkk-deletion__modal-body kvkk-deletion__modal-body--strong">
              Onaylamak için aşağıya{" "}
              <code class="kvkk-deletion__modal-token">{CONFIRM_TOKEN}</code>{" "}
              yazın.
              <span class="kvkk-deletion__modal-body-en">
                {" "}/ Type{" "}
                <code class="kvkk-deletion__modal-token">{CONFIRM_TOKEN}</code>
                {" "}exactly to confirm.
              </span>
            </p>
            <input
              ref={confirmInputRef}
              class="kvkk-deletion__modal-input"
              data-testid="kvkk-deletion-confirm-input"
              type="text"
              autocomplete="off"
              spellcheck={false}
              value={confirmTyped()}
              onInput={(e) => setConfirmTyped(e.currentTarget.value)}
              placeholder={CONFIRM_TOKEN}
            />
            <div class="kvkk-deletion__modal-actions">
              <button
                type="button"
                class="kvkk-deletion__modal-cancel"
                onClick={closeModal}
                disabled={busy()}
              >
                İptal / Cancel
              </button>
              <button
                type="button"
                class="kvkk-deletion__modal-submit"
                data-testid="kvkk-deletion-submit"
                disabled={!confirmMatches() || busy()}
                onClick={() => void onSubmit()}
              >
                <Show when={!busy()} fallback={<>Yürütülüyor... / Executing...</>}>
                  Talebi yürüt / Execute
                </Show>
              </button>
            </div>
          </div>
        </div>
      </Show>
    </section>
  );
}
