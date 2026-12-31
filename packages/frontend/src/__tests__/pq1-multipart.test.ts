import {
  CRYPTO_SUITE,
  decodeSharePayload,
  encodeBase64Url,
  type FileSharePolicy,
  sha256Hex,
} from '@zerolink/shared';
import { importAesKeyFromBytes } from '@zerolink/shared/crypto/aes';
import { encapsulatePq1 } from '@zerolink/shared/crypto/xwing';
import {
  Pq1DigestSchema,
  Pq1FileCompleteSchema,
  Pq1FileInitiateSchema,
  Pq1FileRefSchema,
  Pq1MaterialSchema,
  pq1ContentContext,
} from '@zerolink/shared/pq1';
import { afterEach, describe, expect, it, vi } from 'vitest';
import vectors from '../../../../protocol-fixtures/pq1.json';
import { createPq1ApiClient } from '../api/pq1-client';
import { decryptPq1File, uploadPq1File } from '../crypto/orchestrator-pq1-multipart';

// Node lacks native X-Wing. Keep the context, AES-GCM, hashes and wire client real.
vi.mock('@zerolink/shared/crypto/xwing', () => ({ encapsulatePq1: vi.fn() }));

const { uuid, version, receiverPubFpr, fileRef } = vectors.file.intent;
const { receiverPubRaw } = vectors.file;
const binding = { uuid, version, receiverPubFpr, payloadKind: 'file' } as const;
const cryptoSuite = CRYPTO_SUITE.PQ1;
const success = { ok: true, cryptoSuite };
const { kemCiphertext, kdfSalt } = fileRef;
const material = Pq1MaterialSchema.parse({ cryptoSuite, kemCiphertext, kdfSalt });
const uploadId = encodeBase64Url(new Uint8Array(16).fill(3));
const source = {
  fileName: 'file.bin',
  mediaType: 'application/octet-stream',
  bytes: Uint8Array.of(0, 1, 255),
};
const policy: FileSharePolicy = {
  chunkSizeBytes: 64,
  maxChunks: 16,
  maxFileBytes: 1024,
  multipartThresholdBytes: 1024,
  multipartSupported: true,
};
type Ref = ReturnType<typeof Pq1FileRefSchema.parse>;

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

async function fixture(storageBackend: Ref['storageBackend'] = 'r2') {
  const key = await importAesKeyFromBytes(crypto.getRandomValues(new Uint8Array(32)), [
    'encrypt',
    'decrypt',
  ]);
  const context = await pq1ContentContext(binding, material);
  vi.mocked(encapsulatePq1).mockResolvedValue({ material, key, context });
  const bodies: Uint8Array<ArrayBuffer>[] = [];
  const requests: ReturnType<typeof Pq1FileCompleteSchema.parse>[] = [];
  const change = {
    ref: (ref: Ref) => ref,
    targets: <T>(targets: T[]) => targets,
  };
  const send = vi.fn<typeof fetch>(async (url, init) => {
    const path = String(url);
    if (path === '/api/file/initiate') {
      const { chunkCount } = Pq1FileInitiateSchema.parse(JSON.parse(String(init?.body)));
      const chunks = Array.from({ length: chunkCount }, (_, index) => ({
        index,
        uploadUrl: `file/chunk/${index}`,
      }));
      return Response.json({ ...success, uploadId, chunks: change.targets(chunks) });
    }
    const index = Number(path.split('/').at(-1));
    if (path.startsWith('/api/file/chunk/') && init?.body instanceof ArrayBuffer) {
      bodies[index] = new Uint8Array(init.body);
      return new Response(null, { headers: { ETag: `"etag-${index}"` } });
    }
    if (path === '/api/file/complete') {
      const request = Pq1FileCompleteSchema.parse(JSON.parse(String(init?.body)));
      requests.push(request);
      const { channelUuid, uploadId: token, chunks, ...fields } = request;
      const id =
        storageBackend === 'r2'
          ? `${channelUuid}/${token}`
          : `pq1.${await sha256Hex([new TextEncoder().encode(token)])}`;
      const ref = Pq1FileRefSchema.parse({
        ...fields,
        storageBackend,
        chunks: chunks.map(({ index, ciphertextBytes, ciphertextHash }) => ({
          index,
          ciphertextBytes,
          ciphertextHash,
          storageKey: `files/${id}/final/${String(index).padStart(4, '0')}.bin`,
        })),
      });
      return Response.json({ ...success, fileRef: change.ref(ref) });
    }
    if (path === `/api/file/fetch/${uuid}`) {
      const chunks = bodies.map((_, index) => ({ index, downloadUrl: `file/download/${index}` }));
      return Response.json({ ...success, chunks: change.targets(chunks) });
    }
    if (path.startsWith('/api/file/download/') && bodies[index]) {
      return new Response(bodies[index]);
    }
    return Response.json({ ok: false, code: 'NOT_FOUND' }, { status: 404 });
  });
  const client = createPq1ApiClient({ fetchImpl: send });
  const upload = () => uploadPq1File(client, source, policy, receiverPubRaw, binding);
  const open = (ref: Ref, bound = context) => decryptPq1File(client, uuid, ref, key, bound);
  return { client, send, upload, open, context, change, requests, bodies };
}

