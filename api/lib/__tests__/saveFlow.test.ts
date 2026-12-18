import { ClientRequestError } from '@dynatrace-sdk/shared-errors';
import { versionHash } from '../../../shared/hash';
import { backupDir, backupPath } from '../../../shared/paths';
import { tableFromQueryResult } from '../../../shared/serialize';
import type { LookupMeta, LookupTable, SaveRequest } from '../../../shared/types';
import { saveFlow, type SaveDeps } from '../saveFlow';

const PATH = '/lookups/team/ips';
const NOW = new Date('2026-12-16T10:11:12.345Z');

const httpError = (status: number, message = `HTTP ${status}`) =>
  new ClientRequestError('ErrorEnvelopeError', { status } as never, { error: { code: status, message } }, message);

const table = (): LookupTable => ({
  columns: [
    { name: 'ip', type: 'string' },
    { name: 'port', type: 'long' },
    { name: 'note', type: 'string' },
  ],
  rows: [
    { ip: '10.0.0.1', port: '80', note: 'a' },
    { ip: '10.0.0.2', port: '443', note: null },
  ],
});

const current = (): LookupTable => ({
  columns: [
    { name: 'ip', type: 'string' },
    { name: 'port', type: 'long' },
  ],
  rows: [{ ip: '10.0.0.1', port: '80' }],
});

const meta = (): LookupMeta => ({ lookupField: 'ip', displayName: 'IPs' });
const currentMeta = (): LookupMeta => ({ lookupField: 'ip', columns: current().columns });

const goodTypes = () => [
  { indexRange: [0, 1], mappings: { ip: { type: 'string' }, port: { type: 'long' }, note: { type: 'string' } } },
];

const MODIFIED = '2026-12-16T10:00:00.718123456Z';
const info = (lookupField: string | null = null, modified: string | null = MODIFIED) => ({
  path: PATH,
  displayName: null,
  description: null,
  lookupField,
  records: null,
  modified,
});

function makeDeps(
  over: Partial<{ current: LookupTable | null; currentMeta: LookupMeta | null; infoLookupField: string | null }> = {},
) {
  const calls: string[] = [];
  const cur = 'current' in over ? over.current : current();
  const cm = 'currentMeta' in over ? over.currentMeta : currentMeta();
  const deps = {
    grail: {
      fileInfo: jest.fn(async (p: string) => {
        calls.push(`info ${p}`);
        return cur ? info(over.infoLookupField ?? null) : null;
      }),
      loadLookup: jest.fn(async (p: string) => {
        calls.push(`load ${p}`);
        return cur ? structuredClone(cur) : null;
      }),
      listFileInfos: jest.fn(async () => [] as never[]),
      listFiles: jest.fn(async (_p: string) => [] as string[]),
      testPattern: jest.fn(async (t: LookupTable) => {
        calls.push('testPattern');
        return { numberOfRecords: t.rows.length, types: goodTypes() };
      }),
      uploadTable: jest.fn(async (p: string, t: LookupTable) => {
        calls.push(`upload ${p}`);
        return { discardedDuplicates: 0, records: t.rows.length } as { discardedDuplicates?: number; records?: number };
      }),
    },
    meta: {
      readMeta: jest.fn(async () => (cm ? structuredClone(cm) : null)),
      writeMeta: jest.fn(async (p: string) => {
        calls.push(`meta ${p}`);
      }),
    },
    deleteFile: jest.fn(async (p: string) => {
      calls.push(`delete ${p}`);
    }),
    now: () => NOW,
  };
  return { deps: deps as unknown as SaveDeps & typeof deps, calls };
}

async function request(over: Partial<SaveRequest> = {}): Promise<SaveRequest> {
  return {
    path: PATH,
    table: table(),
    meta: meta(),
    expectedHash: await versionHash(current(), currentMeta()),
    ...over,
  };
}

