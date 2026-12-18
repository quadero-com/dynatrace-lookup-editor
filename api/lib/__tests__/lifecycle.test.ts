import { ClientRequestError } from '@dynatrace-sdk/shared-errors';
import { versionHash } from '../../../shared/hash';
import { backupDir, metaPath } from '../../../shared/paths';
import { tableFromQueryResult } from '../../../shared/serialize';
import type { LookupMeta, LookupTable } from '../../../shared/types';
import { cleanupFlow, deleteFlow, listBackupsFlow, restoreFlow } from '../lifecycle';
import type { SaveDeps } from '../saveFlow';

const PATH = '/lookups/team/ips';
const NOW = new Date('2026-12-16T10:11:12.345Z');
const ROOT = '/lookups/_lookup_editor_backups';
const B1 = `${backupDir(PATH)}/b20261201T080000000Z`;
const B2 = `${backupDir(PATH)}/b20261216T101500123Z`;
const NESTED = `${backupDir(PATH)}/x/b20261210T000000000Z`;

const httpError = (status: number, message = `HTTP ${status}`) =>
  new ClientRequestError('ErrorEnvelopeError', { status } as never, { error: { code: status, message } }, message);

const current = (): LookupTable => ({
  columns: [
    { name: 'ip', type: 'string' },
    { name: 'port', type: 'long' },
  ],
  rows: [{ ip: '10.0.0.1', port: '80' }],
});
const currentMeta = (): LookupMeta => ({
  lookupField: 'ip',
  displayName: 'IPs',
  description: 'desc',
  columns: [...current().columns, { name: 'note', type: 'string' }],
});
const backupTable = (): LookupTable => ({
  columns: [{ name: 'ip', type: 'string' }],
  rows: [{ ip: '10.0.0.9' }],
});

interface World {
  files: Map<string, LookupTable>;
  metas: Map<string, LookupMeta>;
  infos?: { path: string; lookupField: string | null }[];
}

function makeDeps(world: World) {
  const calls: string[] = [];
  const modified = new Map<string, string>();
  let writes = 0;
  const deps = {
    grail: {
      fileInfo: jest.fn(async (p: string) => {
        if (!world.files.has(p)) return null;
        const lookupField = world.infos?.find((i) => i.path === p)?.lookupField ?? null;
        return { path: p, displayName: null, description: null, lookupField, records: null, modified: modified.get(p) ?? 'm0' };
      }),
      loadLookup: jest.fn(async (p: string) => {
        const t = world.files.get(p);
        return t ? structuredClone(t) : null;
      }),
      listFileInfos: jest.fn(async (prefix: string) =>
        (world.infos ?? [...world.files.keys()].map((path) => ({ path, lookupField: null })))
          .filter((f) => f.path.startsWith(prefix))
          .map((f) => ({ path: f.path, displayName: null, description: null, lookupField: f.lookupField, records: null })),
      ),
      listFiles: jest.fn(async (prefix: string) => [...world.files.keys()].filter((p) => p.startsWith(prefix))),
      testPattern: jest.fn(async (t: LookupTable) => ({
        numberOfRecords: t.rows.length,
        types: [{ indexRange: [0, 1], mappings: Object.fromEntries(t.columns.map((c) => [c.name, { type: c.type }])) }],
      })),
      uploadTable: jest.fn(async (p: string, t: LookupTable) => {
        calls.push(`upload ${p}`);
        world.files.set(p, structuredClone(t));
        modified.set(p, `m${++writes}`);
        return { discardedDuplicates: 0, records: t.rows.length } as { discardedDuplicates?: number; records?: number };
      }),
    },
    meta: {
      readMeta: jest.fn(async (p: string) => {
        const m = world.metas.get(p);
        return m ? structuredClone(m) : null;
      }),
      writeMeta: jest.fn(async (p: string, m: LookupMeta) => {
        calls.push(`meta ${p}${m.deletedAt ? ' deleted' : ''}`);
        world.metas.set(p, structuredClone(m));
      }),
    },
    deleteFile: jest.fn(async (p: string) => {
      calls.push(`delete ${p}`);
      world.files.delete(p);
    }),
    now: () => NOW,
  };
  /** Simulates someone else writing `p` (only its modification time changes). */
  const touch = (p: string) => modified.set(p, `other${++writes}`);
  return { deps: deps as unknown as SaveDeps & typeof deps, calls, touch };
}

