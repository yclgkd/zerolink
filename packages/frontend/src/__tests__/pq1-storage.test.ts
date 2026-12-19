// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { CRYPTO_SUITE, encodeBase64Url } from '@zerolink/shared';
import { LegacyLocalKeySchema, Pq1LocalKeySchema } from '@zerolink/shared/pq1';
import { afterEach, describe, expect, it, vi } from 'vitest';
import old from '../../../../protocol-fixtures/rsa-v0.8.0.json';
import { createIndexedDbReceiverKeyStorage, createPq1ReceiverKeyStorage } from '../crypto/storage';

const legacy = LegacyLocalKeySchema.parse(old.envelope);
const { uuid, receiverPubFpr, senderAuthFpr } = legacy;
const bytes = (length: number) => encodeBase64Url(new Uint8Array(length));
const pending = Pq1LocalKeySchema.parse({
  uuid,
  receiverPubFpr,
  senderAuthFpr,
  cryptoSuite: CRYPTO_SUITE.PQ1,
  updatedAt: 10,
  state: 'pending',
  wrappedSeed: {
    format: 'raw-seed-v1',
    iv: bytes(12),
    encryptedSeed: bytes(48),
    kdf: { kdfType: 'argon2id', version: 19, m: 65536, t: 3, p: 1, salt: bytes(16) },
  },
});
const other = Pq1LocalKeySchema.parse({ ...pending, receiverPubFpr: '1'.repeat(64) });
function open(name: string) {
  const options = { dbName: `pq1-${name}` };
  return {
    ...createIndexedDbReceiverKeyStorage(options),
    pq1: createPq1ReceiverKeyStorage(options),
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('transactional pq1 storage', () => {
  it('allows one of two tabs to reserve a UUID and prevents legacy writes or cleanup', async () => {
    const first = open('race');
    const second = open('race');
    const results = await Promise.allSettled([
      first.pq1.reserve(pending),
      second.pq1.reserve(other),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const winner = results[0]?.status === 'fulfilled' ? pending : other;
    expect(await second.pq1.load(uuid)).toEqual(winner);
    await expect(first.load(uuid)).rejects.toMatchObject({ code: 'KEY_STORAGE_ERROR' });
    await expect(first.save(legacy)).rejects.toMatchObject({ code: 'KEY_STORAGE_ERROR' });
    await expect(first.remove(uuid)).rejects.toMatchObject({ code: 'KEY_STORAGE_ERROR' });
    expect(await first.pq1.load(uuid)).toEqual(winner);
  });

  it('cannot replace or reinterpret a v0.8.0 PKCS#8 envelope', async () => {
    const store = open('rsa');
    await store.save(legacy);
    await expect(store.pq1.reserve(pending)).rejects.toMatchObject({ code: 'KEY_STORAGE_ERROR' });
    await expect(store.pq1.load(uuid)).rejects.toMatchObject({ code: 'KEY_STORAGE_ERROR' });
    expect(await store.load(uuid)).toEqual(legacy);
  });

  it('checks ownership and state in the same transaction as cleanup or confirmation', async () => {
    const { pq1 } = open('confirm');
    await pq1.reserve(pending);
    expect(await pq1.discardPending(other)).toBe(false);
    expect(await pq1.confirm(other)).toBe(false);
    expect(await pq1.confirm(pending)).toBe(true);
    expect(await pq1.confirm(pending)).toBe(true);
    expect(await pq1.discardPending(pending)).toBe(false);
    await expect(pq1.reserve(other)).rejects.toThrow();
    expect(await open('confirm').pq1.load(uuid)).toEqual({ ...pending, state: 'confirmed' });
  });

  it('refuses stale callbacks after a reservation is replaced', async () => {
    const { pq1 } = open('replace');
    await pq1.reserve(pending);
    expect(await pq1.discardPending(pending)).toBe(true);
    await pq1.reserve(other);
    expect(await pq1.confirm(pending)).toBe(false);
    expect(await pq1.discardPending(pending)).toBe(false);
    expect(await pq1.load(uuid)).toEqual(other);
  });

  it('rejects a late transaction abort even after add succeeds', async () => {
    const { pq1 } = open('abort');
    const add = IDBObjectStore.prototype.add;
    vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementationOnce(function (
      this: IDBObjectStore,
      value
    ) {
      const request = add.call(this, value);
      request.addEventListener('success', () => this.transaction.abort());
      return request;
    });
    await expect(pq1.reserve(pending)).rejects.toMatchObject({ code: 'KEY_STORAGE_ERROR' });
    expect(await pq1.load(uuid)).toBeNull();
    await pq1.checkWritable();
    await pq1.reserve(pending);
  });

  it('rechecks storage availability without deleting recoverable records', async () => {
    const { pq1 } = open('access');
    await pq1.reserve(pending);
    vi.stubGlobal('indexedDB', undefined);
    await expect(pq1.checkWritable()).rejects.toMatchObject({ code: 'KEY_STORAGE_ERROR' });
    vi.unstubAllGlobals();
    expect(await pq1.load(uuid)).toEqual(pending);
  });
});