describe('saveFlow: INVALID', () => {
  const cases: [string, (r: SaveRequest) => void, RegExp][] = [
    ['invalid path', (r) => (r.path = '/lookups/bad path'), /path/i],
    ['non-editable path', (r) => (r.path = '/lookups/_lookup_editor_backups/x/y'), /path/i],
    ['dt path', (r) => (r.path = '/lookups/dt/x'), /path/i],
    ['unsupported type', (r) => (r.table.columns[1].type = 'duration' as never), /type/i],
    [
      '>128 columns',
      (r) => {
        r.table.columns = Array.from({ length: 129 }, (_, i) => ({ name: `c${i}`, type: 'string' as const }));
        r.table.columns[0].name = 'ip';
      },
      /128/,
    ],
    ['0 rows', (r) => (r.table.rows = []), /A lookup needs at least one row/],
    ['readOnlyReason', (r) => (r.table.readOnlyReason = 'column "x" has multiple types'), /multiple types/],
    ['lookupField not a column', (r) => (r.meta.lookupField = 'nope'), /nope/],
    ['invalid cell value', (r) => (r.table.rows[0].port = 'abc'), /Invalid long value in column port/],
    ['invalid column name', (r) => (r.table.columns[2].name = 'bad name'), /Invalid column name/],
    ['duplicate column name', (r) => (r.table.columns[2].name = 'port'), /port/],
    ['column name not a string', (r) => (r.table.columns[2].name = ['note'] as never), /Malformed save request/],
    ['column not an object', (r) => (r.table.columns[2] = 'note' as never), /Malformed save request/],
    ['row not an object', (r) => (r.table.rows[0] = 'x' as never), /Malformed save request/],
    ['displayName not a string', (r) => (r.meta.displayName = 5 as never), /Malformed save request/],
    ['description too long', (r) => (r.meta.description = 'x'.repeat(1001)), /description.*1000/i],
    ['displayName too long', (r) => (r.meta.displayName = 'x'.repeat(201)), /display name.*200/i],
  ];
  it.each(cases)('%s', async (_n, mutate, re) => {
    const { deps } = makeDeps();
    const req = await request();
    mutate(req);
    const res = await saveFlow(req, deps);
    expect(res).toEqual({ ok: false, code: 'INVALID', message: expect.stringMatching(re) });
    expect(deps.grail.uploadTable).not.toHaveBeenCalled();
    expect(deps.grail.loadLookup).not.toHaveBeenCalled();
  });
});

describe('saveFlow: checks in order', () => {
  it('DUPLICATE_KEYS reports 1-based row numbers', async () => {
    const { deps } = makeDeps();
    const req = await request();
    req.table.rows.push({ ip: '10.0.0.1', port: '1', note: null }, { ip: null, port: '2', note: null });
    const res = await saveFlow(req, deps);
    expect(res).toMatchObject({ ok: false, code: 'DUPLICATE_KEYS' });
    expect(res.ok === false && res.message).toMatch(/\b3, 4\b/);
    expect(deps.grail.uploadTable).not.toHaveBeenCalled();
  });

  it('EXISTS when expectedHash is null and the file exists', async () => {
    const { deps } = makeDeps();
    const res = await saveFlow(await request({ expectedHash: null }), deps);
    expect(res).toMatchObject({ ok: false, code: 'EXISTS' });
    expect(deps.grail.uploadTable).not.toHaveBeenCalled();
  });

  it('CONFLICT when the current version hash differs; no upload', async () => {
    const { deps } = makeDeps();
    const res = await saveFlow(await request({ expectedHash: 'stale' }), deps);
    expect(res).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(deps.grail.uploadTable).not.toHaveBeenCalled();
  });

  it('runs testPattern before loading and hashing the current version', async () => {
    const { deps, calls } = makeDeps();
    await saveFlow(await request(), deps);
    expect(calls.indexOf('testPattern')).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf('testPattern')).toBeLessThan(calls.indexOf(`load ${PATH}`));
  });

  it('CONFLICT when the file was deleted meanwhile', async () => {
    const { deps } = makeDeps({ current: null, currentMeta: null });
    const res = await saveFlow(await request(), deps);
    expect(res).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(deps.grail.uploadTable).not.toHaveBeenCalled();
  });

  it('CONFLICT compares against current table merged with current meta columns', async () => {
    const { deps } = makeDeps({
      currentMeta: { lookupField: 'ip', columns: [...current().columns, { name: 'gone', type: 'double' }] },
    });
    // hash of the bare table without the meta-only column is stale
    const res = await saveFlow(await request(), deps);
    expect(res).toMatchObject({ ok: false, code: 'CONFLICT' });
    const merged = await versionHash(current(), {
      lookupField: 'ip',
      columns: [...current().columns, { name: 'gone', type: 'double' }],
    });
    const { deps: d2 } = makeDeps({
      currentMeta: { lookupField: 'ip', columns: [...current().columns, { name: 'gone', type: 'double' }] },
    });
    expect(await saveFlow(await request({ expectedHash: merged }), d2)).toMatchObject({ ok: true });
  });
});

