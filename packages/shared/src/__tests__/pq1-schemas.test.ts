import { describe, expect, it } from 'vitest';
import vectors from '../../../../protocol-fixtures/pq1.json';
import rsa from '../../../../protocol-fixtures/rsa-v0.8.0.json';
import { CRYPTO_SUITE } from '../constants.ts';
import {
  ActiveChannelSchema,
  LegacyLocalKeySchema,
  Pq1CipherBundleSchema,
  Pq1CompoundCommitSchema,
  Pq1CreateBeginSchema,
  Pq1CreateFinishSchema,
  Pq1FileRefSchema,
  Pq1PublicStatusSchema,
  Pq1WsStateChangedSchema,
} from '../pq1-schemas.ts';

const { RSA, PQ1 } = CRYPTO_SUITE;
const { text, file } = vectors;
const { op, uuid, receiverPubFpr, cipherBundle, ...meta } = text.intent;
const status = { adminMode: 'password', securityProfile: 'quick', state: 'locked', receiverPubFpr };

describe('pq1 wire and storage schemas', () => {
  it('requires the pq1 suite at both creation steps', () => {
    const common = { uuid, timestamp: meta.timestamp, cryptoSuite: PQ1 };
    const begin = { ...common, ttl: 3600000, securityProfile: 'quick' };
    const finish = {
      ...common,
      adminMode: 'password',
      softkeyPubJwk: vectors.softkeyPubJwk,
      lockKeyB64u: text.lock.lockKey,
    };
    expect(Pq1CreateBeginSchema.parse(begin)).toEqual(begin);
    expect(Pq1CreateFinishSchema.parse(finish)).toEqual(finish);
    for (const cryptoSuite of [undefined, null, RSA, 'unknown']) {
      expect(Pq1CreateBeginSchema.safeParse({ ...begin, cryptoSuite }).success).toBe(false);
      expect(Pq1CreateFinishSchema.safeParse({ ...finish, cryptoSuite }).success).toBe(false);
    }
  });

  it('enforces canonical lengths and unused bits', () => {
    for (const field of ['iv', 'kemCiphertext', 'kdfSalt', 'ciphertext'] as const) {
      for (const invalid of [`${cipherBundle[field]}=`, cipherBundle[field].slice(1)]) {
        expect(Pq1CipherBundleSchema.safeParse({ ...cipherBundle, [field]: invalid }).success).toBe(
          false
        );
      }
    }
    expect(
      Pq1CipherBundleSchema.safeParse({
        ...cipherBundle,
        kdfSalt: `${cipherBundle.kdfSalt.slice(0, -1)}B`,
      }).success
    ).toBe(false);
    expect(Pq1CipherBundleSchema.safeParse({ ...cipherBundle, ciphertextHash: '00' }).success).toBe(
      false
    );
  });

  it('binds outer and inner UUID and separates password from WebAuthn', () => {
    const commit = {
      uuid,
      cryptoSuite: PQ1,
      intent: text.intent,
      intentHash: text.intentHash,
      adminMode: 'password',
      softkeySignature: text.softkeySignature,
    };
    expect(Pq1CompoundCommitSchema.safeParse(commit).success).toBe(true);
    for (const bad of [
      { uuid: file.intent.uuid },
      { assertion: {} },
      { adminMode: 'softkey' },
      { cryptoSuite: RSA },
    ]) {
      expect(Pq1CompoundCommitSchema.safeParse({ ...commit, ...bad }).success).toBe(false);
    }
  });

  it('requires exact ordered file geometry and one wrapping mechanism', () => {
    const ref = file.intent.fileRef;
    expect(Pq1FileRefSchema.parse(ref)).toEqual(ref);
    for (const change of [
      { totalPlaintextBytes: ref.totalPlaintextBytes - 1 },
      { chunkCount: 1 },
      { chunks: [...ref.chunks].reverse() },
      { encContentKey: 'AQ' },
      { chunks: ref.chunks.map((c) => ({ ...c, storageKey: 'dup' })) },
    ]) {
      expect(Pq1FileRefSchema.safeParse({ ...ref, ...change }).success).toBe(false);
    }
  });

  it('keeps pinned status through polling and WS and rejects mixed identities', () => {
    const pinned = { ...status, version: 4, cryptoSuite: PQ1 };
    const event = { type: 'state_changed', ...pinned };
    const poll = { ok: true, ...pinned };
    expect(Pq1PublicStatusSchema.parse(poll)).toEqual(poll);
    expect(Pq1WsStateChangedSchema.safeParse(event).success).toBe(true);
    for (const bad of [
      { state: 'waiting' },
      { cryptoSuite: undefined },
      { receiverPubFpr: undefined },
      { securityProfile: 'secure' },
    ]) {
      expect(Pq1WsStateChangedSchema.safeParse({ ...event, ...bad }).success).toBe(false);
      expect(Pq1PublicStatusSchema.safeParse({ ...poll, ...bad }).success).toBe(false);
    }
  });

  it('accepts completed historical channels only, without rewriting keys or signed fields', () => {
    const base = {
      uuid: rsa.envelope.uuid,
      version: 0,
      ttl: 3600000,
      createdAt: 1,
      expiresAt: 3600001,
      state: 'waiting',
      securityProfile: 'quick',
      adminMode: 'softkey',
      adminCredential: { type: 'softkey', softkeyPubJwk: vectors.softkeyPubJwk },
      lockKey: text.lock.lockKey,
    };
    expect(ActiveChannelSchema.parse(base)).toEqual(base);
    const { adminMode, meta: legacyMeta, proof } = rsa.text.deliveryAuth;
    const delivered = {
      ...base,
      state: 'delivered',
      version: 2,
      deliveredAt: rsa.text.deliveredAt,
      receiver: { pubJwk: rsa.receiverPubJwk, pubFpr: rsa.envelope.receiverPubFpr, lockedAt: 1 },
      cipherBundle: rsa.text.cipherBundle,
      updateDeliveryProof: { adminMode, meta: legacyMeta, proof },
    };
    expect(ActiveChannelSchema.parse(delivered)).toEqual(delivered);
    expect(
      ActiveChannelSchema.safeParse({
        ...delivered,
        updateDeliveryProof: { adminMode, proof, meta: { ...legacyMeta, cryptoSuite: PQ1 } },
      }).success
    ).toBe(false);
    expect(LegacyLocalKeySchema.parse(rsa.envelope)).toEqual(rsa.envelope);
    expect(LegacyLocalKeySchema.safeParse({ ...rsa.envelope, cryptoSuite: PQ1 }).success).toBe(
      false
    );
    for (const invalid of [
      { lockKey: '' },
      { cryptoSuite: null },
      { receiverPubRaw: text.receiverPubRaw },
      { state: 'expired' },
      { state: 'locked' },
    ]) {
      expect(ActiveChannelSchema.safeParse({ ...base, ...invalid }).success).toBe(false);
    }
    const pq = {
      ...base,
      state: 'delivered',
      uuid,
      cryptoSuite: PQ1,
      adminMode: 'password',
      version: meta.version + 1,
      receiver: { receiverPubRaw: text.receiverPubRaw, receiverPubFpr, lockedAt: 1 },
      deliveredAt: 2,
      cipherBundle,
      updateDeliveryProof: {
        adminMode: 'password',
        meta,
        proof: { softkeySignature: text.softkeySignature },
      },
    };
    expect(ActiveChannelSchema.parse(pq)).toEqual(pq);
    expect(ActiveChannelSchema.safeParse({ ...pq, version: meta.version }).success).toBe(false);
  });
});