function liveWorld(): World {
  return {
    files: new Map([
      [PATH, current()],
      [B1, backupTable()],
      [metaPath(PATH), { columns: [], rows: [] }],
    ]),
    metas: new Map([[PATH, currentMeta()]]),
  };
}

const currentHash = () => versionHash(current(), currentMeta());

describe('deleteFlow', () => {
  it('backs up, marks deletedAt, then deletes the lookup', async () => {
    const world = liveWorld();
    const { deps, calls } = makeDeps(world);
    const res = await deleteFlow({ path: PATH, expectedHash: await currentHash() }, deps);
    expect(res).toEqual({ ok: true, versionHash: '', warnings: [] });
    const backup = calls[0];
    expect(deps.deleteFile).toHaveBeenCalledWith(PATH);
    expect(backup).toMatch(new RegExp(`^upload ${backupDir(PATH)}/b20261216T101112345Z$`));
    expect(calls).toEqual([backup, `meta ${PATH} deleted`, `delete ${PATH}`]);
    // the backup holds the merged table (all-null meta column included), with the lookupField, no overwrite
    expect(deps.grail.uploadTable).toHaveBeenCalledWith(
      `${backupDir(PATH)}/b20261216T101112345Z`,
      expect.objectContaining({ columns: currentMeta().columns }),
      { lookupField: 'ip' },
      false,
    );
    expect(world.metas.get(PATH)).toEqual({ ...currentMeta(), deletedAt: NOW.toISOString() });
    expect(world.files.has(PATH)).toBe(false);
  });

  it('the file lookup_field wins over a drifted _meta lookupField for the backup', async () => {
    const world = liveWorld();
    world.infos = [{ path: PATH, lookupField: 'port' }];
    const { deps } = makeDeps(world);
    const res = await deleteFlow({ path: PATH, expectedHash: await currentHash() }, deps);
    expect(res).toMatchObject({ ok: true });
    expect((deps.grail.uploadTable.mock.calls[0] as unknown[])[2]).toEqual({ lookupField: 'port' });
  });

  it('backup with discarded duplicates -> FAILED, no mark, nothing deleted', async () => {
    const world = liveWorld();
    const { deps } = makeDeps(world);
    deps.grail.uploadTable.mockResolvedValueOnce({ discardedDuplicates: 1, records: 0 });
    const res = await deleteFlow({ path: PATH, expectedHash: await currentHash() }, deps);
    expect(res).toMatchObject({ ok: false, code: 'FAILED', message: expect.stringMatching(/Backup failed/) });
    expect(deps.meta.writeMeta).not.toHaveBeenCalled();
    expect(deps.deleteFile).not.toHaveBeenCalledWith(PATH);
    expect(world.files.has(PATH)).toBe(true);
  });

  it('current file with an ns-precision timestamp -> FAILED with a clear message, nothing changed', async () => {
    const world = liveWorld();
    world.files.set(
      PATH,
      tableFromQueryResult(
        [{ ip: 'a', t: '2026-12-16T10:15:00.718123456Z' }],
        [{ indexRange: [0, 0], mappings: { ip: { type: 'string' }, t: { type: 'timestamp' } } }] as never,
      ),
    );
    const { deps } = makeDeps(world);
    const res = await deleteFlow({ path: PATH, expectedHash: 'x' }, deps);
    expect(res).toEqual({ ok: false, code: 'FAILED', message: expect.stringMatching(/cannot be read exactly.*sub-millisecond/) });
    expect(deps.grail.uploadTable).not.toHaveBeenCalled();
    expect(deps.deleteFile).not.toHaveBeenCalled();
  });

  it('lookup changed after the hash check -> CONFLICT, nothing deleted, mark reverted', async () => {
    const world = liveWorld();
    const { deps, touch } = makeDeps(world);
    deps.grail.uploadTable.mockImplementationOnce(async (p: string, t: LookupTable) => {
      world.files.set(p, t);
      touch(PATH); // someone saves the lookup while the backup is written
      return { discardedDuplicates: 0, records: t.rows.length };
    });
    const res = await deleteFlow({ path: PATH, expectedHash: await currentHash() }, deps);
    expect(res).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(deps.deleteFile).not.toHaveBeenCalled();
    expect(world.files.has(PATH)).toBe(true);
    expect(world.metas.get(PATH)?.deletedAt).toBeUndefined();
  });

  it('delete call fails but the lookup is gone -> deletedAt kept (it shows under Deleted lookups)', async () => {
    const world = liveWorld();
    const { deps } = makeDeps(world);
    deps.deleteFile.mockImplementationOnce(async (p: string) => {
      world.files.delete(p);
      throw new Error('timeout');
    });
    const res = await deleteFlow({ path: PATH, expectedHash: await currentHash() }, deps);
    expect(res).toMatchObject({ ok: true });
    expect(res.ok && res.warnings.join(' ')).toMatch(/timeout/);
    expect(world.metas.get(PATH)?.deletedAt).toBe(NOW.toISOString());
  });

  it('delete call fails and the existence check fails too -> deletedAt kept, FAILED', async () => {
    const world = liveWorld();
    const { deps } = makeDeps(world);
    deps.deleteFile.mockRejectedValueOnce(new Error('timeout'));
    deps.grail.fileInfo
      .mockImplementationOnce(async () => ({ path: PATH, displayName: null, description: null, lookupField: null, records: null, modified: 'm0' }))
      .mockImplementationOnce(async () => ({ path: PATH, displayName: null, description: null, lookupField: null, records: null, modified: 'm0' }))
      .mockRejectedValueOnce(new Error('query down'));
    const res = await deleteFlow({ path: PATH, expectedHash: await currentHash() }, deps);
    expect(res).toMatchObject({ ok: false, code: 'FAILED', message: expect.stringMatching(/timeout/) });
    expect(world.metas.get(PATH)?.deletedAt).toBe(NOW.toISOString());
  });

  it('without meta, takes lookupField from dt.system.files and writes columns', async () => {
    const world = liveWorld();
    world.metas.clear();
    world.infos = [{ path: PATH, lookupField: 'ip' }];
    const { deps } = makeDeps(world);
    const res = await deleteFlow({ path: PATH, expectedHash: await versionHash(current(), null) }, deps);
    expect(res).toMatchObject({ ok: true });
    expect(world.metas.get(PATH)).toEqual({ lookupField: 'ip', columns: current().columns, deletedAt: NOW.toISOString() });
  });

  it('CONFLICT when the hash differs: nothing written or deleted', async () => {
    const { deps } = makeDeps(liveWorld());
    const res = await deleteFlow({ path: PATH, expectedHash: 'stale' }, deps);
    expect(res).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(deps.grail.uploadTable).not.toHaveBeenCalled();
    expect(deps.meta.writeMeta).not.toHaveBeenCalled();
    expect(deps.deleteFile).not.toHaveBeenCalled();
  });

  it('CONFLICT when the lookup no longer exists', async () => {
    const world = liveWorld();
    world.files.delete(PATH);
    const { deps } = makeDeps(world);
    const res = await deleteFlow({ path: PATH, expectedHash: 'x' }, deps);
    expect(res).toEqual({ ok: false, code: 'CONFLICT', message: expect.stringMatching(/no longer exists/) });
  });

  it('INVALID for non-editable paths', async () => {
    const { deps } = makeDeps(liveWorld());
    for (const path of ['/lookups/dt/x', `${ROOT}/team/ips`, 'nope']) {
      expect(await deleteFlow({ path, expectedHash: 'x' }, deps)).toMatchObject({ ok: false, code: 'INVALID' });
    }
    expect(await deleteFlow(undefined as never, deps)).toMatchObject({ ok: false, code: 'INVALID' });
    expect(deps.grail.loadLookup).not.toHaveBeenCalled();
  });

  it('403 on backup -> NO_BACKUP_RIGHT, nothing deleted', async () => {
    const { deps } = makeDeps(liveWorld());
    deps.grail.uploadTable.mockRejectedValueOnce(httpError(403));
    const res = await deleteFlow({ path: PATH, expectedHash: await currentHash() }, deps);
    expect(res).toMatchObject({ ok: false, code: 'NO_BACKUP_RIGHT', message: expect.stringMatching(/storage:files:write/) });
    expect(deps.meta.writeMeta).not.toHaveBeenCalled();
    expect(deps.deleteFile).not.toHaveBeenCalled();
  });

  it('meta write failure -> FAILED, nothing deleted', async () => {
    const { deps } = makeDeps(liveWorld());
    deps.meta.writeMeta.mockRejectedValueOnce(new Error('boom'));
    const res = await deleteFlow({ path: PATH, expectedHash: await currentHash() }, deps);
    expect(res).toMatchObject({ ok: false, code: 'FAILED', message: expect.stringMatching(/boom/) });
    expect(deps.deleteFile).not.toHaveBeenCalled();
  });

  it('403 on delete -> FAILED naming storage:files:delete, deletedAt reverted', async () => {
    const world = liveWorld();
    const { deps } = makeDeps(world);
    deps.deleteFile.mockRejectedValueOnce(httpError(403));
    const res = await deleteFlow({ path: PATH, expectedHash: await currentHash() }, deps);
    expect(res).toMatchObject({ ok: false, code: 'FAILED', message: expect.stringMatching(/storage:files:delete/) });
    expect(world.metas.get(PATH)?.deletedAt).toBeUndefined();
    expect(world.files.has(PATH)).toBe(true);
  });

  it('unexpected errors become FAILED, never throw', async () => {
    const { deps } = makeDeps(liveWorld());
    deps.grail.loadLookup.mockRejectedValueOnce(new Error('kaput'));
    expect(await deleteFlow({ path: PATH, expectedHash: 'x' }, deps)).toEqual({ ok: false, code: 'FAILED', message: 'kaput' });
  });
});