describe('saveFlow: TYPE_MISMATCH', () => {
  const run = async (res: { numberOfRecords: number; types: unknown[] }) => {
    const { deps } = makeDeps();
    deps.grail.testPattern.mockResolvedValue(res as never);
    const out = await saveFlow(await request(), deps);
    return { out, deps };
  };

  it('wrong type for a column', async () => {
    const { out, deps } = await run({
      numberOfRecords: 2,
      types: [{ indexRange: [0, 1], mappings: { ip: { type: 'string' }, port: { type: 'double' }, note: { type: 'string' } } }],
    });
    expect(out).toMatchObject({ ok: false, code: 'TYPE_MISMATCH', message: expect.stringContaining('port') });
    expect(deps.grail.uploadTable).not.toHaveBeenCalled();
  });

  it('wrong type in a later bucket', async () => {
    const { out } = await run({
      numberOfRecords: 2,
      types: [
        ...goodTypes(),
        { indexRange: [1, 1], mappings: { ip: { type: 'string' }, port: { type: 'string' } } },
      ],
    });
    expect(out).toMatchObject({ code: 'TYPE_MISMATCH', message: expect.stringContaining('port') });
  });

  it('column missing from types although it has values', async () => {
    const { out } = await run({
      numberOfRecords: 2,
      types: [{ indexRange: [0, 1], mappings: { ip: { type: 'string' }, note: { type: 'string' } } }],
    });
    expect(out).toMatchObject({ code: 'TYPE_MISMATCH', message: expect.stringContaining('port') });
  });

  it('record count differs', async () => {
    const { out } = await run({ numberOfRecords: 1, types: goodTypes() });
    expect(out).toMatchObject({ code: 'TYPE_MISMATCH', message: expect.stringMatching(/1.*2|2.*1/) });
  });

  it('allows a column absent from types when it is null in every row', async () => {
    const { deps } = makeDeps();
    const req = await request();
    for (const r of req.table.rows) r.note = null;
    deps.grail.testPattern.mockResolvedValue({
      numberOfRecords: 2,
      types: [{ indexRange: [0, 1], mappings: { ip: { type: 'string' }, port: { type: 'long' } } }],
    } as never);
    expect(await saveFlow(req, deps)).toMatchObject({ ok: true });
  });

  it('runs testPattern with the request table and lookupField', async () => {
    const { deps } = makeDeps();
    const req = await request();
    await saveFlow(req, deps);
    expect(deps.grail.testPattern).toHaveBeenCalledWith(req.table, 'ip');
  });
});

