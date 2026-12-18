import { cellOf, tableFromQueryResult, toJsonl, buildParsePattern, isValidColumnName, mergeMetaColumns } from '../serialize';
import { Column, LookupTable } from '../types';

const m = (type: string) => ({ type }) as any;

describe('tableFromQueryResult', () => {
  it('maps DQL types and keeps null vs empty string', () => {
    const records = [
      { k: 'a', n: 5, d: 1.5, b: true, t: '2026-12-16T10:15:00.000000000Z' },
      { k: '', n: '9007199254740993', d: 2, b: false, t: '2026-12-16T10:15:00.123Z' },
      { k: null, n: null, d: null, b: null, t: null },
    ];
    const types = [
      { indexRange: [0, 3], mappings: { k: m('string'), n: m('long'), d: m('double'), b: m('boolean'), t: m('timestamp') } },
    ];
    const t = tableFromQueryResult(records, types);
    expect(t.readOnlyReason).toBeUndefined();
    expect(t.columns).toEqual([
      { name: 'k', type: 'string' },
      { name: 'n', type: 'long' },
      { name: 'd', type: 'double' },
      { name: 'b', type: 'boolean' },
      { name: 't', type: 'timestamp' },
    ]);
    expect(t.rows[0]).toEqual({ k: 'a', n: '5', d: 1.5, b: true, t: '2026-12-16T10:15:00.000Z' });
    expect(t.rows[1]).toEqual({ k: '', n: '9007199254740993', d: 2, b: false, t: '2026-12-16T10:15:00.123Z' });
    expect(t.rows[2]).toEqual({ k: null, n: null, d: null, b: null, t: null });
  });

  it.each(['array', 'record', 'ip_address', 'duration'])('is read-only for type %s', (ty) => {
    const t = tableFromQueryResult([{ x: 1 }], [{ indexRange: [0, 1], mappings: { x: m(ty) } }]);
    expect(t.readOnlyReason).toContain('x');
  });

  it('is read-only when a field has two types across buckets', () => {
    const t = tableFromQueryResult(
      [{ x: 1 }, { x: 'a' }],
      [
        { indexRange: [0, 1], mappings: { x: m('long') } },
        { indexRange: [1, 2], mappings: { x: m('string') } },
      ],
    );
    expect(t.readOnlyReason).toBeDefined();
  });

  it('treats undefined type as string and ignores it when combined', () => {
    const t = tableFromQueryResult(
      [{ x: null }, { x: 'a' }],
      [
        { indexRange: [0, 1], mappings: { x: m('undefined') } },
        { indexRange: [1, 2], mappings: { x: m('string') } },
      ],
    );
    expect(t.readOnlyReason).toBeUndefined();
    expect(t.columns).toEqual([{ name: 'x', type: 'string' }]);
    const only = tableFromQueryResult([{ y: null }], [{ mappings: { y: m('undefined') } }]);
    expect(only.columns).toEqual([{ name: 'y', type: 'string' }]);
    expect(only.rows).toEqual([{ y: null }]);
  });

  it('normalizes long numbers, signs and strings', () => {
    const t = tableFromQueryResult([{ n: -7 }, { n: '-9007199254740993' }], [{ mappings: { n: m('long') } }]);
    expect(t.rows.map((r) => r.n)).toEqual(['-7', '-9007199254740993']);
  });

  it('is read-only for long numbers above 2^53 and out-of-int64 strings', () => {
    const big = tableFromQueryResult([{ n: 9007199254740993 }], [{ mappings: { n: m('long') } }]);
    expect(big.readOnlyReason).toBeDefined();
    const over = tableFromQueryResult([{ n: '9223372036854775808' }], [{ mappings: { n: m('long') } }]);
    expect(over.readOnlyReason).toBeDefined();
    const max = tableFromQueryResult([{ n: '9223372036854775807' }, { n: '-9223372036854775808' }], [{ mappings: { n: m('long') } }]);
    expect(max.readOnlyReason).toBeUndefined();
  });

  it('is read-only for non-finite doubles and sub-millisecond timestamps', () => {
    expect(tableFromQueryResult([{ d: 'NaN' }], [{ mappings: { d: m('double') } }]).readOnlyReason).toBeDefined();
    expect(tableFromQueryResult([{ d: 'Infinity' }], [{ mappings: { d: m('double') } }]).readOnlyReason).toBeDefined();
    expect(
      tableFromQueryResult([{ t: '2026-12-16T10:15:00.123456789Z' }], [{ mappings: { t: m('timestamp') } }]).readOnlyReason,
    ).toBeDefined();
  });

  it('orders columns by first appearance', () => {
    const t = tableFromQueryResult(
      [{ b: 'x', a: 'y' }],
      [{ mappings: { b: m('string'), a: m('string') } }],
    );
    expect(t.columns.map((c) => c.name)).toEqual(['b', 'a']);
  });
});

