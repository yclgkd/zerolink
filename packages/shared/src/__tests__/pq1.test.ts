import { describe, expect, it } from 'vitest';
import vectors from '../../../../protocol-fixtures/pq1.json';
import rsa from '../../../../protocol-fixtures/rsa-v0.8.0.json';
import { computeIntentHash } from '../canonical.ts';
import { CRYPTO_SUITE } from '../constants.ts';
import {
  Pq1CompoundBeginResponseSchema,
  Pq1CreateBeginResponseSchema,
  Pq1DecryptFetchSchema,
  Pq1LockCommitSchema,
  Pq1UpdateIntentSchema,
  parseChannelJson,
  parsePq1ShareFragment,
  pq1ContentContext,
  pq1DeliveryProofInput,
  pq1KeyInfo,
  pq1LockProof,
  pq1TextAad,
  validatePq1Links,
  verifyPq1DeliveryProof,
} from '../pq1.ts';
import { DecryptFetchResponseSchema, PublicStatusResponseSchema } from '../schemas.ts';
import { verifyPq1Vectors } from './helpers/pq1-vectors.ts';

const { RSA, PQ1 } = CRYPTO_SUITE;
const { text, file } = vectors;
const { op, uuid, receiverPubFpr, cipherBundle, ...meta } = text.intent;
const status = { adminMode: 'password', securityProfile: 'quick', state: 'locked', receiverPubFpr };
const auth = {
  adminMode: 'password',
  meta,
  signer: { softkeyPubJwk: vectors.softkeyPubJwk },
  proof: { softkeySignature: text.softkeySignature },
};
const fetch = {
  ok: true,
  cryptoSuite: PQ1,
  cipherVersion: meta.version,
  receiverPubFpr,
  deliveredAt: meta.timestamp + 1,
  cipherBundle,
  deliveryAuth: auth,
};

