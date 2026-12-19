// @vitest-environment jsdom

import 'fake-indexeddb/auto';

import {
  DecryptFetchResponseSchema,
  decodeBase64Url,
  parseManageFragment,
  parseShareFragment,
  RSAPublicKeyJWKSchema,
  WrappedPrivateKeySchema,
} from '@zerolink/shared';
import { importReceiverPublicKeyFromJwk } from '@zerolink/shared/crypto/rsa';
import { describe, expect, it, vi } from 'vitest';
import baseline from '../../../../protocol-fixtures/rsa-v0.8.0.json';
import { computeReceiverPubFingerprint } from '../crypto/orchestrator-utils';
import { unwrapSoftkeyPrivateKey } from '../crypto/softkey';
import { createIndexedDbReceiverKeyStorage } from '../crypto/storage';
import { deserializeWrappedKeyCompact } from '../crypto/wrapped-key-codec';
import { createOrchestrator } from './helpers/orchestrator-fixtures';

const { uuid, receiverPubFpr, senderAuthFpr, updatedAt } = baseline.envelope;
const passphrase = 'Synthetic-v080#1';
const wrappedPrivateKey = WrappedPrivateKeySchema.parse(baseline.envelope.wrappedPrivateKey);

describe('v0.8.0 frozen RSA channels', () => {
  it('keeps the SPKI fingerprint, optional anchor and Quick management key', async () => {
    const key = await importReceiverPublicKeyFromJwk(
      RSAPublicKeyJWKSchema.parse(baseline.receiverPubJwk)
    );
    expect(await computeReceiverPubFingerprint(key)).toBe(receiverPubFpr);
    const { share, unanchored, manage, secure } = baseline.links;
    const fragment = (path: string) => new URL(path, 'https://example.test').hash;
    const anchored = parseShareFragment(fragment(share));
    expect(anchored.senderAuthFpr).toBe(senderAuthFpr);
    expect(parseShareFragment(fragment(unanchored))).toEqual({ ...anchored, senderAuthFpr: null });
    expect(parseManageFragment(fragment(secure)).wrappedKeyCompact).toBeNull();
    const wk = deserializeWrappedKeyCompact(
      parseManageFragment(fragment(manage)).wrappedKeyCompact ?? ''
    );
    if (!wk) throw new Error('Invalid v0.8.0 management key');
    expect((await unwrapSoftkeyPrivateKey(wk, passphrase)).usages).toEqual(['sign']);
  });

  it('recovers anchored text, accepts a signed file update and refuses rollback', async () => {
    const storage = createIndexedDbReceiverKeyStorage({ dbName: 'rsa-v080' });
    await storage.save({
      uuid,
      receiverPubFpr,
      senderAuthFpr,
      wrappedPrivateKey,
      updatedAt,
      lastAcceptedDelivery: {
        version: baseline.text.cipherVersion,
        ciphertextHash: baseline.text.cipherBundle.ciphertextHash,
        acceptedAt: updatedAt,
      },
    });
    const { orchestrator, apiClient } = createOrchestrator(
      { receiverKeyStorage: storage },
      { useFastKdf: false }
    );
    vi.mocked(apiClient.publicStatus).mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        ok: true,
        state: 'delivered',
        adminMode: 'softkey',
        securityProfile: 'quick',
        receiverPubFpr: DecryptFetchResponseSchema.parse(baseline.text).receiverPubFpr,
      },
    });
    vi.mocked(apiClient.fileFetch).mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        ok: true,
        chunks: baseline.objects.map((_, index) => ({ index, downloadUrl: String(index) })),
      },
    });
    vi.mocked(apiClient.fileDownloadChunk).mockImplementation(async (url) => ({
      ok: true,
      status: 200,
      data: decodeBase64Url(baseline.objects[Number(url)] ?? ''),
    }));
    const decrypt = (input: unknown) => {
      vi.mocked(apiClient.decryptFetch).mockResolvedValue({
        ok: true,
        status: 200,
        data: DecryptFetchResponseSchema.parse(input),
      });
      return orchestrator.decryptDelivered({ uuid, passphrase });
    };
    expect(await decrypt({ ...baseline.text, deliveryAuth: undefined })).toMatchObject({
      ok: false,
      error: { code: 'INTEGRITY_MISMATCH' },
    });
    expect(await decrypt(baseline.text)).toMatchObject({
      ok: true,
      data: { payload: { kind: 'text', text: 'Synthetic v0.8.0' } },
    });
    expect(await decrypt(baseline.file)).toMatchObject({
      ok: true,
      data: { payload: { kind: 'file', fileName: 'test.bin', bytes: Uint8Array.of(0, 1, 255) } },
    });
    expect(await decrypt(baseline.text)).toMatchObject({
      ok: false,
      error: { code: 'INTEGRITY_MISMATCH' },
    });
    expect((await storage.load(uuid))?.lastAcceptedDelivery?.version).toBe(2);
    await storage.save({ uuid, receiverPubFpr, wrappedPrivateKey, updatedAt });
    expect(await decrypt(baseline.text)).toMatchObject({
      ok: false,
      error: { code: 'INTEGRITY_MISMATCH' },
    });
    expect(await decrypt({ ...baseline.text, deliveryAuth: undefined })).toMatchObject({
      ok: true,
      data: { payload: { kind: 'text', text: 'Synthetic v0.8.0' } },
    });
  });
});
