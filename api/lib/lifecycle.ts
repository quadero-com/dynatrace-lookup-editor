import { backupDir, isEditablePath, isValidLookupPath, metaPath, originalPathFromBackup } from '../../shared/paths';
import { isOrphanExpired } from '../../shared/retention';
import { mergeMetaColumns } from '../../shared/serialize';
import type { LookupMeta, SaveResult } from '../../shared/types';
import {
  backupCurrent,
  backupTime,
  currentLookupField,
  fail,
  isForbidden,
  ownBackups,
  reason,
} from './backups';
import { currentHashOrFail, saveFlow, verifyUnchanged, type SaveDeps } from './saveFlow';

type LifecycleDeps = SaveDeps;

export interface DeleteRequest {
  path: string;
  /** versionHash of the version the user saw; the delete is refused when the lookup changed since. */
  expectedHash: string;
}

export interface RestoreRequest {
  path: string;
  /** A backup of `path` itself (not of a nested lookup, not its _meta). */
  backupPath: string;
  /** versionHash of the current lookup; null when restoring a deleted lookup (it must not exist). */
  expectedHash: string | null;
}

export interface CleanupRequest {
  /** true: only report what would be removed. */
  dryRun?: boolean;
  /** Without dryRun: the lookups (as shown in the preview) whose expired backups may be removed. Required. */
  paths?: string[];
}

export interface ExpiredLookup {
  path: string;
  deletedAt: string;
  /** Backups and the _meta file that are removed for this lookup. */
  files: string[];
}

export interface CleanupResult {
  /** Lookups deleted more than 30 days ago whose backups are (dry run) or were up for removal. */
  expired: ExpiredLookup[];
  /** Files deleted: backups and _meta files. Always empty for a dry run. */
  removed: string[];
  warnings: string[];
}

export interface BackupItem {
  path: string;
  /** ISO 8601 UTC, from the backup name. */
  at: string;
}

interface DeletedLookupItem {
  path: string;
  /** null: the lookup is gone but was not deleted through the app; its backups are not removed automatically. */
  deletedAt: string | null;
  /** Number of own backups (nested lookups' backups not counted). */
  backups: number;
}

export type ListBackupsResult =
  | { ok: true; items: BackupItem[] | DeletedLookupItem[] }
  | { ok: false; message: string };

const editable = (p: unknown): p is string => typeof p === 'string' && isEditablePath(p);

async function runDelete(req: DeleteRequest, deps: LifecycleDeps): Promise<SaveResult> {
  if (!req || typeof req !== 'object' || typeof req.expectedHash !== 'string') return fail('INVALID', 'Malformed delete request');
  if (!editable(req.path)) return fail('INVALID', `Path is not an editable lookup path: ${String(req.path)}`);
  const { path } = req;

  const seen = await deps.grail.fileInfo(path);
  const current = await deps.grail.loadLookup(path);
  if (current === null) return fail('CONFLICT', `The lookup no longer exists: ${path}`);
  const currentMeta = await deps.meta.readMeta(path);
  const hashed = await currentHashOrFail(path, current, currentMeta);
  if (!hashed.ok) return hashed;
  if (hashed.hash !== req.expectedHash) {
    return fail('CONFLICT', `The lookup ${path} was changed by someone else since you opened it`);
  }

  const lookupField = currentLookupField(seen, currentMeta);
  if (!lookupField) return fail('FAILED', `The lookup field of ${path} is unknown, so no backup can be made. Nothing was deleted.`);
  const backup = await backupCurrent(path, current, currentMeta, lookupField, deps);
  if (!backup.ok) return backup;
  const backupNote = ` The current version is in backup ${backup.target}.`;

  const liveMeta: LookupMeta = {
    ...currentMeta,
    lookupField,
    columns: mergeMetaColumns(current, currentMeta?.columns).columns,
    deletedAt: undefined,
  };
  try {
    await deps.meta.writeMeta(path, { ...liveMeta, deletedAt: deps.now().toISOString() });
  } catch (e) {
    return fail('FAILED', `Recording the deletion failed, nothing was deleted: ${reason(e)}.${backupNote}`);
  }
  const revertMark = async (): Promise<string> => {
    try {
      await deps.meta.writeMeta(path, liveMeta);
      return '';
    } catch (re) {
      return ` The deletion mark could not be removed: ${reason(re)}.`;
    }
  };

  const changed = await verifyUnchanged(path, seen, deps, 'deleted');
  if (changed) return fail('CONFLICT', `${changed.message}${await revertMark()}${backupNote}`);

  try {
    await deps.deleteFile(path);
  } catch (e) {
    const cause = isForbidden(e) ? 'you lack storage:files:delete on /lookups/' : reason(e);
    // Only revert the mark when the lookup is still there; otherwise it would vanish from Deleted lookups.
    let stillExists: boolean;
    try {
      stillExists = (await deps.grail.fileInfo(path)) !== null;
    } catch (ce) {
      return fail(
        'FAILED',
        `Deleting the lookup failed: ${cause}. Whether it still exists could not be checked (${reason(ce)}), so the deletion mark was kept.${backupNote}`,
      );
    }
    if (!stillExists) {
      return { ok: true, versionHash: '', warnings: [`The delete call reported an error (${cause}), but the lookup is gone.`] };
    }
    return fail('FAILED', `Deleting the lookup failed: ${cause}.${await revertMark()}${backupNote}`);
  }
  return { ok: true, versionHash: '', warnings: [] };
}