describe('restoreFlow', () => {
  it('restoring over a live lookup backs up the current version first, then writes the backup table', async () => {
    const world = liveWorld();
    const { deps, calls } = makeDeps(world);
    const res = await restoreFlow({ path: PATH, backupPath: B1, expectedHash: await currentHash() }, deps);
    expect(res).toMatchObject({ ok: true, warnings: [] });
    expect(calls).toEqual([`upload ${backupDir(PATH)}/b20261216T101112345Z`, `upload ${PATH}`, `meta ${PATH}`]);
    // backup table merged with the meta column schema; meta fields carried over
    const written = world.files.get(PATH)!;
    expect(written.columns.map((c) => c.name)).toEqual(['ip', 'port', 'note']);
    expect(written.rows).toEqual([{ ip: '10.0.0.9', port: null, note: null }]);
    expect(deps.grail.uploadTable).toHaveBeenLastCalledWith(
      PATH,
      expect.anything(),
      { lookupField: 'ip', displayName: 'IPs', description: 'desc' },
      true,
    );
  });

  it('keeps a name and description changed on the live file instead of the older _meta values', async () => {
    const world = liveWorld();
    const { deps } = makeDeps(world);
    const original = deps.grail.fileInfo.getMockImplementation()!;
    (deps.grail.fileInfo as jest.Mock).mockImplementation(async (p: string) => {
      const info = await original(p);
      return info && p === PATH ? { ...info, displayName: 'Renamed outside', description: 'New description' } : info;
    });
    const res = await restoreFlow({ path: PATH, backupPath: B1, expectedHash: await currentHash() }, deps);
    expect(res).toMatchObject({ ok: true });
    expect(deps.grail.uploadTable).toHaveBeenLastCalledWith(
      PATH,
      expect.anything(),
      { lookupField: 'ip', displayName: 'Renamed outside', description: 'New description' },
      true,
    );
  });

  it('restores the current _meta columns into the backup (the preview does the same)', async () => {
    const world = liveWorld();
    const { deps } = makeDeps(world);
    await restoreFlow({ path: PATH, backupPath: B1, expectedHash: await currentHash() }, deps);
    // pinned on purpose: a column added after the backup comes back as an all-null column, and loadBackupPreview shows it too
    expect(world.files.get(PATH)!.columns.map((c) => c.name)).toEqual(['ip', 'port', 'note']);
  });

  it('restoring a deleted lookup (expectedHash null) clears deletedAt and makes no backup', async () => {
    const world = liveWorld();
    world.files.delete(PATH);
    world.metas.set(PATH, { ...currentMeta(), deletedAt: '2026-12-01T00:00:00.000Z' });
    const { deps, calls } = makeDeps(world);
    const res = await restoreFlow({ path: PATH, backupPath: B1, expectedHash: null }, deps);
    expect(res).toMatchObject({ ok: true });
    expect(calls).toEqual([`upload ${PATH}`, `meta ${PATH}`]);
    expect(world.metas.get(PATH)?.deletedAt).toBeUndefined();
  });

  it('expectedHash null while the lookup exists -> EXISTS', async () => {
    const { deps } = makeDeps(liveWorld());
    expect(await restoreFlow({ path: PATH, backupPath: B1, expectedHash: null }, deps)).toMatchObject({
      ok: false,
      code: 'EXISTS',
    });
  });

  it('without meta, lookupField comes from the backup file info', async () => {
    const world = liveWorld();
    world.files.delete(PATH);
    world.metas.clear();
    world.infos = [{ path: B1, lookupField: 'ip' }];
    const { deps } = makeDeps(world);
    const res = await restoreFlow({ path: PATH, backupPath: B1, expectedHash: null }, deps);
    expect(res).toMatchObject({ ok: true });
    expect(deps.grail.uploadTable).toHaveBeenLastCalledWith(PATH, backupTable(), { lookupField: 'ip' }, false);
  });

  it('meta lookupField missing from the backup columns -> uses the backup lookup_field', async () => {
    const world = liveWorld();
    world.files.delete(PATH);
    // the key column changed to "host" after this backup was made
    world.metas.set(PATH, {
      lookupField: 'host',
      columns: [{ name: 'host', type: 'string' }, { name: 'ip', type: 'string' }],
      deletedAt: '2026-12-01T00:00:00.000Z',
    });
    world.infos = [{ path: B1, lookupField: 'ip' }];
    const { deps } = makeDeps(world);
    const res = await restoreFlow({ path: PATH, backupPath: B1, expectedHash: null }, deps);
    expect(res).toMatchObject({ ok: true });
    expect(deps.grail.uploadTable).toHaveBeenLastCalledWith(PATH, expect.anything(), { lookupField: 'ip' }, false);
  });

  it('the backup file lookup_field wins over the _meta lookupField (a tampered _meta cannot change the key)', async () => {
    const world = liveWorld();
    world.files.delete(PATH);
    world.files.set(B1, { columns: current().columns, rows: [{ ip: '10.0.0.9', port: '80' }] });
    world.metas.set(PATH, { lookupField: 'port', deletedAt: '2026-12-01T00:00:00.000Z' });
    world.infos = [{ path: B1, lookupField: 'ip' }];
    const { deps } = makeDeps(world);
    const res = await restoreFlow({ path: PATH, backupPath: B1, expectedHash: null }, deps);
    expect(res).toMatchObject({ ok: true });
    expect(deps.grail.uploadTable).toHaveBeenLastCalledWith(PATH, expect.anything(), { lookupField: 'ip' }, false);
  });

  it('meta lookupField missing from the backup and no backup lookup_field -> INVALID', async () => {
    const world = liveWorld();
    world.files.delete(PATH);
    world.metas.set(PATH, { lookupField: 'host', columns: [{ name: 'host', type: 'string' }] });
    world.infos = [];
    const { deps } = makeDeps(world);
    expect(await restoreFlow({ path: PATH, backupPath: B1, expectedHash: null }, deps)).toMatchObject({
      ok: false,
      code: 'INVALID',
    });
    expect(deps.grail.uploadTable).not.toHaveBeenCalled();
  });

  it('no lookupField anywhere -> INVALID', async () => {
    const world = liveWorld();
    world.files.delete(PATH);
    world.metas.clear();
    world.infos = [];
    const { deps } = makeDeps(world);
    expect(await restoreFlow({ path: PATH, backupPath: B1, expectedHash: null }, deps)).toMatchObject({
      ok: false,
      code: 'INVALID',
    });
  });

  it('rejects a backup of another lookup, a nested lookup, or the _meta file', async () => {
    const { deps } = makeDeps(liveWorld());
    for (const backupPath of [NESTED, metaPath(PATH), `${backupDir('/lookups/other')}/b20261201T080000000Z`, PATH]) {
      expect(await restoreFlow({ path: PATH, backupPath, expectedHash: null }, deps)).toMatchObject({
        ok: false,
        code: 'INVALID',
      });
    }
    expect(deps.grail.loadLookup).not.toHaveBeenCalled();
  });

  it('missing backup -> FAILED', async () => {
    const { deps } = makeDeps(liveWorld());
    expect(await restoreFlow({ path: PATH, backupPath: B2, expectedHash: null }, deps)).toEqual({
      ok: false,
      code: 'FAILED',
      message: expect.stringMatching(/Backup not found/),
    });
  });
});

