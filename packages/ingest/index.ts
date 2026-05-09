// SPDX-License-Identifier: Apache-2.0

// @markview/ingest — heavy file-format parsers for the vault.
//
// Each parser converts a browser `File` into an `IngestResult` (markdown body
// + title + kind). Parsers run entirely in the user's browser; no upload, no
// server round-trip. They never throw on malformed input — bad files come
// back as `kind:'txt'` with a `[corrupt or unsupported file: <name>]` body
// and a console.warn breadcrumb.
//
// The dispatcher in `@markview/storage/ingest` delegates to these by extension.

export { parseDocx } from './docx';
export { parsePdf } from './pdf';
export { parseCsv, detectDelimiter, parseCsvRows, rowsToMarkdownTable } from './csv';
export { parseXlsx } from './xlsx';
export { parseUdf, rtfToText } from './udf';

export type { IngestResult, IngestKind } from './common';
