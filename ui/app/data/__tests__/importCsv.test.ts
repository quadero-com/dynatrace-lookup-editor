import type { Column } from '../../../../shared/types';
import { importCsv, MAX_IMPORT_BYTES, readCsvFile } from '../importCsv';

const existing: Column[] = [
  { name: 'ip', type: 'string' },
  { name: 'port', type: 'long' },
  { name: 'seen', type: 'timestamp' },
];

describe('importCsv', () => {
  it('new columns are string, matching names keep the existing type', () => {
    const t = importCsv('ip,port,note\r\na,7,x\r\n', existing);
    expect(t.columns).toEqual([
      { name: 'ip', type: 'string' },
      { name: 'port', type: 'long' },
      { name: 'note', type: 'string' },
    ]);
    expect(t.rows).toEqual([{ ip: 'a', port: '7', note: 'x' }]);
  });

  it('normalizes typed values with validateCell and keeps nulls', () => {
    const t = importCsv('port,seen\n+5,2026-01-02T03:04:05Z\n,\n', existing);
    expect(t.rows).toEqual([
      { port: '5', seen: '2026-01-02T03:04:05.000Z' },
      { port: null, seen: null },
    ]);
  });

  it('keeps the empty string for string columns', () => {
    expect(importCsv('ip\n""\n', existing).rows).toEqual([{ ip: '' }]);
  });

  it('rejects values that do not fit an existing type, naming row and column', () => {
    expect(() => importCsv('port\nabc\n', existing)).toThrow(/row 2.*port/);
  });

  it('rejects invalid column names', () => {
    expect(() => importCsv('a-b\n1\n', existing)).toThrow(/Invalid column name "a-b"/);
  });

  it('rejects a CSV without columns', () => {
    expect(() => importCsv('', existing)).toThrow();
  });

  it('passes on csv parse errors', () => {
    expect(() => importCsv('a\n"x\n', existing)).toThrow(/unterminated/);
  });
});

const bytes = (b: number[] | Uint8Array) => async () => new Uint8Array(b).buffer;

describe('readCsvFile', () => {
  it('reads a file up to the limit', async () => {
    await expect(readCsvFile({ size: 3, arrayBuffer: bytes([97, 44, 98]) })).resolves.toBe('a,b');
  });
  it('refuses a larger file without reading it', async () => {
    const arrayBuffer = jest.fn(bytes([]));
    await expect(readCsvFile({ size: MAX_IMPORT_BYTES + 1, arrayBuffer })).rejects.toThrow(/too large/);
    expect(arrayBuffer).not.toHaveBeenCalled();
  });
  it('reads UTF-8 with accents', async () => {
    const data = new TextEncoder().encode('caf\u00e9');
    await expect(readCsvFile({ size: data.length, arrayBuffer: bytes(data) })).resolves.toBe('caf\u00e9');
  });
  it('refuses Windows-1252 text instead of importing replacement characters', async () => {
    const data = [0x63, 0x61, 0x66, 0xe9]; // "café" in Windows-1252
    await expect(readCsvFile({ size: 4, arrayBuffer: bytes(data) })).rejects.toThrow(/not valid UTF-8/);
  });
});

describe('importCsv options', () => {
  it('keeps a leading apostrophe with unneutralize: false', () => {
    expect(importCsv("ip\n'-x\n", existing, { unneutralize: false }).rows).toEqual([{ ip: "'-x" }]);
    expect(importCsv("ip\n'-x\n", existing).rows).toEqual([{ ip: '-x' }]);
  });
  it('skips blank lines in a multi-column file', () => {
    expect(importCsv('ip,port\na,1\n\n', existing).rows).toEqual([{ ip: 'a', port: '1' }]);
  });
});
