import type { FileInfo } from '../../../shared/query';
import { toJsonl } from '../../../shared/serialize';
import type { LookupMeta, SaveErrorCode, SaveRequest, SaveResult } from '../../../shared/types';
import { descriptiveProblem, duplicateKeys } from '../../../shared/validate';

/** App function input is capped at 5 MB; keep a margin for the rest of the request. */
export const MAX_SAVE_BYTES = 4_500_000;
const MAX_LISTED_ROWS = 20;

/** UTF-8 size of the save-lookup input as it is sent (JSON of the whole request). */
export function saveRequestByteSize(request: SaveRequest): number {
  return new TextEncoder().encode(JSON.stringify(request)).length;
}

/** Client-side checks before calling save-lookup; returns a message or null. */
export function checkBeforeSave(request: SaveRequest): string | null {
  const { table } = request;
  const { lookupField } = request.meta;
  if (table.rows.length === 0) return 'A lookup needs at least one row';
  const descriptive = descriptiveProblem(request.meta);
  if (descriptive) return descriptive;
  if (!table.columns.some((c) => c.name === lookupField)) return `Key column "${lookupField}" is not one of the columns`;
  const dups = duplicateKeys(table.rows, lookupField);
  if (dups.length > 0) {
    const listed = dups.slice(0, MAX_LISTED_ROWS).map((i) => i + 1).join(', ');
    const more = dups.length > MAX_LISTED_ROWS ? ` and ${dups.length - MAX_LISTED_ROWS} more` : '';
    return `Key column "${lookupField}" must be unique and not empty; duplicate or empty at rows ${listed}${more}`;
  }
  try {
    toJsonl(table); // rejects values the server would refuse
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  const size = saveRequestByteSize(request);
  if (size > MAX_SAVE_BYTES) {
    return `The lookup is too large to save from the editor (${size.toLocaleString('en-US')} bytes, limit ${MAX_SAVE_BYTES.toLocaleString('en-US')}). Export it as CSV and upload it another way.`;
  }
  return null;
}

/** The file's own lookup_field (what Grail deduplicates on) first; the _meta value is only a fallback. */
export function resolveLookupField(meta: LookupMeta | null, file: FileInfo | null): string | null {
  return file?.lookupField ?? meta?.lookupField ?? null;
}

/** While a save or a (re)load is in flight the grid and toolbar are locked, so no typed edit can be lost. */
export function editorBusy(state: { saving: boolean; loading: boolean }): boolean {
  return state.saving || state.loading;
}

/** Display name and description of a lookup, as stored on the file. */
export interface Descriptive {
  displayName?: string;
  description?: string;
}

/** True when the display name or description differs; a missing value equals an empty one. */
export function descriptiveChanged(a: Descriptive, b: Descriptive): boolean {
  return (a.displayName ?? '') !== (b.displayName ?? '') || (a.description ?? '') !== (b.description ?? '');
}

export function resolveDescriptive(
  meta: LookupMeta | null,
  file: FileInfo | null,
): { displayName?: string; description?: string } {
  const out: { displayName?: string; description?: string } = {};
  // The file's own values come first, like lookup_field: a name changed outside the app (or a save whose
  // _meta write failed) is on the file, and a stale _meta must not bring the old name back on the next save.
  const displayName = file?.displayName ?? meta?.displayName ?? undefined;
  const description = file?.description ?? meta?.description ?? undefined;
  if (displayName !== undefined) out.displayName = displayName;
  if (description !== undefined) out.description = description;
  return out;
}

export function buildSaveMeta(lookupField: string, d: { displayName?: string; description?: string }): LookupMeta {
  const meta: LookupMeta = { lookupField };
  if (d.displayName) meta.displayName = d.displayName;
  if (d.description) meta.description = d.description;
  return meta;
}

type AfterSave =
  | { kind: 'saved'; versionHash: string; warnings: string[] }
  | { kind: 'reload'; warnings: string[] }
  | { kind: 'error'; code: SaveErrorCode; message: string };

/** After a save: keep the returned hash, or reload when the meta was not written (the hash would not match the server's). */
export function afterSave(result: SaveResult): AfterSave {
  if (!result.ok) return { kind: 'error', code: result.code, message: result.message };
  if (result.reloadNeeded) {
    return { kind: 'reload', warnings: result.warnings };
  }
  return { kind: 'saved', versionHash: result.versionHash, warnings: result.warnings };
}

const TITLES: Record<SaveErrorCode, string> = {
  CONFLICT: 'Changed by someone else',
  EXISTS: 'Lookup already exists',
  NO_BACKUP_RIGHT: 'No permission to create a backup',
  INVALID: 'Invalid lookup',
  DUPLICATE_KEYS: 'Duplicate keys',
  TYPE_MISMATCH: 'Column types do not match',
  FAILED: 'Save failed',
};

export function saveErrorTitle(code: SaveErrorCode): string {
  return TITLES[code];
}
