import {
  type Base64Url,
  CHANNEL_STATE,
  CRYPTO_SUITE,
  WS_CLOSE_CHANNEL_GONE,
} from '@zerolink/shared';
import { ActiveChannelSchema } from '@zerolink/shared/pq1';
import { asUnixMs } from '../crypto/bytes.ts';
import { isPq1, MAX_JSON_BODY_BYTES } from '../request-body.ts';
import { deploymentPolicy } from '../worker-policy.ts';
import { type NonceAlarmState, reconcileNonceAlarmState } from './SecretVaultNonces.ts';
import type { VaultRecord } from './SecretVaultTypes.ts';
import {
  CHANNEL_RECORD_KEY,
  COMPOUND_CHALLENGE_KEY,
  CREATION_CHALLENGE_KEY,
  LOCK_CHALLENGE_KEY,
  NONCE_INDEX_KEY_PREFIX,
  NONCE_KEY_PREFIX,
  StateTransitionError,
  type StoredTerminalTombstone,
  TERMINAL_TOMBSTONE_KEY,
  type VaultContext,
} from './SecretVaultTypes.ts';
import { broadcastToWebSockets } from './SecretVaultWebSocket.ts';

const LEGACY_LOCK_CHALLENGE_KEY_PREFIX = 'lock_challenge:' as const;

// A padded 2 MiB payload exceeds a SQLite row once base64url encoded.
// Keep the first part inline and the storage-only length out of signed data.
const PART_CHARS = 1024 * 1024;
type StoredRecord = VaultRecord & { ciphertextLength?: number };

function overflowKeys(length: number) {
  const keys: string[] = [];
  for (let offset = PART_CHARS; offset < length; offset += PART_CHARS) {
    keys.push(`ciphertext:${offset}`);
  }
  return keys;
}

async function restoreCiphertext(vc: VaultContext, stored: StoredRecord): Promise<VaultRecord> {
  if (stored.ciphertextLength === undefined) return stored;
  const { ciphertextLength, ...record } = stored;
  const bundle = record.cipherBundle;
  if (
    !bundle ||
    bundle.ciphertext.length !== PART_CHARS ||
    !Number.isSafeInteger(ciphertextLength) ||
    ciphertextLength <= PART_CHARS ||
    ciphertextLength > MAX_JSON_BODY_BYTES
  )
    throw new StateTransitionError('CIPHER_BUNDLE_INVALID', 'invalid stored ciphertext length');
  const keys = overflowKeys(ciphertextLength);
  const parts = await vc.ctx.storage.get<string>(keys);
  let ciphertext: string = bundle.ciphertext;
  for (const key of keys) {
    const part = parts.get(key);
    if (
      typeof part !== 'string' ||
      part.length !== Math.min(PART_CHARS, ciphertextLength - ciphertext.length)
    ) {
      throw new StateTransitionError('CIPHER_BUNDLE_INVALID', 'incomplete stored ciphertext');
    }
    ciphertext += part;
  }
  return { ...record, cipherBundle: { ...bundle, ciphertext: ciphertext as Base64Url } };
}

// ---------------------------------------------------------------------------
// Record load/save helpers
// ---------------------------------------------------------------------------

function checkStoredSuite(record: VaultRecord) {
  if (isPq1(record)) {
    if (
      record.lockKey === ''
        ? record.state === CHANNEL_STATE.WAITING &&
          !record.receiver &&
          !record.fileRef &&
          !record.cipherBundle
        : ActiveChannelSchema.safeParse(record).success
    )
      return;
  } else {
    // Accept historical records without changing their signed metadata.
    const payload = record.fileRef ?? record.cipherBundle;
    if (
      (!('cryptoSuite' in record) || record.cryptoSuite === CRYPTO_SUITE.RSA) &&
      !('receiverPubRaw' in record) &&
      (!record.receiver ||
        ('pubJwk' in record.receiver &&
          !('receiverPubRaw' in record.receiver) &&
          !('pubRaw' in record.receiver))) &&
      !(record.fileRef && record.cipherBundle) &&
      (!payload ||
        ('encContentKey' in payload &&
          !('kemCiphertext' in payload) &&
          !('kdfSalt' in payload) &&
          !('cryptoSuite' in payload))) &&
      (!record.updateDeliveryProof || !('cryptoSuite' in record.updateDeliveryProof.meta))
    )
      return;
  }
  throw new StateTransitionError('CRYPTO_SUITE_MISMATCH', 'invalid stored suite');
}

const RSA_DEADLINE_KEY = 'rsa_sunset_at';

