import type { Base64Url, UUID } from '@zerolink/shared';
import { afterEach, expect, it, vi } from 'vitest';
import {
  asHex,
  asUnixMs,
  createChannelRecord,
  createCommitLockParams,
  setupRealReceiverKey,
} from '../do/__tests__/helpers/vault-fixtures.ts';
import { CHANNEL_RECORD_KEY } from '../do/SecretVault.ts';
import {
  createFileDownloadToken,
  createFileUploadId,
  parseFileDownloadToken,
  parseFileUploadId,
} from '../file-storage.ts';
import { dispatch } from './helpers/worker-fixtures.ts';
import { createWorkerProtocolHarness } from './helpers/worker-protocol-fixtures.ts';

const deadline = Date.UTC(2030, 1, 1);
const uuid = 'abcdefghijklmnopqrstu' as UUID;
const upload = { channelUuid: uuid, chunkCount: 1, totalCiphertextBytes: 24 };
const ciphertextHash = asHex('a'.repeat(64));
const storageKey = `files/${uuid}/legacy/final/0000.bin`;
const session = { issuedAt: asUnixMs(deadline - 10), expiresAt: asUnixMs(deadline + 10000) };
async function setup() {
  await setupRealReceiverKey();
  vi.useFakeTimers().setSystemTime(deadline - 1);
  const h = createWorkerProtocolHarness({
    CRYPTO_CREATE_POLICY: 'pq-only',
    RSA_SUNSET_AT: new Date(deadline).toISOString(),
  });
  Object.assign(h.env, {
    FILE_MULTIPART_SUPPORTED: true,
    FILE_MAX_BYTES: 32,
    FILE_CHUNK_SIZE_BYTES: 8,
    FILE_MAX_CHUNKS: 4,
    FILE_MULTIPART_THRESHOLD_BYTES: 16,
  });
  const { receiverPubJwk: pubJwk, receiverPubFpr: pubFpr, lockedAt } = createCommitLockParams();
  h.getVault(uuid).snapshot.set(CHANNEL_RECORD_KEY, {
    ...createChannelRecord(),
    state: 'delivered',
    receiver: { pubJwk, pubFpr, lockedAt },
    deliveredAt: Date.now(),
    version: 1,
    fileRef: {
      storageBackend: 'r2',
      chunkCount: 1,
      baseIv: 'iv',
      encContentKey: 'key',
      chunkSizeBytes: 8,
      totalPlaintextBytes: 8,
      totalCiphertextBytes: 24,
      chunks: [{ index: 0, ciphertextHash, ciphertextBytes: 24, storageKey }],
    },
  });
  await h.env.FILE_BUCKET?.put(storageKey, 'a'.repeat(24));
  return h;
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it('limits new file grants to the earlier channel deadline', async () => {
  const h = await setup();
  const { uploadId } = await (await h.dispatch('/api/file/initiate', 'POST', upload)).json<{
    uploadId: Base64Url;
  }>();
  expect((await parseFileUploadId(h.env.COMMIT_TOKEN_SECRET, uploadId))?.expiresAt).toBe(deadline);
  const { chunks } = await (await h.dispatch(`/api/file/fetch/${uuid}`, 'GET')).json<{
    chunks: { downloadUrl: string }[];
  }>();
  const token = new URL(chunks[0]?.downloadUrl ?? '', 'https://test').searchParams.get('token');
  expect((await parseFileDownloadToken(h.env.COMMIT_TOKEN_SECRET, token ?? ''))?.expiresAt).toBe(
    deadline
  );
  const publicResponse = await h.dispatch(`/api/public/${uuid}`, 'GET');
  expect(publicResponse.headers.has('X-ZeroLink-Expires-At')).toBe(false);
  vi.setSystemTime(deadline);
  expect(
    (await dispatch(h.env, `/api/file/chunk/${uuid}/${uploadId}/0`, 'PUT', 'a'.repeat(24), true))
      .status
  ).toBe(404);
});
it('denies still-valid old upload and download grants at D', async () => {
  const h = await setup();
  const secret = h.env.COMMIT_TOKEN_SECRET;
  const uploadId = await createFileUploadId(secret, { v: '1', ...upload, ...session });
  const token = await createFileDownloadToken(secret, {
    v: '1',
    channelUuid: uuid,
    index: 0,
    storageKey,
    ...session,
  });
  vi.setSystemTime(deadline);
  expect(
    (await dispatch(h.env, `/api/file/chunk/${uuid}/${uploadId}/0`, 'PUT', 'a'.repeat(24), true))
      .status
  ).toBe(404);
  expect(
    (
      await h.dispatch('/api/file/complete', 'POST', {
        uploadId,
        baseIv: 'iv',
        encContentKey: 'key',
        chunkSizeBytes: 8,
        totalPlaintextBytes: 8,
        totalCiphertextBytes: 24,
        chunks: [{ index: 0, ciphertextHash, ciphertextBytes: 24, etag: 'etag' }],
      })
    ).status
  ).toBe(404);
  expect((await h.dispatch(`/api/file/dl/${uuid}/0?token=${token}`, 'GET')).status).toBe(404);
  expect((await h.dispatch('/api/file/initiate', 'POST', upload)).status).toBe(404);
});

it('withholds bytes when a download crosses D in R2', async () => {
  const h = await setup();
  const token = await createFileDownloadToken(h.env.COMMIT_TOKEN_SECRET, {
    v: '1',
    channelUuid: uuid,
    index: 0,
    storageKey,
    ...session,
  });
  const bucket = h.env.FILE_BUCKET;
  if (!bucket) throw new Error('expected bucket');
  const object = await bucket.get(storageKey);
  vi.spyOn(bucket, 'get').mockImplementationOnce(async () => {
    vi.setSystemTime(deadline);
    return object;
  });
  expect((await h.dispatch(`/api/file/dl/${uuid}/0?token=${token}`, 'GET')).status).toBe(404);
});