describe('pq1 contract freeze', () => {
  it('matches the public decapsulation and signature inputs', verifyPq1Vectors);

  it('reconstructs signed update bytes using only cipherVersion and the original expiry', async () => {
    const rebuilt = await pq1DeliveryProofInput(uuid, fetch);
    expect(rebuilt.intent).toEqual(text.intent);
    expect(rebuilt.intentHash).toBe(text.intentHash);
    expect(rebuilt.challenge).toBe(text.challenge);
    for (const bad of [
      { deliveryAuth: undefined },
      { cipherVersion: meta.version + 1 },
      { deliveryAuth: { ...auth, meta: { ...meta, cryptoSuite: undefined } } },
      { deliveryAuth: { ...auth, meta: { ...meta, payloadKind: 'file' } } },
    ]) {
      expect(Pq1DecryptFetchSchema.safeParse({ ...fetch, ...bad }).success).toBe(false);
    }
    const changed = await pq1DeliveryProofInput(uuid, {
      ...fetch,
      deliveryAuth: { ...auth, meta: { ...meta, expireAt: meta.timestamp } },
    });
    expect(changed.challenge).not.toBe(text.challenge);
  });

  it('authenticates the signed intent against both local pins before decryption', async () => {
    const pins = {
      uuid,
      receiverPubFpr,
      senderAuthFpr: vectors.senderAuthFpr,
      rpOrigin: 'https://example.test',
      rpId: 'example.test',
    };
    expect(await verifyPq1DeliveryProof(fetch, pins)).toBe(true);
    for (const change of [
      { senderAuthFpr: '' },
      { senderAuthFpr: receiverPubFpr },
      { receiverPubFpr: file.intent.receiverPubFpr },
      { uuid: file.intent.uuid },
    ]) {
      expect(await verifyPq1DeliveryProof(fetch, { ...pins, ...change })).toBe(false);
    }
    for (const change of [
      { deliveryAuth: undefined },
      { deliveryAuth: { ...auth, proof: { softkeySignature: '00'.repeat(64) } } },
      { cipherBundle: { ...cipherBundle, kdfSalt: file.intent.fileRef.kdfSalt } },
      { deliveryAuth: { ...auth, meta: { ...meta, expireAt: meta.timestamp } } },
    ])
      expect(await verifyPq1DeliveryProof({ ...fetch, ...change }, pins)).toBe(false);
  });

  it('requires an explicit, matching suite before legacy schema stripping', () => {
    const legacy = JSON.stringify(rsa.text);
    expect(parseChannelJson(legacy, RSA, DecryptFetchResponseSchema)).toEqual(rsa.text);
    expect(() => parseChannelJson(legacy, PQ1, Pq1DecryptFetchSchema)).toThrow();
    expect(() =>
      parseChannelJson(
        JSON.stringify({ ok: true, ...status, cryptoSuite: PQ1 }),
        PQ1,
        PublicStatusResponseSchema
      )
    ).toThrow();
    for (const value of [null, '', RSA, 'unknown', undefined]) {
      expect(Pq1UpdateIntentSchema.safeParse({ ...text.intent, cryptoSuite: value }).success).toBe(
        false
      );
    }
    for (const mixed of [
      { ...rsa.text, cryptoSuite: null },
      {
        ...rsa.text,
        cipherBundle: { ...rsa.text.cipherBundle, kemCiphertext: cipherBundle.kemCiphertext },
      },
      { ...rsa.text, deliveryAuth: { ...rsa.text.deliveryAuth, meta } },
    ])
      expect(() =>
        parseChannelJson(JSON.stringify(mixed), RSA, DecryptFetchResponseSchema)
      ).toThrow();
    expect(() =>
      parseChannelJson(
        JSON.stringify({ ok: true, ...status, cryptoSuite: PQ1 }),
        RSA,
        PublicStatusResponseSchema
      )
    ).toThrow();
  });

  it('accepts the ES256 creation algorithm without relaxing protocol numbers', () => {
    const response = {
      ok: true,
      uuid,
      cryptoSuite: PQ1,
      creationOptions: {
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        timeout: 60000,
      },
    };
    const raw = JSON.stringify(response);
    const parse = (body: string) => parseChannelJson(body, PQ1, Pq1CreateBeginResponseSchema);
    expect(parse(raw)).toEqual(response);
    for (const invalid of [
      raw.replace('-7', '-7.0'),
      raw.replace('-7', '-257'),
      raw.replace('60000', '-7'),
      raw.replace('60000', '-1'),
      raw.replace('pubKeyCredParams', 'other'),
      raw.replace('public-key', 'other'),
      raw.replace('"alg":', '"alg":-7,"alg":'),
    ])
      expect(() => parse(invalid)).toThrow();
    expect(() => parseChannelJson(raw, PQ1, { parse: (value: unknown) => value })).toThrow();
  });

  it('rejects escaped duplicate names at any depth, unsafe numbers and mixed fields', () => {
    const raw = JSON.stringify(text.intent);
    const parse = (body: string) => parseChannelJson(body, PQ1, Pq1UpdateIntentSchema);
    for (const damaged of [
      raw.replace('"op":', '"op":"delete","op":'),
      raw.replace('"iv":', '"\\u0069v":"a","iv":'),
      raw.replace('"version":2', '"version":2.0000000000000000001'),
      raw.replace('"version":2', '"version":9007199254740992'),
      raw.replace('"iv":', '"encContentKey":null,"iv":'),
      JSON.stringify({ ...text.intent, fileRef: file.intent.fileRef }),
    ])
      expect(() => parse(damaged)).toThrow();
    expect(() =>
      parseChannelJson('{"ok":true,"ok":false}', RSA, PublicStatusResponseSchema)
    ).toThrow();
  });

  it('binds fingerprint, payload, version, channel and materials before encryption', async () => {
    const base = { uuid, version: meta.version, payloadKind: 'text' as const, receiverPubFpr };
    const ctx = await pq1ContentContext(base, cipherBundle);
    for (const input of [
      { ...base, uuid: file.intent.uuid },
      { ...base, version: 9 },
      { ...base, receiverPubFpr: file.intent.receiverPubFpr },
      { ...base, payloadKind: 'file' as const },
    ]) {
      const other = await pq1ContentContext(input, cipherBundle);
      expect(pq1KeyInfo(other)).not.toEqual(pq1KeyInfo(ctx));
      if (input.payloadKind === 'file') expect(() => pq1TextAad(other)).toThrow();
      else expect(pq1TextAad(other)).not.toEqual(pq1TextAad(ctx));
    }
    expect((await pq1ContentContext(base, file.intent.fileRef)).materialHash).not.toBe(
      ctx.materialHash
    );
    expect(await computeIntentHash({ ...text.intent, cryptoSuite: RSA })).not.toBe(text.intentHash);
  });

  it('pairs both receiver fields and rejects RSA keys in a pq1 lock or compound challenge', async () => {
    const { lockChallengeId, lockChallenge, lockKey, lockProof } = text.lock;
    const identity = { receiverPubFpr, receiverPubRaw: text.receiverPubRaw };
    const lock = {
      ...identity,
      uuid,
      cryptoSuite: PQ1,
      lockChallengeId,
      lockProof,
      lockedAt: meta.timestamp,
    };
    expect(Pq1LockCommitSchema.safeParse(lock).success).toBe(true);
    for (const invalid of [
      { receiverPubJwk: rsa.receiverPubJwk },
      { receiverPubRaw: text.receiverPubRaw.slice(1) },
      { receiverPubFpr: undefined },
    ]) {
      expect(Pq1LockCommitSchema.safeParse({ ...lock, ...invalid }).success).toBe(false);
    }
    expect(
      await pq1LockProof(lockKey, {
        uuid,
        lockChallenge,
        lockChallengeId,
        receiverPubFpr: file.intent.receiverPubFpr,
      })
    ).not.toBe(lockProof);
    const begin = {
      cryptoSuite: PQ1,
      ok: true,
      currentVersion: 0,
      securityProfile: 'quick',
      adminMode: 'password',
      challenge: { id: lockChallengeId, seed: lockChallenge, expiresAt: meta.timestamp },
    };
    expect(Pq1CompoundBeginResponseSchema.safeParse(begin).success).toBe(true);
    expect(Pq1CompoundBeginResponseSchema.safeParse({ ...begin, ...identity }).success).toBe(true);
    expect(Pq1CompoundBeginResponseSchema.safeParse({ ...begin, receiverPubFpr }).success).toBe(
      false
    );
  });

  it('requires both fragment fields exactly once and validates the returned origin and paths', () => {
    const k = text.lock.lockSecret,
      af = vectors.senderAuthFpr;
    const fragment = `#k=${k}&af=${af}`;
    expect(parsePq1ShareFragment(fragment)).toEqual({ lockSecretB64u: k, senderAuthFpr: af });
    for (const hash of [
      `#k=${k}`,
      `#af=${af}`,
      `${fragment}&%61f=${af}`,
      `${fragment}&k=${k}`,
      `${fragment}&wk=bad`,
    ]) {
      expect(() => parsePq1ShareFragment(hash)).toThrow();
    }
    const origin = 'https://example.test';
    const links = {
      ok: true,
      cryptoSuite: PQ1,
      uuid,
      shareUrl: `${origin}/s/pq1/${uuid}`,
      manageUrl: `${origin}/m/pq1/${uuid}`,
    };
    expect(validatePq1Links(links, origin, uuid)).toEqual(links);
    for (const bad of [
      `${links.shareUrl}?k=x`,
      links.shareUrl + fragment,
      links.shareUrl.replace('pq1/', ''),
      links.shareUrl.replace('example', 'other'),
    ]) {
      expect(() => validatePq1Links({ ...links, shareUrl: bad }, origin, uuid)).toThrow();
    }
  });
});
