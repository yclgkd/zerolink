import {
  AES_GCM,
  ARGON2ID,
  CRYPTO_SUITE,
  decodeBase64Url,
  encodeBase64Url,
  PQ1,
  UUIDSchema,
} from '@zerolink/shared';
import { decryptAesGcmRaw, encryptAesGcmRaw, wipeBytes } from '@zerolink/shared/crypto/aes';
import { deriveSeedWrappingKey } from '@zerolink/shared/crypto/kdf';
import { importXWingSeed, withXWingReceiver } from '@zerolink/shared/crypto/xwing';
import {
  Pq1DigestSchema,
  Pq1LocalKeySchema,
  pq1ReceiverFingerprint,
  pq1SeedAad,
} from '@zerolink/shared/pq1';
import { hasValidPassphrase, normalizePassphrase } from './passphrase-policy';

export async function createPq1ReceiverKey(
  uuid: string,
  senderAuthFpr: string,
  passphrase: string,
  updatedAt: number
) {
  UUIDSchema.parse(uuid);
  Pq1DigestSchema.parse(senderAuthFpr);
  if (!hasValidPassphrase(passphrase)) throw new Error('Invalid passphrase');
  const salt = crypto.getRandomValues(new Uint8Array(ARGON2ID.SALT_LENGTH));
  const iv = crypto.getRandomValues(new Uint8Array(AES_GCM.IV_LENGTH));
  // Derive first so the plaintext seed only exists during wrapping.
  const key = await deriveSeedWrappingKey(normalizePassphrase(passphrase), salt);
  return withXWingReceiver(async (receiverPubRaw, seed) => {
    const receiverPubFpr = await pq1ReceiverFingerprint(receiverPubRaw);
    const aad = pq1SeedAad(uuid, receiverPubFpr);
    const { ciphertext } = await encryptAesGcmRaw({ key, iv, plaintext: seed, aad });
    const record = Pq1LocalKeySchema.parse({
      uuid,
      cryptoSuite: CRYPTO_SUITE.PQ1,
      receiverPubFpr,
      senderAuthFpr,
      updatedAt,
      state: 'pending',
      wrappedSeed: {
        format: PQ1.SEED_FORMAT,
        iv: encodeBase64Url(iv),
        encryptedSeed: encodeBase64Url(ciphertext),
        kdf: {
          kdfType: 'argon2id',
          version: 19,
          m: ARGON2ID.MEMORY_COST_KB,
          t: ARGON2ID.TIME_COST,
          p: ARGON2ID.PARALLELISM,
          salt: encodeBase64Url(salt),
        },
      },
    });
    return { receiverPubRaw, record };
  });
}

export async function recoverPq1ReceiverKey(
  input: unknown,
  passphrase: string,
  expected: { uuid: string; receiverPubFpr: string }
) {
  // Validate the entire record, including the exact Argon2id cost, before any expensive work.
  const { uuid, receiverPubFpr, wrappedSeed } = Pq1LocalKeySchema.parse(input);
  if (uuid !== expected.uuid || receiverPubFpr !== expected.receiverPubFpr) {
    throw new Error('Receiver identity mismatch');
  }
  const key = await deriveSeedWrappingKey(
    normalizePassphrase(passphrase),
    decodeBase64Url(wrappedSeed.kdf.salt)
  );
  const seed = await decryptAesGcmRaw({
    key,
    iv: decodeBase64Url(wrappedSeed.iv),
    ciphertext: decodeBase64Url(wrappedSeed.encryptedSeed),
    aad: pq1SeedAad(uuid, receiverPubFpr),
  });
  try {
    return await importXWingSeed(seed);
  } finally {
    wipeBytes(seed);
  }
}
