import { afterEach, describe, expect, it, vi } from 'vitest';
import { CRYPTO_SUITE, PQ1 } from '../../constants.ts';
import { encodeBase64Url } from '../../senderAuth.ts';
import {
  encapsulatePq1,
  importXWingSeed,
  supportsNativeXWing,
  withXWingReceiver,
} from '../xwing.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('native X-Wing boundary', () => {
  it('does not generate keys outside a secure context', async () => {
    vi.stubGlobal('isSecureContext', false);
    const generate = vi.spyOn(crypto.subtle, 'generateKey');
    expect(await supportsNativeXWing()).toBe(false);
    expect(generate).not.toHaveBeenCalled();
  });

  it('rejects implementations that only support ML-KEM without falling back', async () => {
    vi.stubGlobal('isSecureContext', true);
    const generate = vi.spyOn(crypto.subtle, 'generateKey').mockRejectedValue(new Error());
    expect(await supportsNativeXWing()).toBe(false);
    expect(generate).toHaveBeenCalledExactlyOnceWith(CRYPTO_SUITE.PQ1, true, [
      'encapsulateKey',
      'decapsulateKey',
    ]);
  });

  it('wipes the exported seed even when wrapping fails', async () => {
    vi.stubGlobal('isSecureContext', true);
    const seed = new Uint8Array(PQ1.SEED_BYTES).fill(1);
    vi.spyOn(crypto.subtle, 'generateKey').mockResolvedValue({} as CryptoKeyPair);
    vi.spyOn(crypto.subtle, 'exportKey')
      .mockResolvedValueOnce(new ArrayBuffer(PQ1.PUBLIC_BYTES))
      .mockResolvedValueOnce(seed.buffer);
    await expect(
      withXWingReceiver(async () => {
        throw new Error('abort');
      })
    ).rejects.toThrow('abort');
    expect(seed.every((value) => value === 0)).toBe(true);
  });

  it('rejects malformed keys and a mismatched pin before native import', async () => {
    vi.stubGlobal('isSecureContext', true);
    const load = vi.spyOn(crypto.subtle, 'importKey');
    await expect(importXWingSeed(new Uint8Array(31))).rejects.toThrow();
    const raw = encodeBase64Url(new Uint8Array(PQ1.PUBLIC_BYTES));
    await expect(
      encapsulatePq1(raw, {
        uuid: 'a'.repeat(21),
        receiverPubFpr: '0'.repeat(64),
        version: 0,
        payloadKind: 'text',
      })
    ).rejects.toThrow();
    expect(load).not.toHaveBeenCalled();
  });
});
