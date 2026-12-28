import {
  API_BASE_PATH,
  CompoundBeginRequestSchema,
  CompoundBeginResponseSchema,
  CompoundCommitRequestSchema,
  CompoundCommitResponseSchema,
  CRYPTO_SUITE,
  CreateBeginRequestSchema,
  CreateBeginResponseSchema,
  CreateFinishRequestSchema,
  CreateFinishResponseSchema,
  type CryptoSuite,
  DecryptFetchResponseSchema,
  DeleteIntentSchema,
  FileFetchResponseSchema,
  FilePolicyResponseSchema,
  FileUploadCompleteRequestSchema,
  FileUploadCompleteResponseSchema,
  FileUploadInitiateRequestSchema,
  FileUploadInitiateResponseSchema,
  LockBeginRequestSchema,
  LockBeginResponseSchema,
  LockCommitRequestSchema,
  LockCommitResponseSchema,
  PublicStatusResponseSchema,
  parseUniqueJson,
  SoftkeyCompoundCommitRequestSchema,
  UUIDSchema,
} from '@zerolink/shared';
import { parseChannelJson } from '@zerolink/shared/pq1';
import { z } from 'zod';
import { ApiErrorSchema, readBoundedBytes, readBoundedText } from './transport';

/**
 * Standardized error codes returned by the API client.
 */
export type ApiClientErrorCode =
  | 'NETWORK_ERROR'
  | 'INVALID_REQUEST'
  | 'INVALID_RESPONSE'
  | 'HTTP_ERROR'
  | (string & {});

/**
 * Represents an error state from an API client request.
 */
export interface ApiClientError {
  ok: false;
  code: ApiClientErrorCode;
  status: number | null;
  message?: string;
}

/**
 * Result of an API client operation, wrapping both success and error states.
 */
export type ApiResult<T> =
  | {
      ok: true;
      data: T;
      status: number;
    }
  | {
      ok: false;
      error: ApiClientError;
    };

/**
 * Configuration options for creating an API client.
 */
export interface ApiClientOptions {
  basePath?: string;
  fetchImpl?: typeof fetch;
}

const ManageCommitUnionSchema = z.union([
  CompoundCommitRequestSchema,
  SoftkeyCompoundCommitRequestSchema,
]);

const DeleteCommitRequestSchema = CompoundCommitRequestSchema.extend({
  intent: DeleteIntentSchema,
}).refine((value) => value.intent.uuid === value.uuid, {
  path: ['intent', 'uuid'],
  message: 'intent.uuid must match uuid',
});

const SoftkeyDeleteCommitRequestSchema = SoftkeyCompoundCommitRequestSchema.extend({
  intent: DeleteIntentSchema,
}).refine((value) => value.intent.uuid === value.uuid, {
  path: ['intent', 'uuid'],
  message: 'intent.uuid must match uuid',
});

const DeleteCommitUnionSchema = z.union([
  DeleteCommitRequestSchema,
  SoftkeyDeleteCommitRequestSchema,
]);

const DeleteCommitResponseSchema = z.object({
  ok: z.literal(true),
});

/**
 * Type alias for a delete commit request.
 */
export type DeleteCommitRequest = z.input<typeof DeleteCommitUnionSchema>;

/**
 * Type alias for a delete commit response.
 */
export type DeleteCommitResponse = z.output<typeof DeleteCommitResponseSchema>;

/**
 * The complete ZeroLink API client interface.
 */
