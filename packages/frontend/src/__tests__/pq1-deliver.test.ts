import {
  AES_GCM,
  CRYPTO_SUITE,
  computeIntentHash,
  decodeBase64Url,
  encodeBase64Url,
} from '@zerolink/shared';
import {
  decryptAesGcmRaw,
  importAesKeyFromBytes,
  unpadPlaintext,
} from '@zerolink/shared/crypto/aes';
import { encapsulatePq1, supportsNativeXWing } from '@zerolink/shared/crypto/xwing';
import {
  Pq1FileRefSchema,
  Pq1MaterialSchema,
  pq1ContentContext,
  pq1TextAad,
  pq1UpdateChallenge,
} from '@zerolink/shared/pq1';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import vectors from '../../../../protocol-fixtures/pq1.json';
import { createPq1ApiClient } from '../api/pq1-client';
import { executePq1Deliver } from '../crypto/orchestrator-pq1-deliver';
import { uploadPq1File } from '../crypto/orchestrator-pq1-multipart';
import { assertWithWebAuthn } from '../crypto/webauthn';

vi.mock('@zerolink/shared/crypto/xwing', () => ({
  encapsulatePq1: vi.fn(),
  supportsNativeXWing: vi.fn(),
}));
vi.mock('../crypto/orchestrator-pq1-multipart', () => ({ uploadPq1File: vi.fn() }));
vi.mock('../crypto/webauthn', () => ({ assertWithWebAuthn: vi.fn() }));

