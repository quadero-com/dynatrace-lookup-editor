import { parseCsv, type ParseCsvOptions } from '../../../shared/csv';
import { isValidColumnName } from '../../../shared/serialize';
import type { Column, LookupTable, Row } from '../../../shared/types';
import { validateCell } from '../../../shared/validate';

const MAX_LISTED = 10;

/** Larger files could never be saved (the save limit is about 4.5 MB) and would only freeze the tab. */
export const MAX_IMPORT_BYTES = 10_000_000;

/**
 * Reads a chosen CSV file as UTF-8 text; refuses files over MAX_IMPORT_BYTES before reading them.
 * Other encodings (for example Windows-1252 from Excel) are refused instead of importing replacement characters.
 */
export async function readCsvFile(file: Pick<File, 'size' | 'arrayBuffer'>): Promise<string> {
  if (file.size > MAX_IMPORT_BYTES) {
    const mb = (n: number) => (n / 1_000_000).toFixed(1);
    throw new Error(`The file is too large to import (${mb(file.size)} MB, limit ${mb(MAX_IMPORT_BYTES)} MB)`);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
  } catch {
    throw new Error('The file is not valid UTF-8 text. Save it as "CSV UTF-8" and try again.');
  }
}

/**
 * Turns CSV text into a table that replaces the current contents. Columns are `string`, except
 * columns whose name matches an existing column: they keep the existing type and their values are
 * validated and normalized with validateCell. Empty unquoted fields stay null. Throws on any problem.
 * `options.unneutralize` is passed on to parseCsv (default true, matching this app's own exports).
 */
export function importCsv(text: string, existing: Column[], options: ParseCsvOptions = {}): LookupTable {
  const parsed = parseCsv(text, options);
  if (parsed.columns.length === 0) throw new Error('The CSV has no columns');
  for (const c of parsed.columns) {
    if (!isValidColumnName(c.name)) throw new Error(`Invalid column name "${c.name}" in the CSV header`);
  }
  const types = new Map(existing.map((c) => [c.name, c.type]));
  const columns: Column[] = parsed.columns.map((c) => ({ name: c.name, type: types.get(c.name) ?? 'string' }));

  const problems: string[] = [];
  const rows: Row[] = parsed.rows.map((raw, i) => {
    const row: Row = {};
    for (const c of columns) {
      const v = raw[c.name];
      if (v === null || v === undefined || c.type === 'string') {
        row[c.name] = v ?? null;
        continue;
      }
      const res = validateCell(c.type, String(v));
      if (res.ok) {
        row[c.name] = res.value;
      } else {
        // +2: 1-based and the header line
        problems.push(`row ${i + 2}, column ${c.name}: ${res.error}`);
        row[c.name] = null;
      }
    }
    return row;
  });
  if (problems.length > 0) {
    const more = problems.length > MAX_LISTED ? ` (and ${problems.length - MAX_LISTED} more)` : '';
    throw new Error(`The CSV does not match the column types: ${problems.slice(0, MAX_LISTED).join('; ')}${more}`);
  }
  return { columns, rows };
}