// Pin the earliest verified official deadline outside the signed channel data.
export async function limitExpiry(vc: VaultContext, record: VaultRecord, expiresAt: number) {
  if (isPq1(record)) return asUnixMs(expiresAt);
  const policy = deploymentPolicy(vc.env);
  const pinned = await vc.ctx.storage.get<number>(RSA_DEADLINE_KEY);
  if (!policy && pinned === undefined) {
    throw new StateTransitionError('CRYPTO_POLICY_UNAVAILABLE', 'missing release policy');
  }
  const configured = policy?.RSA_SUNSET_AT;
  if (
    policy?.deployment === 'official' &&
    (pinned === undefined || policy.RSA_SUNSET_AT < pinned)
  ) {
    await vc.ctx.storage.put(RSA_DEADLINE_KEY, policy.RSA_SUNSET_AT);
  }
  return asUnixMs(Math.min(expiresAt, configured ?? Infinity, pinned ?? Infinity));
}

async function readBoundRecord(vc: VaultContext, now: number) {
  if (await vc.ctx.storage.get(TERMINAL_TOMBSTONE_KEY)) return undefined;
  const record = await vc.ctx.storage.get<StoredRecord>(CHANNEL_RECORD_KEY);
  if (!record || shouldPurgeRecord(record, now)) return record;
  const expiresAt = await limitExpiry(vc, record, record.expiresAt);
  if (expiresAt < record.expiresAt && expiresAt > now) {
    const alarm = await vc.ctx.storage.getAlarm();
    if (alarm === null || alarm > expiresAt) await vc.ctx.storage.setAlarm(expiresAt);
  }
  return { ...record, expiresAt };
}

export function checkLive(record: VaultRecord, now: number, challenge?: { expiresAt: number }) {
  if (record.expiresAt <= now)
    throw new StateTransitionError('RECORD_NOT_FOUND', 'channel expired');
  if (challenge && challenge.expiresAt <= now)
    throw new StateTransitionError('CHALLENGE_INVALID', 'challenge expired');
}

export async function saveRecord(
  vc: VaultContext,
  record: VaultRecord,
  previous?: VaultRecord
): Promise<void> {
  if (isPq1(record)) checkStoredSuite(record);
  const bundle = record.cipherBundle;
  const keys = overflowKeys(bundle?.ciphertext.length ?? 0);
  const stale = overflowKeys(previous?.cipherBundle?.ciphertext.length ?? 0).slice(keys.length);
  const { storage } = vc.ctx;
  if (!keys.length && !stale.length) return storage.put(CHANNEL_RECORD_KEY, record);
  const entries: Record<string, StoredRecord | string> = { [CHANNEL_RECORD_KEY]: record };
  if (bundle && keys.length) {
    const { ciphertext } = bundle;
    entries[CHANNEL_RECORD_KEY] = {
      ...record,
      ciphertextLength: ciphertext.length,
      cipherBundle: { ...bundle, ciphertext: ciphertext.slice(0, PART_CHARS) as Base64Url },
    };
    keys.forEach((key, i) => {
      entries[key] = ciphertext.slice((i + 1) * PART_CHARS, (i + 2) * PART_CHARS);
    });
  }
  // Issue both writes without an intervening await so the DO commits them atomically.
  await Promise.all([storage.put(entries), stale.length ? storage.delete(stale) : undefined]);
}

/**
 * Load the channel record without throwing. Returns undefined if not found
 * or if the record has already reached a terminal state and must be purged.
 */
export async function tryLoadActiveRecord(
  vc: VaultContext,
  now?: number,
  allowPlaceholder = false
): Promise<VaultRecord | undefined> {
  const stored = await readBoundRecord(vc, now ?? Date.now());
  if (!stored) return undefined;
  // Expiry and cleanup must still work even if a part is missing.
  const record = shouldPurgeRecord(stored, now ?? Date.now())
    ? stored
    : await restoreCiphertext(vc, stored);
  const currentTime = now ?? Date.now();
  if (shouldPurgeRecord(record, currentTime)) {
    await finalizeTerminalRecord(vc, record, currentTime);
    return undefined;
  }
  checkStoredSuite(record);
  return !allowPlaceholder && record.lockKey === '' ? undefined : record;
}

export function assertSuite(record: VaultRecord, pq1: boolean) {
  if (isPq1(record) !== pq1)
    throw new StateTransitionError('CRYPTO_SUITE_MISMATCH', 'wrong channel suite');
}

