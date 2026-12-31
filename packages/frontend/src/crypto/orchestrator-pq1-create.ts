import { CHALLENGE_BYTES, CHANNEL_TTL_MS, CRYPTO_SUITE, LOCK_SECRET_BYTES } from '@zerolink/shared';
import { supportsNativeXWing } from '@zerolink/shared/crypto/xwing';
import {
  Pq1CreateBeginSchema,
  Pq1CreateFinishSchema,
  pq1Bytes,
  pq1LockKey,
  validatePq1Links,
} from '@zerolink/shared/pq1';
import { z } from 'zod';
import type { Pq1ApiClient } from '../api/pq1-client';
import { prepareAdminCredential } from './orchestrator-create';
import type {
  CreateChannelInput,
  CreateChannelOutput,
  CryptoOrchestratorResult,
  ResolvedDeps,
} from './orchestrator-types';
import {
  ensurePassphrase,
  randomBase64Url,
  resolveRpId,
  resolveRpOrigin,
  toError,
  toUtf8Bytes,
} from './orchestrator-utils';
import { buildShareUrlWithFragment, encodeBase64UrlBytes } from './protocol-utils';

export type Pq1CreateInput = CreateChannelInput & { cryptoSuite: typeof CRYPTO_SUITE.PQ1 };

const optionsSchema = z.strictObject({
  challenge: pq1Bytes(CHALLENGE_BYTES),
  rp: z.strictObject({ id: z.string(), name: z.string().min(1) }),
  user: z.strictObject({ id: pq1Bytes(), name: z.string().min(1), displayName: z.string().min(1) }),
  authenticatorSelection: z
    .strictObject({
      userVerification: z.enum(['preferred', 'required']),
      residentKey: z.literal('discouraged'),
      requireResidentKey: z.literal(false),
    })
    .optional(),
  timeout: z.number().int().positive().optional(),
  attestation: z.literal('none').optional(),
  pubKeyCredParams: z.tuple([
    z.strictObject({ type: z.literal('public-key'), alg: z.literal(-7) }),
  ]),
});

export async function executePq1Create(
  deps: Pick<ResolvedDeps, 'randomBytes' | 'now' | 'kdfParams'> & {
    client: Pq1ApiClient;
    isCurrent?: () => boolean;
  },
  input: Pq1CreateInput
): Promise<
  CryptoOrchestratorResult<CreateChannelOutput & { cryptoSuite: typeof CRYPTO_SUITE.PQ1 }>
> {
  const { uuid, cryptoSuite, profile } = input;
  if (cryptoSuite !== CRYPTO_SUITE.PQ1) return toError('CRYPTO_SUITE_MISMATCH', 'create.validate');
  if (input.useCompatibilityMode) {
    if (profile !== 'quick') return toError('PROFILE_BLOCKED', 'create.validate');
    const error = ensurePassphrase(
      input.softkeyPassphrase ?? '',
      'create.softkey-passphrase',
      'Channel password'
    );
    if (error) return error;
  }
  const ttl = input.ttl ?? CHANNEL_TTL_MS.ONE_HOUR;
  const lockSecretB64u =
    input.lockSecretB64u ?? randomBase64Url(LOCK_SECRET_BYTES, deps.randomBytes);
  if (!pq1Bytes(LOCK_SECRET_BYTES).safeParse(lockSecretB64u).success)
    return toError('INVALID_LOCK_SECRET', 'create.validate');
  if (!(await supportsNativeXWing())) return toError('KEM_UNAVAILABLE', 'create.crypto');
  const policy = await deps.client.cryptoPolicy();
  if (!policy.ok) return toError('CRYPTO_POLICY_UNAVAILABLE', 'create.policy');
  if (policy.data.createPolicy === 'rsa-only')
    return toError('CRYPTO_CREATE_FORBIDDEN', 'create.policy');

  const request = Pq1CreateBeginSchema.safeParse({
    uuid,
    cryptoSuite,
    securityProfile: profile,
    ttl,
    timestamp: deps.now(),
  });
  if (!request.success) return toError('BAD_REQUEST', 'create.validate');
  if (deps.isCurrent && !deps.isCurrent()) return toError('REQUEST_SUPERSEDED', 'create.begin');
  const begin = await deps.client.createBegin(request.data);
  if (!begin.ok) return toError(begin.error.code, 'create.begin');
  const options = optionsSchema.safeParse(begin.data.creationOptions);
  if (
    begin.data.uuid !== uuid ||
    begin.data.cryptoSuite !== cryptoSuite ||
    !options.success ||
    options.data.rp.id !== resolveRpId() ||
    options.data.user.id !== encodeBase64UrlBytes(toUtf8Bytes(uuid))
  ) {
    return toError('INTEGRITY_MISMATCH', 'create.begin');
  }

  if (deps.isCurrent && !deps.isCurrent())
    return toError('REQUEST_SUPERSEDED', 'create.credential');
  const credential = await prepareAdminCredential(input, options.data, deps.kdfParams);
  if (!credential.ok) return credential;
  const { proof, senderAuthFpr, wrappedPrivateKey } = credential.data;
  const lockKeyB64u = await pq1LockKey(uuid, lockSecretB64u);
  const finishRequest = Pq1CreateFinishSchema.safeParse({
    ...proof,
    uuid,
    cryptoSuite,
    lockKeyB64u,
    timestamp: deps.now(),
  });
  if (!finishRequest.success) return toError('CRYPTO_ERROR', 'create.credential');
  if (deps.isCurrent && !deps.isCurrent()) return toError('REQUEST_SUPERSEDED', 'create.finish');
  const finish = await deps.client.createFinish(finishRequest.data);
  if (!finish.ok) return toError(finish.error.code, 'create.finish');
  try {
    const { shareUrl, manageUrl } = validatePq1Links(finish.data, resolveRpOrigin(), uuid);
    return {
      ok: true,
      data: {
        shareUrl,
        manageUrl,
        cryptoSuite,
        lockSecretB64u,
        lockKeyB64u,
        shareUrlWithFragment: buildShareUrlWithFragment(shareUrl, lockSecretB64u, senderAuthFpr),
        ...(wrappedPrivateKey ? { wrappedPrivateKey } : {}),
      },
    };
  } catch {
    return toError('INTEGRITY_MISMATCH', 'create.links');
  }
}
