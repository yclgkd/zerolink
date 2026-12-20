import { CHANNEL_TTL_MS, WS_CLOSE_CHANNEL_GONE } from '@zerolink/shared';
import { RSA_TRANSITION_MS } from '@zerolink/shared/pq1';
import { afterEach, expect, it, vi } from 'vitest';
import {
  asUnixMs,
  computeLockProof,
  createChannelRecord,
  createCommitLockParams,
  createMockState,
  env,
  setupRealReceiverKey,
} from '../do/__tests__/helpers/vault-fixtures.ts';
import { CHANNEL_RECORD_KEY, SecretVault, TERMINAL_TOMBSTONE_KEY } from '../do/SecretVault.ts';
import { prepareLock } from './helpers/pq1-worker.ts';
import { createWorkerProtocolHarness } from './helpers/worker-protocol-fixtures.ts';

const deadline = Date.UTC(2030, 1, 1);
const policy = {
  APP_ENV: 'production',
  CRYPTO_CREATE_POLICY: 'pq-only',
  CRYPTO_ACTIVATED_AT: new Date(deadline - RSA_TRANSITION_MS).toISOString(),
  RSA_SUNSET_AT: new Date(deadline).toISOString(),
};
const legacy = {
  ...createChannelRecord(),
  createdAt: asUnixMs(deadline - RSA_TRANSITION_MS - 1),
  expiresAt: asUnixMs(deadline + CHANNEL_TTL_MS.ONE_DAY),
};
const { uuid } = legacy;
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([
  0, 1,
])('enforces D + %i on first access even when the old alarm has not fired', async (offset) => {
  vi.useFakeTimers().setSystemTime(deadline + offset);
  for (const [path, method, body] of [
    ['public', 'GET'],
    ['decrypt_fetch', 'GET'],
    ['file/fetch', 'GET'],
    ['lock_begin', 'POST', { uuid }],
    ['manage/compound_begin', 'POST', { uuid }],
  ] as const) {
    const h = createWorkerProtocolHarness(policy);
    const { snapshot } = h.getVault(uuid);
    snapshot.set(CHANNEL_RECORD_KEY, legacy);
    const response = await h.dispatch(`/api/${path}/${uuid}`, method, body);
    expect(response.status).toBe(404);
    expect(snapshot.get(TERMINAL_TOMBSTONE_KEY)).toMatchObject({ reason: 'expired' });
  }
});

it('caps challenges and alarms, preserves the cutoff through restart and closes sockets', async () => {
  vi.useFakeTimers().setSystemTime(deadline - 1);
  const { state, snapshot, getAlarm } = createMockState(legacy);
  const vault = new SecretVault(state, { ...env, ...policy });
  await vault.alarm();
  expect(getAlarm()).toBe(deadline);
  expect((await vault.beginLockChallenge(uuid)).expiresAt).toBe(deadline);
  expect((await vault.beginCompoundChallenge(uuid)).challenge.expiresAt).toBe(deadline);
  const restarted = new SecretVault(state, { ...env, APP_ENV: 'production' });
  expect((await restarted.getRecord()).expiresAt).toBe(deadline);
  const socket = { send: vi.fn(), close: vi.fn() };
  vi.spyOn(state, 'getWebSockets').mockReturnValue([socket as unknown as WebSocket]);
  vi.setSystemTime(deadline);
  await restarted.alarm();
  expect(socket.close).toHaveBeenCalledWith(WS_CLOSE_CHANNEL_GONE, 'expired');
  expect(snapshot.get(CHANNEL_RECORD_KEY)).toBeUndefined();
  expect(getAlarm()).toBeNull();
});

it('honors earlier expiration and keeps pq1 operational across D', async () => {
  vi.useFakeTimers().setSystemTime(deadline - 1);
  const { state } = createMockState({ ...legacy, expiresAt: asUnixMs(deadline - 1) });
  await expect(new SecretVault(state, { ...env, ...policy }).getRecord()).rejects.toMatchObject({
    code: 'RECORD_NOT_FOUND',
  });
  const { h, commit, request } = await prepareLock();
  Object.assign(h.getVault(request.uuid).vault.env, policy);
  vi.setSystemTime(deadline + 1);
  expect((await commit()).status).toBe(200);
  expect((await h.dispatch(`/api/public/${request.uuid}`, 'GET')).status).toBe(200);
});

it('rejects a lock crossing the cutoff during key validation', async () => {
  await setupRealReceiverKey();
  vi.useFakeTimers().setSystemTime(deadline - 10);
  const { state, snapshot } = createMockState(legacy);
  const vault = new SecretVault(state, { ...env, ...policy });
  const challenge = await vault.beginLockChallenge(uuid);
  const receiver = createCommitLockParams();
  const body = {
    ...receiver,
    uuid,
    lockChallengeId: challenge.id,
    lockProof: await computeLockProof(uuid, challenge, legacy.lockKey),
  };
  const original = crypto.subtle.exportKey.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, 'exportKey').mockImplementationOnce(async (format, key) => {
    vi.setSystemTime(deadline);
    return original(format, key);
  });
  const response = await vault.fetch(
    new Request('https://internal/lock_commit', { method: 'POST', body: JSON.stringify(body) })
  );
  expect(response.status).toBe(404);
  expect(snapshot.get(CHANNEL_RECORD_KEY)).not.toHaveProperty('receiver');
});