export async function loadActiveRecord(
  vc: VaultContext,
  now?: number,
  allowPlaceholder = false
): Promise<VaultRecord> {
  const record = await tryLoadActiveRecord(vc, now, allowPlaceholder);
  if (!record) throw new StateTransitionError('RECORD_NOT_FOUND', 'channel record not initialized');
  return record;
}

// ---------------------------------------------------------------------------
// Record expiry helpers
// ---------------------------------------------------------------------------

export function recordExpiresAt(record: VaultRecord): number | null {
  const expiresAt = Number(record.expiresAt);
  return Number.isFinite(expiresAt) ? expiresAt : null;
}

export function shouldPurgeRecord(record: VaultRecord, now: number): boolean {
  const expiresAt = recordExpiresAt(record);
  return (
    record.state === CHANNEL_STATE.DELETED ||
    record.state === CHANNEL_STATE.EXPIRED ||
    expiresAt === null ||
    expiresAt <= now
  );
}

export function hasInvalidRecordExpiry(record: VaultRecord): boolean {
  return recordExpiresAt(record) === null;
}

// ---------------------------------------------------------------------------
// Terminal state / purge helpers
// ---------------------------------------------------------------------------

export async function finalizeTerminalRecord(
  vc: VaultContext,
  record: VaultRecord,
  now: number
): Promise<void> {
  if (hasInvalidRecordExpiry(record)) {
    logInvalidRecordExpiry(record);
  }
  const expiresAt = recordExpiresAt(record);
  const reason: StoredTerminalTombstone['reason'] =
    record.state === CHANNEL_STATE.DELETED
      ? 'deleted'
      : record.state === CHANNEL_STATE.EXPIRED || expiresAt === null || expiresAt <= now
        ? 'expired'
        : 'deleted';
  broadcastToWebSockets(vc.ctx, { type: 'channel_closed', reason });
  closeAllWebSockets(vc.ctx, reason);
  await finalizeTerminalState(vc, record.uuid, reason, asUnixMs(now), record.fileRef);
}

export async function finalizeTerminalState(
  vc: VaultContext,
  uuid: string,
  reason: StoredTerminalTombstone['reason'],
  finalizedAt = asUnixMs(Date.now()),
  fileRef?: VaultRecord['fileRef']
): Promise<void> {
  const pendingChunks =
    fileRef?.chunks.map((c) => c.storageKey).filter((key) => key.startsWith(`files/${uuid}/`)) ??
    [];
  const terminal: StoredTerminalTombstone = {
    uuid,
    reason,
    finalizedAt,
    ...(pendingChunks.length ? { pendingChunks } : {}),
  };
  // Make the terminal decision durable before attempting external I/O.
  await vc.ctx.storage.put(TERMINAL_TOMBSTONE_KEY, terminal);
  await finishPurge(vc, terminal);
}

async function finishPurge(vc: VaultContext, terminal: StoredTerminalTombstone) {
  const { pendingChunks, ...tombstone } = terminal;
  if (pendingChunks) await vc.ctx.storage.setAlarm(Date.now() + 60_000);
  await purgeChannelStorage(vc);
  if (pendingChunks) {
    try {
      if (!vc.env.FILE_BUCKET) throw new Error('missing bucket');
      await vc.env.FILE_BUCKET.delete(pendingChunks);
    } catch {
      // biome-ignore lint/suspicious/noConsole: aggregate retry status only
      console.warn('[SecretVault] multipart_cleanup_pending', { count: pendingChunks.length });
      return;
    }
    await vc.ctx.storage.put(TERMINAL_TOMBSTONE_KEY, tombstone);
  }
  await vc.ctx.storage.deleteAlarm();
}

export async function purgeExpiredRecord(
  vc: VaultContext,
  now: number
): Promise<{ purged: true } | { purged: false; record: VaultRecord | undefined }> {
  const record = await readBoundRecord(vc, now);
  if (!record || !shouldPurgeRecord(record, now)) {
    return { purged: false, record };
  }

  await finalizeTerminalRecord(vc, record, now);

  return { purged: true };
}

async function purgeChannelStorage(vc: VaultContext): Promise<void> {
  const keys = await listPurgeKeys(vc);
  for (let i = 0; i < keys.length; i += 128) await vc.ctx.storage.delete(keys.slice(i, i + 128));
}

