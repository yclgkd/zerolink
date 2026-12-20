import type {
  Base64Url,
  ChannelRecord,
  CipherBundle,
  CryptoSuite,
  HexString,
  ManageIntent,
  ReceiverIdentity,
  RSAPublicKeyJWK,
  StoredUpdateDeliveryProof,
  UnixMs,
} from '@zerolink/shared';
import type { Pq1CipherBundleSchema, Pq1CompoundCommitSchema } from '@zerolink/shared/pq1';
import type { CommitCookieSignal } from '../commitTokens.ts';
import type { StoredFileRef } from '../file-storage.ts';
import type { PolicyEnv } from '../worker-policy.ts';

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

export interface SecretVaultEnv extends PolicyEnv {
  SECRET_VAULT: DurableObjectNamespace;
  COMMIT_TOKEN_SECRET: string;
  RP_ID: string;
  RP_ORIGIN: string;
  FILE_BUCKET?: R2Bucket;
  FILE_MAX_BYTES?: string;
  FILE_MULTIPART_THRESHOLD_BYTES?: string;
  FILE_CHUNK_SIZE_BYTES?: string;
  FILE_MAX_CHUNKS?: string;
  FILE_MULTIPART_SUPPORTED?: string;
}

export type VaultRecord = Omit<ChannelRecord, 'receiver' | 'cipherBundle' | 'fileRef'> & {
  fileRef?: StoredFileRef;
  cipherBundle?: CommitDeliveryParams['cipherBundle'];
  cryptoSuite?: CryptoSuite;
  receiver?:
    | ReceiverIdentity
    | { pubFpr?: never; receiverPubRaw: Base64Url; receiverPubFpr: HexString; lockedAt: UnixMs };
};
export function receiverFingerprint(receiver: NonNullable<VaultRecord['receiver']>) {
  return 'receiverPubRaw' in receiver ? receiver.receiverPubFpr : receiver.pubFpr;
}

export interface CommitLockParams {
  receiverPubJwk: RSAPublicKeyJWK;
  receiverPubFpr: HexString;
  lockedAt: UnixMs;
}

export interface CommitDeliveryParams {
  cipherBundle?: CipherBundle | ReturnType<typeof Pq1CipherBundleSchema.parse>;
  fileRef?: StoredFileRef;
  updateDeliveryProof?: StoredUpdateDeliveryProof;
  deliveredAt: UnixMs;
  expiresAt?: UnixMs;
}

export interface CommitLockChallengeParams {
  uuid: string;
  lockChallengeId: Base64Url;
  lockProof: HexString;
  receiverPubJwk: RSAPublicKeyJWK;
  receiverPubFpr: HexString;
  lockedAt: UnixMs;
}

export interface WebAuthnCompoundCommitParams {
  adminMode?: 'webauthn';
  uuid: string;
  assertion: LooseAssertionJson;
  intentHash: HexString;
  intent: ManageIntent;
}

export interface SoftkeyCompoundCommitParams {
  adminMode: 'password' | 'softkey';
  uuid: string;
  softkeySignature: HexString;
  intentHash: HexString;
  intent: ManageIntent;
}

export type CompoundCommitParams =
  | ReturnType<typeof Pq1CompoundCommitSchema.parse>
  | WebAuthnCompoundCommitParams
  | SoftkeyCompoundCommitParams;

// ---------------------------------------------------------------------------
// Internal interfaces (exported for use across split files)
// ---------------------------------------------------------------------------

export interface StoredLockChallenge {
  id: Base64Url;
  challenge: Base64Url;
  issuedAt?: UnixMs;
  expiresAt: UnixMs;
  consumedAt?: UnixMs;
  commitTokenMode?: 'caller-cookie-v1';
}

export interface StoredCompoundChallenge {
  id: Base64Url;
  seed: Base64Url;
  issuedAt?: UnixMs;
  expiresAt: UnixMs;
  consumedAt?: UnixMs;
  commitTokenMode?: 'caller-cookie-v1';
}

export interface StoredTerminalTombstone {
  uuid: string;
  reason: 'deleted' | 'expired';
  finalizedAt: UnixMs;
  pendingChunks?: string[];
}

export interface NonceIndexRecord {
  nonce: Base64Url;
  expiresAt: UnixMs;
}

export interface LooseAssertionJson {
  id: Base64Url;
  rawId: Base64Url;
  type: 'public-key';
  response: {
    clientDataJSON: Base64Url;
    authenticatorData: Base64Url;
    signature: Base64Url;
    userHandle?: Base64Url | null | undefined;
  };
}