/** Backs up the current version, marks the lookup deleted in its _meta, then deletes it. Never throws. */
export async function deleteFlow(req: DeleteRequest, deps: LifecycleDeps): Promise<SaveResult> {
  try {
    return await runDelete(req, deps);
  } catch (e) {
    return fail('FAILED', reason(e));
  }
}

async function runRestore(req: RestoreRequest, deps: LifecycleDeps): Promise<SaveResult> {
  if (!req || typeof req !== 'object' || (req.expectedHash !== null && typeof req.expectedHash !== 'string')) {
    return fail('INVALID', 'Malformed restore request');
  }
  if (!editable(req.path)) return fail('INVALID', `Path is not an editable lookup path: ${String(req.path)}`);
  const { path, backupPath } = req;
  if (
    typeof backupPath !== 'string' ||
    backupPath.endsWith('/_meta') ||
    !backupPath.startsWith(backupDir(path) + '/') ||
    originalPathFromBackup(backupPath) !== path
  ) {
    return fail('INVALID', `Not a backup of ${path}: ${String(backupPath)}`);
  }

  const backupTable = await deps.grail.loadLookup(backupPath);
  if (backupTable === null) return fail('FAILED', `Backup not found: ${backupPath}`);
  const meta = await deps.meta.readMeta(path);
  const table = mergeMetaColumns(backupTable, meta?.columns);

  // The backup file's own lookup_field wins: it was set by the app when the backup was written. _meta is a
  // separate file that can be changed independently, so it is only a fallback, and only for a column that is
  // in this backup itself (checked against the unmerged backup: the merge adds meta columns as all-null).
  let lookupField = currentLookupField(await deps.grail.fileInfo(backupPath), null);
  if (!lookupField && meta?.lookupField && backupTable.columns.some((c) => c.name === meta.lookupField)) {
    lookupField = meta.lookupField;
  }
  if (!lookupField) return fail('INVALID', `The lookup field of backup ${backupPath} is unknown`);

  // A live lookup keeps the name and description on its file (they may have been changed outside the app);
  // _meta is the fallback, and the only source for a deleted lookup.
  const live = req.expectedHash !== null ? await deps.grail.fileInfo(path) : null;
  const displayName = live?.displayName ?? meta?.displayName;
  const description = live?.description ?? meta?.description;
  const restoredMeta: LookupMeta = { lookupField };
  if (displayName !== undefined && displayName !== null) restoredMeta.displayName = displayName;
  if (description !== undefined && description !== null) restoredMeta.description = description;
  return saveFlow({ path, table, meta: restoredMeta, expectedHash: req.expectedHash }, deps);
}

/**
 * Writes a backup back as the lookup through saveFlow (so a live lookup is backed up first and a deleted
 * one loses its deletedAt). Never throws.
 */
export async function restoreFlow(req: RestoreRequest, deps: LifecycleDeps): Promise<SaveResult> {
  try {
    return await runRestore(req, deps);
  } catch (e) {
    return fail('FAILED', reason(e));
  }
}

class StopCleanup extends Error {}

interface LookupScan {
  /** All backup and _meta files, in every folder's backup folder. */
  backupFiles: string[];
  /** Lookups that have a _meta but no longer exist. */
  absent: string[];
}

/** One dt.system.files query for existence and backup lists of all lookups. */
async function scanLookups(deps: LifecycleDeps): Promise<LookupScan> {
  const names = (await deps.grail.listFileInfos('/lookups/')).map((f) => f.path);
  const existing = new Set(names);
  const backupFiles = names.filter((p) => originalPathFromBackup(p) !== null);
  const absent: string[] = [];
  for (const metaFile of backupFiles.filter((p) => p.endsWith('/_meta'))) {
    const path = originalPathFromBackup(metaFile);
    if (!path || !isValidLookupPath(path) || existing.has(path)) continue;
    absent.push(path);
  }
  return { backupFiles, absent };
}

const stillAbsent = async (path: string, deps: LifecycleDeps) => (await deps.grail.fileInfo(path)) === null;

