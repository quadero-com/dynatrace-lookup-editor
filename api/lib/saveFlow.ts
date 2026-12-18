import { versionHash } from '../../shared/hash';
import { MAX_COLUMNS } from '../../shared/meta';
import { backupDir, isEditablePath } from '../../shared/paths';
import { backupsToPrune } from '../../shared/retention';
import { buildParsePattern, cellOf, isSupportedType, toJsonl } from '../../shared/serialize';
import type { LookupMeta, LookupTable, QueryTypeBucket, SaveRequest, SaveResult } from '../../shared/types';
import { descriptiveProblem, duplicateKeys } from '../../shared/validate';
import {
  backupCurrent,
  currentLookupField,
  fail,
  isForbidden,
  ownBackups,
  reason,
  type SaveFailure,
  type UploadResult,
} from './backups';
import type { FileInfo, FileState } from './grail';

export interface SaveDeps {
  grail: {
    /** dt.system.files entry of exactly this path (with modified timestamp), or null. */
    fileInfo(path: string): Promise<FileState | null>;
    loadLookup(path: string): Promise<LookupTable | null>;
    listFileInfos(prefix: string): Promise<FileInfo[]>;
    listFiles(prefix: string): Promise<string[]>;
    testPattern(table: LookupTable, lookupField: string): Promise<{ numberOfRecords: number; types: QueryTypeBucket[] }>;
    uploadTable(path: string, table: LookupTable, meta: LookupMeta, overwrite: boolean): Promise<UploadResult>;
  };
  meta: {
    readMeta(path: string): Promise<LookupMeta | null>;
    writeMeta(path: string, meta: LookupMeta): Promise<void>;
  };
  deleteFile(path: string): Promise<void>;
  now(): Date;
}

const MAX_LISTED_ROWS = 20;

const isObject = (v: unknown): v is object => typeof v === 'object' && v !== null && !Array.isArray(v);

function validate(req: SaveRequest): string | null {
  if (!req || typeof req !== 'object' || !req.table || !req.meta || typeof req.meta.lookupField !== 'string') {
    return 'Malformed save request';
  }
  if (!Array.isArray(req.table.columns) || !Array.isArray(req.table.rows)) return 'Malformed save request';
  if (!req.table.columns.every((c) => isObject(c) && typeof c.name === 'string')) return 'Malformed save request';
  if (!req.table.rows.every(isObject)) return 'Malformed save request';
  const descriptive = descriptiveProblem(req.meta);
  if (descriptive) return descriptive;
  if (typeof req.path !== 'string' || !isEditablePath(req.path)) return `Path is not an editable lookup path: ${String(req.path)}`;
  if (req.table.readOnlyReason) return `The table is read-only: ${req.table.readOnlyReason}`;
  const { columns, rows } = req.table;
  if (columns.length > MAX_COLUMNS) return `A lookup can have at most ${MAX_COLUMNS} columns (has ${columns.length})`;
  const names = new Set<string>();
  for (const c of columns) {
    if (!isSupportedType(c.type)) return `Column "${c.name}" has unsupported type ${String(c.type)}`;
    if (names.has(c.name)) return `Duplicate column name "${c.name}"`;
    names.add(c.name);
  }
  if (rows.length === 0) return 'A lookup needs at least one row';
  if (!names.has(req.meta.lookupField)) return `Lookup field "${req.meta.lookupField}" is not one of the columns`;
  try {
    buildParsePattern(columns);
    toJsonl(req.table);
  } catch (e) {
    return reason(e);
  }
  return null;
}

