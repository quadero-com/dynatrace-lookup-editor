import type { LookupTable } from '../../../../shared/types';
import {
  cellAriaLabel,
  reloadProblem,
  addColumn,
  addRow,
  changedCells,
  cellKey,
  deleteColumn,
  deleteRows,
  dirtyRowIds,
  hasChanges,
  modelFromTable,
  modelToTable,
  renameColumn,
  replaceContents,
  setCell,
} from '../editorModel';

const table: LookupTable = {
  columns: [
    { name: 'ip', type: 'string' },
    { name: 'port', type: 'long' },
  ],
  rows: [
    { ip: 'a', port: '1' },
    { ip: 'b', port: null },
  ],
};

describe('modelFromTable / modelToTable', () => {
  it('assigns stable row ids and round-trips', () => {
    const m = modelFromTable(table);
    expect(m.rows.map((r) => r.id)).toEqual(['r0', 'r1']);
    expect(modelToTable(m)).toEqual({ columns: table.columns, rows: table.rows });
  });

  it('does not share row objects with the source table', () => {
    const m = modelFromTable(table);
    m.rows[0].values.ip = 'changed';
    expect(table.rows[0].ip).toBe('a');
  });
});

describe('row operations', () => {
  it('setCell changes one cell immutably', () => {
    const m = modelFromTable(table);
    const n = setCell(m, 'r1', 'port', '5');
    expect(n.rows[1].values.port).toBe('5');
    expect(m.rows[1].values.port).toBeNull();
    expect(n.rows[0]).toBe(m.rows[0]);
  });

  it('setCell rejects an unknown column', () => {
    expect(() => setCell(modelFromTable(table), 'r0', 'nope', 'x')).toThrow(/nope/);
  });

  it('addRow appends an all-null row with a fresh id', () => {
    const { model, rowId } = addRow(modelFromTable(table));
    expect(rowId).toBe('r2');
    expect(model.rows[2]).toEqual({ id: 'r2', values: { ip: null, port: null } });
    const again = addRow(model);
    expect(again.rowId).toBe('r3');
  });

  it('deleteRows removes by id; ids are never reused', () => {
    const m = deleteRows(modelFromTable(table), ['r0']);
    expect(m.rows.map((r) => r.id)).toEqual(['r1']);
    expect(addRow(m).rowId).toBe('r2');
  });
});

describe('column operations', () => {
  it('addColumn appends a column with null values', () => {
    const m = addColumn(modelFromTable(table), 'active', 'boolean');
    expect(m.columns[2]).toEqual({ name: 'active', type: 'boolean' });
    expect(m.rows.every((r) => r.values.active === null)).toBe(true);
  });

  it('addColumn rejects invalid and duplicate names', () => {
    const m = modelFromTable(table);
    expect(() => addColumn(m, '1bad', 'string')).toThrow(/Invalid column name/);
    expect(() => addColumn(m, 'ip', 'string')).toThrow(/already exists/);
  });

  it('renameColumn moves values and keeps position and type', () => {
    const m = renameColumn(modelFromTable(table), 'port', 'dst_port');
    expect(m.columns).toEqual([
      { name: 'ip', type: 'string' },
      { name: 'dst_port', type: 'long' },
    ]);
    expect(m.rows[0].values).toEqual({ ip: 'a', dst_port: '1' });
  });

  it('renameColumn validates the new name', () => {
    const m = modelFromTable(table);
    expect(() => renameColumn(m, 'port', 'ip')).toThrow(/already exists/);
    expect(() => renameColumn(m, 'port', 'a-b')).toThrow(/Invalid column name/);
    expect(() => renameColumn(m, 'zz', 'x')).toThrow(/zz/);
    expect(renameColumn(m, 'port', 'port')).toBe(m);
  });

  it('deleteColumn removes the column and its values, but never the last one', () => {
    const m = deleteColumn(modelFromTable(table), 'port');
    expect(m.columns).toEqual([{ name: 'ip', type: 'string' }]);
    expect(m.rows[0].values).toEqual({ ip: 'a' });
    expect(() => deleteColumn(m, 'ip')).toThrow(/last column/);
  });
});

