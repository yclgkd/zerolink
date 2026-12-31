import {
  AES_GCM,
  ARGON2ID,
  Argon2idParamsSchema,
  CRYPTO_SUITE,
  computeIntentHash,
  NONCE_BYTES,
  SecurityProfileSchema,
  TIMESTAMP_SKEW_MS,
  WrappedPrivateKeySchema,
} from '@zerolink/shared';
import type { Argon2idKdfParams } from '@zerolink/shared/crypto/kdf';
import {
  Pq1BeginSchema,
  Pq1CompoundBeginResponseSchema,
  type Pq1DeleteIntent,
  Pq1DeleteIntentSchema,
  Pq1IntentSchema,
  type Pq1UpdateIntent,
  pq1Bytes,
  pq1DeleteChallenge,
  pq1ReceiverFingerprint,
  pq1UpdateChallenge,
} from '@zerolink/shared/pq1';
import type { Pq1ApiClient } from '../api/pq1-client';
import type { CryptoOrchestratorResult, DeleteChannelInput } from './orchestrator-types';
import {
  ensurePassphrase,
  mapWebAuthnError,
  normalizePassphrase,
  randomBase64Url,
  signChallengeWithWrappedKey,
  toError,
} from './orchestrator-utils';
import { assertWithWebAuthn } from './webauthn';

export type Pq1ManagementDeps = {
  client: Pq1ApiClient;
  isCurrent?: () => boolean;
  now: () => number;
  randomBytes: (length: number) => Uint8Array;
  kdfParams?: Argon2idKdfParams | undefined;
};

export type Pq1ManageInput = DeleteChannelInput & { cryptoSuite: typeof CRYPTO_SUITE.PQ1 };

type Begin = ReturnType<typeof Pq1CompoundBeginResponseSchema.parse> & { uuid: string };
type Authorization = { intentHash: string; expectedChallenge: string };

const suite = CRYPTO_SUITE.PQ1;
const wrappedKeySchema = WrappedPrivateKeySchema.strict().extend({
  kdf: Argon2idParamsSchema.strict().extend({ salt: pq1Bytes(ARGON2ID.SALT_LENGTH) }),
  iv: pq1Bytes(AES_GCM.IV_LENGTH),
  encryptedKey: pq1Bytes(),
});

function validateBinding(input: Pq1ManageInput, begin: Begin, now: number, timestamp?: number) {
  if (input.cryptoSuite !== suite || begin.cryptoSuite !== suite) {
    return toError('CRYPTO_SUITE_MISMATCH', 'manage.validate');
  }
  if (begin.uuid !== input.uuid) return toError('INTEGRITY_MISMATCH', 'manage.validate');
  if (begin.securityProfile !== input.profile) return toError('PROFILE_BLOCKED', 'manage.validate');
  if (now >= begin.challenge.expiresAt) return toError('CHALLENGE_INVALID', 'manage.validate');
  if (timestamp !== undefined && Math.abs(timestamp - now) > TIMESTAMP_SKEW_MS) {
    return toError('TIMESTAMP_OUT_OF_RANGE', 'manage.validate');
  }
  return null;
}

function resolveCredential(input: Pq1ManageInput, begin: Begin) {
  if (begin.adminMode === 'password') {
    if (begin.allowCredentials !== undefined) return toError('INVALID_RESPONSE', 'manage.validate');
    const passphrase = input.softkeyPassphrase ?? '';
    const error = ensurePassphrase(passphrase, 'manage.softkey-passphrase', 'Channel password');
    if (error) return error;
    const wrapped = wrappedKeySchema.safeParse(input.wrappedPrivateKey);
    if (!wrapped.success) return toError('CRYPTO_ERROR', 'manage.softkey');
    return {
      ok: true,
      data: {
        adminMode: begin.adminMode,
        wrapped: wrapped.data,
        passphrase: normalizePassphrase(passphrase),
      },
    } as const;
  }
  const credential = begin.allowCredentials?.[0];
  if (
    !credential ||
    begin.allowCredentials?.length !== 1 ||
    input.wrappedPrivateKey !== undefined ||
    input.softkeyPassphrase !== undefined
  ) {
    return toError('PROFILE_BLOCKED', 'manage.validate');
  }
  return { ok: true, data: { adminMode: begin.adminMode, credential } } as const;
}

async function validateReceiver(begin: Begin) {
  if (!begin.receiverPubRaw) return toError('MISSING_RECEIVER_IDENTITY', 'manage.receiver');
  try {
    const fingerprint = await pq1ReceiverFingerprint(begin.receiverPubRaw);
    if (fingerprint !== begin.receiverPubFpr)
      return toError('INTEGRITY_MISMATCH', 'manage.receiver');
    return null;
  } catch {
    return toError('CRYPTO_ERROR', 'manage.receiver');
  }
}