describe('saveFlow: backup', () => {
  it('403 on backup -> NO_BACKUP_RIGHT, lookup upload not called', async () => {
    const { deps } = makeDeps();
    deps.grail.uploadTable.mockRejectedValueOnce(httpError(403));
    const res = await saveFlow(await request(), deps);
    expect(res).toMatchObject({
      ok: false,
      code: 'NO_BACKUP_RIGHT',
      message: expect.stringContaining('storage:files:write on /lookups/team/_lookup_editor_backups/ips/'),
    });
    expect(deps.grail.uploadTable).toHaveBeenCalledTimes(1);
    expect(deps.grail.uploadTable.mock.calls[0][0]).toBe(backupPath(PATH, NOW));
  });

  it('other backup error -> FAILED, lookup upload not called', async () => {
    const { deps } = makeDeps();
    deps.grail.uploadTable.mockRejectedValueOnce(httpError(500, 'boom'));
    const res = await saveFlow(await request(), deps);
    expect(res).toMatchObject({ ok: false, code: 'FAILED', message: expect.stringContaining('boom') });
    expect(deps.grail.uploadTable).toHaveBeenCalledTimes(1);
  });

  it('backs up the current merged table with the current lookupField, overwrite false', async () => {
    const cm: LookupMeta = { lookupField: 'port', columns: [...current().columns, { name: 'z', type: 'boolean' }] };
    const { deps } = makeDeps({ currentMeta: cm });
    await saveFlow(await request({ expectedHash: await versionHash(current(), cm) }), deps);
    const [p, t, m, overwrite] = deps.grail.uploadTable.mock.calls[0] as unknown as [string, LookupTable, LookupMeta, boolean];
    expect(p).toBe(backupPath(PATH, NOW));
    expect(t.columns.map((c) => c.name)).toEqual(['ip', 'port', 'z']);
    expect(t.rows).toEqual([{ ip: '10.0.0.1', port: '80', z: null }]);
    expect(m.lookupField).toBe('port');
    expect(overwrite).toBe(false);
  });

  it('without current meta, the backup lookupField comes from dt.system.files', async () => {
    const { deps } = makeDeps({ currentMeta: null, infoLookupField: 'port' });
    await saveFlow(await request({ expectedHash: await versionHash(current(), null) }), deps);
    expect(deps.grail.fileInfo).toHaveBeenCalledWith(PATH);
    expect((deps.grail.uploadTable.mock.calls[0] as unknown[])[2]).toMatchObject({ lookupField: 'port' });
  });

  it('the file lookup_field wins over a drifted _meta lookupField', async () => {
    // _meta says "ip", but the file was last written with key "port": backing up with "ip" could drop rows
    const { deps } = makeDeps({ infoLookupField: 'port' });
    await saveFlow(await request(), deps);
    expect((deps.grail.uploadTable.mock.calls[0] as unknown[])[2]).toMatchObject({ lookupField: 'port' });
  });

  it('backup with discarded duplicates -> FAILED, lookup not overwritten, meta untouched', async () => {
    const { deps } = makeDeps();
    deps.grail.uploadTable.mockResolvedValueOnce({ discardedDuplicates: 1, records: 0 });
    const res = await saveFlow(await request(), deps);
    expect(res).toMatchObject({ ok: false, code: 'FAILED', message: expect.stringMatching(/Backup failed.*nothing was changed/i) });
    expect(deps.grail.uploadTable).toHaveBeenCalledTimes(1);
    expect(deps.meta.writeMeta).not.toHaveBeenCalled();
    // the incomplete backup is removed again (best effort)
    expect(deps.deleteFile).toHaveBeenCalledWith(backupPath(PATH, NOW));
  });

  it('backup whose record count differs from the rows sent -> FAILED, lookup not overwritten', async () => {
    const { deps } = makeDeps();
    deps.grail.uploadTable.mockResolvedValueOnce({ discardedDuplicates: 0, records: 0 });
    const res = await saveFlow(await request(), deps);
    expect(res).toMatchObject({ ok: false, code: 'FAILED', message: expect.stringMatching(/0 of 1 rows/) });
    expect(deps.grail.uploadTable).toHaveBeenCalledTimes(1);
  });

  it('falls back to the request lookupField', async () => {
    const { deps } = makeDeps({ currentMeta: null });
    await saveFlow(await request({ expectedHash: await versionHash(current(), null) }), deps);
    expect((deps.grail.uploadTable.mock.calls[0] as unknown[])[2]).toMatchObject({ lookupField: 'ip' });
  });
});

