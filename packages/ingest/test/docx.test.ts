// SPDX-License-Identifier: Apache-2.0

// docx parser tests. We mock `mammoth` at the module boundary so the test runs
// without real binary fixtures — mammoth's HTML output is the contract we
// actually care about (the heavy lifting in this package is the HTML→MD walker
// downstream of mammoth, not mammoth itself).

import { describe, it, expect, mock } from 'bun:test';

// Mock before the import below resolves. Bun hoists `mock.module` similarly to
// vitest's `vi.mock` when called at top-level.
mock.module('mammoth', () => ({
  default: {
    convertToHtml: async (_: { arrayBuffer: ArrayBuffer }) => ({
      value:
        '<h1>Case Brief</h1>' +
        '<p>This is a <strong>bold</strong> paragraph with <em>emphasis</em>.</p>' +
        '<h2>Parties</h2>' +
        '<ul><li>Plaintiff</li><li>Defendant</li></ul>' +
        '<table>' +
        '<tr><th>Date</th><th>Event</th></tr>' +
        '<tr><td>2024-01-15</td><td>Filing</td></tr>' +
        '<tr><td>2024-03-02</td><td>Response</td></tr>' +
        '</table>',
      messages: [],
    }),
  },
}));

import { parseDocx } from '../docx';

function makeFile(name: string, bytes = new ArrayBuffer(8)): File {
  return new File([bytes], name, {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
}

describe('docx parser', () => {
  it('parses a docx via mammoth and emits structured markdown', async () => {
    const result = await parseDocx(makeFile('case-brief.docx'));
    expect(result.kind).toBe('docx');
    expect(result.title).toBe('case-brief.md');
    expect(result.content.length).toBeGreaterThan(0);
    // Heading from <h1>.
    expect(result.content).toContain('# Case Brief');
    // Inline emphasis preserved.
    expect(result.content).toContain('**bold**');
    expect(result.content).toContain('*emphasis*');
    // List rendered.
    expect(result.content).toContain('- Plaintiff');
    expect(result.content).toContain('- Defendant');
    // GFM table rendered.
    expect(result.content).toContain('| Date | Event |');
    expect(result.content).toContain('| 2024-01-15 | Filing |');
  });

  it('returns a corrupt placeholder when mammoth throws', async () => {
    mock.module('mammoth', () => ({
      default: {
        convertToHtml: async () => {
          throw new Error('zip signature missing');
        },
      },
    }));
    // Re-import after re-mocking — Bun caches module evaluations per spec.
    const { parseDocx: parseDocxRetry } = await import('../docx');
    const result = await parseDocxRetry(makeFile('broken.docx'));
    // Corrupt files come back as kind:'txt' with the marker body.
    expect(result.kind).toBe('txt');
    expect(result.content).toContain('[corrupt or unsupported file: broken.docx]');
  });
});
