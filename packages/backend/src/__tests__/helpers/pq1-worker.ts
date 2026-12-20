import { CHANNEL_TTL_MS, CRYPTO_SUITE } from '@zerolink/shared';
import { Pq1LockBeginResponseSchema, pq1LockProof } from '@zerolink/shared/pq1';
import { expect } from 'vitest';
import vectors from '../../../../../protocol-fixtures/pq1.json';
import {
  asCallerHeaders,
  createWorkerProtocolHarness,
  getCookieHeader,
} from './worker-protocol-fixtures.ts';

export const cryptoSuite = CRYPTO_SUITE.PQ1;
export const { uuid, lockKey, receiverPubFpr } = vectors.text.lock;
export const channel = { uuid, cryptoSuite };

export async function prepareLock(
  admin: object = { adminMode: 'password', softkeyPubJwk: vectors.softkeyPubJwk },
  securityProfile = 'quick'
) {
  const h = createWorkerProtocolHarness();
  const timestamp = Date.now();
  const begin = await h.dispatch(`/api/pq1/create_begin/${uuid}`, 'POST', {
    ...channel,
    timestamp,
    securityProfile,
    ttl: CHANNEL_TTL_MS.ONE_DAY,
  });
  expect(begin.status).toBe(200);
  const finish = await h.dispatch(`/api/create_finish/${uuid}`, 'POST', {
    ...channel,
    timestamp,
    ...admin,
    lockKeyB64u: lockKey,
  });
  expect(finish.status).toBe(200);
  const response = await h.dispatch(`/api/lock_begin/${uuid}`, 'POST', channel, asCallerHeaders());
  const { lockChallenge: c } = Pq1LockBeginResponseSchema.parse(await response.json());
  const headers = asCallerHeaders(getCookieHeader(response, 'zl-lock-commit'));
  const lockProof = await pq1LockProof(lockKey, {
    uuid,
    receiverPubFpr,
    lockChallenge: c.challenge,
    lockChallengeId: c.id,
  });
  const request = {
    ...channel,
    lockProof,
    lockChallengeId: c.id,
    receiverPubFpr,
    receiverPubRaw: vectors.text.receiverPubRaw,
    lockedAt: Date.now(),
  };
  const commit = (data: object = request, caller = headers) =>
    h.dispatch(`/api/lock_commit/${uuid}`, 'POST', data, caller);
  return { h, commit, request };
}