/** The files to remove for one lookup, or null when its backups must stay. */
async function expiredOne(path: string, files: string[], deps: LifecycleDeps): Promise<ExpiredLookup | null> {
  const meta = await deps.meta.readMeta(path);
  // Only deletions recorded by deleteFlow count. A lookup can also look gone because the caller may not read
  // it; acting on that would remove the backups of a lookup that still exists. Lookups deleted outside the
  // app therefore keep their backups until they are restored or removed by hand.
  if (!meta?.deletedAt) return null;
  if (!isOrphanExpired(meta, deps.now())) return null;
  if (!(await stillAbsent(path, deps))) return null; // exists again: never touch
  return { path, deletedAt: meta.deletedAt, files: [...ownBackups(path, files), metaPath(path)] };
}

async function removeOne(item: ExpiredLookup, deps: LifecycleDeps, removed: string[]): Promise<void> {
  for (const p of item.files) {
    try {
      await deps.deleteFile(p);
    } catch (e) {
      if (isForbidden(e)) throw new StopCleanup('Expired backups were not removed: missing storage:files:delete');
      throw e; // _meta is last and kept, so a next cleanup retries this lookup
    }
    removed.push(p);
  }
}

/**
 * Finds the backups and _meta of lookups deleted through the app more than 30 days ago. With dryRun it only
 * reports them; otherwise it removes them, but only for the lookups listed in `paths` (the ones the user saw
 * in the preview), each checked again first. Errors become warnings; never throws.
 *
 * This runs only when a user asks for it. The deletion time sits in a _meta file that anyone with write access
 * to the folder can change, so removal must never happen unseen on behalf of someone with delete access.
 */
export async function cleanupFlow(req: CleanupRequest | undefined, deps: LifecycleDeps): Promise<CleanupResult> {
  const expired: ExpiredLookup[] = [];
  const removed: string[] = [];
  const warnings: string[] = [];
  const dryRun = req?.dryRun === true;
  let allowed: Set<string> | null = null;
  if (!dryRun) {
    if (!Array.isArray(req?.paths) || !req.paths.every((p) => typeof p === 'string')) {
      return { expired, removed, warnings: ['No lookups were selected, so no backups were removed.'] };
    }
    allowed = new Set(req.paths);
  }
  let scan: LookupScan;
  try {
    scan = await scanLookups(deps);
  } catch (e) {
    return { expired, removed, warnings: [`Expired backups could not be listed: ${reason(e)}`] };
  }
  for (const path of scan.absent) {
    if (allowed && !allowed.has(path)) continue;
    try {
      const item = await expiredOne(path, scan.backupFiles, deps);
      if (!item) continue;
      expired.push(item);
      if (!dryRun) await removeOne(item, deps, removed);
    } catch (e) {
      if (e instanceof StopCleanup) {
        warnings.push(e.message);
        break;
      }
      warnings.push(`Backups of ${path} were not ${dryRun ? 'checked' : 'removed'}: ${reason(e)}`);
    }
  }
  return { expired, removed, warnings };
}

/** Reading one _meta is a query of its own; a few at a time keeps a long list of deleted lookups within the function's time. */
const META_READ_CONCURRENCY = 8;

/** Like Promise.all(items.map(fn)), but with at most `limit` calls in flight. The result keeps the input order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function listDeleted(deps: LifecycleDeps): Promise<DeletedLookupItem[]> {
  const { backupFiles, absent } = await scanLookups(deps);
  const found = await mapLimit(absent, META_READ_CONCURRENCY, async (path) => {
    const meta = await deps.meta.readMeta(path);
    if (!meta) return null;
    return { path, deletedAt: meta.deletedAt ?? null, backups: ownBackups(path, backupFiles).length };
  });
  const items = found.filter((i): i is DeletedLookupItem => i !== null);
  // Latest deletion first; not yet stamped (unknown) first, since those were seen gone most recently.
  const key = (d: string | null) => d ?? '\uffff';
  return items.sort((a, b) => (key(a.deletedAt) < key(b.deletedAt) ? 1 : key(a.deletedAt) > key(b.deletedAt) ? -1 : 0));
}

async function listOwn(path: string, deps: LifecycleDeps): Promise<BackupItem[]> {
  const files = await deps.grail.listFiles(backupDir(path) + '/');
  return ownBackups(path, files)
    .map((p) => ({ path: p, at: backupTime(p) ?? '' }))
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/** With a path: that lookup's backups, newest first. Without: deleted lookups, latest deletion first. Never throws. */
export async function listBackupsFlow(payload: { path?: string } | undefined, deps: LifecycleDeps): Promise<ListBackupsResult> {
  try {
    const path = payload?.path;
    if (path === undefined || path === null) return { ok: true, items: await listDeleted(deps) };
    if (!editable(path)) return { ok: false, message: `Path is not an editable lookup path: ${String(path)}` };
    return { ok: true, items: await listOwn(path, deps) };
  } catch (e) {
    return { ok: false, message: reason(e) };
  }
}
