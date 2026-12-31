import { AES_GCM, CRYPTO_SUITE, encodeBase64Url, type FileSharePolicy } from '@zerolink/shared';
import { wipeBytes } from '@zerolink/shared/crypto/aes';
import { encapsulatePq1 } from '@zerolink/shared/crypto/xwing';
import {
  type Pq1Context,
  Pq1FileCompleteResponseSchema,
  Pq1FileCompleteSchema,
  Pq1FileFetchResponseSchema,
  Pq1FileInitiateResponseSchema,
  Pq1FileInitiateSchema,
  Pq1FileRefSchema,
  pq1ChunkAad,
  pq1ContentContext,
} from '@zerolink/shared/pq1';
import type { Pq1ApiClient } from '../api/pq1-client';
import {
  decryptMultipartChunks,
  prepareMultipartUpload,
  uploadMultipartChunks,
} from './orchestrator-multipart';
import type { CryptoOrchestratorResult, DeliverSecretInput } from './orchestrator-types';
import { toError } from './orchestrator-utils';
import { computeSha256Hex } from './protocol-utils';

type Pq1FileRef = ReturnType<typeof Pq1FileRefSchema.parse>;
type FileBinding = Omit<Pq1Context, 'materialHash' | 'payloadKind'> & { payloadKind: 'file' };

async function matchesUpload(
  request: ReturnType<typeof Pq1FileCompleteSchema.parse>,
  ref: Pq1FileRef
) {
  // R2 scopes the final objects to the channel. S3 uses a digest of the upload token.
  const prefix =
    ref.storageBackend === 'r2'
      ? `files/${request.channelUuid}/${request.uploadId}`
      : `files/pq1.${await computeSha256Hex(new TextEncoder().encode(request.uploadId))}`;
  return (
    ref.cryptoSuite === request.cryptoSuite &&
    ref.kemCiphertext === request.kemCiphertext &&
    ref.kdfSalt === request.kdfSalt &&
    ref.baseIv === request.baseIv &&
    ref.chunkSizeBytes === request.chunkSizeBytes &&
    ref.chunkCount === request.chunkCount &&
    ref.totalPlaintextBytes === request.totalPlaintextBytes &&
    ref.totalCiphertextBytes === request.totalCiphertextBytes &&
    ref.chunks.every(({ index, ciphertextHash, ciphertextBytes, storageKey }) => {
      const sent = request.chunks[index];
      return (
        sent?.ciphertextHash === ciphertextHash &&
        sent.ciphertextBytes === ciphertextBytes &&
        storageKey === `${prefix}/final/${String(index).padStart(4, '0')}.bin`
      );
    })
  );
}

