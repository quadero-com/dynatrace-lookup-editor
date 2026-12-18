const queryExecute = jest.fn();
const queryPoll = jest.fn();
const queryCancel = jest.fn();

jest.mock('@dynatrace-sdk/client-query', () => ({
  isClientRequestError: () => false,
  queryExecutionClient: {
    queryExecute: (...a: unknown[]) => queryExecute(...a),
    queryPoll: (...a: unknown[]) => queryPoll(...a),
    queryCancel: (...a: unknown[]) => queryCancel(...a),
  },
}));

import { QUERY_TIMEOUT_MS, runQuery } from '../query';

describe('runQuery', () => {
  afterEach(() => jest.restoreAllMocks());

  it('gives up on a query that keeps running, and cancels it', async () => {
    queryExecute.mockResolvedValue({ state: 'RUNNING', requestToken: 'tok' });
    queryCancel.mockResolvedValue({});
    const start = Date.now();
    // The clock jumps past the deadline after the first read.
    jest.spyOn(Date, 'now').mockReturnValueOnce(start).mockReturnValue(start + QUERY_TIMEOUT_MS + 1);
    await expect(runQuery('fetch dt.system.files')).rejects.toThrow(/did not finish within/);
    expect(queryCancel).toHaveBeenCalledWith({ requestToken: 'tok' });
    expect(queryPoll).not.toHaveBeenCalled();
  });

  it('still fails with the timeout when the cancel call fails', async () => {
    queryExecute.mockResolvedValue({ state: 'RUNNING', requestToken: 'tok' });
    queryCancel.mockRejectedValue(new Error('no'));
    const start = Date.now();
    jest.spyOn(Date, 'now').mockReturnValueOnce(start).mockReturnValue(start + QUERY_TIMEOUT_MS + 1);
    await expect(runQuery('x')).rejects.toThrow(/did not finish within/);
  });

  it('returns the records of a finished query', async () => {
    queryExecute.mockResolvedValue({ state: 'SUCCEEDED', result: { records: [{ a: 1 }], types: [] } });
    await expect(runQuery('x')).resolves.toEqual({ records: [{ a: 1 }], types: [], notifications: [] });
  });
});
