// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { CRYPTO_SUITE, encodeBase64Url } from '@zerolink/shared';
import { supportsNativeXWing, verifyXWingReceiver } from '@zerolink/shared/crypto/xwing';
import { Pq1LocalKeySchema } from '@zerolink/shared/pq1';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import vectors from '../../../../protocol-fixtures/pq1.json';
import { executePq1Lock, reconcilePq1Lock } from '../crypto/orchestrator-pq1-lock';
import type { Pq1LockDeps } from '../crypto/orchestrator-types';
import { createPq1ReceiverKey, recoverPq1ReceiverKey } from '../crypto/pq1-keys';
import { createPq1ReceiverKeyStorage } from '../crypto/storage';

vi.mock('@zerolink/shared/crypto/xwing', () => ({
  supportsNativeXWing: vi.fn(),
  verifyXWingReceiver: vi.fn(),
}));
vi.mock('../crypto/pq1-keys', () => ({
  createPq1ReceiverKey: vi.fn(),
  recoverPq1ReceiverKey: vi.fn(),
}));

const {
  receiverPubRaw,
  lock,
  intent: { uuid, receiverPubFpr },
} = vectors.text;
const cryptoSuite = CRYPTO_SUITE.PQ1;
const input = {
  cryptoSuite,
  uuid,
  lockSecretB64u: lock.lockSecret,
  senderAuthFpr: vectors.senderAuthFpr,
  passphrase: 'Example-test-only',
};
const begin = {
  ok: true,
  cryptoSuite,
  lockChallenge: { id: lock.lockChallengeId, challenge: lock.lockChallenge, expiresAt: 1000 },
};
const status = {
  ok: true,
  cryptoSuite,
  state: 'locked',
  receiverPubFpr,
  version: 1,
  adminMode: 'password',
  securityProfile: 'quick',
};
const waiting = { ...status, state: 'waiting', receiverPubFpr: undefined };
const bytes = (n: number) => encodeBase64Url(new Uint8Array(n));
const record = Pq1LocalKeySchema.parse({
  uuid,
  cryptoSuite,
  receiverPubFpr,
  senderAuthFpr: input.senderAuthFpr,
  updatedAt: 10,
  state: 'pending',
  wrappedSeed: {
    format: 'raw-seed-v1',
    iv: bytes(12),
    encryptedSeed: bytes(48),
    kdf: { kdfType: 'argon2id', m: 65536, t: 3, p: 1, version: 19, salt: bytes(16) },
  },
});

function reply(data: unknown, code = 200) {
  return new Response(JSON.stringify(data), { status: code });
}

function setup() {
  const storage = createPq1ReceiverKeyStorage({ dbName: crypto.randomUUID() });
  const transport = {
    lockBegin: vi.fn(async () => reply(begin)),
    lockCommit: vi.fn(async () => reply({ ok: true, cryptoSuite })),
    publicStatus: vi.fn(async () => reply(status)),
  };
  return { storage, transport, now: () => 10 } satisfies Pq1LockDeps;
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(supportsNativeXWing).mockResolvedValue(true);
  vi.mocked(createPq1ReceiverKey).mockResolvedValue({ receiverPubRaw, record });
  vi.mocked(recoverPq1ReceiverKey).mockResolvedValue({} as CryptoKey);
  vi.mocked(verifyXWingReceiver).mockResolvedValue(undefined);
});