const columns: Column[] = [
  { name: 'k', type: 'string' },
  { name: 'n', type: 'long' },
  { name: 'd', type: 'double' },
  { name: 'b', type: 'boolean' },
  { name: 't', type: 'timestamp' },
  { name: 'e', type: 'string' },
  { name: 's', type: 'string' },
];
const rows = [
  { k: 'a,"b"\nc', n: '9007199254740993', d: 1.5, b: false, t: '2026-12-16T10:15:00.000Z', e: null, s: '' },
  { k: 'x', n: '-1', d: 2.5, b: true, t: '2026-12-16T10:15:00.001Z', e: 'é', s: 'y' },
];
const table: LookupTable = { columns, rows };

// Test helper: parse JSON while keeping integer literals of all integer literals as strings.
const parseKeepBigInts = (line: string) =>
  JSON.parse(line.replace(/(?<=[:,]\s*)(-?\d+)(?=\s*[,}])/g, '"$1"'));

describe('toJsonl', () => {
  it('writes one line per row with long as bare number', () => {
    const lines = toJsonl(table).split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('"n":9007199254740993,');
    expect(lines[0].startsWith('{"k":')).toBe(true);
  });
  it('round-trips', () => {
    const lines = toJsonl(table).split('\n');
    lines.forEach((l, i) => expect(parseKeepBigInts(l)).toEqual(rows[i]));
  });
  it('returns empty string for no rows', () => {
    expect(toJsonl({ columns, rows: [] })).toBe('');
  });
  it('treats missing keys as null', () => {
    const line = toJsonl({ columns: [{ name: 'a', type: 'string' }], rows: [{}] });
    expect(line).toBe('{"a":null}');
  });
  it.each(['007', '-0', '99999999999999999999', '9223372036854775808', '-9223372036854775809', '+5', ''])(
    'rejects invalid long %p',
    (n) => {
      expect(() => toJsonl({ columns: [{ name: 'n', type: 'long' }], rows: [{ n }] })).toThrow();
    },
  );
  it('accepts int64 bounds', () => {
    const l = toJsonl({ columns: [{ name: 'n', type: 'long' }], rows: [{ n: '9223372036854775807' }, { n: '-9223372036854775808' }, { n: '0' }] });
    expect(l.split('\n')).toEqual(['{"n":9223372036854775807}', '{"n":-9223372036854775808}', '{"n":0}']);
  });
  it.each(['2026-12-16', '2026-12-16T10:15:00Z', '2026-12-16T10:15:00.123+01:00', '2026-02-30T10:15:00.000Z', 'x'])(
    'rejects invalid timestamp %p',
    (t) => {
      expect(() => toJsonl({ columns: [{ name: 't', type: 'timestamp' }], rows: [{ t }] })).toThrow();
    },
  );
  it('rejects bad long values', () => {
    expect(() => toJsonl({ columns: [{ name: 'n', type: 'long' }], rows: [{ n: '1e5' }] })).toThrow();
  });
});

