// SPDX-License-Identifier: Apache-2.0

// UYAP .udf parser tests. The .udf format is a ZIP wrapping content.xml whose
// <content> element holds RTF. We mock JSZip with a synthetic archive that
// returns a known RTF payload (mirrors the OLD MarkView test fixture: BOLU
// ADLİYESİ … with \u#### Turkish escapes and \par paragraph breaks).

import { describe, it, expect, mock } from 'bun:test';

const FAKE_UDF_RTF = String.raw`{\rtf1\ansi\ansicpg1254\deff0
{\fonttbl{\f0 Times New Roman;}}
\f0\fs24
BOLU ADL\u304?YES\u304? \par
Dava No: 2024/123 \par
Davac\u305?: Ahmet Y\u305?lmaz \par
Dava Konusu: Trafik tazminat\u305? \par
\par
Taraflar a\u351?a\u287?\u305?dad\u305?r.}`;

const FAKE_UDF_XML = `<?xml version="1.0" encoding="UTF-8"?>
<document>
  <content><![CDATA[${FAKE_UDF_RTF}]]></content>
  <metadata><author>UYAP</author></metadata>
</document>`;

mock.module('jszip', () => ({
  default: {
    loadAsync: async (_data: ArrayBuffer) => ({
      file: (name: string) => {
        if (name === 'content.xml') {
          return { async: async (_kind: 'string') => FAKE_UDF_XML };
        }
        return null;
      },
    }),
  },
}));

import { parseUdf, rtfToText } from '../udf';

function makeFile(name: string, bytes = new ArrayBuffer(8)): File {
  return new File([bytes], name, { type: 'application/octet-stream' });
}

describe('udf parser', () => {
  it('extracts Turkish legal-doc text from a .udf archive', async () => {
    const result = await parseUdf(makeFile('dava-2024-123.udf'));
    expect(result.kind).toBe('udf');
    expect(result.title).toBe('dava-2024-123.md');
    expect(result.content.length).toBeGreaterThan(0);

    // Decoded \u304 → İ, \u305 → ı, \u287 → ğ, \u351 → ş.
    expect(result.content).toContain('BOLU ADLİYESİ');
    expect(result.content).toContain('Dava No: 2024/123');
    expect(result.content).toContain('Davacı: Ahmet Yılmaz');
    expect(result.content).toContain('Trafik tazminatı');
    expect(result.content).toContain('aşağıdadır');
  });

  it('rtfToText decodes \\par as newline and skips fonttbl', () => {
    const rtf = String.raw`{\rtf1\ansi{\fonttbl{\f0 Arial;}}Hello\par World}`;
    const text = rtfToText(rtf);
    expect(text).toContain('Hello');
    expect(text).toContain('World');
    expect(text).not.toContain('Arial');
  });

  it('rtfToText decodes Windows-1254 hex escapes', () => {
    // \'fd is ı in cp1254.
    const rtf = String.raw`{\rtf1\ansi\ansicpg1254 Yan\'fdt}`;
    const text = rtfToText(rtf);
    expect(text).toContain('Yanıt');
  });

  it('returns a corrupt placeholder when content.xml is missing', async () => {
    mock.module('jszip', () => ({
      default: {
        loadAsync: async () => ({
          file: () => null, // no entries
        }),
      },
    }));
    const { parseUdf: parseUdfRetry } = await import('../udf');
    const result = await parseUdfRetry(makeFile('not-uyap.udf'));
    expect(result.kind).toBe('txt');
    expect(result.content).toContain('[corrupt or unsupported file: not-uyap.udf]');
  });
});