describe('cleanupFlow', () => {
  const OLD = '/lookups/team/old';
  const RECENT = '/lookups/team/recent';
  const ALIVE = '/lookups/team/alive';
  const NEVER = '/lookups/team/never';
  const ALL = { paths: [OLD, RECENT, ALIVE, NEVER] };
  const oldB = (n: number) => `${backupDir(OLD)}/b2026100${n}T000000000Z`;
  const t = backupTable();

  function cleanupWorld(): World {
    return {
      files: new Map<string, LookupTable>([
        [oldB(1), t],
        [oldB(2), t],
        [metaPath(OLD), t],
        // a nested lookup under OLD with its own backups: must survive
        [`${backupDir(OLD)}/sub/b20261001T000000000Z`, t],
        [`${backupDir(RECENT)}/b20261201T000000000Z`, t],
        [metaPath(RECENT), t],
        [ALIVE, t],
        [`${backupDir(ALIVE)}/b20261001T000000000Z`, t],
        [metaPath(ALIVE), t],
        [`${backupDir(NEVER)}/b20261001T000000000Z`, t],
        [metaPath(NEVER), t],
      ]),
      metas: new Map<string, LookupMeta>([
        [OLD, { lookupField: 'ip', deletedAt: '2026-11-01T00:00:00.000Z' }],
        [RECENT, { lookupField: 'ip', deletedAt: '2026-12-01T00:00:00.000Z' }],
        // deletedAt old but the lookup exists again (e.g. recreated): never touched
        [ALIVE, { lookupField: 'ip', deletedAt: '2026-10-01T00:00:00.000Z' }],
        [NEVER, { lookupField: 'ip' }],
      ]),
    };
  }

  it('removes only backups and meta of lookups deleted more than 30 days ago', async () => {
    const world = cleanupWorld();
    const { deps } = makeDeps(world);
    const res = await cleanupFlow(ALL, deps);
    expect(res).toEqual({
      expired: [{ path: OLD, deletedAt: '2026-11-01T00:00:00.000Z', files: [oldB(1), oldB(2), metaPath(OLD)] }],
      removed: [oldB(1), oldB(2), metaPath(OLD)],
      warnings: [],
    });
    expect(deps.deleteFile.mock.calls.map((c) => c[0])).toEqual([oldB(1), oldB(2), metaPath(OLD)]);
    expect(world.files.has(`${backupDir(OLD)}/sub/b20261001T000000000Z`)).toBe(true);
  });

  it('403 on delete is swallowed, reported, and the meta is kept', async () => {
    const world = cleanupWorld();
    const { deps } = makeDeps(world);
    deps.deleteFile.mockRejectedValue(httpError(403));
    const res = await cleanupFlow(ALL, deps);
    expect(res.removed).toEqual([]);
    expect(res.warnings).toEqual([expect.stringMatching(/storage:files:delete/)]);
    expect(deps.deleteFile).toHaveBeenCalledTimes(1);
  });

  it('other errors become warnings, other lookups still processed', async () => {
    const world = cleanupWorld();
    world.metas.set(RECENT, { lookupField: 'ip', deletedAt: '2026-10-01T00:00:00.000Z' });
    const { deps } = makeDeps(world);
    deps.meta.readMeta.mockImplementation(async (p: string) => {
      if (p === OLD) throw new Error('flaky');
      return world.metas.get(p) ?? null;
    });
    const res = await cleanupFlow(ALL, deps);
    expect(res.removed).toEqual([`${backupDir(RECENT)}/b20261201T000000000Z`, metaPath(RECENT)]);
    expect(res.warnings).toEqual([expect.stringMatching(/flaky/)]);
  });

  it('listing failure -> warning, never throws', async () => {
    const { deps } = makeDeps(cleanupWorld());
    deps.grail.listFileInfos.mockRejectedValueOnce(new Error('down'));
    expect(await cleanupFlow(ALL, deps)).toEqual({ expired: [], removed: [], warnings: [expect.stringMatching(/down/)] });
  });

  it('never stamps or removes a lookup that looks gone without a recorded deletion', async () => {
    // A lookup can look gone only because the caller may not read it; only deleteFlow records deletions.
    const world = cleanupWorld();
    const { deps } = makeDeps(world);
    const res = await cleanupFlow(ALL, deps);
    expect(res.warnings).toEqual([]);
    expect(world.metas.get(NEVER)).toEqual({ lookupField: 'ip' });
    expect(world.files.has(metaPath(NEVER))).toBe(true);
    expect(res.removed.some((p) => p.includes('/never'))).toBe(false);
  });

  it('a stamped meta is not stamped again and is removed 30 days later', async () => {
    const world = cleanupWorld();
    world.metas.set(NEVER, { lookupField: 'ip', deletedAt: '2026-12-10T00:00:00.000Z' });
    const { deps } = makeDeps(world);
    await cleanupFlow(ALL, deps);
    expect(deps.meta.writeMeta).not.toHaveBeenCalled();
    expect(world.metas.get(NEVER)?.deletedAt).toBe('2026-12-10T00:00:00.000Z');
  });

  it('query count: one listing, readMeta only for absent lookups, no full loads', async () => {
    const world: World = { files: new Map(), metas: new Map() };
    const N = 50;
    for (let i = 0; i < N; i++) {
      const p = `/lookups/live/l${i}`;
      world.files.set(p, t);
      world.files.set(metaPath(p), t);
      world.files.set(`${backupDir(p)}/b20261001T000000000Z`, t);
      world.metas.set(p, { lookupField: 'ip' });
    }
    world.files.set(metaPath(OLD), t);
    world.files.set(oldB(1), t);
    world.metas.set(OLD, { lookupField: 'ip', deletedAt: '2026-11-01T00:00:00.000Z' });
    world.files.set(metaPath(RECENT), t);
    world.metas.set(RECENT, { lookupField: 'ip', deletedAt: '2026-12-01T00:00:00.000Z' });
    const { deps } = makeDeps(world);
    const res = await cleanupFlow({ dryRun: true }, deps);
    expect(res.removed).toEqual([]);
    expect(res.expired.map((e) => e.files)).toEqual([[oldB(1), metaPath(OLD)]]);
    expect(deps.grail.listFileInfos).toHaveBeenCalledTimes(1);
    expect(deps.grail.listFileInfos).toHaveBeenCalledWith('/lookups/');
    expect(deps.grail.listFiles).not.toHaveBeenCalled();
    expect(deps.grail.loadLookup).not.toHaveBeenCalled();
    expect(deps.meta.readMeta).toHaveBeenCalledTimes(2);
    expect(deps.grail.fileInfo.mock.calls.length).toBeLessThanOrEqual(2);
  });
});