describe('pq1 receiver lock', () => {
  it('discards its own unsent reservation if the channel changes during readback', async () => {
    const deps = setup();
    let active = true;
    vi.mocked(verifyXWingReceiver).mockImplementationOnce(async () => {
      active = false;
    });
    expect(await executePq1Lock({ ...deps, isCurrent: () => active }, input)).toMatchObject({
      error: { code: 'REQUEST_SUPERSEDED' },
    });
    expect(deps.transport.lockCommit).not.toHaveBeenCalled();
    expect(await deps.storage.load(uuid)).toBeNull();
  });
  it('commits only public fields after a durable readback and confirms against status', async () => {
    const deps = setup();
    const { transport, storage } = deps;
    const onCommit = vi.fn();
    transport.lockCommit.mockImplementation(async () => {
      onCommit(await storage.load(uuid));
      return reply({ ok: true, cryptoSuite });
    });
    const result = await executePq1Lock(deps, input);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(record);
    expect(verifyXWingReceiver).toHaveBeenCalledBefore(transport.lockCommit);
    expect(result).toMatchObject({ ok: true, data: { receiverPubFpr } });
    expect(transport.lockBegin).toHaveBeenCalledWith({ uuid, cryptoSuite });
    expect(transport.lockCommit).toHaveBeenCalledWith({
      uuid,
      cryptoSuite,
      receiverPubFpr,
      receiverPubRaw,
      lockedAt: 10,
      lockChallengeId: lock.lockChallengeId,
      lockProof: lock.lockProof,
    });
    expect((await storage.load(uuid))?.state).toBe('confirmed');
  });

  it('keeps an ambiguous commit and rechecks after a restart without generating another pair', async () => {
    const deps = setup();
    deps.transport.lockCommit.mockRejectedValue(new Error('offline'));
    deps.transport.publicStatus
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(reply(waiting));
    expect(await executePq1Lock(deps, input)).toMatchObject({ error: { code: 'LOCK_PENDING' } });
    expect(await executePq1Lock(deps, input)).toMatchObject({ error: { code: 'LOCK_PENDING' } });
    expect(await deps.storage.load(uuid)).toEqual(record);
    deps.transport.publicStatus.mockResolvedValueOnce(reply({ ...status, state: 'delivered' }));
    expect((await reconcilePq1Lock(deps, uuid)).ok).toBe(true);
    expect((await deps.storage.load(uuid))?.state).toBe('confirmed');
    expect(createPq1ReceiverKey).toHaveBeenCalledOnce();
    expect(deps.transport.lockCommit).toHaveBeenCalledOnce();
  });

  it('can confirm a lost response immediately from the matching public fingerprint', async () => {
    const deps = setup();
    deps.transport.lockCommit.mockRejectedValue(new Error('lost'));
    expect((await executePq1Lock(deps, input)).ok).toBe(true);
    expect((await deps.storage.load(uuid))?.state).toBe('confirmed');
  });

  it('never sends begin with invalid pins, disabled crypto or unavailable storage', async () => {
    const deps = setup();
    for (const invalid of [
      { senderAuthFpr: '' },
      { cryptoSuite: CRYPTO_SUITE.RSA },
      { lockSecretB64u: 'bad' },
      { passphrase: '' },
    ]) {
      expect((await executePq1Lock(deps, { ...input, ...invalid } as typeof input)).ok).toBe(false);
    }
    vi.mocked(supportsNativeXWing).mockResolvedValueOnce(false);
    expect(await executePq1Lock(deps, input)).toMatchObject({ error: { code: 'KEM_UNAVAILABLE' } });
    vi.spyOn(deps.storage, 'checkWritable').mockRejectedValue(new Error());
    expect(await executePq1Lock(deps, input)).toMatchObject({
      error: { code: 'KEY_STORAGE_ERROR' },
    });
    expect(deps.transport.lockBegin).not.toHaveBeenCalled();
  });

  it('blocks submission on a missing suite, expired challenge, failed write or broken readback', async () => {
    const deps = setup();
    for (const invalid of [
      { ...begin, cryptoSuite: undefined },
      { ...begin, lockChallenge: { ...begin.lockChallenge, expiresAt: 10 } },
    ]) {
      deps.transport.lockBegin.mockResolvedValueOnce(reply(invalid));
      expect((await executePq1Lock(deps, input)).ok).toBe(false);
    }
    expect(createPq1ReceiverKey).not.toHaveBeenCalled();
    vi.spyOn(deps.storage, 'reserve').mockRejectedValueOnce(new Error());
    expect((await executePq1Lock(deps, input)).ok).toBe(false);
    vi.mocked(verifyXWingReceiver).mockRejectedValueOnce(new Error());
    expect((await executePq1Lock(deps, input)).ok).toBe(false);
    expect(deps.transport.lockCommit).not.toHaveBeenCalled();
  });

  it('keeps the reservation on conflicting identity, malformed status or transient failure', async () => {
    const deps = setup();
    await deps.storage.reserve(record);
    for (const data of [
      { ...status, receiverPubFpr: vectors.file.intent.receiverPubFpr },
      { ...status, cryptoSuite: CRYPTO_SUITE.RSA },
      { ok: false, code: 'NOT_FOUND' },
    ]) {
      deps.transport.publicStatus.mockResolvedValueOnce(reply(data));
      expect((await reconcilePq1Lock(deps, uuid)).ok).toBe(false);
      expect(await deps.storage.load(uuid)).toEqual(record);
    }
    expect((await executePq1Lock(deps, { ...input, senderAuthFpr: receiverPubFpr })).ok).toBe(
      false
    );
    expect(await reconcilePq1Lock(deps, vectors.file.intent.uuid)).toMatchObject({
      error: { code: 'MISSING_RECEIVER_IDENTITY' },
    });
    expect(deps.transport.lockBegin).not.toHaveBeenCalled();
  });

  it('keeps the key and stops on an explicit suite conflict even if a status response would match', async () => {
    const deps = setup();
    deps.transport.lockCommit.mockResolvedValueOnce(
      reply({ ok: false, code: 'CRYPTO_SUITE_MISMATCH' }, 409)
    );
    expect(await executePq1Lock(deps, input)).toMatchObject({
      error: { code: 'CRYPTO_SUITE_MISMATCH' },
    });
    expect(deps.transport.publicStatus).not.toHaveBeenCalled();
    expect(await deps.storage.load(uuid)).toEqual(record);
  });

  it('checks the challenge again after the expensive key operations', async () => {
    const deps = setup();
    vi.mocked(verifyXWingReceiver).mockImplementationOnce(async () => {
      deps.now = () => 1000;
    });
    expect(await executePq1Lock(deps, input)).toMatchObject({
      error: { code: 'CHALLENGE_INVALID' },
    });
    expect(deps.transport.lockCommit).not.toHaveBeenCalled();
    expect(await deps.storage.load(uuid)).toBeNull();
  });

  it('does not discard a key on a duplicated error field or unavailable status', async () => {
    for (const response of [
      new Response('{"ok":false,"code":"BAD_REQUEST","code":"CHALLENGE_INVALID"}', { status: 401 }),
      reply({ ok: false, code: 'CHALLENGE_INVALID' }, 401),
    ]) {
      const deps = setup();
      deps.transport.lockCommit.mockResolvedValueOnce(response);
      deps.transport.publicStatus.mockRejectedValueOnce(new Error('Offline'));
      expect(await executePq1Lock(deps, input)).toMatchObject({ error: { code: 'LOCK_PENDING' } });
      expect(await deps.storage.load(uuid)).toEqual(record);
    }
  });

  it('discards only an explicitly rejected attempt while the channel is still waiting', async () => {
    const deps = setup();
    deps.transport.lockCommit.mockResolvedValueOnce(
      reply({ ok: false, code: 'CHALLENGE_INVALID', message: 'expired' }, 401)
    );
    deps.transport.publicStatus.mockResolvedValueOnce(reply(waiting));
    expect(await executePq1Lock(deps, input)).toMatchObject({
      error: { code: 'CHALLENGE_INVALID' },
    });
    expect(await deps.storage.load(uuid)).toBeNull();
  });
});
