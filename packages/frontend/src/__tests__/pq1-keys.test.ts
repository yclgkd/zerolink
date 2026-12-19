import { ARGON2ID, CRYPTO_SUITE, decodeBase64Url } from '@zerolink/shared';
import { importXWingSeed, withXWingReceiver } from '@zerolink/shared/crypto/xwing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import vectors from '../../../../protocol-fixtures/pq1.json';
import legacy from '../../../../protocol-fixtures/rsa-v0.8.0.json';
import { createPq1ReceiverKey, recoverPq1ReceiverKey } from '../crypto/pq1-keys';

// Only replace native KEM operations. The wrapping KDF and authenticated encryption are real.
vi.mock('@zerolink/shared/crypto/xwing', () => ({
  withXWingReceiver: vi.fn(),
  importXWingSeed: vi.fn(),
}));

const { uuid, receiverPubFpr } = vectors.text.intent;
const pins = { uuid, receiverPubFpr };
const password = 'Local-only-1234';
const create = () => createPq1ReceiverKey(uuid, vectors.senderAuthFpr, password, 1);

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(withXWingReceiver).mockImplementation((use) =>
    use(vectors.text.receiverPubRaw, new Uint8Array(32).fill(17))
  );
});

describe('pq1 receiver seed protection', () => {
  it('uses independent salt and IV and wipes the decrypted seed even if import fails', async () => {
    const { record } = await create();
    const other = await create();
    expect(record.state).toBe('pending');
    expect(record.wrappedSeed.iv).not.toEqual(other.record.wrappedSeed.iv);
    expect(record.wrappedSeed.kdf.salt).not.toEqual(other.record.wrappedSeed.kdf.salt);
    expect(record.wrappedSeed.kdf.m).toBe(ARGON2ID.MEMORY_COST_KB);
    expect(decodeBase64Url(record.wrappedSeed.encryptedSeed)).toHaveLength(48);
    vi.mocked(importXWingSeed).mockImplementation(async (seed) => {
      expect(seed).toEqual(new Uint8Array(32).fill(17));
      throw new Error('Import failed');
    });
    await expect(recoverPq1ReceiverKey(record, `  ${password}  `, pins)).rejects.toThrow(
      'Import failed'
    );
    expect(vi.mocked(importXWingSeed).mock.calls[0]?.[0]).toEqual(new Uint8Array(32));
  });

  it('authenticates the channel and receiver even if both stored and expected values change', async () => {
    const { record } = await create();
    for (const change of [
      { uuid: vectors.file.intent.uuid },
      { receiverPubFpr: vectors.file.intent.receiverPubFpr },
    ]) {
      await expect(
        recoverPq1ReceiverKey({ ...record, ...change }, password, { ...pins, ...change })
      ).rejects.toThrow();
    }
    expect(importXWingSeed).not.toHaveBeenCalled();
  });

  it('rejects corrupted, unpinned or legacy records before import', async () => {
    const { record } = await create();
    const { wrappedSeed } = record;
    for (const bad of [
      legacy.envelope,
      { ...record, cryptoSuite: CRYPTO_SUITE.RSA },
      { ...record, senderAuthFpr: undefined },
      { ...record, wrappedSeed: { ...wrappedSeed, format: 'pkcs8' } },
      { ...record, wrappedSeed: { ...wrappedSeed, kdf: { ...wrappedSeed.kdf, m: 1 } } },
      { ...record, wrappedPrivateKey: legacy.envelope.wrappedPrivateKey },
    ])
      await expect(recoverPq1ReceiverKey(bad, password, pins)).rejects.toThrow();
    await expect(
      recoverPq1ReceiverKey(record, password, { ...pins, uuid: vectors.file.intent.uuid })
    ).rejects.toThrow('identity mismatch');
    expect(importXWingSeed).not.toHaveBeenCalled();
  });
});
