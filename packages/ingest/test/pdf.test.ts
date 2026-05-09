// SPDX-License-Identifier: Apache-2.0

// pdf parser tests. pdfjs-dist's Worker setup is heavy and platform-bound; we
// mock the module surface so the test runs deterministically without spinning
// up a real Worker. The mock returns a 2-page document with positioned text
// items, exercising both the page-join (`\n\n---\n\n`) and the heading
// heuristic (largest-font-line → `## Heading`).

import { describe, it, expect, mock } from 'bun:test';

mock.module('pdfjs-dist', () => {
  const getDocument = (_args: { data: ArrayBuffer }) => ({
    promise: Promise.resolve({
      numPages: 2,
      getPage: async (n: number) => ({
        getTextContent: async () => ({
          items: [
            // First line of each page is taller — should become `## Heading`.
            { str: `Heading page ${n}`, hasEOL: true, transform: [0, 0, 0, 18] },
            { str: `body line A on page ${n}`, hasEOL: true, transform: [0, 0, 0, 10] },
            { str: `body line B on page ${n}`, hasEOL: true, transform: [0, 0, 0, 10] },
          ],
        }),
      }),
    }),
  });
  return {
    GlobalWorkerOptions: {} as { workerPort?: Worker; workerSrc?: string },
    getDocument,
  };
});

import { parsePdf } from '../pdf';

function makeFile(name: string, bytes = new ArrayBuffer(8)): File {
  return new File([bytes], name, { type: 'application/pdf' });
}

describe('pdf parser', () => {
  it('parses a pdf into per-page markdown joined by horizontal rules', async () => {
    const result = await parsePdf(makeFile('brief.pdf'));
    expect(result.kind).toBe('pdf');
    expect(result.title).toBe('brief.md');
    expect(result.content.length).toBeGreaterThan(0);

    // Largest-font line on each page promoted to H2.
    expect(result.content).toContain('## Heading page 1');
    expect(result.content).toContain('## Heading page 2');
    // Body content present.
    expect(result.content).toContain('body line A on page 1');
    expect(result.content).toContain('body line B on page 2');
    // Per-page horizontal-rule separator.
    expect(result.content).toContain('---');
  });

  it('returns a corrupt placeholder when pdfjs throws', async () => {
    mock.module('pdfjs-dist', () => ({
      GlobalWorkerOptions: {},
      getDocument: () => ({
        promise: Promise.reject(new Error('InvalidPDFException')),
      }),
    }));
    const { parsePdf: parsePdfRetry } = await import('../pdf');
    const result = await parsePdfRetry(makeFile('broken.pdf'));
    expect(result.kind).toBe('txt');
    expect(result.content).toContain('[corrupt or unsupported file: broken.pdf]');
  });
});
