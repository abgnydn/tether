// SPDX-License-Identifier: Apache-2.0

// CSV parser tests. csv is the cheapest format to test — pure-string in/out,
// no external lib needed. Three asserts per spec: parses, non-empty content,
// `kind:'csv'`.

import { describe, it, expect } from 'bun:test';
import {
  parseCsv,
  detectDelimiter,
  parseCsvRows,
  rowsToMarkdownTable,
} from '../csv';

function makeFile(name: string, body: string): File {
  return new File([body], name, { type: 'text/csv' });
}

describe('csv parser', () => {
  it('parses a comma-separated file into a GFM pipe-table', async () => {
    const csv = 'name,role,city\nBaris,founder,Bangkok\nAhmet,partner,Bolu\n';
    const result = await parseCsv(makeFile('team.csv', csv));
    expect(result.kind).toBe('csv');
    expect(result.title).toBe('team.md');
    expect(result.content.length).toBeGreaterThan(0);
    expect(result.content).toContain('| name | role | city |');
    expect(result.content).toContain('| Baris | founder | Bangkok |');
    expect(result.content).toContain('| Ahmet | partner | Bolu |');
  });

  it('detects semicolon delimiter (continental Excel default)', async () => {
    const csv = 'a;b;c\n1;2;3\n4;5;6';
    expect(detectDelimiter(csv)).toBe(';');
    const result = await parseCsv(makeFile('eu.csv', csv));
    expect(result.kind).toBe('csv');
    expect(result.content).toContain('| a | b | c |');
    expect(result.content).toContain('| 1 | 2 | 3 |');
  });

  it('detects tab delimiter', async () => {
    const csv = 'a\tb\tc\n1\t2\t3';
    expect(detectDelimiter(csv)).toBe('\t');
  });

  it('handles RFC-4180 quoted fields with embedded commas and quotes', () => {
    const rows = parseCsvRows('a,"b, with comma","c ""quoted"""\n1,2,3', ',');
    expect(rows.length).toBe(2);
    expect(rows[0]).toEqual(['a', 'b, with comma', 'c "quoted"']);
    expect(rows[1]).toEqual(['1', '2', '3']);
  });

  it('preserves embedded newlines inside quoted fields', () => {
    const rows = parseCsvRows('a,"two\nlines"\n1,2', ',');
    expect(rows.length).toBe(2);
    expect(rows[0]?.[1]).toBe('two\nlines');
  });

  it('renders an empty input without crashing', async () => {
    const result = await parseCsv(makeFile('empty.csv', ''));
    expect(result.kind).toBe('csv');
    expect(result.title).toBe('empty.md');
  });

  it('rowsToMarkdownTable normalises ragged rows to grid width', () => {
    const out = rowsToMarkdownTable([
      ['a', 'b', 'c'],
      ['1', '2'],
      ['x', 'y', 'z', 'extra'],
    ]);
    // Width widens to 4 (the longest row). Output is header + sep + 2 body
    // rows (the first row is treated as header, not body).
    const lines = out.split('\n');
    expect(lines.length).toBe(4);
    expect(lines[1]).toBe('| --- | --- | --- | --- |');
    // Short row is right-padded with empty cells.
    expect(lines[2]).toBe('| 1 | 2 |  |  |');
  });
});
