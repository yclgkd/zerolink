import {
  type Base64Url,
  buildCipherBundleAadBytes,
  CHALLENGE_BYTES,
  CHALLENGE_TTL_MS,
  type CompoundChallenge,
  computeIntentHash,
  DOMAIN,
  deriveUpdateProofChallengeB64u,
  type HexString,
  NONCE_TTL_MS,
  type NonceRecord,
  type RSAPublicKeyJWK,
  type SoftkeyCredential,
  type StoredCredential,
  type StoredUpdateDeliveryProof,
  TIMESTAMP_SKEW_MS,
  type UpdateIntent,
} from '@zerolink/shared';
import {
  type Pq1UpdateIntent,
  pq1ContentContext,
  pq1DeleteChallenge,
  pq1TextAad,
  pq1UpdateChallenge,
} from '@zerolink/shared/pq1';
import {
  COMMIT_TOKEN_MODE,
  type CommitCookieKind,
  type CommitCookieSignal,
} from '../commitTokens.ts';
import {
  asUnixMs,
  constantTimeEqual,
  decodeBase64Url,
  encodeBase64Url,
  getCryptoApi,
  sha256Bytes,
  sha256Hex,
  toUtf8Bytes,
} from '../crypto/bytes.ts';
import { verifySoftkeySignature } from '../crypto/softkey.ts';
import { verifyAssertion } from '../crypto/webauthn.ts';
import { assertMultipartChunksExist, deleteMultipartChunks } from '../file-storage.ts';
import { isPq1 } from '../request-body.ts';
import {
  buildCommitCookieSignal,
  shouldClearCommitCookie,
  validateCommitToken,
  withCommitCookieSignalError,
} from './SecretVaultCookies.ts';
import { assertUuidMatch, normalizeAssertion } from './SecretVaultHttp.ts';
import { buildRateLimitSubject, enforceRateLimit } from './SecretVaultRateLimit.ts';
import { SecretVaultStateMachine } from './SecretVaultStateMachine.ts';
import {
  assertSuite,
  checkLive,
  closeAllWebSockets,
  finalizeTerminalState,
  limitExpiry,
  loadActiveRecord,
  saveRecord,
  scheduleNextAlarm,
} from './SecretVaultStorage.ts';
import {
  COMPOUND_CHALLENGE_ID_BYTES,
  COMPOUND_CHALLENGE_KEY,
  type CompoundCommitParams,
  nonceIndexStorageKey,
  nonceStorageKey,
  receiverFingerprint,
  StateTransitionError,
  type StoredCompoundChallenge,
  type VaultContext,
  type VaultRecord,
} from './SecretVaultTypes.ts';
import { broadcastToWebSockets, buildStateChangedMessage } from './SecretVaultWebSocket.ts';

interface BeginRequestContext {
  pq1?: boolean;
  clock?: () => number;
  callerKey: Base64Url | undefined;
}

interface CommitRequestContext extends BeginRequestContext {
  commitToken: string | undefined;
}

function shouldDeletePreviousFileRef(
  previousFileRef: VaultRecord['fileRef'],
  nextFileRef: VaultRecord['fileRef']
): previousFileRef is NonNullable<VaultRecord['fileRef']> {
  if (!previousFileRef) {
    return false;
  }
  if (!nextFileRef) {
    return true;
  }
  return JSON.stringify(previousFileRef) !== JSON.stringify(nextFileRef);
}

// ---------------------------------------------------------------------------
// Cipher bundle validation (used by commitCompoundInternal)
// ---------------------------------------------------------------------------

async function validateCipherBundle(
  intent: UpdateIntent | Pq1UpdateIntent,
  lockedReceiverPubFpr: HexString
): Promise<void> {
  if (!('cipherBundle' in intent) || !intent.cipherBundle) {
    throw new StateTransitionError('CIPHER_BUNDLE_INVALID', 'cipherBundle is required');
  }

  const cipherBundle = intent.cipherBundle;
  let ciphertextBytes: Uint8Array;
  try {
    ciphertextBytes = decodeBase64Url(cipherBundle.ciphertext);
  } catch {
    throw new StateTransitionError(
      'CIPHER_BUNDLE_INVALID',
      'cipherBundle.ciphertext is not valid base64url'
    );
  }

  const computedHash = await sha256Hex([ciphertextBytes]);
  if (!constantTimeEqual(computedHash, cipherBundle.ciphertextHash)) {
    throw new StateTransitionError(
      'CIPHER_BUNDLE_INVALID',
      'cipherBundle.ciphertextHash does not match ciphertext'
    );
  }

  const expectedAad = encodeBase64Url(
    isPq1(cipherBundle)
      ? pq1TextAad(
          await pq1ContentContext(
            {
              uuid: intent.uuid,
              version: intent.version,
              receiverPubFpr: lockedReceiverPubFpr,
              payloadKind: 'text',
            },
            cipherBundle
          )
        )
      : buildCipherBundleAadBytes({
          uuid: intent.uuid,
          version: intent.version,
          receiverPubFpr: lockedReceiverPubFpr,
        })
  );
  if (!constantTimeEqual(cipherBundle.aad, expectedAad)) {
    throw new StateTransitionError(
      'CIPHER_BUNDLE_INVALID',
      'cipherBundle.aad does not match the expected binding'
    );
  }

  if (intent.payloadKind === 'file') {
    throw new StateTransitionError('CIPHER_BUNDLE_INVALID', 'file updates must use fileRef');
  }
}