async function listPurgeKeys(vc: VaultContext): Promise<string[]> {
  const [legacyLockChallengeKeys, nonceKeys, nonceIndexKeys] = await Promise.all([
    listKeysWithPrefix(vc, LEGACY_LOCK_CHALLENGE_KEY_PREFIX),
    listKeysWithPrefix(vc, NONCE_KEY_PREFIX),
    listKeysWithPrefix(vc, NONCE_INDEX_KEY_PREFIX),
  ]);

  return [
    CHANNEL_RECORD_KEY,
    ...overflowKeys(MAX_JSON_BODY_BYTES),
    RSA_DEADLINE_KEY,
    CREATION_CHALLENGE_KEY,
    LOCK_CHALLENGE_KEY,
    COMPOUND_CHALLENGE_KEY,
    ...legacyLockChallengeKeys,
    ...nonceKeys,
    ...nonceIndexKeys,
  ];
}

async function listKeysWithPrefix(vc: VaultContext, prefix: string): Promise<string[]> {
  const entries = await vc.ctx.storage.list({ prefix });
  return [...entries.keys()];
}

// ---------------------------------------------------------------------------
// Alarm scheduling
// ---------------------------------------------------------------------------

export async function scheduleNextAlarm(vc: VaultContext, now: number = Date.now()): Promise<void> {
  const terminal = await vc.ctx.storage.get<StoredTerminalTombstone>(TERMINAL_TOMBSTONE_KEY);
  if (terminal) return finishPurge(vc, terminal);
  const purgeResult = await purgeExpiredRecord(vc, now);
  if (purgeResult.purged) return;

  const nonceAlarmState = await reconcileNonceAlarmState(vc.ctx.storage, now);
  logNonceAlarmState(nonceAlarmState);

  const { record } = purgeResult;
  const recordAlarmAt = record ? getRecordAlarmAt(record, now) : null;
  const nonceAlarmAt = nonceAlarmState.nextAlarmAt;
  const nextAlarmAt = getEarlierAlarm(recordAlarmAt, nonceAlarmAt);
  if (!isValidFutureAlarmAt(nextAlarmAt, now)) {
    if (nextAlarmAt !== null) {
      logRejectedAlarmCandidate(nextAlarmAt, now, recordAlarmAt, nonceAlarmAt);
    }
    await vc.ctx.storage.deleteAlarm();
    return;
  }

  await vc.ctx.storage.setAlarm(nextAlarmAt);
}

// ---------------------------------------------------------------------------
// WebSocket helpers
// ---------------------------------------------------------------------------

export function closeAllWebSockets(ctx: DurableObjectState, reason: string): void {
  const sockets = ctx.getWebSockets();
  for (const ws of sockets) {
    try {
      ws.close(WS_CLOSE_CHANNEL_GONE, reason);
    } catch {
      // Already closed
    }
  }
}

// ---------------------------------------------------------------------------
// Alarm helpers (private to this module)
// ---------------------------------------------------------------------------

function getRecordAlarmAt(record: VaultRecord, now: number): number | null {
  const expiresAt = recordExpiresAt(record);
  if (expiresAt === null || expiresAt <= now) {
    return null;
  }
  return expiresAt;
}

function isValidFutureAlarmAt(candidate: number | null, now: number): candidate is number {
  return candidate !== null && Number.isFinite(candidate) && candidate > now;
}

function getEarlierAlarm(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.min(left, right);
}

// ---------------------------------------------------------------------------
// Logging helpers (private to this module)
// ---------------------------------------------------------------------------

function logInvalidRecordExpiry(record: VaultRecord): void {
  // biome-ignore lint/suspicious/noConsole: intentional production diagnostics for alarm loops
  console.warn('[SecretVault] invalid_record_expiry', {
    expiresAtType: typeof record.expiresAt,
    state: record.state,
  });
}

function logNonceAlarmState(state: NonceAlarmState): void {
  if (state.deletedExpiredEntries === 0 && state.deletedInvalidEntries === 0) {
    return;
  }

  // biome-ignore lint/suspicious/noConsole: intentional production diagnostics for alarm loops
  console.warn('[SecretVault] reconciled_nonce_alarm_state', {
    deletedExpiredEntries: state.deletedExpiredEntries,
    deletedInvalidEntries: state.deletedInvalidEntries,
    nextAlarmAt: state.nextAlarmAt,
  });
}

function logRejectedAlarmCandidate(
  nextAlarmAt: number,
  now: number,
  recordAlarmAt: number | null,
  nonceAlarmAt: number | null
): void {
  // biome-ignore lint/suspicious/noConsole: intentional production diagnostics for alarm loops
  console.warn('[SecretVault] rejected_alarm_candidate', {
    nextAlarmAt,
    nonceAlarmAt,
    now,
    recordAlarmAt,
  });
}
