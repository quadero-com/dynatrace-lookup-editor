import type { RangedFieldTypes } from '@dynatrace-sdk/client-query';

export type ColumnType = 'string' | 'long' | 'double' | 'boolean' | 'timestamp';

export interface Column {
  name: string;
  type: ColumnType;
}

/** long and timestamp are held as string (long: digits with optional sign, timestamp: ISO 8601 UTC with ms). */
export type Cell = string | number | boolean | null;

export type Row = Record<string, Cell>;

export interface LookupTable {
  columns: Column[];
  rows: Row[];
  readOnlyReason?: string;
}

export interface LookupMeta {
  lookupField: string;
  displayName?: string;
  description?: string;
  deletedAt?: string;
  /** Column schema, so columns that are null in all rows survive a Grail round trip. */
  columns?: Column[];
}

export type QueryTypeBucket = RangedFieldTypes;

export interface SaveRequest {
  path: string;
  table: LookupTable;
  meta: LookupMeta;
  /** versionHash of the version the edit started from; null = new lookup, the file must not exist. */
  expectedHash: string | null;
}

export type SaveErrorCode =
  | 'CONFLICT'
  | 'EXISTS'
  | 'NO_BACKUP_RIGHT'
  | 'INVALID'
  | 'DUPLICATE_KEYS'
  | 'TYPE_MISMATCH'
  | 'FAILED';

export type SaveResult =
  /** removedBackups: old backups deleted because more than 10 are kept (save and restore only). */
  /** reloadNeeded: the metadata was not written, so versionHash does not match what a reload computes. */
  | { ok: true; versionHash: string; warnings: string[]; removedBackups?: string[]; reloadNeeded?: boolean }
  | { ok: false; code: SaveErrorCode; message: string };