export interface ApiClient {
  createBegin: (
    input: z.input<typeof CreateBeginRequestSchema>
  ) => Promise<ApiResult<z.output<typeof CreateBeginResponseSchema>>>;
  createFinish: (
    input: z.input<typeof CreateFinishRequestSchema>
  ) => Promise<ApiResult<z.output<typeof CreateFinishResponseSchema>>>;
  lockBegin: (
    input: z.input<typeof LockBeginRequestSchema>
  ) => Promise<ApiResult<z.output<typeof LockBeginResponseSchema>>>;
  lockCommit: (
    input: z.input<typeof LockCommitRequestSchema>
  ) => Promise<ApiResult<z.output<typeof LockCommitResponseSchema>>>;
  compoundBegin: (
    input: z.input<typeof CompoundBeginRequestSchema>
  ) => Promise<ApiResult<z.output<typeof CompoundBeginResponseSchema>>>;
  compoundCommit: (
    input: z.input<typeof ManageCommitUnionSchema>
  ) => Promise<ApiResult<z.output<typeof CompoundCommitResponseSchema>>>;
  deleteCommit: (input: DeleteCommitRequest) => Promise<ApiResult<DeleteCommitResponse>>;
  publicStatus: (
    uuid: z.input<typeof UUIDSchema>
  ) => Promise<ApiResult<z.output<typeof PublicStatusResponseSchema>>>;
  decryptFetch: (
    uuid: z.input<typeof UUIDSchema>
  ) => Promise<ApiResult<z.output<typeof DecryptFetchResponseSchema>>>;
  filePolicy: () => Promise<ApiResult<z.output<typeof FilePolicyResponseSchema>>>;
  fileUploadInitiate: (
    input: z.input<typeof FileUploadInitiateRequestSchema>
  ) => Promise<ApiResult<z.output<typeof FileUploadInitiateResponseSchema>>>;
  fileUploadChunk: (uploadUrl: string, body: Uint8Array) => Promise<ApiResult<{ etag: string }>>;
  fileDownloadChunk: (downloadUrl: string, maxBytes?: number) => Promise<ApiResult<Uint8Array>>;
  fileUploadComplete: (
    input: z.input<typeof FileUploadCompleteRequestSchema>
  ) => Promise<ApiResult<z.output<typeof FileUploadCompleteResponseSchema>>>;
  fileFetch: (
    uuid: z.input<typeof UUIDSchema>
  ) => Promise<ApiResult<z.output<typeof FileFetchResponseSchema>>>;
}

interface RequestJsonOptions<TInput, TRequest, TResponse> {
  method: 'GET' | 'POST';
  input: TInput;
  requestSchema: z.ZodType<TRequest>;
  buildPath: (input: TRequest) => string;
  responseSchema: z.ZodType<TResponse>;
  suite?: CryptoSuite;
}

function normalizeBasePath(basePath: string): string {
  if (basePath.endsWith('/')) {
    return basePath.slice(0, -1);
  }
  return basePath;
}

