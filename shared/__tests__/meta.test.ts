import { MAX_COLUMNS, metaFromRow } from '../meta';

describe('metaFromRow', () => {
  it('maps a full meta row', () => {
    expect(
      metaFromRow({
        key: 'meta',
        lookupField: 'ip',
        displayName: 'IPs',
        description: 'desc',
        deletedAt: '2026-12-01T00:00:00.000Z',
        columns: '[{"name":"ip","type":"string"}]',
      }),
    ).toEqual({
      lookupField: 'ip',
      displayName: 'IPs',
      description: 'desc',
      deletedAt: '2026-12-01T00:00:00.000Z',
      columns: [{ name: 'ip', type: 'string' }],
    });
  });

  it('leaves null fields absent', () => {
    const meta = metaFromRow({ key: 'meta', lookupField: 'ip', displayName: null, description: null, deletedAt: null, columns: null });
    expect(meta).toEqual({ lookupField: 'ip' });
    expect('displayName' in meta!).toBe(false);
  });

  it('ignores invalid or non-array columns json', () => {
    expect(metaFromRow({ key: 'meta', lookupField: 'ip', columns: 'not json' })).toEqual({ lookupField: 'ip' });
    expect(metaFromRow({ key: 'meta', lookupField: 'ip', columns: '{"a":1}' })).toEqual({ lookupField: 'ip' });
  });

  it('ignores a columns list with an invalid name or type (a tampered _meta)', () => {
    const bad = (cols: unknown) => metaFromRow({ key: 'meta', lookupField: 'ip', columns: JSON.stringify(cols) });
    expect(bad([{ name: 'ip', type: 'string' }, { name: '__proto__', type: 'string' }])).toEqual({ lookupField: 'ip' });
    expect(bad([{ name: 'ip', type: 'object' }])).toEqual({ lookupField: 'ip' });
    expect(bad([{ name: ['ip'], type: 'string' }])).toEqual({ lookupField: 'ip' });
    expect(bad(['ip'])).toEqual({ lookupField: 'ip' });
  });

  it('returns null for a lookupField that is not a valid column name', () => {
    expect(metaFromRow({ key: 'meta', lookupField: 'a"b' })).toBeNull();
  });

  it('returns null without a string lookupField or for another key', () => {
    expect(metaFromRow({ key: 'meta', lookupField: null })).toBeNull();
    expect(metaFromRow({ key: 'other', lookupField: 'ip' })).toBeNull();
  });
});

describe('metaFromRow: columns schema', () => {
  const cols = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ name: `c${i}`, type: 'string' })));

  it('accepts up to MAX_COLUMNS columns and ignores more', () => {
    expect(metaFromRow({ key: 'meta', lookupField: 'c0', columns: cols(MAX_COLUMNS) })?.columns).toHaveLength(MAX_COLUMNS);
    expect(metaFromRow({ key: 'meta', lookupField: 'c0', columns: cols(MAX_COLUMNS + 1) })).toEqual({ lookupField: 'c0' });
  });

  it('ignores a schema with a duplicate column name', () => {
    const columns = JSON.stringify([
      { name: 'a', type: 'string' },
      { name: 'a', type: 'long' },
    ]);
    expect(metaFromRow({ key: 'meta', lookupField: 'a', columns })).toEqual({ lookupField: 'a' });
  });

  it('keeps only name and type of each column', () => {
    const columns = JSON.stringify([{ name: 'a', type: 'string', extra: 'x' }]);
    expect(metaFromRow({ key: 'meta', lookupField: 'a', columns })?.columns).toEqual([{ name: 'a', type: 'string' }]);
  });
});
