import {
  AES_GCM,
  CRYPTO_SUITE,
  type DecryptedSharePayload,
  decodeBase64Url,
  encodeBase64Url,
  FILE_SHARE,
  MAX_PLAINTEXT_BYTES,
  parseSharePayloadEnvelopeHeader,
  parseUniqueJson,
  UnixMsSchema,
  UUIDSchema,
} from '@zerolink/shared';
import { decryptAesGcmRaw, unpadPlaintext, wipeBytes } from '@zerolink/shared/crypto/aes';
import { decapsulatePq1, supportsNativeXWing } from '@zerolink/shared/crypto/xwing';
import {
  Pq1DecryptFetchSchema,
  type Pq1LocalKey,
  Pq1LocalKeySchema,
  type Pq1UpdateIntent,
  pq1ContentContext,
  pq1DeliveryProofInput,
  pq1TextAad,
  verifyPq1DeliveryProof,
} from '@zerolink/shared/pq1';
import type { Pq1ApiClient } from '../api/pq1-client';
import { decryptPq1File } from './orchestrator-pq1-multipart';
import type {
  CryptoOrchestratorResult,
  DecryptDeliveredInput,
  DecryptDeliveredOutput,
} from './orchestrator-types';
import { ensurePassphrase, resolveRpId, resolveRpOrigin, toError } from './orchestrator-utils';
import { recoverPq1ReceiverKey } from './pq1-keys';
import { computeSha256Hex } from './protocol-utils';
import { canAcceptPq1Delivery, type Pq1ReceiverKeyStorage } from './storage';

type DecryptDeps = { client: Pq1ApiClient; storage: Pq1ReceiverKeyStorage; now: () => number };
type DecryptInput = DecryptDeliveredInput & {
  cryptoSuite: typeof CRYPTO_SUITE.PQ1;
  senderAuthFpr?: string;
};

const mismatch = () => toError('INTEGRITY_MISMATCH', 'decrypt.verify');

function parseFileHeader(bytes: Uint8Array) {
  const header = parseSharePayloadEnvelopeHeader(bytes);
  if (header?.kind !== 'file' || header.size !== bytes.length - header.bodyOffset) return null;
  // The legacy decoder accepts unknown keys and replacement characters. Keep
  // the original envelope framing but reject ambiguous metadata before acceptance.
  try {
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(FILE_SHARE.ENVELOPE_FIXED_BYTES, header.bodyOffset)
    );
    const parsed = parseUniqueJson(raw, new Set(), true);
    if (!parsed || typeof parsed !== 'object' || Object.keys(parsed).length !== 4) return null;
    return header;
  } catch {
    return null;
  }
}

async function decryptVerified(
  client: Pq1ApiClient,
  intent: Pq1UpdateIntent,
  record: Pq1LocalKey,
  passphrase: string
): Promise<CryptoOrchestratorResult<Uint8Array>> {
  const { uuid, version, receiverPubFpr, payloadKind } = intent;
  const binding = { uuid, version, receiverPubFpr, payloadKind };
  const source = intent.payloadKind === 'text' ? intent.cipherBundle : intent.fileRef;
  const { cryptoSuite, kemCiphertext, kdfSalt } = source;
  const material = { cryptoSuite, kemCiphertext, kdfSalt };
  let ciphertext: Uint8Array | undefined;
  let aad: Uint8Array | undefined;
  let padded: Uint8Array | undefined;

  try {
    if (intent.payloadKind === 'text') {
      const bundle = intent.cipherBundle;
      aad = pq1TextAad(await pq1ContentContext(binding, material));
      if (encodeBase64Url(aad) !== bundle.aad) return mismatch();
      ciphertext = decodeBase64Url(bundle.ciphertext);
      if ((await computeSha256Hex(ciphertext)) !== bundle.ciphertextHash) return mismatch();
    }
    if (!(await supportsNativeXWing())) return toError('KEM_UNAVAILABLE', 'decrypt.crypto');
    const privateKey = await recoverPq1ReceiverKey(record, passphrase, binding);
    const { key, context } = await decapsulatePq1(privateKey, binding, material);
    if (intent.payloadKind === 'file') {
      return await decryptPq1File(client, uuid, intent.fileRef, key, context);
    }

    if (!ciphertext || !aad) return mismatch();
    padded = await decryptAesGcmRaw({
      key,
      ciphertext,
      aad,
      iv: decodeBase64Url(intent.cipherBundle.iv),
    });
    const plaintext = unpadPlaintext(padded);
    const padding = padded.length - AES_GCM.PAD_LENGTH_PREFIX_BYTES - plaintext.length;
    if (plaintext.length > MAX_PLAINTEXT_BYTES || padding >= intent.cipherBundle.padBlock) {
      wipeBytes(plaintext);
      return mismatch();
    }
    return { ok: true, data: plaintext };
  } catch {
    return toError('CRYPTO_ERROR', 'decrypt.crypto');
  } finally {
    wipeBytes(padded);
    wipeBytes(ciphertext);
    wipeBytes(aad);
  }
}