describe('pq1 multipart uploads', () => {
  it.each([0, 1, 2])('stops a superseded upload after %i chunks', async (limit) => {
    const { client, bodies, requests } = await fixture();
    const result = await uploadPq1File(
      client,
      source,
      policy,
      receiverPubRaw,
      binding,
      () => bodies.length < limit
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'REQUEST_SUPERSEDED' } });
    expect(bodies).toHaveLength(limit);
    expect(requests).toHaveLength(0);
  });
  it.each([
    'r2',
    's3',
  ] as const)('encapsulates once and authenticates the %s file envelope', async (backend) => {
    const { client, open, bodies, requests } = await fixture(backend);
    const { fileName, mediaType, bytes } = source;
    const input = backend === 'r2' ? source : { fileName, mediaType, blob: new Blob([bytes]) };
    const result = await uploadPq1File(client, input, policy, receiverPubRaw, binding);
    if (!result.ok) throw new Error(result.error.stage);
    expect(encapsulatePq1).toHaveBeenCalledExactlyOnceWith(receiverPubRaw, binding);
    const ref = result.data;
    expect(ref.chunkCount).toBe(2);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      channelUuid: uuid,
      uploadId,
      ...material,
      chunkCount: 2,
      chunks: [{ etag: 'etag-0' }, { etag: 'etag-1' }],
    });
    const download = vi.spyOn(client, 'fileDownloadChunk');
    const decrypted = await open(ref);
    if (!decrypted.ok) throw new Error(decrypted.error.stage);
    expect(decodeSharePayload(decrypted.data)).toEqual({ kind: 'file', ...source, size: 3 });
    expect(source.bytes).toEqual(Uint8Array.of(0, 1, 255));
    for (const [index, body] of bodies.entries()) {
      expect(ref.chunks[index]).toMatchObject({
        index,
        ciphertextBytes: body.length,
        ciphertextHash: await sha256Hex([body]),
      });
      expect(download).toHaveBeenNthCalledWith(index + 1, `file/download/${index}`, body.length);
    }
  });

  it('rejects inconsistent file input, unsupported storage and policy excess before initiation', async () => {
    const { client, send } = await fixture();
    for (const [file, limits, code] of [
      [{ ...source, size: 1 }, policy, 'BAD_REQUEST'],
      [source, { ...policy, multipartSupported: false }, 'FILE_STORAGE_UNAVAILABLE'],
      [source, { ...policy, maxFileBytes: 2 }, 'FILE_TOO_LARGE'],
      [source, { ...policy, maxChunks: 1 }, 'FILE_TOO_LARGE'],
    ] as const) {
      await expect(
        uploadPq1File(client, file, limits, receiverPubRaw, binding)
      ).resolves.toMatchObject({ ok: false, error: { code } });
    }
    expect(send).not.toHaveBeenCalled();
    expect(encapsulatePq1).not.toHaveBeenCalled();
  });

  it('never sorts, truncates or fills missing upload targets', async () => {
    const { change, upload, bodies } = await fixture();
    change.targets = (parts) => parts.reverse();
    expect((await upload()).ok).toBe(false);
    change.targets = (parts) => parts.slice(0, 1);
    expect((await upload()).ok).toBe(false);
    expect(bodies).toHaveLength(0);
    expect(encapsulatePq1).not.toHaveBeenCalled();
  });

  it('abandons failed uploads and starts a new encapsulation and IV on retry', async () => {
    const { upload, client, requests } = await fixture();
    const finish = vi.spyOn(client, 'fileUploadComplete');
    vi.spyOn(client, 'fileUploadChunk').mockResolvedValueOnce({
      ok: false,
      error: { ok: false, code: 'NETWORK_ERROR', status: null },
    });
    await expect(upload()).resolves.toMatchObject({
      ok: false,
      error: { code: 'NETWORK_ERROR', stage: 'deliver.file-upload.chunk' },
    });
    expect(finish).not.toHaveBeenCalled();
    finish.mockResolvedValueOnce({
      ok: false,
      error: { ok: false, code: 'BAD_REQUEST', status: 400 },
    });
    await expect(upload()).resolves.toMatchObject({
      ok: false,
      error: { code: 'BAD_REQUEST', stage: 'deliver.file-upload.complete' },
    });
    expect((await upload()).ok).toBe(true);
    expect(encapsulatePq1).toHaveBeenCalledTimes(3);
    expect(requests[0]?.baseIv).not.toEqual(finish.mock.calls[0]?.[0].baseIv);
  });

  it('rejects a substituted reference even when it passes schema validation', async () => {
    const { change, upload } = await fixture();
    const substitutions: Array<(ref: Ref) => Ref> = [
      (ref) => ({ ...ref, kdfSalt: encodeBase64Url(new Uint8Array(32)) }),
      (ref) => ({ ...ref, kemCiphertext: encodeBase64Url(new Uint8Array(1120)) }),
      (ref) => ({ ...ref, baseIv: encodeBase64Url(new Uint8Array(12)) }),
      (ref) => ({
        ...ref,
        chunkSizeBytes: ref.chunkSizeBytes + 1,
        chunks: ref.chunks.map((c, i) => ({
          ...c,
          ciphertextBytes: c.ciphertextBytes + (i ? -1 : 1),
        })),
      }),
      (ref) => ({
        ...ref,
        chunks: ref.chunks.map((c) => ({
          ...c,
          ciphertextHash: Pq1DigestSchema.parse(receiverPubFpr),
        })),
      }),
      (ref) => ({
        ...ref,
        chunks: ref.chunks.map((c) => ({
          ...c,
          storageKey: c.storageKey.replace(uuid, vectors.text.intent.uuid),
        })),
      }),
    ];
    for (const replace of substitutions) {
      change.ref = replace;
      await expect(upload()).resolves.toMatchObject({
        ok: false,
        error: { code: 'INTEGRITY_MISMATCH', stage: 'deliver.file-upload.complete' },
      });
    }
  });
});

