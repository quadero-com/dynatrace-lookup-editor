import { validateCell, duplicateKeys } from '../validate';
import { toJsonl } from '../serialize';
import { ColumnType } from '../types';

const ok = (t: ColumnType, raw: string) => {
  const r = validateCell(t, raw);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};

describe('validateCell', () => {
  it('long', () => {
    expect(validateCell('long', '12a').ok).toBe(false);
    expect(ok('long', '9007199254740993')).toBe('9007199254740993');
    expect(validateCell('long', '9223372036854775808').ok).toBe(false);
    expect(validateCell('long', '1e5').ok).toBe(false);
  });
  it('long is normalized so toJsonl accepts it', () => {
    expect(ok('long', '007')).toBe('7');
    expect(ok('long', '+5')).toBe('5');
    expect(ok('long', '-0')).toBe('0');
    expect(ok('long', ' 12 ')).toBe('12');
    for (const raw of ['007', '+5', '-0', '-12', '0']) {
      const v = ok('long', raw);
      expect(() => toJsonl({ columns: [{ name: 'n', type: 'long' }], rows: [{ n: v }] })).not.toThrow();
    }
  });
  it('double', () => {
    expect(validateCell('double', '1,5').ok).toBe(false);
    expect(ok('double', '1.5')).toBe(1.5);
    expect(ok('double', '-2')).toBe(-2);
    expect(validateCell('double', 'NaN').ok).toBe(false);
    expect(validateCell('double', 'Infinity').ok).toBe(false);
  });
  it('boolean', () => {
    expect(ok('boolean', 'TRUE')).toBe(true);
    expect(ok('boolean', 'false')).toBe(false);
    expect(validateCell('boolean', 'yes').ok).toBe(false);
  });
  it('timestamp normalizes to canonical form accepted by toJsonl', () => {
    expect(ok('timestamp', '2026-12-16T10:15:00Z')).toBe('2026-12-16T10:15:00.000Z');
    expect(ok('timestamp', '2026-12-16T11:15:00.5+01:00')).toBe('2026-12-16T10:15:00.500Z');
    const v = ok('timestamp', '2026-12-16T10:15:00Z');
    expect(() => toJsonl({ columns: [{ name: 't', type: 'timestamp' }], rows: [{ t: v }] })).not.toThrow();
    expect(validateCell('timestamp', 'yesterday').ok).toBe(false);
    expect(validateCell('timestamp', '2026-02-31T10:15:00Z').ok).toBe(false);
  });
  it('empty string: ok for string, error for other types', () => {
    expect(ok('string', '')).toBe('');
    expect(ok('string', ' a ')).toBe(' a ');
    for (const t of ['long', 'double', 'boolean', 'timestamp'] as ColumnType[]) {
      expect(validateCell(t, '').ok).toBe(false);
    }
  });
});

describe('duplicateKeys', () => {
  it('reports every duplicate after the first, and every null key', () => {
    const rows = [{ k: 'a' }, { k: 'b' }, { k: 'a' }, { k: null }, { k: null }];
    expect(duplicateKeys(rows, 'k')).toEqual([2, 3, 4]);
  });
  it('treats empty string as a distinct, ordinary key', () => {
    expect(duplicateKeys([{ k: '' }, { k: null }, { k: '' }], 'k')).toEqual([1, 2]);
  });
  it('compares number and string keys by value', () => {
    expect(duplicateKeys([{ k: 1 }, { k: 2 }], 'k')).toEqual([]);
  });
});

describe('duplicateKeys with a key column named like an Object.prototype member', () => {
  it('a row without its own key counts as empty', () => {
    expect(duplicateKeys([{ toString: 'a' }, {}], 'toString')).toEqual([1]);
  });
});
