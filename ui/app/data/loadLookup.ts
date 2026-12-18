import { assertCompleteResult } from '../../../shared/complete';
import { versionHash } from '../../../shared/hash';
import { metaFromRow } from '../../../shared/meta';
import { backupDir, isEditablePath, metaPath } from '../../../shared/paths';
import { fileInfoFromRecord, type FileInfo, type QueryOutput } from '../../../shared/query';
import { mergeMetaColumns, tableFromQueryResult } from '../../../shared/serialize';
import type { LookupMeta, LookupTable } from '../../../shared/types';

export interface QueryRunner {
  run(dql: string): Promise<QueryOutput>;
  /** True when the error means the loaded file does not exist. */
  isMissing(e: unknown): boolean;
  /** True when the error means the user may not read the loaded file. */
  isForbidden?(e: unknown): boolean;
}

export type LoadedLookup =
  | { status: 'invalid' }
  | { status: 'missing' }
  | {
      status: 'ok';
      /** Merged with the meta column schema. */
      table: LookupTable;
      meta: LookupMeta | null;
      file: FileInfo | null;
      /** null when the result was incomplete: such a table must never be saved. */
      versionHash: string | null;
      readOnlyReason?: string;
    };

async function loadOrNull(path: string, q: QueryRunner): Promise<QueryOutput | null> {
  try {
    return await q.run(`load "${path}"`);
  } catch (e) {
    if (q.isMissing(e)) return null;
    throw e;
  }
}

/**
 * Loads a lookup for editing: dt.system.files row (expected record count, lookup field, names),
 * the table (checked for completeness), and its _meta. The paths are validated before use in DQL.
 */
export async function loadForEditing(path: string, q: QueryRunner): Promise<LoadedLookup> {
  if (!isEditablePath(path)) return { status: 'invalid' };

  const files = await q.run(
    `fetch dt.system.files | filter name == "${path}" | fields name, display_name, description, lookup_field, records | limit 1`,
  );
  const file = files.records.length > 0 ? fileInfoFromRecord(files.records[0] as Record<string, unknown>) : null;

  const loaded = await loadOrNull(path, q);
  if (loaded === null) return { status: 'missing' };

  // _meta lives in the backup folder. Without read access there the lookup still opens, read-only:
  // a save needs that folder for its backup anyway.
  let metaResult: QueryOutput | null;
  try {
    metaResult = await loadOrNull(metaPath(path), q);
  } catch (e) {
    if (!q.isForbidden?.(e)) throw e;
    const raw = tableFromQueryResult(loaded.records, loaded.types);
    const reason =
      `You have no access to the backup folder of this lookup (${backupDir(path)}/), so it opens read-only. ` +
      'To edit it, ask your Dynatrace administrator for read, write and delete permission on that folder.';
    return { status: 'ok', table: raw, meta: null, file, versionHash: null, readOnlyReason: reason };
  }
  // Parsed with the same function as the server (loadSmall), so both read _meta identically.
  const metaTable = metaResult ? tableFromQueryResult(metaResult.records, metaResult.types) : null;
  const meta = metaFromRow(metaTable?.rows.find((r) => r.key === 'meta'));

  const raw = tableFromQueryResult(loaded.records, loaded.types);
  const table = mergeMetaColumns(raw, meta?.columns);

  try {
    assertCompleteResult(loaded.records.length, loaded.notifications, file?.records ?? null);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return { status: 'ok', table, meta, file, versionHash: null, readOnlyReason: reason };
  }

  // A read-only table holds raw values (e.g. ns timestamps, NaN) that cannot be hashed; it can never be
  // saved, so it gets no version hash. It still opens (read-only) and can be exported.
  if (raw.readOnlyReason) return { status: 'ok', table, meta, file, versionHash: null, readOnlyReason: raw.readOnlyReason };
  let hash: string;
  try {
    hash = await versionHash(raw, meta);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return { status: 'ok', table, meta, file, versionHash: null, readOnlyReason: reason };
  }
  return { status: 'ok', table, meta, file, versionHash: hash };
}