describe('cleanupFlow: explicit and previewed', () => {
  const OLD = '/lookups/team/old';
  const OTHER = '/lookups/team/other';
  const t = backupTable();
  const b = (p: string) => `${backupDir(p)}/b20261001T000000000Z`;
  const world = (): World => ({
    files: new Map<string, LookupTable>([
      [b(OLD), t],
      [metaPath(OLD), t],
      [b(OTHER), t],
      [metaPath(OTHER), t],
    ]),
    metas: new Map<string, LookupMeta>([
      [OLD, { lookupField: 'ip', deletedAt: '2026-11-01T00:00:00.000Z' }],
      [OTHER, { lookupField: 'ip', deletedAt: '2026-11-02T00:00:00.000Z' }],
    ]),
  });

  it('dry run lists what would go and deletes nothing', async () => {
    const { deps } = makeDeps(world());
    const res = await cleanupFlow({ dryRun: true }, deps);
    expect(res.expired.map((e) => e.path).sort()).toEqual([OLD, OTHER]);
    expect(res.removed).toEqual([]);
    expect(deps.deleteFile).not.toHaveBeenCalled();
  });

  it('removes only the lookups named in paths', async () => {
    const w = world();
    const { deps } = makeDeps(w);
    const res = await cleanupFlow({ paths: [OLD] }, deps);
    expect(res.removed).toEqual([b(OLD), metaPath(OLD)]);
    expect(w.files.has(b(OTHER))).toBe(true);
  });

  it('without paths nothing is removed', async () => {
    for (const req of [undefined, {}, { paths: 'x' as unknown as string[] }, { paths: [1 as unknown as string] }]) {
      const { deps } = makeDeps(world());
      const res = await cleanupFlow(req, deps);
      expect(res.removed).toEqual([]);
      expect(res.warnings).toEqual([expect.stringMatching(/No lookups were selected/)]);
      expect(deps.deleteFile).not.toHaveBeenCalled();
    }
  });

  it('a named lookup is checked again: not expired anymore -> kept', async () => {
    const w = world();
    w.metas.set(OLD, { lookupField: 'ip', deletedAt: '2026-12-10T00:00:00.000Z' });
    const { deps } = makeDeps(w);
    const res = await cleanupFlow({ paths: [OLD] }, deps);
    expect(res.removed).toEqual([]);
    expect(deps.deleteFile).not.toHaveBeenCalled();
  });
});