export async function executePq1Decrypt(
  deps: DecryptDeps,
  input: DecryptInput
): Promise<CryptoOrchestratorResult<DecryptDeliveredOutput>> {
  const { uuid, passphrase, senderAuthFpr } = input;
  if (input.cryptoSuite !== CRYPTO_SUITE.PQ1)
    return toError('CRYPTO_SUITE_MISMATCH', 'decrypt.validate');
  if (!UUIDSchema.safeParse(uuid).success) return toError('BAD_REQUEST', 'decrypt.validate');
  const invalid = ensurePassphrase(passphrase, 'decrypt.validate');
  if (invalid) return invalid;

  const status = await deps.client.publicStatus(uuid);
  if (!status.ok) return toError(status.error.code, 'decrypt.public-status');
  if (status.data.cryptoSuite !== input.cryptoSuite)
    return toError('CRYPTO_SUITE_MISMATCH', 'decrypt.public-status');
  if (status.data.state !== 'delivered')
    return toError('CHANNEL_NOT_DELIVERED', 'decrypt.public-status');

  let record: Pq1LocalKey;
  try {
    const stored = await deps.storage.load(uuid);
    if (!stored) return toError('MISSING_RECEIVER_IDENTITY', 'decrypt.load-key');
    record = Pq1LocalKeySchema.parse(stored);
  } catch {
    return toError('KEY_STORAGE_ERROR', 'decrypt.load-key');
  }
  if (
    record.uuid !== uuid ||
    record.receiverPubFpr !== status.data.receiverPubFpr ||
    (senderAuthFpr !== undefined && senderAuthFpr !== record.senderAuthFpr)
  )
    return mismatch();
  if (record.state !== 'confirmed') return toError('LOCK_PENDING', 'decrypt.load-key');

  const fetched = await deps.client.decryptFetch(uuid);
  if (!fetched.ok) return toError(fetched.error.code, 'decrypt.fetch');
  // Both proof verification and replay checks must use the same detached response.
  const snapshot = Pq1DecryptFetchSchema.safeParse(fetched.data);
  if (!snapshot.success) return mismatch();
  const value = snapshot.data;
  let signed: Awaited<ReturnType<typeof pq1DeliveryProofInput>>;
  try {
    if (
      value.deliveryAuth.adminMode !== status.data.adminMode ||
      value.cipherVersion + 1 !== status.data.version
    )
      return mismatch();
    const webauthn = value.deliveryAuth.adminMode === 'webauthn';
    if (
      !(await verifyPq1DeliveryProof(value, {
        uuid,
        receiverPubFpr: record.receiverPubFpr,
        senderAuthFpr: record.senderAuthFpr,
        rpId: webauthn ? resolveRpId() : '',
        rpOrigin: webauthn ? resolveRpOrigin() : '',
      }))
    )
      return mismatch();
    signed = await pq1DeliveryProofInput(uuid, value);
  } catch {
    return mismatch();
  }

  const { intent, intentHash } = signed;
  const delivery = { version: intent.version, deliveryHash: intentHash };
  if (!canAcceptPq1Delivery(record.lastAcceptedDelivery, delivery)) return mismatch();
  const clear = await decryptVerified(deps.client, intent, record, passphrase);
  if (!clear.ok) return clear;

  let payload: DecryptedSharePayload | undefined;
  let accepted = false;
  try {
    if (intent.payloadKind === 'file') {
      const header = parseFileHeader(clear.data);
      if (!header) return mismatch();
      const { bodyOffset, ...metadata } = header;
      payload = { ...metadata, bytes: clear.data.slice(bodyOffset) };
    } else {
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      payload = { kind: 'text', text: decoder.decode(clear.data) };
    }
    wipeBytes(clear.data);
    // The earlier check can go stale while decrypting. Publish only after the transaction commits.
    try {
      accepted = await deps.storage.acceptDelivery(record, {
        ...delivery,
        acceptedAt: UnixMsSchema.parse(deps.now()),
      });
    } catch {
      return toError('KEY_STORAGE_ERROR', 'decrypt.persist-state');
    }
    if (!accepted) return mismatch();
    return {
      ok: true,
      data: {
        // Only the intent timestamp is covered by the sender's signature.
        deliveredAt: intent.timestamp,
        receiverPubFpr: record.receiverPubFpr,
        cipherVersion: intent.version,
        payload,
      },
    };
  } catch {
    return toError('CRYPTO_ERROR', 'decrypt.crypto');
  } finally {
    wipeBytes(clear.data);
    if (!accepted && payload?.kind === 'file') wipeBytes(payload.bytes);
  }
}