export interface ErrorResponse {
  ok: false;
  code: string;
}

export interface MethodNotAllowedResponse extends ErrorResponse {
  code: 'METHOD_NOT_ALLOWED';
}

// ---------------------------------------------------------------------------
// State transition error
// ---------------------------------------------------------------------------

export type StateTransitionErrorCode =
  | 'CRYPTO_POLICY_UNAVAILABLE'
  | 'CRYPTO_CREATE_FORBIDDEN'
  | 'CRYPTO_SUITE_MISMATCH'
  | 'INVALID_TRANSITION'
  | 'TERMINAL_STATE'
  | 'RECORD_NOT_FOUND'
  | 'CHALLENGE_INVALID'
  | 'CHALLENGE_CONSUMED'
  | 'LOCK_FORBIDDEN'
  | 'VERSION_MISMATCH'
  | 'NONCE_REPLAY'
  | 'TIMESTAMP_OUT_OF_RANGE'
  | 'ASSERTION_INVALID'
  | 'INTENT_HASH_MISMATCH'
  | 'CIPHER_BUNDLE_INVALID'
  | 'ATTESTATION_UNVERIFIABLE';

export class StateTransitionError extends Error {
  readonly code: StateTransitionErrorCode;

  constructor(code: StateTransitionErrorCode, message: string) {
    super(message);
    this.name = 'StateTransitionError';
    this.code = code;
  }
}

export class CommitCookieStateTransitionError extends StateTransitionError {
  readonly commitCookieSignal: CommitCookieSignal;

  constructor(
    code: StateTransitionError['code'],
    message: string,
    commitCookieSignal: CommitCookieSignal
  ) {
    super(code, message);
    this.name = 'CommitCookieStateTransitionError';
    this.commitCookieSignal = commitCookieSignal;
  }
}

export class RateLimitError extends Error {
  readonly code = 'RATE_LIMITED' as const;
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number, message: string = 'rate limit exceeded') {
    super(message);
    this.name = 'RateLimitError';
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterSeconds));
  }
}

// ---------------------------------------------------------------------------
// Storage key constants
// ---------------------------------------------------------------------------

export const CHANNEL_RECORD_KEY = 'channel_record' as const;
export const CREATION_CHALLENGE_KEY = 'creation_challenge' as const;
export const LOCK_CHALLENGE_KEY = 'lock_challenge_active' as const;
export const COMPOUND_CHALLENGE_KEY = 'compound_challenge_active' as const;
export const TERMINAL_TOMBSTONE_KEY = 'terminal_tombstone' as const;
export const NONCE_KEY_PREFIX = 'nonce:' as const;
export const NONCE_INDEX_KEY_PREFIX = 'nonce_index:' as const;

// Internal challenge ID constants
export const LOCK_CHALLENGE_ID_BYTES = 16;
export const COMPOUND_CHALLENGE_ID_BYTES = 16;

// Internal sweep constants
export const NONCE_INDEX_TIMESTAMP_WIDTH = 16;
export const NONCE_SWEEP_BATCH_SIZE = 128;

// ---------------------------------------------------------------------------
// VaultContext — minimal interface extracted functions receive instead of `this`
// ---------------------------------------------------------------------------

export interface VaultContext {
  readonly ctx: DurableObjectState;
  readonly env: SecretVaultEnv;
  readonly rateLimitWindows: Map<string, RateLimitWindow>;
}

export interface RateLimitWindow {
  count: number;
  windowStart: number;
}

export function nonceStorageKey(nonce: Base64Url): string {
  return `${NONCE_KEY_PREFIX}${nonce}`;
}

export function nonceIndexStorageKey(expiresAt: UnixMs, nonce: Base64Url): string {
  const paddedExpiresAt = String(expiresAt).padStart(NONCE_INDEX_TIMESTAMP_WIDTH, '0');
  return `${NONCE_INDEX_KEY_PREFIX}${paddedExpiresAt}:${nonce}`;
}

// Expected protocol rejections must not escape the callback. workerd resets
// the object on a rejected concurrency gate, losing the response and buckets.
export async function runTransition<T>(vc: VaultContext, apply: () => Promise<T>): Promise<T> {
  const result = await vc.ctx.blockConcurrencyWhile(async () => {
    try {
      return { ok: true as const, value: await apply() };
    } catch (error) {
      if (error instanceof StateTransitionError || error instanceof RateLimitError)
        return { ok: false as const, error };
      throw error;
    }
  });
  if (!result.ok) throw result.error;
  return result.value;
}