/** Null when Grail parses the table back exactly as sent, otherwise a description of the difference. */
function typeMismatch(table: LookupTable, result: { numberOfRecords: number; types: QueryTypeBucket[] }): string | null {
  const expected = new Map(table.columns.map((c) => [c.name, c.type] as const));
  const seen = new Set<string>();
  for (const bucket of result.types) {
    for (const [name, ft] of Object.entries(bucket.mappings ?? {})) {
      if (!ft || ft.type === 'undefined') continue;
      const want = expected.get(name);
      if (want === undefined) return `Grail parsed an unexpected column "${name}"`;
      if (ft.type !== want) return `Column "${name}" would be stored as ${ft.type} instead of ${want}`;
      seen.add(name);
    }
  }
  for (const c of table.columns) {
    if (seen.has(c.name)) continue;
    if (table.rows.some((r) => cellOf(r, c.name) !== null && cellOf(r, c.name) !== undefined)) {
      return `Column "${c.name}" was not recognized by Grail`;
    }
  }
  if (result.numberOfRecords !== table.rows.length) {
    return `Grail parsed ${result.numberOfRecords} records instead of ${table.rows.length}`;
  }
  return null;
}

/**
 * versionHash of the current file, or a failure when it cannot be represented exactly (such a table
 * opens read-only in the editor, cannot be backed up faithfully and must not be overwritten here).
 */
export async function currentHashOrFail(
  path: string,
  current: LookupTable,
  currentMeta: LookupMeta | null,
): Promise<{ ok: true; hash: string } | SaveFailure> {
  const why = (detail: string) =>
    fail(
      'FAILED',
      `The current version of ${path} cannot be read exactly (${detail}), so it cannot be backed up safely. Nothing was changed.`,
    );
  if (current.readOnlyReason) return why(current.readOnlyReason);
  try {
    return { ok: true, hash: await versionHash(current, currentMeta) };
  } catch (e) {
    return why(reason(e));
  }
}

/**
 * Cheap re-check right before a destructive step: the file's modification time must still be the
 * one seen when its hash was checked. Null when unchanged, otherwise a CONFLICT.
 */
export async function verifyUnchanged(
  path: string,
  seen: FileState | null,
  deps: Pick<SaveDeps, 'grail'>,
  what: string,
): Promise<SaveFailure | null> {
  const now = await deps.grail.fileInfo(path);
  if (seen?.modified && now?.modified === seen.modified) return null;
  const detail = !seen?.modified
    ? 'its modification time could not be read, so it cannot be verified unchanged'
    : now === null
      ? 'it was deleted by someone else meanwhile'
      : 'it was changed by someone else meanwhile';
  return fail('CONFLICT', `The lookup ${path} was not ${what}: ${detail}.`);
}

async function prune(path: string, deps: SaveDeps): Promise<{ removed: string[]; warnings: string[] }> {
  const removed: string[] = [];
  const warnings: string[] = [];
  let paths: string[];
  try {
    paths = await deps.grail.listFiles(backupDir(path) + '/');
  } catch (e) {
    return { removed, warnings: [`Old backups were not pruned: ${reason(e)}`] };
  }
  // listFiles matches by prefix, so backups of nested lookups (e.g. <path>/x) are listed too: keep only our own.
  for (const p of backupsToPrune(ownBackups(path, paths), undefined, deps.now())) {
    try {
      await deps.deleteFile(p);
      removed.push(p);
    } catch (e) {
      if (isForbidden(e)) {
        warnings.push('Old backups were not pruned: missing storage:files:delete');
        break;
      }
      warnings.push(`Old backup ${p} was not pruned: ${reason(e)}`);
    }
  }
  return { removed, warnings };
}

