import type { LookupTable, SaveRequest } from '../../../../shared/types';
import {
  MAX_SAVE_BYTES,
  afterSave,
  buildSaveMeta,
  descriptiveChanged,
  checkBeforeSave,
  editorBusy,
  saveRequestByteSize,
  resolveDescriptive,
  resolveLookupField,
  saveErrorTitle,
} from '../saveLogic';

const table: LookupTable = {
  columns: [
    { name: 'ip', type: 'string' },
    { name: 'n', type: 'long' },
  ],
  rows: [
    { ip: 'a', n: '1' },
    { ip: 'b', n: '2' },
  ],
};

const req = (t: LookupTable, lookupField = 'ip'): SaveRequest => ({
  path: '/lookups/a/b',
  table: t,
  meta: { lookupField },
  expectedHash: 'h',
});

describe('checkBeforeSave', () => {
  it('accepts a valid table', () => {
    expect(checkBeforeSave(req(table))).toBeNull();
  });

  it('needs at least one row', () => {
    expect(checkBeforeSave(req({ ...table, rows: [] }))).toMatch(/at least one row/);
  });

  it('needs the lookup field to be a column', () => {
    expect(checkBeforeSave(req(table, 'x'))).toMatch(/"x" is not one of the columns/);
  });

  it('reports duplicate and empty keys with 1-based row numbers', () => {
    const t = { ...table, rows: [...table.rows, { ip: 'a', n: '3' }, { ip: null, n: '4' }] };
    expect(checkBeforeSave(req(t))).toMatch(/rows 3, 4/);
  });

  it('reports values toJsonl refuses', () => {
    const t = { ...table, rows: [{ ip: 'a', n: 'x' }] };
    expect(checkBeforeSave(req(t))).toMatch(/Invalid long value in column n/);
  });

  it('refuses requests over the size limit and suggests export', () => {
    const big = 'x'.repeat(1000);
    const rows = Array.from({ length: 4600 }, (_, i) => ({ ip: `k${i}`, n: String(i), s: big }));
    const t: LookupTable = { columns: [...table.columns, { name: 's', type: 'string' }], rows };
    expect(saveRequestByteSize(req(t))).toBeGreaterThan(MAX_SAVE_BYTES);
    expect(checkBeforeSave(req(t))).toMatch(/too large.*Export/);
  });

  it('measures the whole JSON request (keys repeated per row), not the JSONL', () => {
    // ~4.3 MB of JSONL values, but the request JSON repeats the long column name in every row
    const name = 'c'.repeat(60);
    const rows = Array.from({ length: 40_000 }, (_, i) => ({ ip: `k${i}`, [name]: 'x'.repeat(40) }));
    const t: LookupTable = { columns: [{ name: 'ip', type: 'string' }, { name, type: 'string' }], rows };
    const r = req(t);
    expect(saveRequestByteSize(r)).toBe(new TextEncoder().encode(JSON.stringify(r)).length);
    expect(MAX_SAVE_BYTES).toBe(4_500_000);
  });

  it('counts UTF-8 bytes, not characters', () => {
    const r = req({ columns: [{ name: 'ip', type: 'string' }], rows: [{ ip: 'é' }] });
    expect(saveRequestByteSize(r)).toBe(JSON.stringify(r).length + 1);
  });
});

describe('editorBusy', () => {
  it('is busy while saving', () => {
    expect(editorBusy({ saving: true, loading: false })).toBe(true);
  });
  it('is busy while a (re)load is in flight, e.g. right after the first save of a new lookup', () => {
    expect(editorBusy({ saving: false, loading: true })).toBe(true);
  });
  it('is idle otherwise', () => {
    expect(editorBusy({ saving: false, loading: false })).toBe(false);
  });
});

describe('resolveLookupField / resolveDescriptive', () => {
  const file = { path: '/lookups/a/b', displayName: 'F', description: 'FD', lookupField: 'n', records: 2 };

  it('dt.system.files lookup_field wins, then meta, else null', () => {
    expect(resolveLookupField({ lookupField: 'ip' }, file)).toBe('n');
    expect(resolveLookupField({ lookupField: 'ip' }, { ...file, lookupField: null })).toBe('ip');
    expect(resolveLookupField(null, file)).toBe('n');
    expect(resolveLookupField(null, { ...file, lookupField: null })).toBeNull();
    expect(resolveLookupField(null, null)).toBeNull();
  });

  it('displayName/description from the file, else from meta', () => {
    // A name changed outside the app is on the file; a stale _meta must not win and bring the old name back.
    expect(resolveDescriptive({ lookupField: 'ip', displayName: 'M' }, file)).toEqual({ displayName: 'F', description: 'FD' });
    expect(resolveDescriptive({ lookupField: 'ip', displayName: 'M', description: 'MD' }, { ...file, displayName: null, description: null })).toEqual({
      displayName: 'M',
      description: 'MD',
    });
    expect(resolveDescriptive(null, null)).toEqual({});
  });
});

describe('buildSaveMeta', () => {
  it('omits empty descriptive fields', () => {
    expect(buildSaveMeta('ip', { displayName: '', description: 'd' })).toEqual({ lookupField: 'ip', description: 'd' });
  });
});

describe('afterSave', () => {
  it('saved with the new hash', () => {
    expect(afterSave({ ok: true, versionHash: 'h2', warnings: ['w'] })).toEqual({ kind: 'saved', versionHash: 'h2', warnings: ['w'] });
  });

  it('reloads when the server says so (metadata not written), whatever the warning text', () => {
    expect(afterSave({ ok: true, versionHash: 'h2', warnings: ['worded differently now'], reloadNeeded: true })).toEqual({
      kind: 'reload',
      warnings: ['worded differently now'],
    });
  });

  it('does not reload on a warning that merely looks like the old metadata text', () => {
    expect(afterSave({ ok: true, versionHash: 'h2', warnings: ['Metadata could not be saved: boom'] })).toMatchObject({ kind: 'saved' });
  });

  it('passes errors on', () => {
    expect(afterSave({ ok: false, code: 'CONFLICT', message: 'm' })).toEqual({ kind: 'error', code: 'CONFLICT', message: 'm' });
  });
});

describe('saveErrorTitle', () => {
  it('has a title for every code', () => {
    for (const c of ['CONFLICT', 'EXISTS', 'NO_BACKUP_RIGHT', 'INVALID', 'DUPLICATE_KEYS', 'TYPE_MISMATCH', 'FAILED'] as const) {
      expect(saveErrorTitle(c)).toMatch(/\w/);
    }
  });
});

describe('descriptiveChanged', () => {
  it('is false for equal values, treating missing and empty the same', () => {
    expect(descriptiveChanged({ displayName: 'A', description: 'B' }, { displayName: 'A', description: 'B' })).toBe(false);
    expect(descriptiveChanged({}, { description: '' })).toBe(false);
  });
  it('is true when the description or display name differs, or is cleared', () => {
    expect(descriptiveChanged({ description: 'old' }, { description: 'new' })).toBe(true);
    expect(descriptiveChanged({ displayName: 'A' }, { displayName: 'B' })).toBe(true);
    expect(descriptiveChanged({ description: 'old' }, {})).toBe(true);
  });
});
