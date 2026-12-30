import 'fake-indexeddb/auto';
import {
  AES_GCM,
  CRYPTO_SUITE,
  computeIntentHash,
  computeSoftkeyPublicKeyFingerprint,
  concatBytes,
  decodeBase64Url,
  deriveMultipartChunkIv,
  encodeBase64Url,
  encodeFileSharePayload,
  sha256Bytes,
  sha256Hex,
  UnixMsSchema,
} from '@zerolink/shared';
import { encryptAesGcmRaw, generateAesKey, padPlaintext } from '@zerolink/shared/crypto/aes';
import {
  decapsulatePq1,
  importXWingSeed,
  supportsNativeXWing,
  withXWingReceiver,
} from '@zerolink/shared/crypto/xwing';
import {
  type Pq1Context,
  type Pq1LocalKey,
  Pq1MaterialSchema,
  Pq1UpdateIntentSchema,
  pq1ChunkAad,
  pq1ContentContext,
  pq1TextAad,
  pq1UpdateChallenge,
} from '@zerolink/shared/pq1';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import vectors from '../../../../protocol-fixtures/pq1.json';
import { createPq1ApiClient } from '../api/pq1-client';
import { executePq1Decrypt } from '../crypto/orchestrator-pq1-decrypt';
import { createPq1ReceiverKey } from '../crypto/pq1-keys';
import { exportSoftkeyPublicJwk, generateSoftkeyPair, softkeySign } from '../crypto/softkey';
import { createPq1ReceiverKeyStorage } from '../crypto/storage';

// Derive this fixture's wrapping key once. A different salt or password still runs Argon2id.
vi.mock('@zerolink/shared/crypto/kdf', async (importOriginal) => {
  const kdf = await importOriginal<typeof import('@zerolink/shared/crypto/kdf')>();
  let wrapped: { salt: string; key: CryptoKey } | undefined;
  return {
    ...kdf,
    async deriveSeedWrappingKey(password: string, salt: Uint8Array) {
      const encoded = encodeBase64Url(salt);
      if (password === input.passphrase && wrapped?.salt === encoded) return wrapped.key;
      const key = await kdf.deriveSeedWrappingKey(password, salt);
      if (password === input.passphrase) wrapped = { salt: encoded, key };
      return key;
    },
  };
});

// Keep the signature, AES-GCM, wire client and IndexedDB transaction paths real.
vi.mock('@zerolink/shared/crypto/xwing', () => ({
  withXWingReceiver: vi.fn(),
  supportsNativeXWing: vi.fn(),
  importXWingSeed: vi.fn(),
  decapsulatePq1: vi.fn(),
}));

const { uuid, version, receiverPubFpr, nonce, timestamp, cipherBundle } = vectors.text.intent;
const { kemCiphertext, kdfSalt } = cipherBundle;
const cryptoSuite = CRYPTO_SUITE.PQ1;
const material = { cryptoSuite, kemCiphertext, kdfSalt };
const success = { ok: true, cryptoSuite };
const input = { uuid, cryptoSuite, passphrase: 'Local-only-1234' };
const now = () => timestamp + 20;
const origin = 'https://example.test';
const utf8 = (value: string) => new TextEncoder().encode(value);
const text = '\uFEFFmessage \u2603';
const file = {
  fileName: 'data.bin',
  mediaType: 'application/octet-stream',
  bytes: Uint8Array.of(9, 0, 1),
};
let signer: CryptoKeyPair;
let pending: Pq1LocalKey;