export function joinPath(basePath: string, path: string): string {
  const normalizedBase = normalizeBasePath(basePath);
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${normalizedBase}${normalizedPath}`;
}

function resolveRequestUrl(basePath: string, pathOrUrl: string): string {
  if (/^https?:\/\//u.test(pathOrUrl) || pathOrUrl.startsWith('/')) {
    return pathOrUrl;
  }
  return joinPath(basePath, pathOrUrl);
}

function createError(
  code: ApiClientErrorCode,
  status: number | null,
  message?: string
): ApiClientError {
  return {
    ok: false,
    code,
    status,
    ...(message ? { message } : {}),
  };
}

async function readJson(response: Response): Promise<unknown | null> {
  try {
    return parseUniqueJson(await readBoundedText(response), new Set(), true);
  } catch {
    return null;
  }
}

/**
 * Generic JSON request executor handling schema validation and standardized error parsing.
 */
export async function executeRequest<TInput, TRequest, TResponse>(
  options: RequestJsonOptions<TInput, TRequest, TResponse>,
  basePath: string,
  fetchImpl: typeof fetch
): Promise<ApiResult<TResponse>> {
  const suite = options.suite ?? CRYPTO_SUITE.RSA;
  let requestData: TRequest;
  try {
    // Validate in memory first, before JSON conversion can turn NaN into null.
    requestData = options.requestSchema.parse(options.input);
    if (suite === CRYPTO_SUITE.RSA && options.method === 'POST') {
      // Check the original fields, including any stripped by a legacy schema.
      parseChannelJson(JSON.stringify(options.input), suite, z.unknown());
    }
  } catch {
    return { ok: false, error: createError('INVALID_REQUEST', null) };
  }
  const url = joinPath(basePath, options.buildPath(requestData));
  const requestInit: RequestInit =
    options.method === 'POST'
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestData),
        }
      : { method: 'GET' };

  let response: Response;
  try {
    response = await fetchImpl(url, { ...requestInit, cache: 'no-store', redirect: 'error' });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Network request failed';
    return { ok: false, error: createError('NETWORK_ERROR', null, message) };
  }

  if (!response.ok) {
    const errorPayload = await readJson(response);
    const parsedError = ApiErrorSchema.safeParse(errorPayload);
    if (parsedError.success) {
      return {
        ok: false,
        error: createError(parsedError.data.code, response.status),
      };
    }
    return { ok: false, error: createError('HTTP_ERROR', response.status) };
  }

  try {
    const raw = await readBoundedText(response, 8 * 1024 * 1024);
    const data = parseChannelJson(raw, suite, options.responseSchema);
    return { ok: true, data, status: response.status };
  } catch (error) {
    const code =
      error instanceof Error && error.message === 'CRYPTO_SUITE_MISMATCH'
        ? 'CRYPTO_SUITE_MISMATCH'
        : 'INVALID_RESPONSE';
    return { ok: false, error: createError(code, response.status) };
  }
}

async function executeBinaryUpload(
  basePath: string,
  fetchImpl: typeof fetch,
  uploadUrl: string,
  body: Uint8Array
): Promise<ApiResult<{ etag: string }>> {
  let response: Response;
  try {
    response = await fetchImpl(resolveRequestUrl(basePath, uploadUrl), {
      method: 'PUT',
      redirect: 'error',
      body: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Network request failed';
    return { ok: false, error: createError('NETWORK_ERROR', null, message) };
  }

  if (!response.ok) {
    const errorPayload = await readJson(response);
    const parsedError = ApiErrorSchema.safeParse(errorPayload);
    if (parsedError.success) {
      return {
        ok: false,
        error: createError(parsedError.data.code, response.status),
      };
    }
    return { ok: false, error: createError('HTTP_ERROR', response.status) };
  }

  const headerEtag = response.headers.get('ETag') ?? response.headers.get('etag');
  if (headerEtag) {
    return { ok: true, data: { etag: headerEtag.replaceAll('"', '') }, status: response.status };
  }

  const payload = await readJson(response);
  const parsedPayload = z
    .object({
      ok: z.literal(true).optional(),
      etag: z.string().min(1),
    })
    .safeParse(payload);
  if (!parsedPayload.success) {
    return { ok: false, error: createError('INVALID_RESPONSE', response.status) };
  }

  return { ok: true, data: { etag: parsedPayload.data.etag }, status: response.status };
}

async function executeBinaryDownload(
  basePath: string,
  fetchImpl: typeof fetch,
  downloadUrl: string,
  maxBytes?: number
): Promise<ApiResult<Uint8Array>> {
  let response: Response;
  try {
    response = await fetchImpl(resolveRequestUrl(basePath, downloadUrl), {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Network request failed';
    return { ok: false, error: createError('NETWORK_ERROR', null, message) };
  }

  if (!response.ok) {
    const errorPayload = await readJson(response);
    const parsedError = ApiErrorSchema.safeParse(errorPayload);
    if (parsedError.success) {
      return {
        ok: false,
        error: createError(parsedError.data.code, response.status),
      };
    }
    return { ok: false, error: createError('HTTP_ERROR', response.status) };
  }

  try {
    return {
      ok: true,
      data:
        maxBytes === undefined
          ? new Uint8Array(await response.arrayBuffer())
          : await readBoundedBytes(response, maxBytes),
      status: response.status,
    };
  } catch {
    return { ok: false, error: createError('INVALID_RESPONSE', response.status) };
  }
}

function buildCreateApi(basePath: string, fetchImpl: typeof fetch) {
  return {
    createBegin: (input: z.input<typeof CreateBeginRequestSchema>) =>
      executeRequest(
        {
          method: 'POST',
          input,
          requestSchema: CreateBeginRequestSchema,
          buildPath: (request) => `create_begin/${request.uuid}`,
          responseSchema: CreateBeginResponseSchema,
        },
        basePath,
        fetchImpl
      ),
    createFinish: (input: z.input<typeof CreateFinishRequestSchema>) =>
      executeRequest(
        {
          method: 'POST',
          input,
          requestSchema: CreateFinishRequestSchema,
          buildPath: (request) => `create_finish/${request.uuid}`,
          responseSchema: CreateFinishResponseSchema,
        },
        basePath,
        fetchImpl
      ),
  };
}

function buildLockApi(basePath: string, fetchImpl: typeof fetch) {
  return {
    lockBegin: (input: z.input<typeof LockBeginRequestSchema>) =>
      executeRequest(
        {
          method: 'POST',
          input,
          requestSchema: LockBeginRequestSchema,
          buildPath: (request) => `lock_begin/${request.uuid}`,
          responseSchema: LockBeginResponseSchema,
        },
        basePath,
        fetchImpl
      ),
    lockCommit: (input: z.input<typeof LockCommitRequestSchema>) =>
      executeRequest(
        {
          method: 'POST',
          input,
          requestSchema: LockCommitRequestSchema,
          buildPath: (request) => `lock_commit/${request.uuid}`,
          responseSchema: LockCommitResponseSchema,
        },
        basePath,
        fetchImpl
      ),
  };
}

function buildManageApi(basePath: string, fetchImpl: typeof fetch) {
  return {
    compoundBegin: (input: z.input<typeof CompoundBeginRequestSchema>) =>
      executeRequest(
        {
          method: 'POST',
          input,
          requestSchema: CompoundBeginRequestSchema,
          buildPath: (request) => `manage/compound_begin/${request.uuid}`,
          responseSchema: CompoundBeginResponseSchema,
        },
        basePath,
        fetchImpl
      ),
    compoundCommit: (input: z.input<typeof ManageCommitUnionSchema>) =>
      executeRequest(
        {
          method: 'POST',
          input,
          requestSchema: ManageCommitUnionSchema,
          buildPath: (request) => `manage/compound_commit/${request.uuid}`,
          responseSchema: CompoundCommitResponseSchema,
        },
        basePath,
        fetchImpl
      ),
    deleteCommit: (input: DeleteCommitRequest) =>
      executeRequest(
        {
          method: 'POST',
          input,
          requestSchema: DeleteCommitUnionSchema,
          buildPath: (request) => `delete_commit/${request.uuid}`,
          responseSchema: DeleteCommitResponseSchema,
        },
        basePath,
        fetchImpl
      ),
  };
}

function buildPublicApi(basePath: string, fetchImpl: typeof fetch) {
  return {
    publicStatus: (uuid: z.input<typeof UUIDSchema>) =>
      executeRequest(
        {
          method: 'GET',
          input: uuid,
          requestSchema: UUIDSchema,
          buildPath: (request) => `public/${request}`,
          responseSchema: PublicStatusResponseSchema,
        },
        basePath,
        fetchImpl
      ),
    decryptFetch: (uuid: z.input<typeof UUIDSchema>) =>
      executeRequest(
        {
          method: 'GET',
          input: uuid,
          requestSchema: UUIDSchema,
          buildPath: (request) => `decrypt_fetch/${request}`,
          responseSchema: DecryptFetchResponseSchema,
        },
        basePath,
        fetchImpl
      ),
    filePolicy: () =>
      executeRequest(
        {
          method: 'GET',
          input: 'file-policy',
          requestSchema: z.string(),
          buildPath: () => 'file_policy',
          responseSchema: FilePolicyResponseSchema,
        },
        basePath,
        fetchImpl
      ),
    fileUploadInitiate: (input: z.input<typeof FileUploadInitiateRequestSchema>) =>
      executeRequest(
        {
          method: 'POST',
          input,
          requestSchema: FileUploadInitiateRequestSchema,
          buildPath: () => 'file/initiate',
          responseSchema: FileUploadInitiateResponseSchema,
        },
        basePath,
        fetchImpl
      ),
    fileUploadChunk: (uploadUrl: string, body: Uint8Array) =>
      executeBinaryUpload(basePath, fetchImpl, uploadUrl, body),
    fileDownloadChunk: (downloadUrl: string, maxBytes?: number) =>
      executeBinaryDownload(basePath, fetchImpl, downloadUrl, maxBytes),
    fileUploadComplete: (input: z.input<typeof FileUploadCompleteRequestSchema>) =>
      executeRequest(
        {
          method: 'POST',
          input,
          requestSchema: FileUploadCompleteRequestSchema,
          buildPath: () => 'file/complete',
          responseSchema: FileUploadCompleteResponseSchema,
        },
        basePath,
        fetchImpl
      ),
    fileFetch: (uuid: z.input<typeof UUIDSchema>) =>
      executeRequest(
        {
          method: 'GET',
          input: uuid,
          requestSchema: UUIDSchema,
          buildPath: (request) => `file/fetch/${request}`,
          responseSchema: FileFetchResponseSchema,
        },
        basePath,
        fetchImpl
      ),
  };
}

/**
 * Creates and configures a new ZeroLink API client instance.
 * @param options Configuration options for the API client (e.g. basePath, custom fetch implementation).
 */
export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const basePath = options.basePath ?? API_BASE_PATH;
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    ...buildCreateApi(basePath, fetchImpl),
    ...buildLockApi(basePath, fetchImpl),
    ...buildManageApi(basePath, fetchImpl),
    ...buildPublicApi(basePath, fetchImpl),
  };
}

/**
 * Default singleton instance of the API client pointing to the standard base path.
 */
export const apiClient = createApiClient();
