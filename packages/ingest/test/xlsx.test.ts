// SPDX-License-Identifier: Apache-2.0

// xlsx parser tests. We mock SheetJS at the module boundary so tests are
// deterministic without a binary fixture. Two non-empty sheets + one empty
// sheet exercises the "skip empty, render the rest" path.

import { describe, it, expect, mock } from 'bun:test';

mock.module('xlsx', () => {
  return {
    read: (_data: ArrayBuffer | Uint8Array, _opts: { type: 'array' }) => ({
      SheetNames: ['Cases', 'Hearings', 'Empty'],
      Sheets: {
        Cases: '__cases__',
        Hearings: '__hearings__',
        Empty: '__empty__',
      },
    }),
    utils: {
      sheet_to_json: (sheet: unknown, _opts: unknown) => {
        if (sheet === '__cases__') {
          return [
            ['Case No', 'Plaintiff', 'Status'],
            ['2024/123', 'Yilmaz', 'Open'],
            ['2024/456', 'Demir', 'Closed'],
          ];
        }
        if (sheet === '__hearings__') {
          return [
            ['Date', 'Court'],
            ['2024-05-01', 'Bolu Asliye Hukuk'],
          ];
        }
        // Empty sheet — header row with all blanks.
        return [['', '', '']];
      },
    },
  };
});

import { parseXlsx } from '../xlsx';

function makeFile(name: string, bytes = new ArrayBuffer(8)): File {
  return new File([bytes], name, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}

describe('xlsx parser', () => {
  it('parses every non-empty sheet into its own H2 section', async () => {
    const result = await parseXlsx(makeFile('davalar.xlsx'));
    expect(result.kind).toBe('xlsx');
    expect(result.title).toBe('davalar.md');
    expect(result.content.length).toBeGreaterThan(0);

    // H1 from the file title, H2 per sheet.
    expect(result.content).toContain('# davalar');
    expect(result.content).toContain('## Cases');
    expect(result.content).toContain('## Hearings');
    // Empty sheet skipped.
    expect(result.content).not.toContain('## Empty');

    // Tables rendered.
    expect(result.content).toContain('| Case No | Plaintiff | Status |');
    expect(result.content).toContain('| 2024/123 | Yilmaz | Open |');
    expect(result.content).toContain('| Date | Court |');
    expect(result.content).toContain('| 2024-05-01 | Bolu Asliye Hukuk |');
  });

  it('returns a corrupt placeholder when SheetJS throws', async () => {
    mock.module('xlsx', () => ({
      read: () => {
        throw new Error('Corrupted zip');
      },
      utils: { sheet_to_json: () => [] },
    }));
    const { parseXlsx: parseXlsxRetry } = await import('../xlsx');
    const result = await parseXlsxRetry(makeFile('broken.xlsx'));
    expect(result.kind).toBe('txt');
    expect(result.content).toContain('[corrupt or unsupported file: broken.xlsx]');
  });
});