beforeAll(async () => {
  signer = await generateSoftkeyPair();
  const pin = await computeSoftkeyPublicKeyFingerprint(
    await exportSoftkeyPublicJwk(signer.publicKey)
  );
  vi.mocked(withXWingReceiver).mockImplementation((use) =>
    use(vectors.text.receiverPubRaw, new Uint8Array(32).fill(7))
  );
  pending = (await createPq1ReceiverKey(uuid, pin, input.passphrase, timestamp)).record;
});
beforeEach(() => {
  vi.stubGlobal('location', new URL(origin));
  vi.mocked(supportsNativeXWing).mockResolvedValue(true);
  vi.mocked(importXWingSeed).mockResolvedValue({} as CryptoKey);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

async function sign(challenge: string, webauthn: boolean) {
  const jwk = await exportSoftkeyPublicJwk(signer.publicKey);
  if (!webauthn) {
    return {
      adminMode: 'password',
      signer: { softkeyPubJwk: jwk },
      proof: { softkeySignature: await softkeySign(signer.privateKey, decodeBase64Url(challenge)) },
    };
  }
  // A COSE EC2 key with ES256, P-256 and the two 32-byte coordinates.
  const cose = concatBytes([
    Uint8Array.of(0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32),
    decodeBase64Url(jwk.x),
    Uint8Array.of(0x22, 0x58, 32),
    decodeBase64Url(jwk.y),
  ]);
  const client = utf8(JSON.stringify({ type: 'webauthn.get', challenge, origin }));
  const auth = concatBytes([
    await sha256Bytes([utf8('example.test')]),
    Uint8Array.of(5, 0, 0, 0, 1),
  ]);
  const signature = await softkeySign(
    signer.privateKey,
    concatBytes([auth, await sha256Bytes([client])])
  );
  return {
    adminMode: 'webauthn',
    signer: { credentialId: nonce, publicKey: encodeBase64Url(cose) },
    proof: {
      clientDataJSON: encodeBase64Url(client),
      authenticatorData: encodeBase64Url(auth),
      signature: encodeBase64Url(Buffer.from(signature, 'hex')),
    },
  };
}

async function encryptFile(key: CryptoKey, context: Pq1Context, bytes: Uint8Array) {
  const baseIv = crypto.getRandomValues(new Uint8Array(12));
  const chunkSizeBytes = 64;
  const dimensions = {
    chunkSizeBytes,
    totalPlaintextBytes: bytes.length,
    chunkCount: Math.ceil(bytes.length / chunkSizeBytes),
  };
  const objects: Uint8Array[] = [];
  const chunks = [];
  for (let index = 0; index < dimensions.chunkCount; index++) {
    const { ciphertext } = await encryptAesGcmRaw({
      key,
      iv: deriveMultipartChunkIv(baseIv, index),
      aad: pq1ChunkAad(context, { ...dimensions, index }),
      plaintext: bytes.subarray(index * chunkSizeBytes, (index + 1) * chunkSizeBytes),
    });
    objects.push(ciphertext);
    chunks.push({
      index,
      storageKey: `files/${uuid}/${index}.bin`,
      ciphertextBytes: ciphertext.length,
      ciphertextHash: await sha256Hex([ciphertext]),
    });
  }
  const fileRef = {
    ...material,
    ...dimensions,
    storageBackend: 'r2',
    baseIv: encodeBase64Url(baseIv),
    chunks,
    totalCiphertextBytes: bytes.length + 16 * chunks.length,
  };
  return { payload: { fileRef }, objects };
}

async function encryptText(key: CryptoKey, context: Pq1Context, padded: Uint8Array) {
  const aad = pq1TextAad(context);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const { ciphertext } = await encryptAesGcmRaw({ key, plaintext: padded, aad, iv });
  return {
    payload: {
      cipherBundle: {
        ...material,
        padBlock: AES_GCM.PAD_BLOCK_DEFAULT,
        iv: encodeBase64Url(iv),
        aad: encodeBase64Url(aad),
        ciphertext: encodeBase64Url(ciphertext),
        ciphertextHash: await sha256Hex([ciphertext]),
      },
    },
    objects: [] as Uint8Array[],
  };
}

async function setup(
  options: { fileBytes?: Uint8Array; padded?: Uint8Array; webauthn?: boolean } = {}
) {
  const { fileBytes, padded, webauthn = false } = options;
  const payloadKind = fileBytes ? 'file' : 'text';
  const context = await pq1ContentContext({ uuid, version, receiverPubFpr, payloadKind }, material);
  const key = await generateAesKey();
  vi.mocked(decapsulatePq1).mockImplementation(async (_, binding, input) => ({
    key,
    context: await pq1ContentContext(binding, Pq1MaterialSchema.parse(input)),
  }));
  const { payload, objects } = fileBytes
    ? await encryptFile(key, context, fileBytes)
    : await encryptText(key, context, padded ?? padPlaintext(utf8(text)));
  const meta = { cryptoSuite, version, nonce, timestamp, payloadKind, expireAt: null };
  async function issue(fields: object = payload, changes: object = {}) {
    const signed = { ...meta, ...changes };
    const intent = Pq1UpdateIntentSchema.parse({
      op: 'update',
      uuid,
      receiverPubFpr,
      ...signed,
      ...fields,
    });
    const intentHash = await computeIntentHash(intent);
    const proof = await sign(await pq1UpdateChallenge(uuid, intentHash), webauthn);
    const response = {
      ...success,
      receiverPubFpr,
      cipherVersion: version,
      deliveredAt: timestamp + 1,
      ...fields,
      deliveryAuth: { ...proof, meta: signed },
    };
    return { response, intentHash };
  }
  const { response, intentHash } = await issue();
  const status = {
    ...success,
    state: 'delivered',
    securityProfile: 'quick',
    version: version + 1,
    adminMode: response.deliveryAuth.adminMode,
    receiverPubFpr,
  };
  const wire = {
    status: status as object,
    delivery: response as object,
    targets: objects.map((_, index) => ({ index, downloadUrl: `chunk/${index}` })),
  };
  const send = vi.fn<typeof fetch>(async (url) => {
    const path = String(url);
    if (path === `/api/public/${uuid}`) return Response.json(wire.status);
    if (path === `/api/decrypt_fetch/${uuid}`) return Response.json(wire.delivery);
    if (path === `/api/file/fetch/${uuid}`)
      return Response.json({ ...success, chunks: wire.targets });
    const chunk = objects[Number(path.split('/').at(-1))];
    if (path.startsWith('/api/chunk/') && chunk) return new Response(Uint8Array.from(chunk));
    throw new Error('Unexpected request');
  });
  const client = createPq1ApiClient({ fetchImpl: send });
  const storage = createPq1ReceiverKeyStorage({ dbName: crypto.randomUUID() });
  await storage.reserve(pending);
  await storage.confirm(pending);
  const accept = vi.spyOn(storage, 'acceptDelivery');
  const decrypt = (params: Parameters<typeof executePq1Decrypt>[1] = input) =>
    executePq1Decrypt({ client, storage, now }, params);
  const last = async () => (await storage.load(uuid))?.lastAcceptedDelivery;
  return {
    decrypt,
    storage,
    accept,
    last,
    status,
    response,
    intentHash,
    payload,
    issue,
    wire,
    send,
    objects,
  };
}

describe('pq1 authenticated receive', () => {
  it.each([
    false,
    true,
  ])('verifies the sender and accepts the full signed text intent (WebAuthn %s)', async (webauthn) => {
    const { decrypt, last, intentHash, accept } = await setup({ webauthn });
    const result = await decrypt({ ...input, senderAuthFpr: pending.senderAuthFpr });
    expect(result).toEqual({
      ok: true,
      data: {
        deliveredAt: timestamp,
        receiverPubFpr,
        cipherVersion: version,
        payload: { kind: 'text', text },
      },
    });
    expect(decapsulatePq1).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      { uuid, version, receiverPubFpr, payloadKind: 'text' },
      material
    );
    expect(decapsulatePq1).toHaveBeenCalledBefore(accept);
    expect(await last()).toEqual({ version, deliveryHash: intentHash, acceptedAt: now() });
    expect(await decrypt()).toEqual(result);
  });

  it('rejects an incorrect WebAuthn origin or RP before recovering the seed', async () => {
    const { decrypt, accept } = await setup({ webauthn: true });
    for (const change of [{ origin: 'https://other.test' }, { hostname: 'other.test' }]) {
      vi.stubGlobal('location', { origin, hostname: 'example.test', ...change });
      expect((await decrypt()).ok).toBe(false);
    }
    expect(importXWingSeed).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
  });

  it('stops on invalid input, missing pins, pending keys or conflicting channel status', async () => {
    const { decrypt, storage, send, status, wire, accept } = await setup();
    for (const change of [{ cryptoSuite: CRYPTO_SUITE.RSA }, { uuid: 'bad' }, { passphrase: '' }])
      expect((await decrypt({ ...input, ...change } as typeof input)).ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
    const load = vi.spyOn(storage, 'load');
    const confirmed = { ...pending, state: 'confirmed' as const };
    for (const record of [
      null,
      pending,
      { ...confirmed, senderAuthFpr: undefined },
      { ...confirmed, uuid: vectors.file.intent.uuid },
      { ...confirmed, cryptoSuite: CRYPTO_SUITE.RSA },
    ]) {
      load.mockResolvedValueOnce(record as Pq1LocalKey | null);
      expect((await decrypt()).ok).toBe(false);
    }
    expect((await decrypt({ ...input, senderAuthFpr: vectors.senderAuthFpr })).ok).toBe(false);
    for (const change of [
      { cryptoSuite: undefined },
      { cryptoSuite: CRYPTO_SUITE.RSA },
      { state: 'locked' },
      { receiverPubFpr: vectors.file.intent.receiverPubFpr },
    ]) {
      wire.status = { ...status, ...change };
      expect((await decrypt()).ok).toBe(false);
    }
    expect(send.mock.calls.every(([url]) => url === `/api/public/${uuid}`)).toBe(true);
    expect(accept).not.toHaveBeenCalled();
  });

  it('requires both pins, a matching version and a valid signature before key recovery', async () => {
    const { decrypt, storage, status, response, wire, payload, accept } = await setup();
    if (!('cipherBundle' in payload)) throw new Error('Expected text');
    const auth = response.deliveryAuth;
    for (const change of [
      { deliveryAuth: undefined },
      { cryptoSuite: undefined },
      { receiverPubFpr: vectors.file.intent.receiverPubFpr },
      { cipherVersion: version + 1 },
      { deliveryAuth: { ...auth, proof: { softkeySignature: '00'.repeat(64) } } },
      { deliveryAuth: { ...auth, meta: { ...auth.meta, timestamp: timestamp + 1 } } },
      { cipherBundle: { ...payload.cipherBundle, kdfSalt: vectors.file.intent.fileRef.kdfSalt } },
      { cipherBundle: { ...payload.cipherBundle, encContentKey: nonce } },
      { fileRef: vectors.file.intent.fileRef },
    ]) {
      wire.delivery = { ...response, ...change };
      expect((await decrypt()).ok).toBe(false);
    }
    wire.delivery = response;
    vi.spyOn(storage, 'load').mockResolvedValueOnce({
      ...pending,
      state: 'confirmed',
      senderAuthFpr: pending.receiverPubFpr,
    });
    expect((await decrypt()).ok).toBe(false);
    for (const change of [{ version }, { adminMode: 'webauthn' }]) {
      wire.status = { ...status, ...change };
      expect((await decrypt()).ok).toBe(false);
    }
    expect(supportsNativeXWing).not.toHaveBeenCalled();
    expect(importXWingSeed).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
  });

  it('checks the signed AAD and ciphertext digest independently of the signature', async () => {
    const { decrypt, issue, payload, wire, accept } = await setup();
    if (!('cipherBundle' in payload)) throw new Error('Expected text');
    for (const change of [{ aad: nonce }, { ciphertextHash: receiverPubFpr }]) {
      wire.delivery = (
        await issue({ cipherBundle: { ...payload.cipherBundle, ...change } })
      ).response;
      expect(await decrypt()).toMatchObject({ ok: false, error: { code: 'INTEGRITY_MISMATCH' } });
    }
    expect(importXWingSeed).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
  });

  it('rejects same-version re-signing with changed metadata and old versions before key recovery', async () => {
    const { decrypt, issue, intentHash, payload, wire, last, response, storage } = await setup();
    expect((await decrypt()).ok).toBe(true);
    wire.delivery = (await issue(payload, { expireAt: timestamp + 1000 })).response;
    expect((await decrypt()).ok).toBe(false);
    expect(await last()).toMatchObject({ deliveryHash: intentHash });
    const newer = {
      version: version + 1,
      deliveryHash: pending.receiverPubFpr,
      acceptedAt: UnixMsSchema.parse(now() + 1),
    };
    expect(await storage.acceptDelivery({ ...pending, state: 'confirmed' }, newer)).toBe(true);
    wire.delivery = response;
    expect((await decrypt()).ok).toBe(false);
    expect(importXWingSeed).toHaveBeenCalledOnce();
    expect(await last()).toEqual(newer);
  });

  it('keeps crypto errors opaque and never releases or accepts failed decryptions', async () => {
    const { decrypt, accept } = await setup();
    vi.mocked(supportsNativeXWing).mockResolvedValueOnce(false);
    expect(await decrypt()).toMatchObject({ ok: false, error: { code: 'KEM_UNAVAILABLE' } });
    expect(importXWingSeed).not.toHaveBeenCalled();
    const failure = await decrypt({ ...input, passphrase: 'Incorrect-passphrase' });
    expect(failure).toEqual({
      ok: false,
      error: { ok: false, code: 'CRYPTO_ERROR', stage: 'decrypt.crypto' },
    });
    vi.mocked(decapsulatePq1).mockRejectedValueOnce(new Error('KEM failure'));
    expect(await decrypt()).toEqual(failure);
    vi.mocked(decapsulatePq1).mockResolvedValueOnce({
      key: await generateAesKey(),
      context: await pq1ContentContext(
        { uuid, receiverPubFpr, version, payloadKind: 'text' },
        material
      ),
    });
    expect(await decrypt()).toEqual(failure);
    expect(accept).not.toHaveBeenCalled();
  });

  it('rejects authenticated but malformed UTF-8, length prefixes and extra padding blocks', async () => {
    const invalid = new Uint8Array(AES_GCM.PAD_BLOCK_DEFAULT).fill(255);
    for (const padded of [padPlaintext(Uint8Array.of(255)), invalid, new Uint8Array(8192)]) {
      const { decrypt, accept } = await setup({ padded });
      expect((await decrypt()).ok).toBe(false);
      expect(accept).not.toHaveBeenCalled();
    }
  });

  it('does not release plaintext when another tab advances the version during decryption', async () => {
    const { decrypt, storage, accept, last } = await setup();
    const commit = storage.acceptDelivery;
    const newer = {
      version: version + 1,
      deliveryHash: pending.receiverPubFpr,
      acceptedAt: UnixMsSchema.parse(now()),
    };
    accept.mockImplementationOnce(async (record, delivery) => {
      await commit(record, newer);
      return commit(record, delivery);
    });
    expect(await decrypt()).toMatchObject({ ok: false, error: { code: 'INTEGRITY_MISMATCH' } });
    expect(await last()).toEqual(newer);
  });

  it('commits only after every ordered file chunk and the complete envelope have passed', async () => {
    const { decrypt, objects, wire, accept, last, intentHash } = await setup({
      fileBytes: encodeFileSharePayload(file),
      webauthn: true,
    });
    expect(objects).toHaveLength(2);
    wire.targets.reverse();
    expect((await decrypt()).ok).toBe(false);
    wire.targets.reverse();
    const tail = objects.at(-1);
    if (!tail) throw new Error('Missing file tail');
    objects[1] = new Uint8Array(tail.length);
    const partial = await decrypt();
    expect(partial).toMatchObject({ ok: false, error: { stage: 'decrypt.file-chunk.hash' } });
    expect(partial).not.toHaveProperty('data');
    expect(accept).not.toHaveBeenCalled();
    objects[1] = tail;
    accept.mockRejectedValueOnce(new Error('aborted'));
    const aborted = await decrypt();
    expect(aborted).toMatchObject({ ok: false, error: { code: 'KEY_STORAGE_ERROR' } });
    expect(aborted).not.toHaveProperty('data');
    expect(await last()).toBeUndefined();
    expect(await decrypt()).toMatchObject({
      ok: true,
      data: { payload: { ...file, kind: 'file', size: file.bytes.length } },
    });
    expect(await last()).toEqual({ version, deliveryHash: intentHash, acceptedAt: now() });
  });

  it('rejects authenticated file data without a valid header or with the wrong body size', async () => {
    const envelope = encodeFileSharePayload(file);
    const invalidUtf8 = envelope.slice();
    invalidUtf8[invalidUtf8.indexOf('b'.charCodeAt(0), 8)] = 255;
    function extraField(field: string) {
      const bytes = utf8(field);
      const result = new Uint8Array(envelope.length + bytes.length);
      result.set(envelope.subarray(0, 9));
      result.set(bytes, 9);
      result.set(envelope.subarray(9), 9 + bytes.length);
      const view = new DataView(result.buffer);
      view.setUint32(4, view.getUint32(4) + bytes.length);
      return result;
    }
    for (const fileBytes of [
      utf8('invalid'),
      envelope.slice(0, -1),
      invalidUtf8,
      extraField('"size":3,'),
      extraField('"extra":1,'),
    ]) {
      const { decrypt, accept } = await setup({ fileBytes });
      const result = await decrypt();
      expect(result).toMatchObject({ ok: false, error: { code: 'INTEGRITY_MISMATCH' } });
      expect(result).not.toHaveProperty('data');
      expect(accept).not.toHaveBeenCalled();
    }
  });
});