async function validateMultipartFileRef(vc: VaultContext, intent: UpdateIntent): Promise<void> {
  if (!vc.env.FILE_BUCKET) {
    throw new StateTransitionError('CIPHER_BUNDLE_INVALID', 'multipart file storage unavailable');
  }

  if (!intent.fileRef) {
    throw new StateTransitionError(
      'CIPHER_BUNDLE_INVALID',
      'fileRef is required for multipart updates'
    );
  }

  if (intent.payloadKind !== 'file') {
    throw new StateTransitionError(
      'CIPHER_BUNDLE_INVALID',
      'multipart updates must declare payloadKind=file'
    );
  }

  if (intent.fileRef.storageBackend !== 'r2') {
    throw new StateTransitionError(
      'CIPHER_BUNDLE_INVALID',
      'multipart updates require the r2 backend'
    );
  }

  try {
    await assertMultipartChunksExist(vc.env.FILE_BUCKET, intent.fileRef);
  } catch (error) {
    throw new StateTransitionError(
      'CIPHER_BUNDLE_INVALID',
      error instanceof Error ? error.message : 'multipart fileRef validation failed'
    );
  }
}

// ---------------------------------------------------------------------------
// Update delivery proof builder
// ---------------------------------------------------------------------------

function buildUpdateDeliveryProof(
  intent: UpdateIntent | Pq1UpdateIntent,
  params: CompoundCommitParams
): StoredUpdateDeliveryProof {
  const meta = {
    ...(isPq1(intent) ? { cryptoSuite: intent.cryptoSuite } : {}),
    version: intent.version,
    timestamp: intent.timestamp,
    nonce: intent.nonce,
    expireAt: intent.expireAt,
    ...(intent.payloadKind ? { payloadKind: intent.payloadKind } : {}),
  };

  if ('softkeySignature' in params) {
    return {
      adminMode: params.adminMode,
      meta,
      proof: {
        softkeySignature: params.softkeySignature,
      },
    };
  }

  return {
    adminMode: 'webauthn',
    meta,
    proof: {
      clientDataJSON: params.assertion.response.clientDataJSON,
      authenticatorData: params.assertion.response.authenticatorData,
      signature: params.assertion.response.signature,
    },
  };
}

// ---------------------------------------------------------------------------
// Public module-level functions
// ---------------------------------------------------------------------------

