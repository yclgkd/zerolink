import {
  CRYPTO_SUITE,
  canonicalJsonStringify,
  LOCK_SECRET_BYTES,
  parseUniqueJson,
  UUIDSchema,
} from '@zerolink/shared';
import { supportsNativeXWing, verifyXWingReceiver } from '@zerolink/shared/crypto/xwing';
import {
  Pq1BeginSchema,
  Pq1CommitResponseSchema,
  Pq1DigestSchema,
  type Pq1LocalKey,
  Pq1LockBeginResponseSchema,
  Pq1LockCommitSchema,
  Pq1PublicStatusSchema,
  parseChannelJson,
  pq1Bytes,
  pq1LockKey,
  pq1LockProof,
} from '@zerolink/shared/pq1';
import { ApiErrorSchema } from '../api/transport';
import type { CryptoOrchestratorResult, Pq1LockDeps, Pq1LockInput } from './orchestrator-types';
import { ensurePassphrase, toError } from './orchestrator-utils';
import { createPq1ReceiverKey, recoverPq1ReceiverKey } from './pq1-keys';

const suite = CRYPTO_SUITE.PQ1;
type LockResult = CryptoOrchestratorResult<
  Pick<Pq1LocalKey, 'uuid' | 'cryptoSuite' | 'receiverPubFpr'>
>;
const pending = () => toError('LOCK_PENDING', 'lock.confirm');

function isSuiteMismatch(error: unknown) {
  return error instanceof Error && error.message === 'CRYPTO_SUITE_MISMATCH';
}

async function readErrorCode(response: Response) {
  const data = parseUniqueJson(await response.text(), new Set(), true);
  return ApiErrorSchema.parse(data).code;
}

type OwnershipDeps = {
  storage: Pq1LockDeps['storage'];
  transport: Pick<Pq1LockDeps['transport'], 'publicStatus'>;
};

async function checkOwnership(
  deps: OwnershipDeps,
  record: Pq1LocalKey,
  rejected = false
): Promise<LockResult> {
  let status: ReturnType<typeof Pq1PublicStatusSchema.parse>;
  try {
    const response = await deps.transport.publicStatus(record.uuid);
    if (!response.ok) {
      if (response.status === 409 && (await readErrorCode(response)) === 'CRYPTO_SUITE_MISMATCH') {
        return toError('CRYPTO_SUITE_MISMATCH', 'lock.confirm');
      }
      return pending();
    }
    status = parseChannelJson(await response.text(), suite, Pq1PublicStatusSchema);
  } catch (error) {
    if (isSuiteMismatch(error)) {
      return toError('CRYPTO_SUITE_MISMATCH', 'lock.confirm');
    }
    return pending();
  }

  const { uuid, receiverPubFpr, cryptoSuite } = record;
  try {
    if (status.state === 'waiting') {
      // A waiting snapshot alone cannot rule out a delayed commit from another tab.
      if (rejected && (await deps.storage.discardPending(record))) {
        return toError('CHALLENGE_INVALID', 'lock.commit');
      }
      return pending();
    }
    if (status.receiverPubFpr !== receiverPubFpr || !(await deps.storage.confirm(record))) {
      return toError('INTEGRITY_MISMATCH', 'lock.confirm');
    }
    return { ok: true, data: { uuid, receiverPubFpr, cryptoSuite } };
  } catch {
    return toError('KEY_STORAGE_ERROR', 'lock.confirm');
  }
}

// A refresh can establish ownership even after the fragment and lock secret are gone.
export async function reconcilePq1Lock(deps: OwnershipDeps, uuid: string): Promise<LockResult> {
  if (!UUIDSchema.safeParse(uuid).success) return toError('BAD_REQUEST', 'lock.validate');
  try {
    const record = await deps.storage.load(uuid);
    if (!record) return toError('MISSING_RECEIVER_IDENTITY', 'lock.load');
    return checkOwnership(deps, record);
  } catch {
    return toError('KEY_STORAGE_ERROR', 'lock.load');
  }
}

async function submit(
  deps: Pq1LockDeps,
  record: Pq1LocalKey,
  request: ReturnType<typeof Pq1LockCommitSchema.parse>
): Promise<LockResult> {
  let response: Response;
  try {
    response = await deps.transport.lockCommit(request);
  } catch {
    return checkOwnership(deps, record);
  }

  let rejected = false;
  try {
    if (response.ok) {
      parseChannelJson(await response.text(), suite, Pq1CommitResponseSchema);
    } else if (response.status >= 400 && response.status < 500) {
      const code = await readErrorCode(response);
      if (code === 'CRYPTO_SUITE_MISMATCH') {
        return toError('CRYPTO_SUITE_MISMATCH', 'lock.commit');
      }
      rejected = response.status === 401 && code === 'CHALLENGE_INVALID';
      if (!rejected) return pending();
    }
  } catch (error) {
    // A malformed reply cannot authorize success or cleanup.
    if (isSuiteMismatch(error)) {
      return toError('CRYPTO_SUITE_MISMATCH', 'lock.commit');
    }
    return pending();
  }
  return checkOwnership(deps, record, rejected);
}

