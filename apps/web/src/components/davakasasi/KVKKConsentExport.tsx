// SPDX-License-Identifier: Apache-2.0

// KVKKConsentExport — Themis's bar-association-grade PDF export surface.
//
// Sits between the audit-status banner and the embedded AuditLog table on
// the DavaKasası home page. Two clicks: pick a date range, hit the export
// button. The browser fetches `/api/audit`, the in-tab formatter
// (`packages/veil/kvkk-pdf.ts`) builds the PDF via jsPDF, the download
// fires. NO remote service is contacted — Themis's offline rule.
//
// Why this is a SECOND export (not a replacement of AuditLog's JSONL):
//   - JSONL is forensically perfect for machines but unreadable on paper.
//   - The bar association reads PDFs. A regulator can demand one on
//     24-hour notice; we want the lawyer to produce it without phoning a
//     vendor or hunting for templates.
//   - The two exports are complementary: the JSONL is the source-of-truth
//     this PDF cites in its integrity hash. A reviewer who wants to
//     verify the PDF can re-canonicalize the JSONL slice and recompute
//     the sha256 — the algorithm is documented on the cover sheet.
//
// API caveat: the current `/api/audit` endpoint doesn't accept `from`/`to`
// query params; we fetch with a high limit (1000) and filter
// chronologically in the browser. When Hephaestus-Backend extends the
// endpoint to accept range params, the URL builder below picks them up
// without further changes (the server simply ignores unknown params today).

import { Show, createMemo, createResource, createSignal, onMount } from "solid-js";
import {
  formatConsentLog,
  computeRowsHash,
  consentLogFilename,
  type KVKKAuditRow,
} from "@markview/veil";
import { api } from "../../lib/api";

const MCP_ORIGIN = "http://localhost:5417";
const FETCH_LIMIT = 1000;
const SETTINGS_LAWYER_KEY = "davakasasi.lawyer-name";
const SETTINGS_BAR_KEY = "davakasasi.bar-registration";

// Built-in tools the export defaults to scoping. The user can clear or
// edit the comma-list. Empty string means "all tools".
const DEFAULT_TOOL_FILTER = "brain_chat,share_document,get_document,update_document,save_to_vault";

type RangePreset = "today" | "7d" | "30d" | "custom";

interface AuditApiResponse {
  rows: KVKKAuditRow[];
  total: number;
  hasMore: boolean;
}

// ---- Date-range helpers ---------------------------------------------------

function todayBoundsIso(): { fromIso: string; toIso: string } {
  // "Today" in Europe/Istanbul is the lawyer's working day. We compute the
  // local 00:00 and 23:59:59.999 by formatting the current instant in the
  // tr-TR/Istanbul calendar, then converting back.
  const now = new Date();
  const fromIso = startOfDayIstanbul(now).toISOString();
  const toIso = endOfDayIstanbul(now).toISOString();
  return { fromIso, toIso };
}

function nDaysAgoBoundsIso(days: number): { fromIso: string; toIso: string } {
  const now = new Date();
  const past = new Date(now.getTime() - (days - 1) * 24 * 3600 * 1000);
  return {
    fromIso: startOfDayIstanbul(past).toISOString(),
    toIso: endOfDayIstanbul(now).toISOString(),
  };
}

function startOfDayIstanbul(d: Date): Date {
  const ymd = istanbulYMD(d);
  // Istanbul is UTC+3 year-round (no DST since 2016). 00:00 Istanbul =
  // 21:00 UTC the previous day.
  return new Date(`${ymd}T00:00:00+03:00`);
}

function endOfDayIstanbul(d: Date): Date {
  const ymd = istanbulYMD(d);
  return new Date(`${ymd}T23:59:59.999+03:00`);
}