export async function uploadPq1File(
  client: Pq1ApiClient,
  file: NonNullable<DeliverSecretInput['file']>,
  policy: FileSharePolicy,
  receiverPubRaw: string,
  binding: FileBinding,
  isCurrent?: () => boolean
): Promise<CryptoOrchestratorResult<Pq1FileRef>> {
  const fileBytes = file.bytes?.byteLength ?? file.blob?.size;
  if (fileBytes === undefined || (file.size !== undefined && file.size !== fileBytes)) {
    return toError('BAD_REQUEST', 'deliver.multipart');
  }
  if (!policy.multipartSupported) return toError('FILE_STORAGE_UNAVAILABLE', 'deliver.file-policy');
  if (fileBytes > policy.maxFileBytes) return toError('FILE_TOO_LARGE', 'deliver.file-policy');

  let prefix: Uint8Array | undefined;
  let baseIv: Uint8Array | undefined;
  try {
    const source = prepareMultipartUpload(file, policy.chunkSizeBytes);
    prefix = source.prefixBytes;
    const { chunkCount, chunkSizeBytes, totalPlaintextBytes, totalCiphertextBytes } = source;
    if (chunkCount > policy.maxChunks) return toError('FILE_TOO_LARGE', 'deliver.multipart');

    const channelUuid = binding.uuid;
    if (isCurrent && !isCurrent())
      return toError('REQUEST_SUPERSEDED', 'deliver.file-upload.initiate');
    const initiate = await client.fileUploadInitiate(
      Pq1FileInitiateSchema.parse({
        cryptoSuite: CRYPTO_SUITE.PQ1,
        channelUuid,
        chunkCount,
        totalCiphertextBytes,
      })
    );
    if (!initiate.ok) return toError(initiate.error.code, 'deliver.file-upload.initiate');
    const targets = Pq1FileInitiateResponseSchema.safeParse(initiate.data);
    if (!targets.success || targets.data.chunks.length !== chunkCount) {
      return toError('INTEGRITY_MISMATCH', 'deliver.file-upload.initiate');
    }

    const { material, context, key } = await encapsulatePq1(receiverPubRaw, binding);
    baseIv = crypto.getRandomValues(new Uint8Array(AES_GCM.IV_LENGTH));
    const dimensions = { chunkCount, chunkSizeBytes, totalPlaintextBytes };
    const upload = await uploadMultipartChunks(
      client,
      source,
      targets.data.chunks,
      key,
      baseIv,
      (index) => pq1ChunkAad(context, { ...dimensions, index }),
      isCurrent
    );
    if (!upload.ok) return upload;

    const request = Pq1FileCompleteSchema.parse({
      channelUuid,
      uploadId: targets.data.uploadId,
      ...material,
      ...dimensions,
      totalCiphertextBytes,
      baseIv: encodeBase64Url(baseIv),
      chunks: upload.data,
    });
    if (isCurrent && !isCurrent())
      return toError('REQUEST_SUPERSEDED', 'deliver.file-upload.complete');
    const complete = await client.fileUploadComplete(request);
    if (!complete.ok) return toError(complete.error.code, 'deliver.file-upload.complete');
    const response = Pq1FileCompleteResponseSchema.safeParse(complete.data);
    if (!response.success || !(await matchesUpload(request, response.data.fileRef))) {
      return toError('INTEGRITY_MISMATCH', 'deliver.file-upload.complete');
    }
    return { ok: true, data: response.data.fileRef };
  } catch {
    return toError('CRYPTO_ERROR', 'deliver.multipart');
  } finally {
    wipeBytes(baseIv);
    wipeBytes(prefix);
  }
}

export async function decryptPq1File(
  client: Pq1ApiClient,
  uuid: string,
  fileRef: Pq1FileRef,
  key: CryptoKey,
  context: Pq1Context
): Promise<CryptoOrchestratorResult<Uint8Array>> {
  const parsed = Pq1FileRefSchema.safeParse(fileRef);
  if (!parsed.success || context.uuid !== uuid || context.payloadKind !== 'file') {
    return toError('INTEGRITY_MISMATCH', 'decrypt.file-ref');
  }
  const ref = parsed.data;
  const { version, receiverPubFpr, payloadKind } = context;
  try {
    const bound = await pq1ContentContext({ uuid, version, receiverPubFpr, payloadKind }, ref);
    if (bound.materialHash !== context.materialHash) {
      return toError('INTEGRITY_MISMATCH', 'decrypt.file-ref');
    }
    const fetch = await client.fileFetch(uuid);
    if (!fetch.ok) return toError(fetch.error.code, 'decrypt.file-fetch');
    const targets = Pq1FileFetchResponseSchema.safeParse(fetch.data);
    const { chunkCount, chunkSizeBytes, totalPlaintextBytes } = ref;
    if (!targets.success || targets.data.chunks.length !== chunkCount) {
      return toError('INTEGRITY_MISMATCH', 'decrypt.file-fetch');
    }
    return await decryptMultipartChunks(client, ref, targets.data.chunks, key, (index) =>
      pq1ChunkAad(bound, { index, chunkCount, chunkSizeBytes, totalPlaintextBytes })
    );
  } catch {
    return toError('CRYPTO_ERROR', 'decrypt.multipart');
  }
}