describe('pq1 multipart downloads', () => {
  it('binds the reference, context and ordered download targets before reading objects', async () => {
    const { client, change, upload, open, context } = await fixture();
    const result = await upload();
    if (!result.ok) throw new Error(result.error.stage);
    const ref = result.data;
    const fetch = vi.spyOn(client, 'fileFetch');
    const download = vi.spyOn(client, 'fileDownloadChunk');
    expect((await open({ ...ref, chunks: [...ref.chunks].reverse() })).ok).toBe(false);
    expect((await open({ ...ref, kdfSalt: encodeBase64Url(new Uint8Array(32)) })).ok).toBe(false);
    expect((await open(ref, { ...context, payloadKind: 'text' })).ok).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    change.targets = (chunks) => chunks.reverse();
    expect((await open(ref)).ok).toBe(false);
    change.targets = (chunks) => chunks.slice(0, 1);
    expect((await open(ref)).ok).toBe(false);
    expect(download).not.toHaveBeenCalled();
  });

  it('withholds and wipes earlier plaintext on a truncated or altered final chunk', async () => {
    const { upload, open, bodies } = await fixture();
    const result = await upload();
    if (!result.ok) throw new Error(result.error.stage);
    const ref = result.data;
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
    const tail = bodies.at(-1);
    if (!tail) throw new Error('Missing last chunk');
    bodies[1] = tail.slice(1);
    await expect(open(ref)).resolves.toMatchObject({
      ok: false,
      error: { stage: 'decrypt.file-chunk.size' },
    });
    expect(decrypt).toHaveBeenCalledTimes(1);
    const first = new Uint8Array(await decrypt.mock.results[0]?.value);
    expect(first).toEqual(new Uint8Array(policy.chunkSizeBytes));
    bodies[1] = tail.fill(0);
    await expect(open(ref)).resolves.toMatchObject({
      ok: false,
      error: { stage: 'decrypt.file-chunk.hash' },
    });
    const hash = await sha256Hex([tail]);
    const chunks = ref.chunks.map((c) => (c.index === 1 ? { ...c, ciphertextHash: hash } : c));
    const tampered = await open({ ...ref, chunks });
    expect(tampered).toMatchObject({ ok: false, error: { stage: 'decrypt.file-chunk.decrypt' } });
    expect(tampered).not.toHaveProperty('data');
  });

  it('authenticates the delivery version and propagates failed downloads', async () => {
    const { upload, open, context, client } = await fixture();
    const result = await upload();
    if (!result.ok) throw new Error(result.error.stage);
    expect((await open(result.data, { ...context, version: version + 1 })).ok).toBe(false);
    vi.spyOn(client, 'fileDownloadChunk').mockResolvedValue({
      ok: false,
      error: { ok: false, code: 'NOT_FOUND', status: 404 },
    });
    await expect(open(result.data)).resolves.toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND', stage: 'decrypt.file-chunk.download' },
    });
  });
});