describe('saveFlow: success', () => {
  it('backup before upload before meta, returns new versionHash', async () => {
    const { deps, calls } = makeDeps();
    const req = await request();
    const res = await saveFlow(req, deps);
    const savedMeta = { ...req.meta, columns: req.table.columns, deletedAt: undefined };
    expect(res).toEqual({ ok: true, versionHash: await versionHash(req.table, savedMeta), warnings: [], removedBackups: [] });
    expect(calls).toEqual([
      'testPattern',
      `info ${PATH}`,
      `load ${PATH}`,
      `upload ${backupPath(PATH, NOW)}`,
      `info ${PATH}`,
      `upload ${PATH}`,
      `meta ${PATH}`,
    ]);
    expect(deps.grail.uploadTable.mock.calls[1]).toEqual([PATH, req.table, req.meta, true]);
    expect(deps.meta.writeMeta).toHaveBeenCalledWith(PATH, savedMeta);
  });

  it('clears deletedAt in the written meta', async () => {
    const { deps } = makeDeps();
    const req = await request();
    req.meta.deletedAt = '2026-12-01T00:00:00.000Z';
    await saveFlow(req, deps);
    expect((deps.meta.writeMeta.mock.calls[0] as unknown[])[1]).toMatchObject({ deletedAt: undefined });
  });

  it('discardedDuplicates > 0 -> FAILED mentioning the backup', async () => {
    const { deps } = makeDeps();
    deps.grail.uploadTable.mockResolvedValueOnce({ discardedDuplicates: 0, records: 1 }).mockResolvedValueOnce({ discardedDuplicates: 2 });
    const res = await saveFlow(await request(), deps);
    expect(res).toMatchObject({ ok: false, code: 'FAILED', message: expect.stringMatching(/2.*backup|backup.*2/i) });
  });

  it('meta write failure -> ok with warning and reloadNeeded', async () => {
    const { deps } = makeDeps();
    deps.meta.writeMeta.mockRejectedValue(new Error('nope'));
    const res = await saveFlow(await request(), deps);
    expect(res).toMatchObject({ ok: true, warnings: ['Metadata could not be saved: nope'], reloadNeeded: true });
  });

  it('a successful save does not ask for a reload', async () => {
    const { deps } = makeDeps();
    expect(await saveFlow(await request(), deps)).not.toHaveProperty('reloadNeeded');
  });

  it('Grail keeping fewer rows than were sent -> FAILED, even without reported duplicates', async () => {
    const { deps } = makeDeps();
    deps.grail.uploadTable.mockResolvedValueOnce({ discardedDuplicates: 0, records: 1 }).mockResolvedValueOnce({ discardedDuplicates: 0, records: 1 });
    const res = await saveFlow(await request(), deps); // the request has 2 rows
    expect(res).toMatchObject({ ok: false, code: 'FAILED', message: expect.stringMatching(/kept 1 of 2 rows/) });
    expect(deps.meta.writeMeta).not.toHaveBeenCalled();
  });

  it('a column named like an Object.prototype member does not read the prototype', async () => {
    const { deps } = makeDeps({ current: null, currentMeta: null });
    const table: LookupTable = {
      columns: [
        { name: 'ip', type: 'string' },
        { name: 'toString', type: 'string' },
      ],
      rows: [{ ip: 'a' }], // no own "toString" cell: it is null, not Object.prototype.toString
    };
    deps.grail.testPattern.mockResolvedValueOnce({
      numberOfRecords: 1,
      types: [{ indexRange: [0, 0], mappings: { ip: { type: 'string' } } }] as never,
    });
    const res = await saveFlow({ path: PATH, table, meta: { lookupField: 'ip' }, expectedHash: null }, deps);
    expect(res).toMatchObject({ ok: true });
    expect(deps.grail.uploadTable.mock.calls[0][1].rows).toEqual([{ ip: 'a' }]);
  });

  it('lookup upload failure -> FAILED', async () => {
    const { deps } = makeDeps();
    deps.grail.uploadTable.mockResolvedValueOnce({ discardedDuplicates: 0, records: 1 }).mockRejectedValueOnce(httpError(403, 'denied'));
    const res = await saveFlow(await request(), deps);
    expect(res).toMatchObject({ ok: false, code: 'FAILED', message: expect.stringContaining('denied') });
    expect(deps.meta.writeMeta).not.toHaveBeenCalled();
  });

  it('unexpected errors become FAILED, never throw', async () => {
    const { deps } = makeDeps();
    deps.grail.loadLookup.mockRejectedValue(new Error('query broke'));
    await expect(saveFlow(await request(), deps)).resolves.toEqual({ ok: false, code: 'FAILED', message: expect.stringContaining('query broke') });
  });

  it('garbage payload -> INVALID', async () => {
    const { deps } = makeDeps();
    expect(await saveFlow(null as never, deps)).toMatchObject({ ok: false, code: 'INVALID' });
    expect(await saveFlow({ path: PATH } as never, deps)).toMatchObject({ ok: false, code: 'INVALID' });
  });
});