export async function executePq1Lock(deps: Pq1LockDeps, input: Pq1LockInput): Promise<LockResult> {
  const { uuid, cryptoSuite, senderAuthFpr, lockSecretB64u, passphrase } = input;
  const begin = Pq1BeginSchema.safeParse({ uuid, cryptoSuite });
  if (!begin.success)
    return toError(
      cryptoSuite === suite ? 'BAD_REQUEST' : 'CRYPTO_SUITE_MISMATCH',
      'lock.validate'
    );
  if (
    !Pq1DigestSchema.safeParse(senderAuthFpr).success ||
    !pq1Bytes(LOCK_SECRET_BYTES).safeParse(lockSecretB64u).success
  ) {
    return toError('INVALID_LOCK_SECRET', 'lock.validate');
  }
  const passwordError = ensurePassphrase(passphrase, 'lock.validate');
  if (passwordError) return passwordError;

  try {
    const existing = await deps.storage.load(uuid);
    if (existing) {
      if (existing.senderAuthFpr !== senderAuthFpr)
        return toError('INTEGRITY_MISMATCH', 'lock.load');
      return checkOwnership(deps, existing);
    }
    await deps.storage.checkWritable();
  } catch {
    return toError('KEY_STORAGE_ERROR', 'lock.load');
  }
  if (!(await supportsNativeXWing())) return toError('KEM_UNAVAILABLE', 'lock.crypto');

  if (deps.isCurrent && !deps.isCurrent()) return toError('REQUEST_SUPERSEDED', 'lock.begin');
  let challenge: ReturnType<typeof Pq1LockBeginResponseSchema.parse>['lockChallenge'];
  try {
    const response = await deps.transport.lockBegin(begin.data);
    if (!response.ok) {
      const code = await readErrorCode(response);
      return toError(code === 'CRYPTO_SUITE_MISMATCH' ? code : 'API_ERROR', 'lock.begin');
    }
    challenge = parseChannelJson(
      await response.text(),
      suite,
      Pq1LockBeginResponseSchema
    ).lockChallenge;
  } catch (error) {
    return toError(isSuiteMismatch(error) ? 'CRYPTO_SUITE_MISMATCH' : 'API_ERROR', 'lock.begin');
  }
  if (deps.now() >= challenge.expiresAt) return toError('CHALLENGE_INVALID', 'lock.begin');

  let candidate: Awaited<ReturnType<typeof createPq1ReceiverKey>>;
  try {
    candidate = await createPq1ReceiverKey(uuid, senderAuthFpr, passphrase, deps.now());
  } catch {
    return toError('CRYPTO_ERROR', 'lock.crypto');
  }
  if (deps.isCurrent && !deps.isCurrent()) return toError('REQUEST_SUPERSEDED', 'lock.persist');
  const { receiverPubRaw, record } = candidate;
  try {
    await deps.storage.reserve(record);
  } catch {
    // Another tab may own this UUID. Never remove its record on a failed add.
    return toError('KEY_STORAGE_ERROR', 'lock.persist');
  }

  let request: ReturnType<typeof Pq1LockCommitSchema.parse>;
  try {
    const stored = await deps.storage.load(uuid);
    if (!stored || canonicalJsonStringify(stored) !== canonicalJsonStringify(record)) {
      return toError('KEY_STORAGE_ERROR', 'lock.readback');
    }
    const key = await recoverPq1ReceiverKey(stored, passphrase, record);
    await verifyXWingReceiver(receiverPubRaw, key);
    const { receiverPubFpr } = record;
    const lockChallengeId = challenge.id;
    const lockProof = await pq1LockProof(await pq1LockKey(uuid, lockSecretB64u), {
      uuid,
      receiverPubFpr,
      lockChallengeId,
      lockChallenge: challenge.challenge,
    });
    request = Pq1LockCommitSchema.parse({
      uuid,
      cryptoSuite,
      receiverPubRaw,
      receiverPubFpr,
      lockChallengeId,
      lockProof,
      lockedAt: deps.now(),
    });
  } catch {
    // No commit has been sent. A failed readback must not leave an unusable reservation.
    await deps.storage.discardPending(record).catch(() => false);
    return toError('CRYPTO_ERROR', 'lock.readback');
  }

  if (deps.isCurrent && !deps.isCurrent()) {
    // Only this attempt's unsent reservation may be discarded.
    await deps.storage.discardPending(record).catch(() => false);
    return toError('REQUEST_SUPERSEDED', 'lock.commit');
  }
  if (request.lockedAt >= challenge.expiresAt) {
    await deps.storage.discardPending(record).catch(() => false);
    return toError('CHALLENGE_INVALID', 'lock.commit');
  }
  return submit(deps, record, request);
}
