import { loadBackupPreview } from '../loadBackup';
import type { QueryRunner } from '../loadLookup';

const BACKUP = '/lookups/x/_lookup_editor_backups/y/b20260101T000000000Z';

const runner = (files: unknown[], loaded: unknown[], missing = false): QueryRunner => ({
  run: async (dql: string) => {
    if (dql.startsWith('fetch dt.system.files')) return { records: files, types: [], notifications: [] } as never;
    if (missing) throw new Error('missing');
    return { records: loaded, types: [{ mappings: { a: { type: 'string' } }, indexRange: [0, loaded.length - 1] }], notifications: [] } as never;
  },
  isMissing: () => missing,
});

describe('loadBackupPreview', () => {
  it('rejects a path that is not a backup path', async () => {
    expect(await loadBackupPreview('/lookups/x', runner([], []))).toEqual({ status: 'invalid' });
  });
  it.each([
    '/lookups/x/_lookup_editor_backups/a"b/b20260101T000000000Z',
    '/lookups/x/_lookup_editor_backups/a b/b20260101T000000000Z',
    '/lookups/x/_lookup_editor_backups/y/b20260101T000000000Z"',
  ])('rejects an illegal path without running a query: %s', async (p) => {
    const run = jest.fn();
    expect(await loadBackupPreview(p, { run, isMissing: () => false })).toEqual({ status: 'invalid' });
    expect(run).not.toHaveBeenCalled();
  });
  it('reports missing', async () => {
    expect(await loadBackupPreview(BACKUP, runner([], [], true))).toEqual({ status: 'missing' });
  });
  it('loads a complete backup', async () => {
    const r = await loadBackupPreview(BACKUP, runner([{ name: BACKUP, records: 1 }], [{ a: 'v' }]));
    expect(r.status).toBe('ok');
    if (r.status === 'ok') {
      expect(r.table.rows).toHaveLength(1);
      expect(r.incompleteReason).toBeUndefined();
    }
  });
  it('merges the _meta columns like a restore does, so the preview shows what a restore writes', async () => {
    const metaColumns = JSON.stringify([
      { name: 'a', type: 'string' },
      { name: 'later', type: 'long' },
    ]);
    const run: QueryRunner['run'] = async (dql) => {
      if (dql.startsWith('fetch dt.system.files')) return { records: [{ name: BACKUP, records: 1 }], types: [], notifications: [] } as never;
      if (dql.includes('/_meta"')) {
        return {
          records: [{ key: 'meta', lookupField: 'a', columns: metaColumns }],
          types: [{ mappings: { key: { type: 'string' }, lookupField: { type: 'string' }, columns: { type: 'string' } }, indexRange: [0, 0] }],
          notifications: [],
        } as never;
      }
      return { records: [{ a: 'v' }], types: [{ mappings: { a: { type: 'string' } }, indexRange: [0, 0] }], notifications: [] } as never;
    };
    const r = await loadBackupPreview(BACKUP, { run, isMissing: () => false });
    expect(r.status === 'ok' && r.table.columns).toEqual([
      { name: 'a', type: 'string' },
      { name: 'later', type: 'long' },
    ]);
    expect(r.status === 'ok' && r.table.rows).toEqual([{ a: 'v', later: null }]);
  });
  it('shows the backup as it is when _meta cannot be read', async () => {
    const run: QueryRunner['run'] = async (dql) => {
      if (dql.startsWith('fetch dt.system.files')) return { records: [{ name: BACKUP, records: 1 }], types: [], notifications: [] } as never;
      if (dql.includes('/_meta"')) throw new Error('forbidden');
      return { records: [{ a: 'v' }], types: [{ mappings: { a: { type: 'string' } }, indexRange: [0, 0] }], notifications: [] } as never;
    };
    const r = await loadBackupPreview(BACKUP, { run, isMissing: () => false });
    expect(r.status === 'ok' && r.table.columns).toEqual([{ name: 'a', type: 'string' }]);
  });
  it('flags an incomplete backup', async () => {
    const r = await loadBackupPreview(BACKUP, runner([{ name: BACKUP, records: 5 }], [{ a: 'v' }]));
    expect(r.status === 'ok' && r.incompleteReason).toBeTruthy();
  });
});
