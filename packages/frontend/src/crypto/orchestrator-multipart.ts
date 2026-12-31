import type {
  FileDownloadChunkTarget,
  FileSharePolicy,
  FileUploadChunkTarget,
  FileUploadCompleteChunk,
  MultipartFileRef,
  RSAPublicKeyJWK,
  UUID,
  WrappedPrivateKey,
} from '@zerolink/shared';
import {
  AES_GCM,
  buildMultipartChunkAadBytes,
  concatBytes,
  deriveMultipartChunkIv,
  encodeFileSharePayloadPrefix,
  resolveMultipartChunkCount,
} from '@zerolink/shared';
import {
  decryptAesGcmRaw,
  encryptAesGcmRaw,
  importAesKeyFromBytes,
  wipeBytes,
} from '@zerolink/shared/crypto/aes';
import { unwrapPrivateKey } from '@zerolink/shared/crypto/kdf';
import {
  importReceiverPublicKeyFromJwk,
  unwrapContentKey,
  wrapContentKey,
} from '@zerolink/shared/crypto/rsa';
import type { ApiClient } from '../api/client';
import type {
  CryptoOrchestratorResult,
  DeliverSecretInput,
  ResolvedDeps,
} from './orchestrator-types';
import { asUuid, toError } from './orchestrator-utils';
import { computeSha256Hex, decodeBase64UrlBytes, encodeBase64UrlBytes } from './protocol-utils';

interface ResolvedFileInput {
  fileName: string;
  mediaType: string;
  size: number;
  readRange: (start: number, end: number) => Promise<Uint8Array>;
}

function resolveFileSize(file: NonNullable<DeliverSecretInput['file']>): number {
  if (typeof file.size === 'number' && Number.isFinite(file.size) && file.size >= 0) {
    return file.size;
  }
  if (file.bytes) {
    return file.bytes.byteLength;
  }
  if (file.blob) {
    return file.blob.size;
  }
  throw new Error('file input is missing bytes/blob content');
}

function resolveFileInput(file: NonNullable<DeliverSecretInput['file']>): ResolvedFileInput {
  const size = resolveFileSize(file);

  return {
    fileName: file.fileName,
    mediaType: file.mediaType,
    size,
    async readRange(start: number, end: number): Promise<Uint8Array> {
      const boundedStart = Math.max(0, start);
      const boundedEnd = Math.max(boundedStart, Math.min(end, size));
      if (boundedEnd === boundedStart) {
        return new Uint8Array();
      }

      if (file.bytes) {
        return Uint8Array.from(file.bytes.subarray(boundedStart, boundedEnd));
      }
      if (file.blob) {
        return new Uint8Array(await file.blob.slice(boundedStart, boundedEnd).arrayBuffer());
      }

      throw new Error('file input is missing readable content');
    },
  };
}

export async function readWholeFileInputBytes(
  file: NonNullable<DeliverSecretInput['file']>
): Promise<Uint8Array> {
  return resolveFileInput(file).readRange(0, resolveFileSize(file));
}

function buildTotalCiphertextBytes(totalPlaintextBytes: number, chunkCount: number): number {
  return totalPlaintextBytes + chunkCount * (AES_GCM.TAG_LENGTH_BITS / 8);
}

function normalizeChunkTargets<T extends { index: number }>(
  chunks: readonly T[],
  expectedCount: number
): T[] {
  const sorted = [...chunks].sort((left, right) => left.index - right.index);
  if (sorted.length !== expectedCount) {
    throw new Error('chunk target count mismatch');
  }
  for (let index = 0; index < sorted.length; index += 1) {
    if ((sorted[index]?.index ?? -1) !== index) {
      throw new Error('chunk target index mismatch');
    }
  }
  return sorted;
}

async function buildPlaintextChunk(
  file: ResolvedFileInput,
  prefixBytes: Uint8Array,
  chunkSizeBytes: number,
  chunkIndex: number
): Promise<Uint8Array> {
  const totalPlaintextBytes = prefixBytes.byteLength + file.size;
  const start = chunkIndex * chunkSizeBytes;
  const end = Math.min(totalPlaintextBytes, start + chunkSizeBytes);
  const output = new Uint8Array(end - start);
  let offset = 0;

  if (start < prefixBytes.byteLength) {
    const prefixEnd = Math.min(prefixBytes.byteLength, end);
    const prefixSlice = prefixBytes.subarray(start, prefixEnd);
    output.set(prefixSlice, offset);
    offset += prefixSlice.byteLength;
  }

  const fileStart = Math.max(0, start - prefixBytes.byteLength);
  const fileEnd = Math.max(0, end - prefixBytes.byteLength);
  if (fileEnd > fileStart) {
    let fileSlice: Uint8Array | undefined;
    try {
      fileSlice = await file.readRange(fileStart, fileEnd);
      if (fileSlice.byteLength !== fileEnd - fileStart) throw new Error('short file read');
      output.set(fileSlice, offset);
    } catch (error) {
      wipeBytes(output);
      throw error;
    } finally {
      wipeBytes(fileSlice);
    }
  }

  return output;
}

