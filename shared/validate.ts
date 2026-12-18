import { cellOf, normalizeLong, normalizeTimestamp } from './serialize';
import type { Cell, ColumnType, LookupMeta, Row } from './types';

export const MAX_DISPLAY_NAME = 200;
export const MAX_DESCRIPTION = 1000;

/** Problem with the display name or description of a save request, or null. */
export function descriptiveProblem(meta: Pick<LookupMeta, 'displayName' | 'description'>): string | null {
  if (meta.displayName !== undefined && typeof meta.displayName !== 'string') return 'Malformed save request';
  if (meta.description !== undefined && typeof meta.description !== 'string') return 'Malformed save request';
  if ((meta.displayName?.length ?? 0) > MAX_DISPLAY_NAME) return `The display name can have at most ${MAX_DISPLAY_NAME} characters`;
  if ((meta.description?.length ?? 0) > MAX_DESCRIPTION) return `The description can have at most ${MAX_DESCRIPTION} characters`;
  return null;
}

type CellResult = { ok: true; value: Cell } | { ok: false; error: string };

// Unambiguous: no two quantifiers can match the same digits, so a failing match stays linear.
// eslint-disable-next-line security/detect-unsafe-regex -- star height 2 by the heuristic, but linear (see above)
const DOUBLE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Validates and normalizes text typed in a cell. Output is always accepted by toJsonl.
 * - '' is only valid for string columns; null is set through a separate UI action.
 * - long: surrounding whitespace is trimmed, then normalized (+5 -> 5, 007 -> 7, -0 -> 0); int64 range enforced.
 * - timestamp: normalized to canonical YYYY-MM-DDTHH:mm:ss.SSSZ (UTC).
 * - string: kept verbatim.
 */
export function validateCell(type: ColumnType, raw: string): CellResult {
  if (type === 'string') return { ok: true, value: raw };
  const text = raw.trim();
  if (text === '') return { ok: false, error: 'Value is required (use "set to null" for an empty cell)' };
  try {
    switch (type) {
      case 'long':
        return { ok: true, value: normalizeLong(text) };
      case 'double': {
        const n = DOUBLE.test(text) ? Number(text) : NaN;
        if (!Number.isFinite(n)) return { ok: false, error: `Invalid number "${text}" (use . as decimal separator)` };
        return { ok: true, value: n };
      }
      case 'boolean': {
        const l = text.toLowerCase();
        if (l === 'true') return { ok: true, value: true };
        if (l === 'false') return { ok: true, value: false };
        return { ok: false, error: 'Boolean must be true or false' };
      }
      case 'timestamp':
        return { ok: true, value: normalizeTimestamp(text) };
    }
  } catch (e) {
    return { ok: false, error: msg(e) };
  }
}

/** 0-based indexes of every row whose key was already seen earlier; every null/missing key is reported. */
export function duplicateKeys(rows: Row[], lookupField: string): number[] {
  const seen = new Set<string>();
  const out: number[] = [];
  rows.forEach((r, i) => {
    const v = cellOf(r, lookupField);
    if (v === null || v === undefined) {
      out.push(i);
      return;
    }
    const k = `${typeof v}:${String(v)}`;
    if (seen.has(k)) out.push(i);
    else seen.add(k);
  });
  return out;
}