describe('saveFlow: prune', () => {
  const backups = Array.from({ length: 12 }, (_, i) => `${backupDir(PATH)}/b202612${String(i + 1).padStart(2, '0')}T000000000Z`);

  it('deletes backups beyond the newest 10, oldest first', async () => {
    const { deps } = makeDeps();
    deps.grail.listFiles.mockResolvedValue([...backups, `${backupDir(PATH)}/_meta`]);
    const res = await saveFlow(await request(), deps);
    expect(deps.grail.listFiles).toHaveBeenCalledWith(backupDir(PATH) + '/');
    expect(deps.deleteFile.mock.calls).toEqual([[backups[0]], [backups[1]]]);
    expect(res).toMatchObject({ ok: true, warnings: [], removedBackups: [backups[0], backups[1]] });
  });

  it('backups stamped in the future are neither counted nor deleted', async () => {
    const { deps } = makeDeps();
    const future = [`${backupDir(PATH)}/b20990101T000000000Z`, `${backupDir(PATH)}/b20990102T000000000Z`];
    deps.grail.listFiles.mockResolvedValue([...future, ...backups.slice(0, 10)]);
    const res = await saveFlow(await request(), deps);
    expect(deps.deleteFile).not.toHaveBeenCalled();
    expect(res).toMatchObject({ ok: true, removedBackups: [] });
  });

  it('ignores backups of nested lookups: never deleted, not counted toward keep', async () => {
    const { deps } = makeDeps();
    const nested = Array.from({ length: 5 }, (_, i) => `${backupDir(PATH)}/x/b202611${String(i + 1).padStart(2, '0')}T000000000Z`);
    const own = backups.slice(0, 10);
    deps.grail.listFiles.mockResolvedValue([...nested, ...own]);
    const res = await saveFlow(await request(), deps);
    expect(deps.deleteFile).not.toHaveBeenCalled();
    expect(res).toMatchObject({ ok: true, warnings: [] });

    const { deps: d2 } = makeDeps();
    d2.grail.listFiles.mockResolvedValue([...nested, ...backups]);
    await saveFlow(await request(), d2);
    expect(d2.deleteFile.mock.calls).toEqual([[backups[0]], [backups[1]]]);
  });

  it('403 on delete -> ok with warning, stops after the first 403', async () => {
    const { deps } = makeDeps();
    deps.grail.listFiles.mockResolvedValue(backups);
    deps.deleteFile.mockRejectedValue(httpError(403));
    const res = await saveFlow(await request(), deps);
    expect(res).toMatchObject({ ok: true, warnings: ['Old backups were not pruned: missing storage:files:delete'] });
    expect(deps.deleteFile).toHaveBeenCalledTimes(1);
  });

  it('other delete errors -> warning with reason', async () => {
    const { deps } = makeDeps();
    deps.grail.listFiles.mockResolvedValue(backups);
    deps.deleteFile.mockRejectedValueOnce(httpError(500, 'kaput')).mockResolvedValueOnce(undefined);
    const res = await saveFlow(await request(), deps);
    expect(res.ok && res.warnings.join(' ')).toContain('kaput');
    expect(deps.deleteFile).toHaveBeenCalledTimes(2);
  });

  it('listing failure -> warning, still ok', async () => {
    const { deps } = makeDeps();
    deps.grail.listFiles.mockRejectedValue(new Error('list broke'));
    const res = await saveFlow(await request(), deps);
    expect(res).toMatchObject({ ok: true });
    expect(res.ok && res.warnings.join(' ')).toContain('list broke');
  });
});

