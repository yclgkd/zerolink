import {
  type Base64Url,
  CHANNEL_STATE,
  CompoundBeginRequestSchema,
  type DecryptFetchDeliveryAuth,
  LockBeginRequestSchema,
  LockCommitRequestSchema,
  type SoftkeyCredential,
  type StoredCredential,
} from '@zerolink/shared';
import { Pq1BeginSchema, Pq1LockCommitSchema } from '@zerolink/shared/pq1';
import { INTERNAL_CALLER_KEY_HEADER, INTERNAL_COMMIT_TOKEN_HEADER } from '../commitTokens.ts';
import { isPq1, parseCompoundCommit } from '../request-body.ts';
import { beginCompoundChallengeInternal, commitCompoundInternal } from './SecretVaultCompound.ts';
import { withCommitCookieSignal, withCommitCookieSignalFromError } from './SecretVaultCookies.ts';
import { jsonError, jsonResponse, mapError, readJsonBody } from './SecretVaultHttp.ts';
import { beginLockChallengeInternal, commitLockChallengeInternal } from './SecretVaultLock.ts';
import { loadActiveRecord } from './SecretVaultStorage.ts';
import type { VaultContext } from './SecretVaultTypes.ts';
import { receiverFingerprint, type VaultRecord } from './SecretVaultTypes.ts';

// ---------------------------------------------------------------------------
// Request context extraction helpers
// ---------------------------------------------------------------------------

function getCallerKeyFromRequest(request: Request): Base64Url | undefined {
  const callerKey = request.headers.get(INTERNAL_CALLER_KEY_HEADER)?.trim();
  return callerKey ? (callerKey as Base64Url) : undefined;
}

function getCommitTokenFromRequest(request: Request): string | undefined {
  const commitToken = request.headers.get(INTERNAL_COMMIT_TOKEN_HEADER)?.trim();
  return commitToken || undefined;
}

// ---------------------------------------------------------------------------
// Decrypt payload builder (used only in handleGetDecryptPayload)
// ---------------------------------------------------------------------------

function buildDecryptFetchDeliveryAuth(record: VaultRecord): DecryptFetchDeliveryAuth | undefined {
  if (!record.updateDeliveryProof) {
    return undefined;
  }

  if (record.updateDeliveryProof.adminMode === 'webauthn') {
    const adminCredential = record.adminCredential as StoredCredential;
    return {
      adminMode: 'webauthn',
      meta: record.updateDeliveryProof.meta,
      signer: {
        credentialId: adminCredential.credentialId,
        publicKey: adminCredential.publicKey,
      },
      proof: record.updateDeliveryProof.proof,
    };
  }

  const adminCredential = record.adminCredential as SoftkeyCredential;
  return {
    adminMode: record.updateDeliveryProof.adminMode,
    meta: record.updateDeliveryProof.meta,
    signer: {
      softkeyPubJwk: adminCredential.softkeyPubJwk,
    },
    proof: record.updateDeliveryProof.proof,
  };
}

