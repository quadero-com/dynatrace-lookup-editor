import { assertCompleteResult } from '../../../shared/complete';
import { metaFromRow } from '../../../shared/meta';
import { isValidLookupPath, metaPath, originalPathFromBackup } from '../../../shared/paths';
import { fileInfoFromRecord } from '../../../shared/query';
import { mergeMetaColumns, tableFromQueryResult } from '../../../shared/serialize';
import type { LookupTable } from '../../../shared/types';
import type { QueryRunner } from './loadLookup';

export type LoadedBackup =
  | { status: 'invalid' }
  | { status: 'missing' }
  | { status: 'ok'; table: LookupTable; incompleteReason?: string };

/** Loads one backup file for a read-only preview, with the same completeness check as editing. */
export async function loadBackupPreview(backupPath: string, q: QueryRunner): Promise<LoadedBackup> {
  // Both paths must pass the character whitelist before the path is embedded in DQL.
  const original = isValidLookupPath(backupPath) ? originalPathFromBackup(backupPath) : null;
  if (original === null || !isValidLookupPath(original) || backupPath.endsWith('/_meta')) return { status: 'invalid' };
  const files = await q.run(`fetch dt.system.files | filter name == "${backupPath}" | fields name, records | limit 1`);
  const file = files.records.length > 0 ? fileInfoFromRecord(files.records[0] as Record<string, unknown>) : null;
  let loaded;
  try {
    loaded = await q.run(`load "${backupPath}"`);
  } catch (e) {
    if (q.isMissing(e)) return { status: 'missing' };
    throw e;
  }
  const raw = tableFromQueryResult(loaded.records, loaded.types);
  // Restoring merges the lookup's _meta columns into the backup (columns that were null in every row are not
  // in the file). The preview does the same, so it shows exactly what a restore writes. No _meta, or one that
  // cannot be read: no merge, as in a restore.
  let metaColumns;
  try {
    const metaResult = await q.run(`load "${metaPath(original)}"`);
    const metaTable = tableFromQueryResult(metaResult.records, metaResult.types);
    metaColumns = metaFromRow(metaTable.rows.find((r) => r.key === 'meta'))?.columns;
  } catch {
    metaColumns = undefined;
  }
  const table = mergeMetaColumns(raw, metaColumns);
  try {
    assertCompleteResult(loaded.records.length, loaded.notifications, file?.records ?? null);
  } catch (e) {
    return { status: 'ok', table, incompleteReason: e instanceof Error ? e.message : String(e) };
  }
  return { status: 'ok', table };
}
