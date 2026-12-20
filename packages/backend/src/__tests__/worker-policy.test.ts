import { CHANNEL_TTL_MS } from '@zerolink/shared';
import { RSA_TRANSITION_MS } from '@zerolink/shared/pq1';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLockKey } from '../do/__tests__/helpers/vault-fixtures.ts';
import { CHANNEL_RECORD_KEY } from '../do/SecretVault.ts';
import { VALID_UUID as uuid, VALID_ATTESTATION } from './helpers/worker-fixtures.ts';
import { createWorkerProtocolHarness } from './helpers/worker-protocol-fixtures.ts';

const activation = Date.UTC(2030, 1, 1);
const deadline = activation + RSA_TRANSITION_MS;
const official = {
  APP_ENV: 'production',
  CRYPTO_CREATE_POLICY: 'pq-only',
  CRYPTO_ACTIVATED_AT: new Date(activation).toISOString(),
  RSA_SUNSET_AT: new Date(deadline).toISOString(),
};
const begin = {
  uuid,
  timestamp: activation - 1,
  securityProfile: 'quick',
  ttl: CHANNEL_TTL_MS.ONE_DAY,
};
const finish = {
  uuid,
  timestamp: activation - 1,
  adminMode: 'password',
  lockKeyB64u: createLockKey(),
  softkeyPubJwk: { kty: 'EC', crv: 'P-256', x: 'test', y: 'test', ext: true, key_ops: ['verify'] },
};
const beginUrl = `/api/create_begin/${uuid}`;
const finishUrl = `/api/create_finish/${uuid}`;

afterEach(() => {
  vi.useRealTimers();
});

describe('Worker creation policy', () => {
  it('serves uncached trusted policy and fails closed without a valid release record', async () => {
    const { dispatch, env } = createWorkerProtocolHarness(official);
    vi.useFakeTimers();
    for (const offset of [-1, 0, 1]) {
      vi.setSystemTime(activation + offset);
      const response = await dispatch('/api/crypto_policy', 'GET');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({
        ok: true,
        serverTime: Date.now(),
        createPolicy: offset < 0 ? 'rsa-only' : 'pq-only',
        rsaSunsetAt: offset < 0 ? null : deadline,
      });
    }
    env.RSA_SUNSET_AT = new Date(deadline + 1).toISOString();
    expect((await dispatch('/api/crypto_policy', 'GET')).status).toBe(503);
    expect((await dispatch(beginUrl, 'POST', begin)).status).toBe(503);
    expect((await dispatch('/api/crypto_policy', 'POST')).status).toBe(405);
  });

  it.each([
    'quick',
    'secure',
  ])('rejects crossing T0 for %s without finalizing a placeholder', async (securityProfile) => {
    const { dispatch, getVault } = createWorkerProtocolHarness(official);
    vi.useFakeTimers().setSystemTime(activation - 1);
    expect((await dispatch(beginUrl, 'POST', { ...begin, securityProfile })).status).toBe(200);
    vi.setSystemTime(activation);
    const result = await dispatch(
      finishUrl,
      'POST',
      securityProfile === 'quick'
        ? finish
        : {
            uuid,
            adminMode: 'webauthn',
            timestamp: Date.now(),
            lockKeyB64u: finish.lockKeyB64u,
            attestation: VALID_ATTESTATION,
          }
    );
    expect(result.status).toBe(403);
    expect(await result.json()).toEqual({ ok: false, code: 'CRYPTO_CREATE_FORBIDDEN' });
    expect(getVault(uuid).snapshot.get(CHANNEL_RECORD_KEY)).toBeUndefined();
    expect((await dispatch(beginUrl, 'POST', begin)).status).toBe(403);
  });

  it('keeps a completed channel accessible at activation and rejects new RSA begins', async () => {
    vi.useFakeTimers().setSystemTime(activation - 1);
    const { dispatch } = createWorkerProtocolHarness(official);
    expect((await dispatch(beginUrl, 'POST', begin)).status).toBe(200);
    expect((await dispatch(finishUrl, 'POST', finish)).status).toBe(200);
    vi.setSystemTime(activation + 1);
    expect((await dispatch(`/api/public/${uuid}`, 'GET')).status).toBe(200);
    expect((await dispatch(beginUrl, 'POST', begin)).status).toBe(403);
  });
});