async function run(req: SaveRequest, deps: SaveDeps): Promise<SaveResult> {
  const invalid = validate(req);
  if (invalid) return fail('INVALID', invalid);

  const dups = duplicateKeys(req.table.rows, req.meta.lookupField);
  if (dups.length > 0) {
    const listed = dups.slice(0, MAX_LISTED_ROWS).map((i) => i + 1).join(', ');
    const more = dups.length > MAX_LISTED_ROWS ? ` and ${dups.length - MAX_LISTED_ROWS} more` : '';
    return fail(
      'DUPLICATE_KEYS',
      `Lookup field "${req.meta.lookupField}" must be unique and not empty; duplicate or empty at rows ${listed}${more}`,
    );
  }

  // Before the current version is loaded, so the window between hash check and overwrite stays short.
  const mismatch = typeMismatch(req.table, await deps.grail.testPattern(req.table, req.meta.lookupField));
  if (mismatch) return fail('TYPE_MISMATCH', mismatch);

  // Captured before the load: a change after this point shows up as a different modification time.
  const seen = await deps.grail.fileInfo(req.path);
  const current = await deps.grail.loadLookup(req.path);
  if (req.expectedHash === null) {
    if (current !== null) return fail('EXISTS', `A lookup already exists at ${req.path}`);
  } else {
    if (current === null) return fail('CONFLICT', `The lookup ${req.path} was deleted by someone else`);
  }
  const currentMeta = current !== null ? await deps.meta.readMeta(req.path) : null;
  if (current !== null) {
    const hashed = await currentHashOrFail(req.path, current, currentMeta);
    if (!hashed.ok) return hashed;
    if (hashed.hash !== req.expectedHash) {
      return fail('CONFLICT', `The lookup ${req.path} was changed by someone else since you opened it`);
    }
  }

  let backupNote = '';
  if (current !== null) {
    const lookupField = currentLookupField(seen, currentMeta, req.meta.lookupField) ?? req.meta.lookupField;
    const backup = await backupCurrent(req.path, current, currentMeta, lookupField, deps);
    if (!backup.ok) return backup;
    backupNote = ` The previous version is in backup ${backup.target}.`;
    const changed = await verifyUnchanged(req.path, seen, deps, 'saved');
    if (changed) return fail('CONFLICT', `${changed.message} Nothing was overwritten.${backupNote}`);
  }

  let uploaded: { discardedDuplicates?: number; records?: number };
  try {
    uploaded = await deps.grail.uploadTable(req.path, req.table, req.meta, req.expectedHash !== null);
  } catch (e) {
    return fail('FAILED', `Saving the lookup failed: ${reason(e)}.${backupNote}`);
  }
  const discarded = uploaded?.discardedDuplicates ?? 0;
  if (discarded > 0) {
    return fail(
      'FAILED',
      `The lookup was written, but Grail dropped ${discarded} row(s) as duplicates of "${req.meta.lookupField}".${backupNote || ' No backup exists (new lookup).'}`,
    );
  }

  // Same check as for backups: Grail must have kept every row we sent.
  if (typeof uploaded?.records === 'number' && uploaded.records !== req.table.rows.length) {
    return fail(
      'FAILED',
      `The lookup was written, but Grail kept ${uploaded.records} of ${req.table.rows.length} rows.${backupNote || ' No backup exists (new lookup).'}`,
    );
  }

  const warnings: string[] = [];
  let reloadNeeded = false;
  const savedMeta: LookupMeta = { ...req.meta, columns: req.table.columns, deletedAt: undefined };
  try {
    await deps.meta.writeMeta(req.path, savedMeta);
  } catch (e) {
    warnings.push(`Metadata could not be saved: ${reason(e)}`);
    reloadNeeded = true; // the hash we return would not match what the server computes from the old _meta
  }
  const pruned = await prune(req.path, deps);
  warnings.push(...pruned.warnings);

  return {
    ok: true,
    versionHash: await versionHash(req.table, savedMeta),
    warnings,
    removedBackups: pruned.removed,
    ...(reloadNeeded ? { reloadNeeded } : {}),
  };
}

/** The write path: validate, check for conflicts, back up the current version, write, record meta, prune. Never throws. */
export async function saveFlow(req: SaveRequest, deps: SaveDeps): Promise<SaveResult> {
  try {
    return await run(req, deps);
  } catch (e) {
    return fail('FAILED', reason(e));
  }
}