export function prepareMultipartUpload(
  input: NonNullable<DeliverSecretInput['file']>,
  chunkSizeBytes: number
) {
  const file = resolveFileInput(input);
  const prefixBytes = encodeFileSharePayloadPrefix({
    fileName: file.fileName,
    mediaType: file.mediaType,
    size: file.size,
  });
  const totalPlaintextBytes = prefixBytes.byteLength + file.size;
  const chunkCount = resolveMultipartChunkCount(totalPlaintextBytes, chunkSizeBytes);
  const totalCiphertextBytes = buildTotalCiphertextBytes(totalPlaintextBytes, chunkCount);
  return {
    file,
    prefixBytes,
    chunkSizeBytes,
    chunkCount,
    totalPlaintextBytes,
    totalCiphertextBytes,
  };
}

export async function uploadMultipartChunks(
  client: Pick<ApiClient, 'fileUploadChunk'>,
  source: ReturnType<typeof prepareMultipartUpload>,
  targets: FileUploadChunkTarget[],
  key: CryptoKey,
  baseIv: Uint8Array,
  chunkAad: (index: number) => Uint8Array,
  isCurrent?: () => boolean
): Promise<CryptoOrchestratorResult<FileUploadCompleteChunk[]>> {
  const { file, prefixBytes, chunkSizeBytes } = source;
  const chunks: FileUploadCompleteChunk[] = [];
  for (const { index, uploadUrl } of targets) {
    let plaintext: Uint8Array | undefined;
    let aad: Uint8Array | undefined;
    let iv: Uint8Array | undefined;
    let ciphertext: Uint8Array | undefined;
    try {
      plaintext = await buildPlaintextChunk(file, prefixBytes, chunkSizeBytes, index);
      aad = chunkAad(index);
      iv = deriveMultipartChunkIv(baseIv, index);
      ciphertext = (await encryptAesGcmRaw({ key, plaintext, aad, iv })).ciphertext;
      wipeBytes(plaintext);
      plaintext = undefined;
      const ciphertextHash = await computeSha256Hex(ciphertext);
      if (isCurrent && !isCurrent())
        return toError('REQUEST_SUPERSEDED', 'deliver.file-upload.chunk');
      const upload = await client.fileUploadChunk(uploadUrl, ciphertext);
      if (!upload.ok) return toError(upload.error.code, 'deliver.file-upload.chunk');
      chunks.push({
        index,
        etag: upload.data.etag,
        ciphertextBytes: ciphertext.byteLength,
        ciphertextHash,
      });
    } finally {
      wipeBytes(plaintext);
      wipeBytes(aad);
      wipeBytes(iv);
      wipeBytes(ciphertext);
    }
  }
  return { ok: true, data: chunks };
}

export async function uploadMultipartFile(
  deps: ResolvedDeps,
  input: DeliverSecretInput,
  filePolicy: FileSharePolicy,
  receiverPubJwk: RSAPublicKeyJWK,
  channelUuid: UUID
): Promise<CryptoOrchestratorResult<MultipartFileRef>> {
  if (!input.file) {
    return toError('CRYPTO_ERROR', 'deliver.multipart', 'missing file payload');
  }
  const source = prepareMultipartUpload(input.file, filePolicy.chunkSizeBytes);
  const { prefixBytes, chunkCount, totalPlaintextBytes, totalCiphertextBytes } = source;
  let rawContentKey: Uint8Array | null = null;
  let wrappedContentKey: Uint8Array | null = null;
  let baseIv: Uint8Array | null = null;

  try {
    if (chunkCount > filePolicy.maxChunks) {
      return toError('FILE_TOO_LARGE', 'deliver.multipart', 'file requires too many chunks');
    }

    const initiateRes = await deps.client.fileUploadInitiate({
      channelUuid,
      chunkCount,
      totalCiphertextBytes,
    });
    if (!initiateRes.ok) {
      return toError(initiateRes.error.code, 'deliver.file-upload.initiate');
    }

    rawContentKey = deps.randomBytes(AES_GCM.KEY_LENGTH_BITS / 8);
    baseIv = deps.randomBytes(AES_GCM.IV_LENGTH);
    const aesKey = await importAesKeyFromBytes(rawContentKey, ['encrypt', 'decrypt']);
    const receiverPublicKey = await importReceiverPublicKeyFromJwk(receiverPubJwk);
    wrappedContentKey = await wrapContentKey({
      receiverPublicKey,
      contentKey: rawContentKey,
    });

    const uploadTargets = normalizeChunkTargets(initiateRes.data.chunks, chunkCount);
    const uploaded = await uploadMultipartChunks(
      deps.client,
      source,
      uploadTargets,
      aesKey,
      baseIv,
      (index) => buildMultipartChunkAadBytes({ channelUuid, index })
    );
    if (!uploaded.ok) return uploaded;

    const completeRes = await deps.client.fileUploadComplete({
      uploadId: initiateRes.data.uploadId,
      baseIv: encodeBase64UrlBytes(baseIv),
      encContentKey: encodeBase64UrlBytes(wrappedContentKey),
      chunkSizeBytes: filePolicy.chunkSizeBytes,
      totalPlaintextBytes,
      totalCiphertextBytes,
      chunks: uploaded.data,
    });
    if (!completeRes.ok) {
      return toError(completeRes.error.code, 'deliver.file-upload.complete');
    }

    return {
      ok: true,
      data: completeRes.data.fileRef,
    };
  } finally {
    wipeBytes(rawContentKey);
    wipeBytes(wrappedContentKey);
    wipeBytes(baseIv);
    wipeBytes(prefixBytes);
  }
}