function buildDeliveredPayload(record: VaultRecord): {
  payloadTransport: 'inline' | 'multipart';
  cipherBundle?: VaultRecord['cipherBundle'];
  fileRef?: VaultRecord['fileRef'];
} | null {
  if (record.fileRef) {
    return {
      payloadTransport: 'multipart',
      fileRef: record.fileRef,
    };
  }

  if (record.cipherBundle) {
    return {
      payloadTransport: 'inline',
      cipherBundle: record.cipherBundle,
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// HTTP handler functions
// ---------------------------------------------------------------------------

export async function handleLockBegin(vc: VaultContext, request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (body === null) {
    return jsonError('BAD_REQUEST', 400);
  }

  const parsed = (isPq1(body) ? Pq1BeginSchema : LockBeginRequestSchema).safeParse(body);
  if (!parsed.success) {
    return jsonError('BAD_REQUEST', 400);
  }

  try {
    const result = await beginLockChallengeInternal(vc, parsed.data.uuid, Date.now(), {
      clock: Date.now,
      callerKey: getCallerKeyFromRequest(request),
      pq1: isPq1(body),
    });
    return withCommitCookieSignal(
      jsonResponse(
        {
          ok: true,
          ...(isPq1(body) ? { cryptoSuite: body.cryptoSuite } : {}),
          lockChallenge: result.lockChallenge,
        },
        200
      ),
      result.commitCookieSignal
    );
  } catch (error) {
    return withCommitCookieSignalFromError(
      error,
      mapError(error, { appEnv: vc.env.APP_ENV, handler: 'lock_begin' })
    );
  }
}

export async function handleLockCommit(vc: VaultContext, request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (body === null) {
    return jsonError('BAD_REQUEST', 400);
  }

  const parsed = (isPq1(body) ? Pq1LockCommitSchema : LockCommitRequestSchema).safeParse(body);
  if (!parsed.success) {
    return jsonError('BAD_REQUEST', 400);
  }

  try {
    // LockCommitRequest is structurally compatible with CommitLockChallengeParams
    const result = await commitLockChallengeInternal(vc, parsed.data, Date.now(), {
      clock: Date.now,
      callerKey: getCallerKeyFromRequest(request),
      commitToken: getCommitTokenFromRequest(request),
    });
    return withCommitCookieSignal(
      jsonResponse({ ok: true, ...(isPq1(body) ? { cryptoSuite: body.cryptoSuite } : {}) }, 200),
      result.commitCookieSignal
    );
  } catch (error) {
    return withCommitCookieSignalFromError(
      error,
      mapError(error, { appEnv: vc.env.APP_ENV, handler: 'lock_commit' })
    );
  }
}

export async function handleCompoundBegin(vc: VaultContext, request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (body === null) {
    return jsonError('BAD_REQUEST', 400);
  }

  const parsed = (isPq1(body) ? Pq1BeginSchema : CompoundBeginRequestSchema).safeParse(body);
  if (!parsed.success) {
    return jsonError('BAD_REQUEST', 400);
  }

  try {
    const result = await beginCompoundChallengeInternal(vc, parsed.data.uuid, Date.now(), {
      pq1: isPq1(body),
      clock: Date.now,
      callerKey: getCallerKeyFromRequest(request),
    });
    return withCommitCookieSignal(
      jsonResponse(
        { ok: true, ...(isPq1(body) ? { cryptoSuite: body.cryptoSuite } : {}), ...result.response },
        200
      ),
      result.commitCookieSignal
    );
  } catch (error) {
    return withCommitCookieSignalFromError(
      error,
      mapError(error, { appEnv: vc.env.APP_ENV, handler: 'compound_begin' })
    );
  }
}

export async function handleCompoundCommit(vc: VaultContext, request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (body === null) {
    return jsonError('BAD_REQUEST', 400);
  }

  const parsed = parseCompoundCommit(body);
  if (!parsed) return jsonError('BAD_REQUEST', 400);
  try {
    const result = await commitCompoundInternal(vc, parsed, Date.now(), {
      clock: Date.now,
      callerKey: getCallerKeyFromRequest(request),
      commitToken: getCommitTokenFromRequest(request),
    });
    return withCommitCookieSignal(
      jsonResponse(
        { ok: true, ...(isPq1(parsed) ? { cryptoSuite: parsed.cryptoSuite } : {}) },
        200
      ),
      result.commitCookieSignal
    );
  } catch (error) {
    return withCommitCookieSignalFromError(
      error,
      mapError(error, { appEnv: vc.env.APP_ENV, handler: 'compound_commit' })
    );
  }
}

export async function handleGetPublicState(vc: VaultContext): Promise<Response> {
  try {
    const record = await loadActiveRecord(vc);
    const body: Record<string, unknown> = {
      ok: true,
      state: record.state,
      ...(isPq1(record) ? { cryptoSuite: record.cryptoSuite, version: record.version } : {}),
      adminMode: record.adminMode,
      securityProfile: record.securityProfile,
    };
    if (record.receiver) {
      // biome-ignore lint/complexity/useLiteralKeys: noPropertyAccessFromIndexSignature requires bracket notation on Record<string, unknown>
      body['receiverPubFpr'] = receiverFingerprint(record.receiver);
    }
    return jsonResponse(body, 200, { 'X-ZeroLink-Expires-At': String(record.expiresAt) });
  } catch (error) {
    return mapError(error, { appEnv: vc.env.APP_ENV, handler: 'get_public_state' });
  }
}

export async function handleGetDecryptPayload(vc: VaultContext): Promise<Response> {
  try {
    const record = await loadActiveRecord(vc);
    const payload = buildDeliveredPayload(record);
    if (
      record.state !== CHANNEL_STATE.DELIVERED ||
      !payload ||
      !record.receiver ||
      record.deliveredAt == null ||
      record.version < 1
    ) {
      return jsonError('CHANNEL_NOT_DELIVERED', 409);
    }
    return jsonResponse(
      {
        ok: true,
        ...(isPq1(record)
          ? { cryptoSuite: record.cryptoSuite }
          : { payloadTransport: payload.payloadTransport }),
        ...(payload.cipherBundle ? { cipherBundle: payload.cipherBundle } : {}),
        ...(payload.fileRef ? { fileRef: payload.fileRef } : {}),
        receiverPubFpr: receiverFingerprint(record.receiver),
        cipherVersion: record.version - 1,
        ...(record.updateDeliveryProof
          ? { deliveryAuth: buildDecryptFetchDeliveryAuth(record) }
          : {}),
        deliveredAt: record.deliveredAt,
      },
      200
    );
  } catch (error) {
    return mapError(error, { appEnv: vc.env.APP_ENV, handler: 'get_decrypt_payload' });
  }
}

export async function handleGetFilePayload(vc: VaultContext): Promise<Response> {
  try {
    const record = await loadActiveRecord(vc);
    const payload = buildDeliveredPayload(record);
    if (
      record.state !== CHANNEL_STATE.DELIVERED ||
      !payload ||
      payload.payloadTransport !== 'multipart' ||
      !record.receiver ||
      record.deliveredAt == null ||
      record.version < 1
    ) {
      return jsonError('CHANNEL_NOT_DELIVERED', 409);
    }

    return jsonResponse(
      {
        ok: true,
        payloadTransport: 'multipart',
        ...(isPq1(record) ? { cryptoSuite: record.cryptoSuite } : {}),
        fileRef: payload.fileRef,
        receiverPubFpr: receiverFingerprint(record.receiver),
        cipherVersion: record.version - 1,
        deliveredAt: record.deliveredAt,
      },
      200,
      { 'X-ZeroLink-Expires-At': String(record.expiresAt) }
    );
  } catch (error) {
    return mapError(error, { appEnv: vc.env.APP_ENV, handler: 'get_file_payload' });
  }
}
