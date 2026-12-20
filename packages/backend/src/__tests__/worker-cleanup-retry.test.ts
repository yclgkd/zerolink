import { afterEach, expect, it, vi } from 'vitest';
import {
  asUnixMs,
  createChannelRecord,
  createMockState,
  env,
} from '../do/__tests__/helpers/vault-fixtures.ts';
import {
  CHANNEL_RECORD_KEY,
  LOCK_CHALLENGE_KEY,
  SecretVault,
  TERMINAL_TOMBSTONE_KEY,
} from '../do/SecretVault.ts';
import { cleanupOrphanMultipartChunks } from '../file-cleanup.ts';
import { createMockR2Bucket } from './helpers/r2-fixtures.ts';
import { createMockEnv } from './helpers/worker-fixtures.ts';

const legacy = createChannelRecord();
const key = `files/${legacy.uuid}/upload/final/0000.bin`;
afterEach(() => {
  vi.restoreAllMocks();
});

it('tombstones first and retries failed R2 deletion on a later alarm', async () => {
  const { state, snapshot, getAlarm } = createMockState();
  const bucket = createMockR2Bucket({ [key]: 'chunk' });
  const vault = new SecretVault(state, { ...env, FILE_BUCKET: bucket });
  snapshot.set(CHANNEL_RECORD_KEY, {
    ...legacy,
    state: 'delivered',
    expiresAt: asUnixMs(Date.now() - 1),
    fileRef: { chunks: [{ storageKey: key }] },
  });
  snapshot.set(LOCK_CHALLENGE_KEY, {});
  vi.spyOn(bucket, 'delete').mockRejectedValueOnce(new Error('R2 unavailable'));
  await expect(vault.getRecord()).rejects.toMatchObject({ code: 'RECORD_NOT_FOUND' });
  expect(snapshot.get(TERMINAL_TOMBSTONE_KEY)).toMatchObject({ reason: 'expired' });
  expect(snapshot.has(LOCK_CHALLENGE_KEY)).toBe(false);
  expect(snapshot.has(CHANNEL_RECORD_KEY)).toBe(false);
  expect(await bucket.head(key)).not.toBeNull();
  expect(getAlarm()).toBeGreaterThan(Date.now());
  const restarted = new SecretVault(state, { ...env, FILE_BUCKET: bucket });
  await restarted.alarm(getAlarm() ?? 0);
  await restarted.alarm();
  expect(await bucket.head(key)).toBeNull();
  expect(getAlarm()).toBeNull();
  await expect(restarted.getRecord()).rejects.toMatchObject({ code: 'RECORD_NOT_FOUND' });
  await expect(restarted.beginCreate(legacy.uuid, 'quick')).rejects.toMatchObject({
    code: 'INVALID_TRANSITION',
  });
});

it.each([
  200, 409, 500, 503,
])('does not classify uncertain lookup %i as an orphan', async (status) => {
  const { env: environment } = createMockEnv(
    () => new Response(JSON.stringify({ ok: false, code: 'UNEXPECTED' }), { status })
  );
  await environment.FILE_BUCKET?.put(key, 'chunk');
  const summary = await cleanupOrphanMultipartChunks(environment, Date.now() + 3600000);
  expect(summary.skippedLookupErrorObjects).toBe(1);
  expect(await environment.FILE_BUCKET?.head(key)).not.toBeNull();
});
