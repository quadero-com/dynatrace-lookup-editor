import { isClientRequestError, queryExecutionClient } from '@dynatrace-sdk/client-query';
import type { ResultNotification } from './complete';
import type { QueryTypeBucket } from './types';

const POLL_INTERVAL_MS = 500;
/** App functions are cut off after about two minutes; a query that runs longer than this fails with a clear message. */
export const QUERY_TIMEOUT_MS = 90_000;
export const MAX_RESULT_RECORDS = 1_000_000;

export interface FileInfo {
  path: string;
  displayName: string | null;
  description: string | null;
  lookupField: string | null;
  records: number | null;
}

export interface QueryOutput {
  records: unknown[];
  types: QueryTypeBucket[];
  notifications: ResultNotification[];
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs a DQL query to completion (polling), with a large maxResultRecords. Used by the app functions and the UI. */
export async function runQuery(dql: string): Promise<QueryOutput> {
  let res: {
    state: string;
    requestToken?: string;
    result?: { records: unknown[]; types: QueryTypeBucket[]; metadata?: { grail?: { notifications?: ResultNotification[] } } };
  } = await queryExecutionClient.queryExecute({ body: { query: dql, maxResultRecords: MAX_RESULT_RECORDS } });
  const deadline = Date.now() + QUERY_TIMEOUT_MS;
  while (res.state === 'NOT_STARTED' || res.state === 'RUNNING') {
    if (!res.requestToken) throw new Error('Query is running but no request token was returned');
    if (Date.now() >= deadline) {
      try {
        await queryExecutionClient.queryCancel({ requestToken: res.requestToken });
      } catch {
        // best effort: the timeout below is what matters
      }
      throw new Error(`Query did not finish within ${QUERY_TIMEOUT_MS / 1000} seconds`);
    }
    await sleep(POLL_INTERVAL_MS);
    const polled = await queryExecutionClient.queryPoll({ requestToken: res.requestToken });
    res = { requestToken: res.requestToken, ...polled };
  }
  if (res.state !== 'SUCCEEDED') throw new Error(`Query did not succeed (state ${res.state})`);
  return {
    records: res.result?.records ?? [],
    types: res.result?.types ?? [],
    notifications: res.result?.metadata?.grail?.notifications ?? [],
  };
}

/** True for the 400 Grail returns when `load` names a file that does not exist. */
export function isUnknownFileError(e: unknown): boolean {
  if (!isClientRequestError(e) || e.response.status !== 400) return false;
  const body = e.body as { error?: { message?: string; details?: { errorType?: string } } } | undefined;
  return body?.error?.message === 'UNKNOWN_TABULAR_FILE' || body?.error?.details?.errorType === 'UNKNOWN_TABULAR_FILE';
}

/** True when Grail refuses `load` because the user may not read that file (IAM policy). */
export function isNoFilePermissionError(e: unknown): boolean {
  if (!isClientRequestError(e)) return false;
  const body = e.body as { error?: { message?: string; details?: { errorType?: string } } } | undefined;
  const marker = 'NO_PERMISSIONS_FOR_TABULAR_FILE';
  return body?.error?.message === marker || body?.error?.details?.errorType === marker;
}

/** Maps a `fetch dt.system.files` record; `records` (long) arrives as a string. */
export function fileInfoFromRecord(r: Record<string, unknown>): FileInfo {
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  const n = r.records === null || r.records === undefined || r.records === '' ? NaN : Number(r.records);
  return {
    path: String(r.name),
    displayName: str(r.display_name),
    description: str(r.description),
    lookupField: str(r.lookup_field),
    records: Number.isFinite(n) ? n : null,
  };
}
