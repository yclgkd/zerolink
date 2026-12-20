import { encodeBase64Url } from '@zerolink/shared';
import {
  Pq1FileCompleteResponseSchema,
  Pq1FileFetchResponseSchema,
  Pq1FileInitiateResponseSchema,
  verifyPq1DeliveryProof,
} from '@zerolink/shared/pq1';
import { expect, it, vi } from 'vitest';
import vectors from '../../../../protocol-fixtures/pq1.json';
import { sha256Hex } from '../crypto/bytes.ts';
import { signedChannel } from './helpers/pq1-management.ts';
import { cryptoSuite, uuid } from './helpers/pq1-worker.ts';
import { dispatch } from './helpers/worker-fixtures.ts';

vi.mock('../crypto/attestation.ts', () => ({ verifyAttestation: vi.fn() }));

it.each([
  false,
  true,
])('binds multipart authorization through replacement for secure=%s', async (secure) => {
  const { h, prepare, pins, fetchPayload } = await signedChannel(secure);
  Object.assign(h.env, {
    FILE_MULTIPART_SUPPORTED: true,
    FILE_MAX_BYTES: 32,
    FILE_CHUNK_SIZE_BYTES: 8,
    FILE_MAX_CHUNKS: 4,
    FILE_MULTIPART_THRESHOLD_BYTES: 16,
  });
  const sizes = { channelUuid: uuid, chunkCount: 2, totalCiphertextBytes: 45 };
  const initiate = (input: object) => h.dispatch('/api/file/initiate', 'POST', input);
  expect((await initiate(sizes)).status).toBe(409);
  const upload = Pq1FileInitiateResponseSchema.parse(
    await (await initiate({ ...sizes, cryptoSuite })).json()
  );
  const data = ['a'.repeat(24), 'b'.repeat(21)];
  const chunks = await Promise.all(
    upload.chunks.map(async ({ index, uploadUrl }) => {
      const body = data[index] ?? '';
      const response = await dispatch(
        h.env,
        new URL(uploadUrl, 'https://test').pathname,
        'PUT',
        body,
        true
      );
      expect(response.status).toBe(200);
      return {
        index,
        etag: response.headers.get('ETag'),
        ciphertextBytes: body.length,
        ciphertextHash: await sha256Hex([new TextEncoder().encode(body)]),
      };
    })
  );
  const { baseIv, kemCiphertext, kdfSalt } = vectors.file.intent.fileRef;
  const request = {
    ...sizes,
    cryptoSuite,
    uploadId: upload.uploadId,
    baseIv,
    kemCiphertext,
    kdfSalt,
    chunkSizeBytes: 8,
    totalPlaintextBytes: 13,
    chunks,
  };
  const complete = (input: object = request) => h.dispatch('/api/file/complete', 'POST', input);
  expect((await complete({ ...request, channelUuid: vectors.file.intent.uuid })).status).toBe(400);
  expect((await complete({ ...request, chunks: [...chunks].reverse() })).status).toBe(400);
  expect(
    (
      await complete({
        ...request,
        chunks: chunks.map((c) => ({ ...c, ciphertextHash: '0'.repeat(64) })),
      })
    ).status
  ).toBe(400);
  const { fileRef } = Pq1FileCompleteResponseSchema.parse(await (await complete()).json());
  expect(await (await complete()).json()).toMatchObject({ fileRef });
  for (const bad of [
    { ...fileRef, kdfSalt: encodeBase64Url(new Uint8Array(32).fill(7)) },
    {
      ...fileRef,
      chunks: fileRef.chunks.map((c) => ({
        ...c,
        storageKey: c.storageKey.replace(uuid, vectors.file.intent.uuid),
      })),
    },
  ]) {
    expect((await (await prepare('update', bad)).submit()).status).toBe(400);
  }
  expect((await (await prepare('update', fileRef)).submit()).status).toBe(200);
  expect(await verifyPq1DeliveryProof(await (await fetchPayload()).json(), pins)).toBe(true);
  const downloads = Pq1FileFetchResponseSchema.parse(
    await (await h.dispatch(`/api/file/fetch/${uuid}`, 'GET')).json()
  );
  for (const { downloadUrl, index } of downloads.chunks)
    expect(await (await h.dispatch(downloadUrl, 'GET')).text()).toBe(data[index]);
  expect((await (await prepare('update')).submit()).status).toBe(200);
  for (const { downloadUrl } of downloads.chunks)
    expect((await h.dispatch(downloadUrl, 'GET')).status).toBe(404);
  for (const part of fileRef.chunks)
    expect(await h.env.FILE_BUCKET?.head(part.storageKey)).toBeNull();
});
