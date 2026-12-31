import {
  AES_GCM,
  CRYPTO_SUITE,
  encodeBase64Url,
  NONCE_BYTES,
  UnixMsSchema,
} from '@zerolink/shared';
import { encryptAesGcmRaw, padPlaintext, wipeBytes } from '@zerolink/shared/crypto/aes';
import { encapsulatePq1, supportsNativeXWing } from '@zerolink/shared/crypto/xwing';
import {
  Pq1DigestSchema,
  type Pq1UpdateIntent,
  Pq1UpdateIntentSchema,
  pq1TextAad,
} from '@zerolink/shared/pq1';
import {
  beginPq1Management,
  commitPq1Intent,
  type Pq1ManageInput,
  type Pq1ManagementDeps,
} from './orchestrator-pq1-management';
import { uploadPq1File } from './orchestrator-pq1-multipart';
import type { CryptoOrchestratorResult, DeliverSecretInput } from './orchestrator-types';
import {
  randomBase64Url,
  resolvePadBlockForProfile,
  toError,
  toPlaintextBytes,
} from './orchestrator-utils';
import { computeSha256Hex } from './protocol-utils';

export type Pq1DeliverInput = DeliverSecretInput &
  Pq1ManageInput & {
    expectedReceiverPubFpr: string;
  };
type Delivery = { intentHash: string; expectedChallenge: string; intent: Pq1UpdateIntent };

async function encryptText(input: Pq1DeliverInput, receiverPubRaw: string, version: number) {
  const plaintext = toPlaintextBytes(input.plaintext);
  let padded: Uint8Array | undefined;
  try {
    if (typeof input.plaintext !== 'string')
      new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
    const padBlock = resolvePadBlockForProfile(input.profile);
    padded = padPlaintext(plaintext, padBlock);
    const { key, context, material } = await encapsulatePq1(receiverPubRaw, {
      uuid: input.uuid,
      version,
      receiverPubFpr: input.expectedReceiverPubFpr,
      payloadKind: 'text',
    });
    const aad = pq1TextAad(context);
    const iv = crypto.getRandomValues(new Uint8Array(AES_GCM.IV_LENGTH));
    const { ciphertext } = await encryptAesGcmRaw({ key, iv, aad, plaintext: padded });
    return {
      ...material,
      iv: encodeBase64Url(iv),
      aad: encodeBase64Url(aad),
      padBlock,
      ciphertext: encodeBase64Url(ciphertext),
      ciphertextHash: await computeSha256Hex(ciphertext),
    };
  } finally {
    wipeBytes(plaintext);
    wipeBytes(padded);
  }
}

export async function executePq1Deliver(
  deps: Pq1ManagementDeps,
  input: Pq1DeliverInput
): Promise<CryptoOrchestratorResult<Delivery>> {
  const { uuid, cryptoSuite, expectedReceiverPubFpr, expireAt = null, file } = input;
  if (cryptoSuite !== CRYPTO_SUITE.PQ1) return toError('CRYPTO_SUITE_MISMATCH', 'deliver.validate');
  if (!Pq1DigestSchema.safeParse(expectedReceiverPubFpr).success)
    return toError('MISSING_RECEIVER_IDENTITY', 'deliver.validate');
  if (expireAt !== null && (!UnixMsSchema.safeParse(expireAt).success || expireAt <= deps.now()))
    return toError('BAD_REQUEST', 'deliver.expiry');
  if (!(await supportsNativeXWing())) return toError('KEM_UNAVAILABLE', 'deliver.crypto');
  const begin = await beginPq1Management(deps, input);
  if (!begin.ok) return begin;
  // Begin recomputes the fingerprint from the received public key.
  const { receiverPubRaw, receiverPubFpr, currentVersion: version } = begin.data;
  if (!receiverPubRaw || !receiverPubFpr)
    return toError('MISSING_RECEIVER_IDENTITY', 'deliver.validate');
  if (receiverPubFpr !== expectedReceiverPubFpr)
    return toError('INTEGRITY_MISMATCH', 'deliver.validate');
  let authorization = begin.data;
  let intent: Pq1UpdateIntent;
  try {
    const base = { cryptoSuite, op: 'update', uuid, version, receiverPubFpr, expireAt };
    let payload:
      | { payloadKind: 'text'; cipherBundle: Awaited<ReturnType<typeof encryptText>> }
      | Pick<Extract<Pq1UpdateIntent, { payloadKind: 'file' }>, 'payloadKind' | 'fileRef'>;
    if (file) {
      const policy = await deps.client.filePolicy();
      if (!policy.ok) return toError(policy.error.code, 'deliver.file-policy');
      const upload = await uploadPq1File(
        deps.client,
        file,
        policy.data.policy,
        receiverPubRaw,
        {
          uuid,
          version,
          receiverPubFpr,
          payloadKind: 'file',
        },
        deps.isCurrent
      );
      if (!upload.ok) return upload;
      // Upload sessions can outlive a management challenge. Refresh the cookie
      // and challenge together without ever re-encrypting or uploading a second copy.
      if (deps.now() >= authorization.challenge.expiresAt) {
        const refreshed = await beginPq1Management(deps, input);
        if (!refreshed.ok) return refreshed;
        const next = refreshed.data;
        if (next.currentVersion !== version) return toError('VERSION_MISMATCH', 'deliver.refresh');
        if (
          next.uuid !== uuid ||
          next.receiverPubRaw !== receiverPubRaw ||
          next.receiverPubFpr !== receiverPubFpr ||
          next.securityProfile !== authorization.securityProfile ||
          next.adminMode !== authorization.adminMode ||
          next.allowCredentials?.[0]?.id !== authorization.allowCredentials?.[0]?.id
        )
          return toError('INTEGRITY_MISMATCH', 'deliver.refresh');
        authorization = next;
      }
      payload = { payloadKind: 'file', fileRef: upload.data };
    } else {
      payload = {
        payloadKind: 'text',
        cipherBundle: await encryptText(input, receiverPubRaw, version),
      };
    }
    intent = Pq1UpdateIntentSchema.parse({
      ...base,
      ...payload,
      timestamp: deps.now(),
      nonce: randomBase64Url(NONCE_BYTES, deps.randomBytes),
    });
  } catch {
    return toError('CRYPTO_ERROR', 'deliver.encrypt');
  }
  const committed = await commitPq1Intent(deps, input, authorization, intent);
  if (!committed.ok) return committed;
  return { ok: true, data: { ...committed.data, intent } };
}