describe('saveFlow: new lookup', () => {
  it('no backup, upload with overwrite false, meta written', async () => {
    const { deps, calls } = makeDeps({ current: null, currentMeta: null });
    const req = await request({ expectedHash: null });
    const res = await saveFlow(req, deps);
    expect(res).toMatchObject({ ok: true });
    expect(deps.grail.uploadTable).toHaveBeenCalledTimes(1);
    expect(deps.grail.uploadTable).toHaveBeenCalledWith(PATH, req.table, req.meta, false);
    expect(calls).toEqual(['testPattern', `info ${PATH}`, `load ${PATH}`, `upload ${PATH}`, `meta ${PATH}`]);
  });
});

describe('saveFlow: current version that cannot be hashed', () => {
  const nsTable = () =>
    tableFromQueryResult(
      [{ ip: '10.0.0.1', t: '2026-12-16T10:15:00.718123456Z' }],
      [{ indexRange: [0, 0], mappings: { ip: { type: 'string' }, t: { type: 'timestamp' } } }] as never,
    );

  it('ns-precision timestamp in the current file -> FAILED with a clear message, nothing written', async () => {
    expect(nsTable().readOnlyReason).toMatch(/sub-millisecond/);
    const { deps } = makeDeps({ current: nsTable(), currentMeta: null });
    const res = await saveFlow(await request({ expectedHash: 'whatever' }), deps);
    expect(res).toEqual({
      ok: false,
      code: 'FAILED',
      message: expect.stringMatching(/current version of \/lookups\/team\/ips cannot be read exactly.*sub-millisecond.*Nothing was changed/),
    });
    expect(deps.grail.uploadTable).not.toHaveBeenCalled();
    expect(deps.meta.writeMeta).not.toHaveBeenCalled();
  });
});

describe('saveFlow: re-verify before overwrite', () => {
  it('modified timestamp changed after the hash check -> CONFLICT, nothing overwritten', async () => {
    const { deps } = makeDeps();
    deps.grail.fileInfo
      .mockResolvedValueOnce(info(null, '2026-12-16T10:00:00.718123456Z'))
      .mockResolvedValueOnce(info(null, '2026-12-16T10:00:00.718123457Z'));
    const res = await saveFlow(await request(), deps);
    expect(res).toMatchObject({ ok: false, code: 'CONFLICT', message: expect.stringMatching(/Nothing was overwritten/) });
    expect(deps.grail.uploadTable).toHaveBeenCalledTimes(1); // the backup only
    expect(deps.grail.uploadTable.mock.calls[0][0]).toBe(backupPath(PATH, NOW));
    expect(deps.meta.writeMeta).not.toHaveBeenCalled();
  });

  it('file gone before the overwrite -> CONFLICT', async () => {
    const { deps } = makeDeps();
    deps.grail.fileInfo.mockResolvedValueOnce(info()).mockResolvedValueOnce(null);
    expect(await saveFlow(await request(), deps)).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(deps.grail.uploadTable).toHaveBeenCalledTimes(1);
  });

  it('unknown modified time at the hash check -> CONFLICT (cannot verify), nothing overwritten', async () => {
    const { deps } = makeDeps();
    deps.grail.fileInfo.mockResolvedValue(info(null, null));
    expect(await saveFlow(await request(), deps)).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(deps.grail.uploadTable).toHaveBeenCalledTimes(1);
  });
});