describe('buildParsePattern', () => {
  it('builds the DPL pattern with every column once', () => {
    const p = buildParsePattern(columns);
    expect(p).toBe(
      "JSON{STRING:k, LONG:n, DOUBLE:d, BOOLEAN:b, TIMESTAMP('yyyy-MM-ddTHH:mm:ss.SSSZ'):t, STRING:e, STRING:s}(flat=true)",
    );
    for (const c of columns) {
      expect(p.match(new RegExp(`:${c.name}[,}]`, 'g'))).toHaveLength(1);
    }
  });
  it('throws on invalid column names', () => {
    expect(() => buildParsePattern([{ name: 'a b', type: 'string' }])).toThrow();
    expect(isValidColumnName('a.b_1')).toBe(true);
    expect(isValidColumnName('1a')).toBe(false);
  });

  it('rejects prototype-polluting names', () => {
    for (const n of ['__proto__', 'constructor', 'prototype']) {
      expect(isValidColumnName(n)).toBe(false);
      expect(() => buildParsePattern([{ name: n, type: 'string' }])).toThrow(/Invalid column name/);
    }
  });
});

describe('tableFromQueryResult: invalid column names', () => {
  it('marks the table read-only and names the column', () => {
    const t = tableFromQueryResult([{ k: 'a', 'bad name': 'x' }], [{ mappings: { k: m('string'), 'bad name': m('string') } }]);
    expect(t.readOnlyReason).toMatch(/column "bad name" has an invalid name/);
    expect(t.rows).toEqual([{ k: 'a', 'bad name': 'x' }]);
  });

  it('keeps a __proto__ column as an own value without touching the prototype', () => {
    const rec = JSON.parse('{"k":"a","__proto__":"x"}') as Record<string, unknown>;
    const t = tableFromQueryResult([rec], [{ mappings: { k: m('string'), ['__proto__']: m('string') } }]);
    expect(t.readOnlyReason).toMatch(/__proto__/);
    expect(Object.getPrototypeOf(t.rows[0])).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(t.rows[0], '__proto__')).toBe(true);
    expect(t.rows[0]['__proto__']).toBe('x');
  });
});

describe('mergeMetaColumns', () => {
  const t: LookupTable = { columns: [{ name: 'k', type: 'string' }], rows: [{ k: 'a' }, { k: '' }] };
  it('appends absent meta columns with null in every row', () => {
    const r = mergeMetaColumns(t, [{ name: 'k', type: 'string' }, { name: 'n', type: 'long' }]);
    expect(r.columns).toEqual([{ name: 'k', type: 'string' }, { name: 'n', type: 'long' }]);
    expect(r.rows).toEqual([{ k: 'a', n: null }, { k: '', n: null }]);
  });
  it('keeps the table type when meta differs', () => {
    const r = mergeMetaColumns(t, [{ name: 'k', type: 'long' }]);
    expect(r.columns).toEqual([{ name: 'k', type: 'string' }]);
  });
  it('leaves the table unchanged for undefined meta', () => {
    const r = mergeMetaColumns(t, undefined);
    expect(r.columns).toEqual(t.columns);
    expect(r.rows).toEqual(t.rows);
  });
});

describe('cells of columns named like Object.prototype members', () => {
  const table: LookupTable = {
    columns: [
      { name: 'ip', type: 'string' },
      { name: 'toString', type: 'string' },
      { name: 'valueOf', type: 'long' },
    ],
    rows: [{ ip: 'a' }], // no own toString / valueOf cell
  };

  it('toJsonl writes null for a missing cell, not the inherited function', () => {
    expect(toJsonl(table)).toBe('{"ip":"a","toString":null,"valueOf":null}');
  });

  it('cellOf reads own properties only', () => {
    expect(cellOf({ ip: 'a' }, 'toString')).toBeUndefined();
    expect(cellOf({ toString: 'x' }, 'toString')).toBe('x');
  });
});
