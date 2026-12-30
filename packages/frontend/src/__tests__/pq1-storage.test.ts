// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { CRYPTO_SUITE, encodeBase64Url, UnixMsSchema } from '@zerolink/shared';
import { LegacyLocalKeySchema, Pq1DigestSchema, Pq1LocalKeySchema } from '@zerolink/shared/pq1';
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
const confirmed = Pq1LocalKeySchema.parse({ ...pending, state: 'confirmed' });
const delivery = {
  version: 1,
  deliveryHash: Pq1DigestSchema.parse('7'.repeat(64)),
  acceptedAt: UnixMsSchema.parse(30),
};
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

  it('accepts deliveries only for the complete confirmed key snapshot', async () => {
    const { pq1 } = open('key-identity');
    expect(await pq1.acceptDelivery(confirmed, delivery)).toBe(false);
    await pq1.reserve(pending);
    expect(await pq1.acceptDelivery(confirmed, delivery)).toBe(false);
    await pq1.confirm(pending);
    const { wrappedSeed } = confirmed;
    for (const stale of [
      pending,
      { ...confirmed, updatedAt: UnixMsSchema.parse(confirmed.updatedAt + 1) },
      { ...confirmed, senderAuthFpr: delivery.deliveryHash },
      { ...confirmed, receiverPubFpr: other.receiverPubFpr },
      {
        ...confirmed,
        wrappedSeed: { ...wrappedSeed, encryptedSeed: encodeBase64Url(new Uint8Array(48).fill(1)) },
      },
      {
        ...confirmed,
        wrappedSeed: {
          ...wrappedSeed,
          kdf: { ...wrappedSeed.kdf, salt: encodeBase64Url(new Uint8Array(16).fill(1)) },
        },
      },
    ]) {
      expect(await pq1.acceptDelivery(stale, delivery)).toBe(false);
    }
    expect(await pq1.load(uuid)).toEqual(confirmed);
  });

  it('serializes concurrent tabs and rejects a stale or conflicting update at commit time', async () => {
    const first = open('deliver-race').pq1;
    const second = open('deliver-race').pq1;
    await first.reserve(pending);
    await first.confirm(pending);
    const snapshot = await second.load(uuid);
    if (!snapshot) throw new Error('Expected confirmed key');
    const conflict = { ...delivery, deliveryHash: other.receiverPubFpr };
    const accepted = await Promise.all([
      first.acceptDelivery(confirmed, delivery),
      second.acceptDelivery(snapshot, conflict),
    ]);
    expect(accepted.filter(Boolean)).toHaveLength(1);
    const winner = accepted[0] ? delivery : conflict;
    expect(
      await second.acceptDelivery(snapshot, { ...winner, acceptedAt: UnixMsSchema.parse(99) })
    ).toBe(true);
    expect((await first.load(uuid))?.lastAcceptedDelivery).toEqual(winner);
    const newer = { ...delivery, version: 2, acceptedAt: UnixMsSchema.parse(40) };
    expect(await first.acceptDelivery(confirmed, newer)).toBe(true);
    expect(await second.acceptDelivery(snapshot, winner)).toBe(false);
    expect(await second.load(uuid)).toEqual({ ...confirmed, lastAcceptedDelivery: newer });
  });

  it('does not advance replay state on a late transaction abort', async () => {
    const { pq1 } = open('accept-abort');
    await pq1.reserve(pending);
    await pq1.confirm(pending);
    await pq1.acceptDelivery(confirmed, delivery);
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (
      this: IDBObjectStore,
      value
    ) {
      const request = put.call(this, value);
      request.addEventListener('success', () => this.transaction.abort());
      return request;
    });
    await expect(pq1.acceptDelivery(confirmed, { ...delivery, version: 2 })).rejects.toMatchObject({
      code: 'KEY_STORAGE_ERROR',
    });
    expect((await pq1.load(uuid))?.lastAcceptedDelivery).toEqual(delivery);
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