export async function beginCompoundChallengeInternal(
  vc: VaultContext,
  uuid: string,
  now: number = Date.now(),
  context: BeginRequestContext = { callerKey: undefined }
): Promise<{
  response: {
    challenge: CompoundChallenge;
    allowCredentials?: Array<{
      id: Base64Url;
      type: 'public-key';
    }>;
    receiverPubFpr?: HexString;
    receiverPubJwk?: RSAPublicKeyJWK;
    receiverPubRaw?: Base64Url;
    currentVersion: number;
    securityProfile: VaultRecord['securityProfile'];
    adminMode: VaultRecord['adminMode'];
  };
  commitCookieSignal?: CommitCookieSignal;
}> {
  return vc.ctx.blockConcurrencyWhile(async () => {
    const record = await loadActiveRecord(vc, context.clock ? undefined : now);
    assertSuite(record, context.pq1 === true);
    assertUuidMatch(record.uuid, uuid);

    const existingChallenge =
      await vc.ctx.storage.get<StoredCompoundChallenge>(COMPOUND_CHALLENGE_KEY);
    const activeChallenge =
      existingChallenge &&
      existingChallenge.consumedAt === undefined &&
      existingChallenge.expiresAt > now
        ? {
            ...existingChallenge,
            expiresAt: asUnixMs(Math.min(existingChallenge.expiresAt, record.expiresAt)),
          }
        : null;
    let challenge = activeChallenge;

    if (!challenge) {
      enforceRateLimit(
        vc,
        'compound_begin',
        now,
        buildRateLimitSubject({
          scope: 'public',
          callerKey: context.callerKey,
        })
      );

      const cryptoApi = getCryptoApi();
      const id = encodeBase64Url(
        cryptoApi.getRandomValues(new Uint8Array(COMPOUND_CHALLENGE_ID_BYTES))
      );
      const seed = encodeBase64Url(cryptoApi.getRandomValues(new Uint8Array(CHALLENGE_BYTES)));
      const issuedAt = asUnixMs(now);
      const expiresAt = asUnixMs(Math.min(now + CHALLENGE_TTL_MS, record.expiresAt));
      challenge = context.callerKey
        ? {
            id,
            seed,
            issuedAt,
            expiresAt,
            commitTokenMode: COMMIT_TOKEN_MODE,
          }
        : { id, seed, expiresAt };

      await vc.ctx.storage.put(COMPOUND_CHALLENGE_KEY, challenge);
    }

    const response: {
      challenge: CompoundChallenge;
      allowCredentials?: Array<{
        id: Base64Url;
        type: 'public-key';
      }>;
      currentVersion: number;
      receiverPubFpr?: HexString;
      receiverPubJwk?: RSAPublicKeyJWK;
      receiverPubRaw?: Base64Url;
      securityProfile: VaultRecord['securityProfile'];
      adminMode: VaultRecord['adminMode'];
    } = {
      challenge: {
        id: challenge.id,
        seed: challenge.seed,
        expiresAt: challenge.expiresAt,
      },
      currentVersion: record.version,
      securityProfile: record.securityProfile,
      adminMode: record.adminMode,
    };
    if (record.adminMode === 'webauthn') {
      const storedCredential = record.adminCredential as StoredCredential;
      if (storedCredential.credentialId) {
        response.allowCredentials = [
          {
            id: storedCredential.credentialId,
            type: 'public-key',
          },
        ];
      }
    }
    if (record.receiver) {
      response.receiverPubFpr = receiverFingerprint(record.receiver);
      if ('pubJwk' in record.receiver) response.receiverPubJwk = record.receiver.pubJwk;
      else response.receiverPubRaw = record.receiver.receiverPubRaw;
    }

    const commitCookieSignal = await buildCommitCookieSignal(
      vc,
      'compound',
      record.uuid,
      challenge,
      context.callerKey
    );

    checkLive(record, context.clock?.() ?? now, challenge);
    return {
      response,
      ...(commitCookieSignal ? { commitCookieSignal } : {}),
    };
  });
}

