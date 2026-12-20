import { expect, it } from 'vitest';
import { channel, prepareLock, uuid } from './helpers/pq1-worker.ts';
import { asCallerHeaders } from './helpers/worker-protocol-fixtures.ts';

it('keeps expected rejections inside the DO concurrency gate and preserves the caller bucket', async () => {
  const { h, commit, request } = await prepareLock();
  const { state } = h.getVault(uuid);
  let resets = 0;
  state.blockConcurrencyWhile = async <T>(callback: () => Promise<T>) => {
    try {
      return await callback();
    } catch {
      resets++;
      throw new Error('Durable Object reset');
    }
  };
  expect(
    (await h.dispatch(`/api/lock_begin/${uuid}`, 'POST', { uuid }, asCallerHeaders())).status
  ).toBe(409);
  for (let attempt = 0; attempt < 5; attempt++) {
    expect((await commit({ ...request, lockProof: '0'.repeat(64) })).status).toBe(403);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const limited = await commit();
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
  }
  expect(resets).toBe(0);
  expect(
    (await h.dispatch(`/api/manage/compound_begin/${uuid}`, 'POST', channel, asCallerHeaders()))
      .status
  ).toBe(200);
});