describe('dirty tracking', () => {
  it('no changes on a fresh model', () => {
    const m = modelFromTable(table);
    expect(hasChanges(m, m)).toBe(false);
    expect(dirtyRowIds(m, m).size).toBe(0);
  });

  it('marks changed cells and rows', () => {
    const base = modelFromTable(table);
    const m = setCell(base, 'r0', 'port', '2');
    expect(changedCells(base, m)).toEqual(new Set([cellKey('r0', 'port')]));
    expect(dirtyRowIds(base, m)).toEqual(new Set(['r0']));
    expect(hasChanges(base, m)).toBe(true);
  });

  it('setting a cell back to its original value is not a change', () => {
    const base = modelFromTable(table);
    const m = setCell(setCell(base, 'r0', 'port', '2'), 'r0', 'port', '1');
    expect(hasChanges(base, m)).toBe(false);
  });

  it('new rows are dirty with every cell changed', () => {
    const base = modelFromTable(table);
    const { model } = addRow(base);
    expect(dirtyRowIds(base, model)).toEqual(new Set(['r2']));
    expect(changedCells(base, model)).toEqual(new Set([cellKey('r2', 'ip'), cellKey('r2', 'port')]));
  });

  it('deleted rows count as a change', () => {
    const base = modelFromTable(table);
    expect(hasChanges(base, deleteRows(base, ['r1']))).toBe(true);
  });

  it('column changes count as a change; cells of a new or renamed column are marked', () => {
    const base = modelFromTable(table);
    const renamed = renameColumn(base, 'port', 'p');
    expect(hasChanges(base, renamed)).toBe(true);
    expect(changedCells(base, renamed).has(cellKey('r0', 'p'))).toBe(true);
    expect(hasChanges(base, deleteColumn(base, 'port'))).toBe(true);
  });

  it('a column type change counts as a change', () => {
    const base = modelFromTable(table);
    const other = modelFromTable({ ...table, columns: [table.columns[0], { name: 'port', type: 'string' }] });
    expect(hasChanges(base, other)).toBe(true);
  });
});

describe('replaceContents', () => {
  it('replaces columns and rows with fresh ids so every cell counts as changed', () => {
    const base = modelFromTable(table);
    const m = replaceContents(base, { columns: [{ name: 'x', type: 'string' }], rows: [{ x: '1' }, { x: '2' }] });
    expect(m.columns).toEqual([{ name: 'x', type: 'string' }]);
    expect(m.rows.map((r) => r.id)).toEqual(['r2', 'r3']);
    expect(m.nextId).toBe(4);
    expect(hasChanges(base, m)).toBe(true);
    expect(changedCells(base, m).size).toBe(2);
  });
});

describe('cellAriaLabel', () => {
  it('uses the visible row number and marks changed cells', () => {
    expect(cellAriaLabel('ip', 12, false)).toBe('ip, row 12');
    expect(cellAriaLabel('ip', 3, true)).toBe('ip, row 3, changed');
    expect(cellAriaLabel('ip', undefined, false)).toBe('ip, row ?');
  });
});

describe('reloadProblem', () => {
  it('is null while loading and after a successful load', () => {
    expect(reloadProblem({ state: 'loading' }, '/lookups/a')).toBeNull();
    expect(reloadProblem({ state: 'done', result: { status: 'ok' } }, '/lookups/a')).toBeNull();
  });
  it('reports a deleted lookup, an uneditable path and a failed load', () => {
    expect(reloadProblem({ state: 'done', result: { status: 'missing' } }, '/lookups/a')).toMatchObject({
      variant: 'warning',
      title: 'Lookup not found',
    });
    expect(reloadProblem({ state: 'done', result: { status: 'invalid' } }, '/lookups/a')?.title).toMatch(/cannot be edited/);
    expect(reloadProblem({ state: 'error', message: 'boom' }, '/lookups/a')).toEqual({
      variant: 'critical',
      title: 'The lookup could not be reloaded',
      message: 'boom',
    });
  });
});