function istanbulYMD(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Istanbul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function htmlDateInputToIso(value: string, end: boolean): string {
  // <input type="date"> gives `YYYY-MM-DD`. We anchor it in Istanbul.
  if (!value) return "";
  const tail = end ? "T23:59:59.999+03:00" : "T00:00:00+03:00";
  return new Date(`${value}${tail}`).toISOString();
}

function isoToHtmlDateInput(iso: string): string {
  if (!iso) return "";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "";
  return istanbulYMD(new Date(parsed));
}

// ---- Settings reads -------------------------------------------------------

function readLawyerName(): string {
  try {
    return (localStorage.getItem(SETTINGS_LAWYER_KEY) ?? "").trim();
  } catch {
    return "";
  }
}

function readBarRegistration(): string {
  try {
    return (localStorage.getItem(SETTINGS_BAR_KEY) ?? "").trim();
  } catch {
    return "";
  }
}

// ---- Audit fetch ----------------------------------------------------------

async function fetchAuditRange(params: {
  fromIso: string;
  toIso: string;
  tools: string;
}): Promise<KVKKAuditRow[]> {
  // Build the URL with the future-shape params; current server ignores
  // unknown query keys and returns the latest 1000 rows. We filter
  // chronologically below.
  const u = new URL("/api/audit", MCP_ORIGIN);
  u.searchParams.set("limit", String(FETCH_LIMIT));
  if (params.fromIso) u.searchParams.set("from", params.fromIso);
  if (params.toIso) u.searchParams.set("to", params.toIso);
  if (params.tools) u.searchParams.set("tool", params.tools);

  const r = await api(u.toString(), { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`audit fetch failed: ${r.status}`);
  const body = (await r.json()) as AuditApiResponse;
  const fromMs = Date.parse(params.fromIso);
  const toMs = Date.parse(params.toIso);
  const allowedTools = new Set(
    params.tools
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
  const filtered = body.rows.filter((row) => {
    const ts = Date.parse(row.ts);
    if (Number.isFinite(fromMs) && ts < fromMs) return false;
    if (Number.isFinite(toMs) && ts > toMs) return false;
    if (allowedTools.size > 0 && !allowedTools.has(row.tool)) return false;
    return true;
  });
  // Chronological ascending order — the PDF reads top-down.
  filtered.sort((a, b) => {
    const ta = Date.parse(a.ts);
    const tb = Date.parse(b.ts);
    return (Number.isFinite(ta) ? ta : 0) - (Number.isFinite(tb) ? tb : 0);
  });
  return filtered;
}

// ---- Component ------------------------------------------------------------

export default function KVKKConsentExport() {
  const initial = nDaysAgoBoundsIso(7);
  const [preset, setPreset] = createSignal<RangePreset>("7d");
  const [fromIso, setFromIso] = createSignal(initial.fromIso);
  const [toIso, setToIso] = createSignal(initial.toIso);
  const [tools, setTools] = createSignal(DEFAULT_TOOL_FILTER);
  const [busy, setBusy] = createSignal(false);
  const [status, setStatus] = createSignal<string>("");
  const [errorMsg, setErrorMsg] = createSignal<string>("");

  const lawyerName = createMemo(() => readLawyerName());
  const barReg = createMemo(() => readBarRegistration());
  const lawyerMissing = createMemo(() => lawyerName().length === 0);

  // Optional: peek at the row count so the button can preview "X kayit".
  const [preview] = createResource(
    () => ({ fromIso: fromIso(), toIso: toIso(), tools: tools() }),
    async (p) => {
      try {
        return await fetchAuditRange(p);
      } catch {
        return null;
      }
    },
  );

  const onPresetChange = (next: RangePreset) => {
    setPreset(next);
    setErrorMsg("");
    if (next === "today") {
      const b = todayBoundsIso();
      setFromIso(b.fromIso);
      setToIso(b.toIso);
    } else if (next === "7d") {
      const b = nDaysAgoBoundsIso(7);
      setFromIso(b.fromIso);
      setToIso(b.toIso);
    } else if (next === "30d") {
      const b = nDaysAgoBoundsIso(30);
      setFromIso(b.fromIso);
      setToIso(b.toIso);
    }
    // "custom" leaves the inputs as-is.
  };

  const onExport = async () => {
    if (busy()) return;
    setBusy(true);
    setErrorMsg("");
    setStatus("Audit kayitlari getiriliyor / fetching audit rows...");
    try {
      const rows = await fetchAuditRange({
        fromIso: fromIso(),
        toIso: toIso(),
        tools: tools(),
      });
      setStatus(`PDF olusturuluyor / building PDF (${rows.length} kayit / records)...`);
      const rowsHash = await computeRowsHash(rows);
      const doc = await formatConsentLog(rows, {
        lawyerName: lawyerName(),
        barRegistration: barReg(),
        fromIso: fromIso(),
        toIso: toIso(),
        rowsHash,
        generatedAtMs: Date.now(),
      });
      const filename = consentLogFilename(toIso());
      doc.save(filename);
      setStatus(`Indirildi / downloaded: ${filename}`);
    } catch (err) {
      setErrorMsg(
        `PDF olusturulamadi / PDF generation failed: ${(err as Error).message}`,
      );
      setStatus("");
    } finally {
      setBusy(false);
    }
  };

  // Surface the current selection summary in a stable form.
  onMount(() => {
    setStatus("Tarih araligi secin ve disa aktarin / pick a range and export.");
  });

  return (
    <section
      class="kvkk-consent-export"
      data-testid="kvkk-consent-export"
      aria-labelledby="kvkk-consent-export-title"
    >
      <header class="kvkk-consent-export__head">
        <h2 id="kvkk-consent-export-title" class="kvkk-consent-export__title">
          Onay kayitlari - PDF disa aktarim
          <span class="kvkk-consent-export__title-en"> / Consent log - PDF export</span>
        </h2>
        <p class="kvkk-consent-export__sub">
          Baro ya da KVKK Kurumu icin imzaya hazir, butunluk hash'li PDF.
          Tum islem tarayicida olusur; uzak servis kullanilmaz.
          <span class="kvkk-consent-export__sub-en">
            {" "}/ Signature-ready, integrity-hashed PDF for the bar or KVKK Kurumu.
            Generated entirely in-browser; no remote service.
          </span>
        </p>
      </header>

      <div class="kvkk-consent-export__row">
        <label class="kvkk-consent-export__label">
          Hazir araliklar / Presets:
        </label>
        <div class="kvkk-consent-export__presets" role="radiogroup">
          <button
            type="button"
            role="radio"
            aria-checked={preset() === "today"}
            class="kvkk-consent-export__preset"
            classList={{ "kvkk-consent-export__preset--active": preset() === "today" }}
            onClick={() => onPresetChange("today")}
          >
            Bugun / Today
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={preset() === "7d"}
            class="kvkk-consent-export__preset"
            classList={{ "kvkk-consent-export__preset--active": preset() === "7d" }}
            onClick={() => onPresetChange("7d")}
          >
            Son 7 gun / Last 7 days
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={preset() === "30d"}
            class="kvkk-consent-export__preset"
            classList={{ "kvkk-consent-export__preset--active": preset() === "30d" }}
            onClick={() => onPresetChange("30d")}
          >
            Son 30 gun / Last 30 days
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={preset() === "custom"}
            class="kvkk-consent-export__preset"
            classList={{ "kvkk-consent-export__preset--active": preset() === "custom" }}
            onClick={() => onPresetChange("custom")}
          >
            Ozel / Custom
          </button>
        </div>
      </div>

      <Show when={preset() === "custom"}>
        <div class="kvkk-consent-export__row">
          <label class="kvkk-consent-export__label" for="kvkk-export-from">
            Baslangic / From:
          </label>
          <input
            id="kvkk-export-from"
            type="date"
            class="kvkk-consent-export__date"
            value={isoToHtmlDateInput(fromIso())}
            onChange={(e) => setFromIso(htmlDateInputToIso(e.currentTarget.value, false))}
          />
          <label class="kvkk-consent-export__label" for="kvkk-export-to">
            Bitis / To:
          </label>
          <input
            id="kvkk-export-to"
            type="date"
            class="kvkk-consent-export__date"
            value={isoToHtmlDateInput(toIso())}
            onChange={(e) => setToIso(htmlDateInputToIso(e.currentTarget.value, true))}
          />
        </div>
      </Show>

      <div class="kvkk-consent-export__row">
        <label class="kvkk-consent-export__label" for="kvkk-export-tools">
          Araclar / Tools:
        </label>
        <input
          id="kvkk-export-tools"
          type="text"
          class="kvkk-consent-export__tools"
          value={tools()}
          placeholder="brain_chat,share_document,..."
          onInput={(e) => setTools(e.currentTarget.value)}
          spellcheck={false}
          autocomplete="off"
          aria-describedby="kvkk-export-tools-hint"
        />
      </div>
      <p id="kvkk-export-tools-hint" class="kvkk-consent-export__hint">
        Bos birakirsaniz tum araclar dahil edilir. / Leave blank to include all tools.
      </p>

      <Show when={lawyerMissing()}>
        <div class="kvkk-consent-export__warn" role="status">
          <strong>Avukat adi ayarlardan bos / Lawyer name not set in settings.</strong>{" "}
          PDF yine de uretilebilir; kapak sayfasi bu durumu acikca isaretler.
          / The PDF can still be produced; the cover sheet flags this clearly.
        </div>
      </Show>

      <div class="kvkk-consent-export__action-row">
        <span class="kvkk-consent-export__count">
          <Show
            when={preview()}
            fallback={<>kayit sayisi yukleniyor... / loading row count...</>}
          >
            {preview()?.length ?? 0} kayit dahil edilecek / records will be included
          </Show>
        </span>
        <button
          type="button"
          class="kvkk-consent-export__btn"
          data-testid="kvkk-consent-export-button"
          disabled={busy()}
          onClick={() => void onExport()}
        >
          <Show
            when={!busy()}
            fallback={<>Olusturuluyor... / Generating...</>}
          >
            Onay kaydini disa aktar (PDF) / Export consent log (PDF)
          </Show>
        </button>
      </div>

      <Show when={status() && !errorMsg()}>
        <p class="kvkk-consent-export__status" role="status" aria-live="polite">
          {status()}
        </p>
      </Show>
      <Show when={errorMsg()}>
        <p class="kvkk-consent-export__error" role="alert">
          {errorMsg()}
        </p>
      </Show>
    </section>
  );
}