export async function beginPq1Management(
  deps: Pq1ManagementDeps,
  input: Pq1ManageInput
): Promise<CryptoOrchestratorResult<Begin>> {
  const { uuid, cryptoSuite } = input;
  if (cryptoSuite !== suite) return toError('CRYPTO_SUITE_MISMATCH', 'manage.validate');
  const request = Pq1BeginSchema.safeParse({ uuid, cryptoSuite });
  if (!request.success || !SecurityProfileSchema.safeParse(input.profile).success) {
    return toError('BAD_REQUEST', 'manage.validate');
  }
  if (deps.isCurrent && !deps.isCurrent()) return toError('REQUEST_SUPERSEDED', 'manage.begin');
  const result = await deps.client.compoundBegin(request.data);
  if (!result.ok) return toError(result.error.code, 'manage.begin');
  // The response omits the UUID. Retain the original path binding locally for commit.
  const begin = { ...result.data, uuid: request.data.uuid };
  if (deps.isCurrent && !deps.isCurrent()) return toError('REQUEST_SUPERSEDED', 'manage.begin');
  const error = validateBinding(input, begin, deps.now());
  if (error) return error;
  const auth = resolveCredential(input, begin);
  if (!auth.ok) return auth;
  if (begin.receiverPubRaw) {
    const receiverError = await validateReceiver(begin);
    if (receiverError) return receiverError;
  }
  return { ok: true, data: begin };
}

export async function commitPq1Intent(
  deps: Pq1ManagementDeps,
  input: Pq1ManageInput,
  begin: Begin,
  intent: Pq1DeleteIntent | Pq1UpdateIntent
): Promise<CryptoOrchestratorResult<Authorization>> {
  if (begin.cryptoSuite !== suite || intent.cryptoSuite !== suite) {
    return toError('CRYPTO_SUITE_MISMATCH', 'manage.validate');
  }
  const { uuid, ...response } = begin;
  const checked = Pq1CompoundBeginResponseSchema.safeParse(response);
  const signed = Pq1IntentSchema.safeParse(intent);
  if (!checked.success || !signed.success) return toError('BAD_REQUEST', 'manage.validate');
  const snapshot = { ...checked.data, uuid };
  const checkBinding = () =>
    deps.isCurrent && !deps.isCurrent()
      ? toError('REQUEST_SUPERSEDED', 'manage.commit')
      : validateBinding(input, snapshot, deps.now(), signed.data.timestamp);
  const error = checkBinding();
  if (error) return error;
  const auth = resolveCredential(input, snapshot);
  if (!auth.ok) return auth;
  if (signed.data.uuid !== uuid) return toError('INTEGRITY_MISMATCH', 'manage.validate');
  if (signed.data.version !== snapshot.currentVersion)
    return toError('VERSION_MISMATCH', 'manage.validate');
  if (signed.data.op === 'update') {
    const receiverError = await validateReceiver(snapshot);
    if (receiverError) return receiverError;
    if (snapshot.receiverPubFpr !== signed.data.receiverPubFpr) {
      return toError('INTEGRITY_MISMATCH', 'deliver.validate');
    }
  }

  const { challenge, securityProfile } = snapshot;
  const deleting = signed.data.op === 'delete';
  const stage = deleting ? 'delete' : 'deliver';
  try {
    const intentHash = await computeIntentHash(signed.data);
    const expectedChallenge = deleting
      ? await pq1DeleteChallenge(uuid, intentHash, challenge.id, challenge.seed)
      : await pq1UpdateChallenge(uuid, intentHash);
    const request = { cryptoSuite: suite, uuid, intentHash, intent: signed.data };
    const signError = checkBinding();
    if (signError) return signError;
    let payload: Parameters<Pq1ApiClient['compoundCommit']>[0];
    if (auth.data.adminMode === 'password') {
      const softkeySignature = await signChallengeWithWrappedKey(
        auth.data.wrapped,
        auth.data.passphrase,
        expectedChallenge,
        deps.kdfParams ?? {
          m: ARGON2ID.MEMORY_COST_KB,
          t: ARGON2ID.TIME_COST,
          p: ARGON2ID.PARALLELISM,
        }
      );
      payload = { ...request, adminMode: auth.data.adminMode, softkeySignature };
    } else {
      const { credential } = auth.data;
      const assertion = await assertWithWebAuthn({
        profile: securityProfile,
        requestOptions: {
          publicKey: { challenge: expectedChallenge, allowCredentials: [credential] },
        },
      });
      if (!assertion.ok) return mapWebAuthnError(assertion.error.code, `${stage}.assert`);
      if (assertion.data.id !== credential.id || assertion.data.rawId !== credential.id) {
        return toError('ASSERTION_INVALID', `${stage}.assert`);
      }
      payload = { ...request, assertion: assertion.data };
    }
    // A passkey dialog or password unwrap may outlive the channel selection or challenge.
    const commitError = checkBinding();
    if (commitError) return commitError;
    const result = deleting
      ? await deps.client.deleteCommit(payload)
      : await deps.client.compoundCommit(payload);
    if (!result.ok) return toError(result.error.code, `${stage}.commit`);
    return { ok: true, data: { intentHash, expectedChallenge } };
  } catch {
    return toError('CRYPTO_ERROR', `${stage}.authorize`);
  }
}

export async function executePq1Delete(
  deps: Pq1ManagementDeps,
  input: Pq1ManageInput
): Promise<CryptoOrchestratorResult<Authorization & { intent: Pq1DeleteIntent }>> {
  const begin = await beginPq1Management(deps, input);
  if (!begin.ok) return begin;
  let intent: Pq1DeleteIntent;
  try {
    intent = Pq1DeleteIntentSchema.parse({
      cryptoSuite: suite,
      op: 'delete',
      uuid: begin.data.uuid,
      version: begin.data.currentVersion,
      timestamp: deps.now(),
      nonce: randomBase64Url(NONCE_BYTES, deps.randomBytes),
    });
  } catch {
    return toError('CRYPTO_ERROR', 'delete.intent');
  }
  const result = await commitPq1Intent(deps, input, begin.data, intent);
  if (!result.ok) return result;
  return { ok: true, data: { ...result.data, intent } };
}