export async function decryptMultipartFile(
  deps: ResolvedDeps,
  uuid: string,
  fileRef: MultipartFileRef,
  passphrase: string,
  wrappedPrivateKey: WrappedPrivateKey
): Promise<CryptoOrchestratorResult<Uint8Array>> {
  const fileFetchRes = await deps.client.fileFetch(asUuid(uuid));
  if (!fileFetchRes.ok) {
    return toError(fileFetchRes.error.code, 'decrypt.file-fetch');
  }

  const downloadTargets = normalizeChunkTargets<FileDownloadChunkTarget>(
    fileFetchRes.data.chunks,
    fileRef.chunkCount
  );
  let wrappedContentKey: Uint8Array | null = null;
  let rawContentKey: Uint8Array | null = null;

  try {
    const receiverPrivateKey = await unwrapPrivateKey({
      wrapped: wrappedPrivateKey,
      password: passphrase,
      kdfParams: deps.kdfParams,
    });

    wrappedContentKey = decodeBase64UrlBytes(fileRef.encContentKey);
    rawContentKey = await unwrapContentKey({
      receiverPrivateKey,
      wrappedKey: wrappedContentKey,
    });
    const aesKey = await importAesKeyFromBytes(rawContentKey, ['decrypt']);
    return decryptMultipartChunks(deps.client, fileRef, downloadTargets, aesKey, (index) =>
      buildMultipartChunkAadBytes({ channelUuid: uuid, index })
    );
  } finally {
    wipeBytes(wrappedContentKey);
    wipeBytes(rawContentKey);
  }
}

export async function decryptMultipartChunks(
  client: Pick<ApiClient, 'fileDownloadChunk'>,
  fileRef: Omit<MultipartFileRef, 'encContentKey'>,
  downloadTargets: FileDownloadChunkTarget[],
  key: CryptoKey,
  chunkAad: (index: number) => Uint8Array
): Promise<CryptoOrchestratorResult<Uint8Array>> {
  const expectedBaseIv = decodeBase64UrlBytes(fileRef.baseIv);
  const plaintextChunks: Uint8Array[] = [];
  try {
    let totalCiphertextBytes = 0;
    let totalPlaintextBytes = 0;

    for (const target of downloadTargets) {
      const expected = fileRef.chunks[target.index];
      if (!expected) return toError('INTEGRITY_MISMATCH', 'decrypt.file-chunk.index');
      let ciphertextChunk: Uint8Array | null = null;
      let aadBytes: Uint8Array | null = null;
      let ivBytes: Uint8Array | null = null;

      try {
        const downloadRes = await client.fileDownloadChunk(
          target.downloadUrl,
          expected.ciphertextBytes
        );
        if (!downloadRes.ok) {
          return toError(downloadRes.error.code, 'decrypt.file-chunk.download');
        }
        ciphertextChunk = downloadRes.data;
        if (ciphertextChunk.byteLength !== expected.ciphertextBytes) {
          return toError('INTEGRITY_MISMATCH', 'decrypt.file-chunk.size');
        }
        totalCiphertextBytes += ciphertextChunk.byteLength;
        const actualHash = await computeSha256Hex(ciphertextChunk);
        if (actualHash !== expected.ciphertextHash) {
          return toError('INTEGRITY_MISMATCH', 'decrypt.file-chunk.hash');
        }

        aadBytes = chunkAad(target.index);
        ivBytes = deriveMultipartChunkIv(expectedBaseIv, target.index);
        const plaintextChunk = await decryptAesGcmRaw({
          key,
          ciphertext: ciphertextChunk,
          aad: aadBytes,
          iv: ivBytes,
        });
        plaintextChunks.push(plaintextChunk);
        totalPlaintextBytes += plaintextChunk.byteLength;
      } catch {
        return toError('CRYPTO_ERROR', 'decrypt.file-chunk.decrypt');
      } finally {
        wipeBytes(ciphertextChunk);
        wipeBytes(aadBytes);
        wipeBytes(ivBytes);
      }
    }

    if (
      totalCiphertextBytes !== fileRef.totalCiphertextBytes ||
      totalPlaintextBytes !== fileRef.totalPlaintextBytes
    ) {
      return toError('INTEGRITY_MISMATCH', 'decrypt.file-total-bytes');
    }

    const plaintextBytes = concatBytes(plaintextChunks);
    return {
      ok: true,
      data: plaintextBytes,
    };
  } finally {
    for (const chunk of plaintextChunks) {
      wipeBytes(chunk);
    }
    wipeBytes(expectedBaseIv);
  }
}
