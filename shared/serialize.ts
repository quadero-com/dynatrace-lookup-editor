import type { Cell, Column, ColumnType, LookupTable, QueryTypeBucket, Row } from './types';

const COLUMN_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;

/** Names that would touch Object.prototype when used as a plain-object key. */
const RESERVED_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function isValidColumnName(name: string): boolean {
  return COLUMN_NAME.test(name) && !RESERVED_NAMES.has(name);
}

/** Sets an own property, also for names like __proto__ that a plain assignment would treat specially. */
function setOwn(row: Row, name: string, value: Cell): void {
  Object.defineProperty(row, name, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * The cell of a row, own properties only: a column called `toString` or `valueOf` must not read
 * Object.prototype when the row lacks that key (it counts as null, like any missing cell).
 */
export function cellOf(row: Row, name: string): Cell | undefined {
  return Object.prototype.hasOwnProperty.call(row, name) ? row[name] : undefined;
}

const SUPPORTED: ReadonlySet<string> = new Set(['string', 'long', 'double', 'boolean', 'timestamp']);

/** True for the column types the editor can read and write. */
export function isSupportedType(type: unknown): type is ColumnType {
  return typeof type === 'string' && SUPPORTED.has(type);
}

class Unsupported extends Error {}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const CANONICAL_LONG = /^(0|-?[1-9]\d*)$/;

function inInt64(b: bigint): boolean {
  return b >= INT64_MIN && b <= INT64_MAX;
}

export function normalizeLong(v: unknown): string {
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Unsupported(`long value ${v} is not a safe integer (precision lost)`);
    return BigInt(v).toString();
  }
  if (typeof v === 'string' && /^[+-]?\d+$/.test(v)) {
    const b = BigInt(v);
    if (!inInt64(b)) throw new Unsupported(`long value ${v} is out of range`);
    return b.toString();
  }
  throw new Unsupported(`invalid long value ${JSON.stringify(v)}`);
}

function normalizeDouble(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw new Unsupported(`non-finite double value ${String(v)}`);
  return n;
}

// Linear: each part is fixed-width or ends at a distinct character; safe-regex flags the nested optional group.
// eslint-disable-next-line security/detect-unsafe-regex
const TS = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

export function normalizeTimestamp(v: unknown): string {
  const m = typeof v === 'string' ? TS.exec(v) : null;
  if (!m) throw new Unsupported(`invalid timestamp value ${JSON.stringify(v)}`);
  const frac = m[2] ?? '';
  if (frac.length > 3 && /[1-9]/.test(frac.slice(3))) {
    throw new Unsupported(`timestamp ${String(v)} has sub-millisecond precision`);
  }
  const ms = frac.slice(0, 3).padEnd(3, '0');
  // Reject calendar overflow (e.g. Feb 31) that Date would silently roll over.
  const [y, mo, day, h, mi, sec] = m[1].split(/[-T:]/).map(Number);
  const probe = new Date(Date.UTC(y, mo - 1, day, h, mi, sec));
  if (probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== day || h > 23 || mi > 59 || sec > 59) {
    throw new Unsupported(`invalid timestamp value ${String(v)}`);
  }
  const d = new Date(`${m[1]}.${ms}${m[3]}`);
  if (Number.isNaN(d.getTime())) throw new Unsupported(`invalid timestamp value ${String(v)}`);
  return d.toISOString();
}

function normalizeCell(type: ColumnType, v: unknown): Cell {
  if (v === null || v === undefined) return null;
  switch (type) {
    case 'string':
      return typeof v === 'string' ? v : JSON.stringify(v);
    case 'long':
      return normalizeLong(v);
    case 'double':
      return normalizeDouble(v);
    case 'boolean':
      if (typeof v === 'boolean') return v;
      throw new Unsupported(`invalid boolean value ${JSON.stringify(v)}`);
    case 'timestamp':
      return normalizeTimestamp(v);
  }
}

export function tableFromQueryResult(records: unknown[], types: QueryTypeBucket[]): LookupTable {
  // Collect distinct types per field. Index ranges are deliberately not used, so the
  // result does not depend on whether the end of a range is inclusive or exclusive.
  const order: string[] = [];
  const fieldTypes = new Map<string, Set<string>>();
  const touch = (name: string) => {
    if (!fieldTypes.has(name)) {
      fieldTypes.set(name, new Set());
      order.push(name);
    }
    return fieldTypes.get(name)!;
  };
  for (const bucket of types ?? []) {
    for (const [name, ft] of Object.entries(bucket.mappings ?? {})) {
      const set = touch(name);
      if (ft && ft.type !== 'undefined') set.add(ft.type);
    }
  }
  const recs = records as Record<string, unknown>[];
  const unmapped = new Set<string>();
  for (const r of recs) {
    for (const name of Object.keys(r ?? {})) {
      if (!fieldTypes.has(name)) unmapped.add(name);
      touch(name);
    }
  }

  const reasons: string[] = [];
  const columns: Column[] = order.map((name): Column => {
    const set = fieldTypes.get(name)!;
    if (!isValidColumnName(name)) reasons.push(`column "${name}" has an invalid name`);
    if (unmapped.has(name)) {
      reasons.push(`column "${name}" has no type information`);
      return { name, type: 'string' };
    }
    if (set.size > 1) {
      reasons.push(`column "${name}" has multiple types (${[...set].sort().join(', ')})`);
      return { name, type: 'string' };
    }
    const t = set.size === 0 ? 'string' : [...set][0];
    if (!SUPPORTED.has(t)) {
      reasons.push(`column "${name}" has unsupported type ${t}`);
      return { name, type: 'string' };
    }
    return { name, type: t as ColumnType };
  });

  const rows: Row[] = [];
  for (const r of recs) {
    const row: Row = {};
    for (const c of columns) {
      // Own properties only: r["__proto__"] or r["constructor"] would otherwise read Object.prototype.
      const raw = r && Object.prototype.hasOwnProperty.call(r, c.name) ? r[c.name] : undefined;
      try {
        setOwn(row, c.name, normalizeCell(c.type, raw));
      } catch (e) {
        if (!(e instanceof Unsupported)) throw e;
        const msg = `column "${c.name}": ${e.message}`;
        if (!reasons.includes(msg)) reasons.push(msg);
        setOwn(row, c.name, typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean' ? raw : null);
      }
    }
    rows.push(row);
  }

  const table: LookupTable = { columns, rows };
  if (reasons.length > 0) table.readOnlyReason = reasons.join('; ');
  return table;
}

const CANONICAL_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function cellJson(type: ColumnType, v: Cell | undefined, name: string): string {
  if (v === null || v === undefined) return 'null';
  switch (type) {
    case 'string':
      return JSON.stringify(String(v));
    case 'long':
      if (typeof v === 'string' && CANONICAL_LONG.test(v) && inInt64(BigInt(v))) return v;
      if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v).toString();
      throw new Error(`Invalid long value in column ${name}`);
    case 'double':
      if (typeof v === 'number' && Number.isFinite(v)) return String(v);
      throw new Error(`Invalid double value in column ${name}`);
    case 'boolean':
      if (typeof v === 'boolean') return v ? 'true' : 'false';
      throw new Error(`Invalid boolean value in column ${name}`);
    case 'timestamp':
      if (typeof v === 'string' && CANONICAL_TS.test(v)) {
        const d = new Date(v);
        if (!Number.isNaN(d.getTime()) && d.toISOString() === v) return JSON.stringify(v);
      }
      throw new Error(`Invalid timestamp value in column ${name}`);
  }
}

export function toJsonl(table: LookupTable): string {
  return table.rows
    .map(
      (row) =>
        '{' +
        table.columns
          .map((c) => `${JSON.stringify(c.name)}:${cellJson(c.type, cellOf(row, c.name), c.name)}`)
          .join(',') +
        '}',
    )
    .join('\n');
}

const DPL_TYPE: Record<ColumnType, (name: string) => string> = {
  string: (n) => `STRING:${n}`,
  long: (n) => `LONG:${n}`,
  double: (n) => `DOUBLE:${n}`,
  boolean: (n) => `BOOLEAN:${n}`,
  timestamp: (n) => `TIMESTAMP('yyyy-MM-ddTHH:mm:ss.SSSZ'):${n}`,
};

/**
 * The only place the DPL parse pattern is built.
 * Verified on the tenant 2026-12-16 with uploadToTestPattern: `JSON{...}(flat=true)` (no export name)
 * works; `JSON{...}(flat=true):name` is rejected ("JSON with 'flat=true' cannot have an export name").
 */
export function buildParsePattern(columns: Column[]): string {
  if (columns.length === 0) throw new Error('Cannot build a parse pattern without columns');
  const members = columns.map((c) => {
    if (!isValidColumnName(c.name)) throw new Error(`Invalid column name: ${c.name}`);
    return DPL_TYPE[c.type](c.name);
  });
  return `JSON{${members.join(', ')}}(flat=true)`;
}

/**
 * A column that is null in every row gets no type mapping from Grail and would disappear.
 * Columns present in the table win; meta columns missing from the table are appended
 * (in meta order) with null in every row.
 */
export function mergeMetaColumns(table: LookupTable, metaColumns: Column[] | undefined): LookupTable {
  if (!metaColumns || metaColumns.length === 0) return table;
  const present = new Set(table.columns.map((c) => c.name));
  const extra = metaColumns.filter((c) => !present.has(c.name));
  if (extra.length === 0) return table;
  return {
    ...table,
    columns: [...table.columns, ...extra.map((c) => ({ ...c }))],
    rows: table.rows.map((r) => {
      const row: Row = { ...r };
      for (const c of extra) row[c.name] = null;
      return row;
    }),
  };
}
