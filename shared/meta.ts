import { isSupportedType, isValidColumnName } from './serialize';
import type { Column, LookupMeta, Row } from './types';

/** _meta is a file in Grail that anyone with write access to the backup folder can change: check its shape. */
function isColumn(v: unknown): v is Column {
  if (!v || typeof v !== 'object') return false;
  const { name, type } = v as { name?: unknown; type?: unknown };
  return typeof name === 'string' && isValidColumnName(name) && isSupportedType(type);
}

/** The most columns a lookup can have in the editor; the same limit applies to a save and to the stored schema. */
export const MAX_COLUMNS = 128;

function parseColumns(v: unknown): Column[] | undefined {
  if (typeof v !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(v);
    if (!Array.isArray(parsed) || parsed.length > MAX_COLUMNS || !parsed.every(isColumn)) return undefined;
    // Only the name and type are kept, and a name may appear once: a hand-edited _meta must not smuggle in more.
    const columns = parsed.map((c): Column => ({ name: c.name, type: c.type }));
    return new Set(columns.map((c) => c.name)).size === columns.length ? columns : undefined;
  } catch {
    return undefined;
  }
}

/** Maps the `_meta` row (key "meta") to LookupMeta; null when it is not a usable meta row. Null fields stay absent. */
export function metaFromRow(row: Row | undefined): LookupMeta | null {
  if (!row || row.key !== 'meta' || typeof row.lookupField !== 'string' || !isValidColumnName(row.lookupField)) return null;
  const meta: LookupMeta = { lookupField: row.lookupField };
  if (typeof row.displayName === 'string') meta.displayName = row.displayName;
  if (typeof row.description === 'string') meta.description = row.description;
  if (typeof row.deletedAt === 'string') meta.deletedAt = row.deletedAt;
  const columns = parseColumns(row.columns);
  if (columns) meta.columns = columns;
  return meta;
}
