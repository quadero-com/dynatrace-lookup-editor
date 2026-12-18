import { isValidColumnName } from '../../../shared/serialize';
import type { Cell, Column, ColumnType, LookupTable, Row } from '../../../shared/types';

/** A table row with an id that stays stable across edits (row index changes on delete). */
export interface EditorRow {
  id: string;
  values: Row;
}

export interface EditorModel {
  columns: Column[];
  rows: EditorRow[];
  nextId: number;
}

export const cellKey = (rowId: string, column: string): string => `${rowId}\u0000${column}`;

export function modelFromTable(table: LookupTable): EditorModel {
  return {
    columns: table.columns.map((c) => ({ ...c })),
    rows: table.rows.map((r, i) => ({ id: `r${i}`, values: { ...r } })),
    nextId: table.rows.length,
  };
}

export function modelToTable(m: EditorModel): LookupTable {
  return { columns: m.columns.map((c) => ({ ...c })), rows: m.rows.map((r) => ({ ...r.values })) };
}

function assertColumn(m: EditorModel, name: string): void {
  if (!m.columns.some((c) => c.name === name)) throw new Error(`Unknown column "${name}"`);
}

function assertNewName(m: EditorModel, name: string): void {
  if (!isValidColumnName(name)) {
    throw new Error(`Invalid column name "${name}": use letters, digits, _ and ., starting with a letter or _`);
  }
  if (m.columns.some((c) => c.name === name)) throw new Error(`A column "${name}" already exists`);
}

export function setCell(m: EditorModel, rowId: string, column: string, value: Cell): EditorModel {
  assertColumn(m, column);
  return {
    ...m,
    rows: m.rows.map((r) => (r.id === rowId ? { id: r.id, values: { ...r.values, [column]: value } } : r)),
  };
}

export function addRow(m: EditorModel): { model: EditorModel; rowId: string } {
  const rowId = `r${m.nextId}`;
  const values: Row = {};
  for (const c of m.columns) values[c.name] = null;
  return { model: { ...m, rows: [...m.rows, { id: rowId, values }], nextId: m.nextId + 1 }, rowId };
}

export function deleteRows(m: EditorModel, ids: Iterable<string>): EditorModel {
  const drop = new Set(ids);
  return { ...m, rows: m.rows.filter((r) => !drop.has(r.id)) };
}

export function addColumn(m: EditorModel, name: string, type: ColumnType): EditorModel {
  assertNewName(m, name);
  return {
    ...m,
    columns: [...m.columns, { name, type }],
    rows: m.rows.map((r) => ({ id: r.id, values: { ...r.values, [name]: null } })),
  };
}

export function renameColumn(m: EditorModel, from: string, to: string): EditorModel {
  assertColumn(m, from);
  if (from === to) return m;
  assertNewName(m, to);
  return {
    ...m,
    columns: m.columns.map((c) => (c.name === from ? { ...c, name: to } : c)),
    rows: m.rows.map((r) => {
      const values: Row = {};
      for (const [k, v] of Object.entries(r.values)) values[k === from ? to : k] = v;
      return { id: r.id, values };
    }),
  };
}

export function deleteColumn(m: EditorModel, name: string): EditorModel {
  assertColumn(m, name);
  if (m.columns.length === 1) throw new Error('The last column cannot be deleted');
  return {
    ...m,
    columns: m.columns.filter((c) => c.name !== name),
    rows: m.rows.map((r) => {
      const values = { ...r.values };
      delete values[name];
      return { id: r.id, values };
    }),
  };
}

/** Keys (cellKey) of cells whose value differs from the baseline, including all cells of new rows and new columns. */
export function changedCells(baseline: EditorModel, m: EditorModel): Set<string> {
  const base = new Map(baseline.rows.map((r) => [r.id, r.values]));
  const baseTypes = new Map(baseline.columns.map((c) => [c.name, c.type]));
  const out = new Set<string>();
  for (const r of m.rows) {
    const orig = base.get(r.id);
    for (const c of m.columns) {
      const same = orig !== undefined && baseTypes.get(c.name) === c.type && c.name in orig && orig[c.name] === r.values[c.name];
      if (!same) out.add(cellKey(r.id, c.name));
    }
  }
  return out;
}

export function dirtyRowIds(baseline: EditorModel, m: EditorModel): Set<string> {
  const out = new Set<string>();
  for (const key of changedCells(baseline, m)) out.add(key.slice(0, key.indexOf('\u0000')));
  return out;
}

export function hasChanges(baseline: EditorModel, m: EditorModel): boolean {
  if (baseline.columns.length !== m.columns.length) return true;
  if (baseline.columns.some((c, i) => c.name !== m.columns[i].name || c.type !== m.columns[i].type)) return true;
  if (baseline.rows.length !== m.rows.length) return true;
  const ids = new Set(m.rows.map((r) => r.id));
  if (baseline.rows.some((r) => !ids.has(r.id))) return true;
  return changedCells(baseline, m).size > 0;
}

/** Replaces all columns and rows (CSV import). Rows get fresh ids, so every cell counts as changed. */
export function replaceContents(m: EditorModel, table: LookupTable): EditorModel {
  return {
    columns: table.columns.map((c) => ({ ...c })),
    rows: table.rows.map((r, i) => ({ id: `r${m.nextId + i}`, values: { ...r } })),
    nextId: m.nextId + table.rows.length,
  };
}

/** Screen reader label of a grid cell: the visible row number, not the internal row id. */
export function cellAriaLabel(column: string, rowNumber: number | undefined, changed: boolean): string {
  return `${column}, row ${rowNumber ?? '?'}${changed ? ', changed' : ''}`;
}

/** A load result as the editor sees it (see useLookup). */
export type ReloadState =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'done'; result: { status: string } };

export interface ReloadProblem {
  variant: 'critical' | 'warning';
  title: string;
  message: string;
}

/**
 * What to tell the user when a (re)load did not produce a lookup while edits are open: the lookup is gone,
 * no longer editable, or the load failed. Null while loading or when the load worked.
 */
export function reloadProblem(load: ReloadState, path: string): ReloadProblem | null {
  if (load.state === 'error') {
    return { variant: 'critical', title: 'The lookup could not be reloaded', message: load.message };
  }
  if (load.state !== 'done') return null;
  if (load.result.status === 'missing') {
    return {
      variant: 'warning',
      title: 'Lookup not found',
      message: `No lookup exists at ${path} anymore; it was deleted by someone else. Your changes are still here: export them as CSV to keep them.`,
    };
  }
  if (load.result.status === 'invalid') {
    return { variant: 'warning', title: 'This path cannot be edited', message: `${path} is not an editable lookup path.` };
  }
  return null;
}
