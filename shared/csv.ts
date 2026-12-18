import { cellOf } from './serialize';
import type { Column, LookupTable, Row } from './types';

/**
 * Text that a spreadsheet would run as a formula: it starts with = + - @, tab or carriage return, possibly
 * after apostrophes. On export such text gets one extra leading apostrophe, so Excel and similar tools show
 * it as text; parseCsv removes that apostrophe again, so an export can be imported back unchanged.
 */
const FORMULA_START = /^'*[=+\-@\t\r]/;

/** Undoes the apostrophe toCsv puts before text that looks like a formula. */
function unneutralize(v: string | null): string | null {
  return v !== null && v.startsWith("'") && FORMULA_START.test(v) ? v.slice(1) : v;
}

export interface ParseCsvOptions {
  /**
   * Remove the apostrophe toCsv adds before formula-like text (default true, so an export of this app imports back
   * unchanged). Pass false for files from other tools: there a leading apostrophe is part of the data, and
   * `'-tag` would otherwise lose its first character.
   */
  unneutralize?: boolean;
}

/**
 * RFC 4180 parser. All columns are `string`.
 * An unquoted empty field is null, a quoted empty field ("") is the empty string,
 * so toCsv(parseCsv(x)) keeps the null / '' distinction.
 * Blank lines are skipped when the header has more than one column. In a one-column file a blank line is a
 * row with an empty (null) value, because toCsv writes such a row as a blank line.
 */
export function parseCsv(text: string, options: ParseCsvOptions = {}): { columns: Column[]; rows: Row[] } {
  const undo = options.unneutralize === false ? (v: string | null) => v : unneutralize;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  type Field = string | null;
  const records: Field[][] = [];
  let record: Field[] = [];
  let field = '';
  let quoted = false; // current field was quoted
  let inQuotes = false;
  let i = 0;
  let pending = false; // anything seen since last record end

  const endField = () => {
    record.push(!quoted && field === '' ? null : field);
    field = '';
    quoted = false;
  };
  const endRecord = () => {
    endField();
    records.push(record);
    record = [];
    pending = false;
  };

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
      } else {
        field += ch;
      }
      i++;
      continue;
    }
    pending = true;
    if (ch === '"' && field === '' && !quoted) {
      inQuotes = true;
      quoted = true;
    } else if (ch === ',') {
      endField();
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRecord();
    } else {
      if (quoted) throw new Error('Invalid CSV: unexpected character after closing quote');
      field += ch;
    }
    i++;
  }
  if (inQuotes) throw new Error('Invalid CSV: unterminated quoted field');
  if (pending) endRecord();

  if (records.length === 0) throw new Error('Invalid CSV: no header row');
  const header = records[0].map((h) => undo(h) ?? '');
  if (new Set(header).size !== header.length) throw new Error('Invalid CSV: duplicate column names in header');
  const columns: Column[] = header.map((name) => ({ name, type: 'string' }));
  const rows: Row[] = [];
  records.slice(1).forEach((r, idx) => {
    if (header.length > 1 && r.length === 1 && r[0] === null) return; // blank line
    if (r.length !== header.length) {
      throw new Error(`Invalid CSV: row ${idx + 2} has ${r.length} fields, expected ${header.length}`);
    }
    const row: Row = {};
    header.forEach((h, j) => {
      // defineProperty: a header such as __proto__ must become a plain own key (importCsv refuses it later).
      Object.defineProperty(row, h, { value: undo(r[j]), enumerable: true, writable: true, configurable: true });
    });
    rows.push(row);
  });
  return { columns, rows };
}

function field(v: string | number | boolean | null | undefined, neutralize: boolean): string {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (neutralize && typeof v === 'string' && FORMULA_START.test(s)) s = `'${s}`;
  if (s === '' || /[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * CRLF line endings; null -> empty field, '' -> "". Text in `string` columns that looks like a formula is
 * neutralized (see FORMULA_START). Other types are written as stored: a long is held as a string, and `-5` is a number.
 */
export function toCsv(table: LookupTable): string {
  const lines = [table.columns.map((c) => field(c.name, true)).join(',')];
  for (const r of table.rows) lines.push(table.columns.map((c) => field(cellOf(r, c.name), c.type === 'string')).join(','));
  return lines.join('\r\n') + '\r\n';
}