const { uuid, receiverPubFpr, cipherBundle } = vectors.text.intent;
const { receiverPubRaw } = vectors.text;
const cryptoSuite = CRYPTO_SUITE.PQ1;
const id = encodeBase64Url(new Uint8Array([1, 2, 3]));
const credential = { type: 'public-key', id } as const;
const input = {
  uuid,
  cryptoSuite,
  profile: 'secure',
  plaintext: 'Example ✓',
  expectedReceiverPubFpr: receiverPubFpr,
} as const;
const challenge = {
  id: vectors.deletion.challengeId,
  seed: vectors.deletion.challengeSeed,
  expiresAt: 1700000060000,
};
const response = {
  ok: true,
  cryptoSuite,
  securityProfile: 'secure',
  adminMode: 'webauthn',
  challenge,
  allowCredentials: [credential],
  receiverPubRaw,
  receiverPubFpr,
};
function setup(overrides: object = {}) {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ...response, currentVersion: 1, ...overrides }))
    .mockResolvedValueOnce(Response.json({ ok: true, cryptoSuite }));
  return {
    send,
    deps: {
      client: createPq1ApiClient({ fetchImpl: send }),
      now: () => 1700000000000,
      randomBytes: (n: number) => new Uint8Array(n),
    },
  };
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(supportsNativeXWing).mockResolvedValue(true);
  vi.mocked(assertWithWebAuthn).mockResolvedValue({
    ok: true,
    data: {
      ...credential,
      rawId: id,
      response: { clientDataJSON: id, authenticatorData: id, signature: id },
    },
  });
});
describe('PQ1 delivery', () => {
  it.each([0, 1])('encrypts and signs the current channel version %i', async (version) => {
    const { deps, send } = setup({ currentVersion: version });
    const { kemCiphertext, kdfSalt } = cipherBundle;
    const material = Pq1MaterialSchema.parse({ cryptoSuite, kemCiphertext, kdfSalt });
    const key = await importAesKeyFromBytes(new Uint8Array(32), ['encrypt', 'decrypt']);
    vi.mocked(encapsulatePq1).mockImplementation(async (_, binding) => ({
      key,
      material,
      context: await pq1ContentContext(binding, material),
    }));
    const result = await executePq1Deliver(deps, input);
    if (!result.ok) throw new Error(result.error.code);
    const { intent, expectedChallenge } = result.data;
    if (intent.payloadKind !== 'text') throw new Error('Expected text');
    expect(intent.version).toBe(version);
    expect(intent.cipherBundle.padBlock).toBe(AES_GCM.PAD_BLOCK_STRICT);
    expect(intent.cipherBundle).not.toHaveProperty('encContentKey');
    const aad = pq1TextAad(
      await pq1ContentContext({ uuid, receiverPubFpr, version, payloadKind: 'text' }, material)
    );
    const { ciphertext, iv } = intent.cipherBundle;
    const padded = await decryptAesGcmRaw({
      key,
      iv: decodeBase64Url(iv),
      aad,
      ciphertext: decodeBase64Url(ciphertext),
    });
    expect(new TextDecoder().decode(unpadPlaintext(padded))).toBe(input.plaintext);
    expect(expectedChallenge).toBe(await pq1UpdateChallenge(uuid, await computeIntentHash(intent)));
    expect(encapsulatePq1).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(send.mock.calls[1]?.[1]?.body))).toMatchObject({
      cryptoSuite,
      uuid,
      intent,
    });
  });
  it.each([
    { receiverPubFpr: 'a'.repeat(64) },
    { receiverPubFpr: undefined, receiverPubRaw: undefined },
    {},
  ])('checks actual and displayed identity before any upload %#', async (overrides) => {
    const { deps, send } = setup(overrides);
    const result = await executePq1Deliver(deps, {
      ...input,
      expectedReceiverPubFpr: 'b'.repeat(64),
      file: { fileName: 'x', mediaType: 'text/plain', bytes: Uint8Array.of(1) },
    });
    expect(result.ok).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(encapsulatePq1).not.toHaveBeenCalled();
    expect(assertWithWebAuthn).not.toHaveBeenCalled();
  });
  it('does not sign or fall back when native encapsulation or text validation fails', async () => {
    for (const plaintext of [input.plaintext, Uint8Array.of(255)]) {
      const { deps, send } = setup();
      vi.mocked(encapsulatePq1).mockRejectedValue(new Error('failed'));
      expect(await executePq1Deliver(deps, { ...input, plaintext })).toMatchObject({
        ok: false,
        error: { code: 'CRYPTO_ERROR' },
      });
      expect(send).toHaveBeenCalledTimes(1);
    }
    expect(encapsulatePq1).toHaveBeenCalledTimes(1);
    expect(assertWithWebAuthn).not.toHaveBeenCalled();
  });

  it.each([
    'same',
    'version',
    'credential',
    'receiver',
  ])('refreshes an expired challenge after upload with %s identity', async (change) => {
    const { deps, send } = setup();
    const { intent, receiverPubRaw: raw } = vectors.file;
    const status = {
      ...response,
      receiverPubRaw: raw,
      receiverPubFpr: intent.receiverPubFpr,
      currentVersion: intent.version,
    };
    let now = deps.now();
    deps.now = () => now;
    const next = {
      ...status,
      challenge: { ...challenge, expiresAt: challenge.expiresAt + 60000 },
      ...(change === 'version' ? { currentVersion: intent.version + 1 } : {}),
      ...(change === 'credential' ? { allowCredentials: [{ ...credential, id: 'YQ' }] } : {}),
      ...(change === 'receiver' ? { receiverPubRaw, receiverPubFpr } : {}),
    };
    send
      .mockReset()
      .mockResolvedValueOnce(Response.json(status))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json(next))
      .mockResolvedValueOnce(Response.json({ ok: true, cryptoSuite }));
    vi.mocked(uploadPq1File).mockImplementationOnce(async () => {
      now = challenge.expiresAt + 1000;
      return { ok: true, data: Pq1FileRefSchema.parse(intent.fileRef) };
    });
    const result = await executePq1Deliver(deps, {
      ...input,
      uuid: intent.uuid,
      expectedReceiverPubFpr: intent.receiverPubFpr,
      file: {
        fileName: 'sample.bin',
        mediaType: 'application/octet-stream',
        bytes: Uint8Array.of(1),
      },
    });
    expect(uploadPq1File).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[2]?.[0]).toBe(`/api/manage/compound_begin/${intent.uuid}`);
    if (change === 'same') {
      expect(result).toMatchObject({
        ok: true,
        data: { intent: { fileRef: intent.fileRef, timestamp: now } },
      });
      expect(send).toHaveBeenCalledTimes(4);
    } else {
      expect(result).toMatchObject({ ok: false, error: { stage: 'deliver.refresh' } });
      expect(send).toHaveBeenCalledTimes(3);
      expect(assertWithWebAuthn).not.toHaveBeenCalled();
    }
  });
});
