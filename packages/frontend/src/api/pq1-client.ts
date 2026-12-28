import { API_BASE_PATH, CRYPTO_SUITE, UUIDSchema } from '@zerolink/shared';
import {
  CryptoPolicyResponseSchema,
  Pq1BeginSchema,
  Pq1CommitResponseSchema,
  Pq1CompoundBeginResponseSchema,
  Pq1CompoundCommitSchema,
  Pq1CreateBeginResponseSchema,
  Pq1CreateBeginSchema,
  Pq1CreateFinishResponseSchema,
  Pq1CreateFinishSchema,
  Pq1DecryptFetchSchema,
  Pq1DeleteCommitSchema,
  Pq1FileCompleteResponseSchema,
  Pq1FileCompleteSchema,
  Pq1FileFetchResponseSchema,
  Pq1FileInitiateResponseSchema,
  Pq1FileInitiateSchema,
  Pq1LockCommitSchema,
  Pq1PublicStatusSchema,
} from '@zerolink/shared/pq1';
import { z } from 'zod';
import { type ApiClientOptions, createApiClient, executeRequest, joinPath } from './client';
import { readBoundedText } from './transport';

export function createPq1ApiClient(options: ApiClientOptions = {}) {
  const base = options.basePath ?? API_BASE_PATH;
  const send = options.fetchImpl ?? fetch;
  const suite = CRYPTO_SUITE.PQ1;
  const { filePolicy, fileUploadChunk, fileDownloadChunk } = createApiClient(options);

  function post<I, T extends { uuid: string } | { channelUuid: string }, R>(
    path: string,
    requestSchema: z.ZodType<T, I>,
    responseSchema: z.ZodType<R>
  ) {
    return (input: I) =>
      executeRequest(
        {
          method: 'POST',
          suite,
          input,
          requestSchema,
          responseSchema,
          buildPath: (request) => ('uuid' in request ? `${path}/${request.uuid}` : path),
        },
        base,
        send
      );
  }
  function get<R>(path: string, responseSchema: z.ZodType<R>) {
    return (uuid: string) =>
      executeRequest(
        {
          method: 'GET',
          suite,
          input: uuid,
          requestSchema: UUIDSchema,
          responseSchema,
          buildPath: (id) => `${path}/${id}`,
        },
        base,
        send
      );
  }

  // Reconciliation distinguishes uncertain commits from definitive failures.
  // Keep the raw wire representation until the lock flow validates ownership.
  async function lock(path: string, uuid: string, body?: unknown) {
    const response = await send(joinPath(base, `${path}/${UUIDSchema.parse(uuid)}`), {
      cache: 'no-store',
      redirect: 'error',
      ...(body
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }
        : { method: 'GET' }),
    });
    const raw = await readBoundedText(response);
    return new Response(raw || null, { status: response.status });
  }

  return {
    cryptoPolicy: () =>
      executeRequest(
        {
          method: 'GET',
          input: 'crypto_policy',
          requestSchema: z.literal('crypto_policy'),
          buildPath: () => 'crypto_policy',
          responseSchema: CryptoPolicyResponseSchema,
        },
        base,
        send
      ),
    createBegin: post('pq1/create_begin', Pq1CreateBeginSchema, Pq1CreateBeginResponseSchema),
    createFinish: post('create_finish', Pq1CreateFinishSchema, Pq1CreateFinishResponseSchema),
    publicStatus: get('public', Pq1PublicStatusSchema),
    lockTransport: {
      lockBegin: (request: z.output<typeof Pq1BeginSchema>) =>
        lock('lock_begin', request.uuid, Pq1BeginSchema.parse(request)),
      lockCommit: (request: z.output<typeof Pq1LockCommitSchema>) =>
        lock('lock_commit', request.uuid, Pq1LockCommitSchema.parse(request)),
      publicStatus: (uuid: string) => lock('public', uuid),
    },
    compoundBegin: post('manage/compound_begin', Pq1BeginSchema, Pq1CompoundBeginResponseSchema),
    compoundCommit: post(
      'manage/compound_commit',
      Pq1CompoundCommitSchema,
      Pq1CommitResponseSchema
    ),
    deleteCommit: post('delete_commit', Pq1DeleteCommitSchema, Pq1CommitResponseSchema),
    decryptFetch: get('decrypt_fetch', Pq1DecryptFetchSchema),
    fileUploadInitiate: post('file/initiate', Pq1FileInitiateSchema, Pq1FileInitiateResponseSchema),
    fileUploadComplete: post('file/complete', Pq1FileCompleteSchema, Pq1FileCompleteResponseSchema),
    fileFetch: get('file/fetch', Pq1FileFetchResponseSchema),
    filePolicy,
    fileUploadChunk,
    fileDownloadChunk: (url: string, maxBytes = 8 * 1024 * 1024) =>
      fileDownloadChunk(url, maxBytes),
  };
}

export type Pq1ApiClient = ReturnType<typeof createPq1ApiClient>;
export const pq1ApiClient = createPq1ApiClient();