describe('listBackupsFlow', () => {
  it('with path: own backups newest first with ISO time, no meta, no nested', async () => {
    const world = liveWorld();
    world.files.set(B2, backupTable());
    world.files.set(NESTED, backupTable());
    const { deps } = makeDeps(world);
    expect(await listBackupsFlow({ path: PATH }, deps)).toEqual({
      ok: true,
      items: [
        { path: B2, at: '2026-12-16T10:15:00.123Z' },
        { path: B1, at: '2026-12-01T08:00:00.000Z' },
      ],
    });
  });

  it('with an invalid path -> ok false', async () => {
    const { deps } = makeDeps(liveWorld());
    expect(await listBackupsFlow({ path: '/lookups/dt/x' }, deps)).toEqual({ ok: false, message: expect.any(String) });
  });

  it('without path: deleted lookups that do not exist, newest deletion first, with own backup count', async () => {
    const A = '/lookups/a';
    const Bp = '/lookups/b';
    const t = backupTable();
    const world: World = {
      files: new Map<string, LookupTable>([
        [`${backupDir(A)}/b20261001T000000000Z`, t],
        [`${backupDir(A)}/b20261002T000000000Z`, t],
        [`${backupDir(A)}/n/b20261002T000000000Z`, t],
        [metaPath(A), t],
        [`${backupDir(Bp)}/b20261001T000000000Z`, t],
        [metaPath(Bp), t],
        [PATH, t],
        [metaPath(PATH), t],
      ]),
      metas: new Map<string, LookupMeta>([
        [A, { lookupField: 'ip', deletedAt: '2026-11-01T00:00:00.000Z' }],
        [Bp, { lookupField: 'ip', deletedAt: '2026-12-01T00:00:00.000Z' }],
        [PATH, { lookupField: 'ip', deletedAt: '2026-12-02T00:00:00.000Z' }], // exists: not listed
      ]),
    };
    const { deps } = makeDeps(world);
    expect(await listBackupsFlow({}, deps)).toEqual({
      ok: true,
      items: [
        { path: Bp, deletedAt: '2026-12-01T00:00:00.000Z', backups: 1 },
        { path: A, deletedAt: '2026-11-01T00:00:00.000Z', backups: 2 },
      ],
    });
  });

  it('without path: reads the _meta files with a bounded number in flight', async () => {
    const names = Array.from({ length: 30 }, (_, i) => `/lookups/many/l${i}`);
    const world: World = {
      files: new Map<string, LookupTable>(names.map((n) => [metaPath(n), backupTable()])),
      metas: new Map<string, LookupMeta>(names.map((n) => [n, { lookupField: 'ip', deletedAt: '2026-12-01T00:00:00.000Z' }])),
    };
    const { deps } = makeDeps(world);
    let inFlight = 0;
    let peak = 0;
    deps.meta.readMeta.mockImplementation(async (p: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return world.metas.get(p) ?? null;
    });
    const res = await listBackupsFlow({}, deps);
    expect(res.ok && res.items).toHaveLength(30);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
  });

  it('without path: a _meta without deletedAt whose lookup is gone is listed with deletedAt null', async () => {
    const A = '/lookups/a';
    const world: World = {
      files: new Map<string, LookupTable>([
        [`${backupDir(A)}/b20261001T000000000Z`, backupTable()],
        [metaPath(A), backupTable()],
      ]),
      metas: new Map<string, LookupMeta>([[A, { lookupField: 'ip' }]]),
    };
    const { deps } = makeDeps(world);
    expect(await listBackupsFlow({}, deps)).toEqual({ ok: true, items: [{ path: A, deletedAt: null, backups: 1 }] });
  });

  it('without path: query count is one listing plus one readMeta per absent lookup', async () => {
    const world: World = { files: new Map(), metas: new Map() };
    for (let i = 0; i < 40; i++) {
      const p = `/lookups/live/l${i}`;
      world.files.set(p, backupTable());
      world.files.set(metaPath(p), backupTable());
      world.metas.set(p, { lookupField: 'ip' });
    }
    world.files.set(metaPath('/lookups/gone'), backupTable());
    world.metas.set('/lookups/gone', { lookupField: 'ip', deletedAt: '2026-12-01T00:00:00.000Z' });
    const { deps } = makeDeps(world);
    const res = await listBackupsFlow({}, deps);
    expect(res).toEqual({ ok: true, items: [{ path: '/lookups/gone', deletedAt: '2026-12-01T00:00:00.000Z', backups: 0 }] });
    expect(deps.grail.listFileInfos).toHaveBeenCalledTimes(1);
    expect(deps.grail.listFiles).not.toHaveBeenCalled();
    expect(deps.meta.readMeta).toHaveBeenCalledTimes(1);
    expect(deps.grail.loadLookup).not.toHaveBeenCalled();
  });

  it('errors -> ok false, never throws', async () => {
    const { deps } = makeDeps(liveWorld());
    deps.grail.listFileInfos.mockRejectedValueOnce(new Error('down'));
    expect(await listBackupsFlow(undefined as never, deps)).toEqual({ ok: false, message: 'down' });
  });
});