export async function commitCompoundInternal(
  vc: VaultContext,
  params: CompoundCommitParams,
  now: number = Date.now(),
  context: CommitRequestContext = { callerKey: undefined, commitToken: undefined }
): Promise<{ commitCookieSignal?: CommitCookieSignal }> {
  await vc.ctx.blockConcurrencyWhile(async () => {
    const record = await loadActiveRecord(vc, context.clock ? undefined : now);
    assertSuite(record, isPq1(params));
    const previousFileRef = record.fileRef;
    assertUuidMatch(record.uuid, params.uuid);

    const { intent } = params;
    if (intent.uuid !== record.uuid) {
      throw new StateTransitionError('LOCK_FORBIDDEN', 'intent uuid mismatch');
    }

    if (intent.version !== record.version) {
      throw new StateTransitionError(
        'VERSION_MISMATCH',
        `expected version ${record.version}, got ${intent.version}`
      );
    }

    // M-2: Cross-validate intent.receiverPubFpr against stored receiver fingerprint
    if (intent.op === 'update' && record.receiver) {
      if (intent.receiverPubFpr !== receiverFingerprint(record.receiver)) {
        throw new StateTransitionError(
          'LOCK_FORBIDDEN',
          'intent receiverPubFpr does not match locked receiver fingerprint'
        );
      }
    }

    const skew = Math.abs(intent.timestamp - now);
    if (skew > TIMESTAMP_SKEW_MS) {
      throw new StateTransitionError(
        'TIMESTAMP_OUT_OF_RANGE',
        `timestamp skew ${skew}ms exceeds ${TIMESTAMP_SKEW_MS}ms`
      );
    }

    const nonceKey = nonceStorageKey(intent.nonce);
    const existingNonce = await vc.ctx.storage.get<NonceRecord>(nonceKey);
    if (existingNonce) {
      if (existingNonce.expiresAt > now) {
        throw new StateTransitionError('NONCE_REPLAY', 'nonce already consumed');
      }

      await vc.ctx.storage.delete([
        nonceKey,
        nonceIndexStorageKey(existingNonce.expiresAt, existingNonce.nonce),
      ]);
    }

    const computedHash = await computeIntentHash(intent as unknown as Record<string, unknown>);
    if (!constantTimeEqual(computedHash, params.intentHash)) {
      throw new StateTransitionError('INTENT_HASH_MISMATCH', 'intent hash does not match');
    }

    const challenge = await vc.ctx.storage.get<StoredCompoundChallenge>(COMPOUND_CHALLENGE_KEY);
    if (!challenge) {
      throw withCommitCookieSignalError(
        'compound',
        'CHALLENGE_INVALID',
        'compound challenge not found',
        context.commitToken ? { action: 'clear', kind: 'compound' } : undefined
      );
    }
    if (challenge.consumedAt !== undefined) {
      throw withCommitCookieSignalError(
        'compound',
        'CHALLENGE_CONSUMED',
        'compound challenge already consumed',
        shouldClearCommitCookie(challenge, context.commitToken)
          ? { action: 'clear', kind: 'compound' }
          : undefined
      );
    }
    if (challenge.expiresAt <= now) {
      await vc.ctx.storage.delete(COMPOUND_CHALLENGE_KEY);
      throw withCommitCookieSignalError(
        'compound',
        'CHALLENGE_INVALID',
        'compound challenge expired',
        shouldClearCommitCookie(challenge, context.commitToken)
          ? { action: 'clear', kind: 'compound' }
          : undefined
      );
    }

    const tokenHash = await validateCommitToken(vc, {
      kind: 'compound' as CommitCookieKind,
      uuid: record.uuid,
      challenge,
      now,
      callerKey: context.callerKey,
      commitToken: context.commitToken,
    });

    if (intent.op === 'update') {
      if (!record.receiver) {
        throw new StateTransitionError(
          'INVALID_TRANSITION',
          'delivery requires a locked receiver identity'
        );
      }

      if (isPq1(intent) && intent.payloadKind === 'file')
        throw new StateTransitionError('CIPHER_BUNDLE_INVALID', 'pq1 file uploads unavailable');
      if ('fileRef' in intent && intent.fileRef && !isPq1(intent)) {
        await validateMultipartFileRef(vc, intent);
      } else {
        await validateCipherBundle(intent, receiverFingerprint(record.receiver));
      }
    }

    enforceRateLimit(
      vc,
      'compound_commit',
      now,
      buildRateLimitSubject({
        scope: 'authorized',
        callerKey: context.callerKey,
        sessionKey: tokenHash === 'shared' ? undefined : tokenHash,
      })
    );

    const expectedChallenge = isPq1(record)
      ? intent.op === 'update'
        ? await pq1UpdateChallenge(record.uuid, params.intentHash)
        : await pq1DeleteChallenge(record.uuid, params.intentHash, challenge.id, challenge.seed)
      : intent.op === 'update'
        ? await deriveUpdateProofChallengeB64u({
            uuid: record.uuid,
            intentHash: params.intentHash,
          })
        : encodeBase64Url(
            await sha256Bytes([
              toUtf8Bytes(DOMAIN.CHALLENGE),
              toUtf8Bytes(record.uuid),
              decodeBase64Url(challenge.id),
              toUtf8Bytes(params.intentHash),
              decodeBase64Url(challenge.seed),
            ])
          );
    const expectedChallengeBytes = decodeBase64Url(expectedChallenge);

    let verifiedWebAuthnSignCount: number | null = null;
    let updateDeliveryProof: StoredUpdateDeliveryProof | undefined;

    const isPasswordMode = record.adminMode === 'password' || record.adminMode === 'softkey';

    if (isPasswordMode) {
      if (
        !('adminMode' in params) ||
        (params.adminMode !== 'password' && params.adminMode !== 'softkey') ||
        !('softkeySignature' in params)
      ) {
        throw new StateTransitionError(
          'ASSERTION_INVALID',
          'password commit payload required for password/softkey channel'
        );
      }

      const verifyResult = await verifySoftkeySignature({
        softkeyPubJwk: (record.adminCredential as SoftkeyCredential).softkeyPubJwk,
        payload: expectedChallengeBytes,
        signatureHex: params.softkeySignature,
      });
      if (!verifyResult.ok) {
        throw new StateTransitionError('ASSERTION_INVALID', verifyResult.error);
      }
    } else {
      if (!('assertion' in params)) {
        throw new StateTransitionError(
          'ASSERTION_INVALID',
          'webauthn commit payload required for webauthn channel'
        );
      }

      const verifyResult = await verifyAssertion({
        assertion: normalizeAssertion(params.assertion),
        expectedChallenge,
        storedCredential: record.adminCredential as StoredCredential,
        rpId: vc.env.RP_ID,
        rpOrigin: vc.env.RP_ORIGIN,
      });
      if (!verifyResult.ok) {
        throw new StateTransitionError('ASSERTION_INVALID', verifyResult.error);
      }
      verifiedWebAuthnSignCount = verifyResult.newSignCount;
    }

    if (intent.op === 'update') {
      updateDeliveryProof = buildUpdateDeliveryProof(intent, params);
    }

    checkLive(record, context.clock?.() ?? now, challenge);
    if (intent.op === 'delete') {
      new SecretVaultStateMachine(record).commitDelete();
      await finalizeTerminalState(vc, record.uuid, 'deleted', asUnixMs(now), record.fileRef);
      // Broadcast channel_closed to all connected clients
      broadcastToWebSockets(vc.ctx, { type: 'channel_closed', reason: 'deleted' });
      closeAllWebSockets(vc.ctx, 'deleted');
      return;
    }

    if (intent.expireAt !== null && intent.expireAt <= now) {
      throw new StateTransitionError(
        'TIMESTAMP_OUT_OF_RANGE',
        'expireAt must be a future timestamp'
      );
    }

    const deliveryExpiresAt = await limitExpiry(
      vc,
      record,
      intent.expireAt ?? record.createdAt + record.ttl
    );
    checkLive(record, context.clock?.() ?? now, challenge);
    if (deliveryExpiresAt <= (context.clock?.() ?? now))
      throw new StateTransitionError('TIMESTAMP_OUT_OF_RANGE', 'delivery already expired');

    const nextRecord = new SecretVaultStateMachine(record).commitDelivery({
      ...('cipherBundle' in intent && intent.cipherBundle
        ? { cipherBundle: intent.cipherBundle }
        : {}),
      ...('fileRef' in intent && intent.fileRef && !isPq1(intent)
        ? { fileRef: intent.fileRef }
        : {}),
      ...(updateDeliveryProof ? { updateDeliveryProof } : {}),
      deliveredAt: intent.timestamp,
      expiresAt: deliveryExpiresAt,
    });
    const nonceExpiresAt = asUnixMs(now + NONCE_TTL_MS);
    const nonceRecord: NonceRecord = {
      nonce: intent.nonce,
      usedAt: asUnixMs(now),
      expiresAt: nonceExpiresAt,
    };
    await vc.ctx.storage.put(nonceKey, nonceRecord);
    await vc.ctx.storage.put(nonceIndexStorageKey(nonceExpiresAt, intent.nonce), {
      nonce: intent.nonce,
      expiresAt: nonceExpiresAt,
    });

    await vc.ctx.storage.put(COMPOUND_CHALLENGE_KEY, {
      ...challenge,
      consumedAt: asUnixMs(now),
    });

    const updatedRecord: VaultRecord =
      verifiedWebAuthnSignCount === null
        ? nextRecord
        : {
            ...nextRecord,
            adminCredential: {
              ...(nextRecord.adminCredential as StoredCredential),
              signCount: verifiedWebAuthnSignCount,
            },
          };

    checkLive(record, context.clock?.() ?? now, challenge);
    checkLive(updatedRecord, context.clock?.() ?? now);
    await saveRecord(vc, updatedRecord);

    if (shouldDeletePreviousFileRef(previousFileRef, updatedRecord.fileRef)) {
      await deleteMultipartChunks(vc.env.FILE_BUCKET, previousFileRef).catch((error: unknown) => {
        // biome-ignore lint/suspicious/noConsole: best-effort cleanup failure should be visible in worker logs
        console.error('failed to delete superseded multipart chunks', {
          errorType: error instanceof Error ? error.name : 'unknown',
        });
      });
    }

    await scheduleNextAlarm(vc, context.clock?.() ?? now);

    // Broadcast DELIVERED state to connected clients (e.g., receiver's SharePage)
    checkLive(updatedRecord, context.clock?.() ?? now);
    broadcastToWebSockets(vc.ctx, buildStateChangedMessage(updatedRecord));
  });

  return context.commitToken !== undefined
    ? { commitCookieSignal: { action: 'clear', kind: 'compound' } as const }
    : {};
}
