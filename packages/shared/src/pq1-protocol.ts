import { canonicalJsonStringify, computeIntentHash, parseUniqueJson } from './canonical.ts';
import {
  CHALLENGE_BYTES,
  CRYPTO_SUITE,
  LOCK_KEY_BYTES,
  LOCK_SECRET_BYTES,
  PQ1,
} from './constants.ts';
import { concatBytes } from './multipart.ts';
import {
  type Pq1Chunk,
  Pq1ChunkSchema,
  type Pq1Context,
  Pq1ContextSchema,
  Pq1CreateBeginResponseSchema,
  Pq1CreateFinishResponseSchema,
  Pq1DecryptFetchSchema,
  Pq1DigestSchema,
  type Pq1LockProof,
  Pq1LockProofSchema,
  Pq1MaterialSchema,
  Pq1UpdateIntentSchema,
  pq1Bytes,
} from './pq1-schemas.ts';
import { UUIDSchema } from './schemas.ts';
import {
  computeCredentialPublicKeyFingerprint,
  computeSoftkeyPublicKeyFingerprint,
  decodeBase64Url,
  encodeBase64Url,
  sha256Bytes,
  sha256Hex,
  verifySoftkeyDeliveryProof,
  verifyWebAuthnDeliveryProof,
} from './senderAuth.ts';
import type { CryptoSuite, HexString } from './types.ts';

const pqFields = new Set([
  'cryptoSuite',
  'receiverPubRaw',
  'pubRaw',
  'kemCiphertext',
  'kdfSalt',
  'wrappedSeed',
  'encryptedSeed',
]);
const rsaFields = new Set(['receiverPubJwk', 'pubJwk', 'encContentKey', 'wrappedPrivateKey']);

// The route and the persisted record determine the expected suite before parsing.
export function parseChannelJson<T>(
  raw: string,
  expected: CryptoSuite,
  schema: { parse(value: unknown): T }
): T {
  if (expected === CRYPTO_SUITE.RSA) return schema.parse(parseUniqueJson(raw, pqFields, false));
  const value = parseUniqueJson(
    raw,
    rsaFields,
    true,
    Object.is(schema, Pq1CreateBeginResponseSchema)
  );
  if (
    expected !== CRYPTO_SUITE.PQ1 ||
    !value ||
    typeof value !== 'object' ||
    !('cryptoSuite' in value) ||
    value.cryptoSuite !== expected
  ) {
    throw new Error('CRYPTO_SUITE_MISMATCH');
  }
  const parsed = schema.parse(value);
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !('cryptoSuite' in parsed) ||
    parsed.cryptoSuite !== expected
  ) {
    throw new Error('CRYPTO_SUITE_MISMATCH');
  }
  return parsed;
}

const utf8 = (value: string) => new TextEncoder().encode(value);
const domain = (purpose: string) => utf8(`ZeroLink/pq1/${CRYPTO_SUITE.PQ1}/${purpose}\0`);
const pack = (purpose: string, value: object) =>
  concatBytes([domain(purpose), utf8(canonicalJsonStringify(value))]);
const binary = (value: string, length: number) => decodeBase64Url(pq1Bytes(length).parse(value));

export function pq1ReceiverFingerprint(receiverPubRaw: string) {
  return sha256Hex([domain('receiver'), binary(receiverPubRaw, PQ1.PUBLIC_BYTES)]);
}

export function pq1SeedAad(uuid: string, receiverPubFpr: string) {
  return pack('seed', {
    uuid: UUIDSchema.parse(uuid),
    receiverPubFpr: Pq1DigestSchema.parse(receiverPubFpr),
    format: PQ1.SEED_FORMAT,
  });
}

export async function pq1LockKey(uuid: string, lockSecret: string) {
  return encodeBase64Url(
    await sha256Bytes([
      domain('lock-key'),
      utf8(UUIDSchema.parse(uuid)),
      binary(lockSecret, LOCK_SECRET_BYTES),
    ])
  );
}

export async function pq1LockProof(lockKey: string, fields: Pq1LockProof): Promise<HexString> {
  const key = await crypto.subtle.importKey(
    'raw',
    Uint8Array.from(binary(lockKey, LOCK_KEY_BYTES)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    Uint8Array.from(pack('lock-proof', Pq1LockProofSchema.parse(fields)))
  );
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join(
    ''
  ) as HexString;
}

export async function pq1ContentContext(
  input: Omit<Pq1Context, 'materialHash'>,
  material: { cryptoSuite: string; kemCiphertext: string; kdfSalt: string }
) {
  if ('encContentKey' in material) throw new Error('Mixed content key materials');
  const { cryptoSuite, kemCiphertext, kdfSalt } = material;
  Pq1MaterialSchema.parse({ cryptoSuite, kemCiphertext, kdfSalt });
  const materialHash = await sha256Hex([
    domain('material'),
    decodeBase64Url(kemCiphertext),
    decodeBase64Url(kdfSalt),
  ]);
  return Pq1ContextSchema.parse({ ...input, materialHash });
}

export function pq1KeyInfo(context: Pq1Context) {
  return pack('content-key', Pq1ContextSchema.parse(context));
}

export function pq1TextAad(context: Pq1Context) {
  if (context.payloadKind !== 'text') throw new Error('Expected text');
  return pack('text', Pq1ContextSchema.parse(context));
}

export function pq1ChunkAad(context: Pq1Context, chunk: Pq1Chunk) {
  if (context.payloadKind !== 'file') throw new Error('Expected file');
  return pack('chunk', { ...Pq1ContextSchema.parse(context), ...Pq1ChunkSchema.parse(chunk) });
}

export async function pq1UpdateChallenge(uuid: string, intentHash: string) {
  return encodeBase64Url(
    await sha256Bytes([
      domain('update'),
      utf8(UUIDSchema.parse(uuid)),
      utf8(Pq1DigestSchema.parse(intentHash)),
    ])
  );
}

export async function pq1DeleteChallenge(
  uuid: string,
  intentHash: string,
  challengeId: string,
  challengeSeed: string
) {
  return encodeBase64Url(
    await sha256Bytes([
      domain('delete'),
      utf8(UUIDSchema.parse(uuid)),
      binary(challengeId, PQ1.CHALLENGE_ID_BYTES),
      utf8(Pq1DigestSchema.parse(intentHash)),
      binary(challengeSeed, CHALLENGE_BYTES),
    ])
  );
}

// Rebuild only the signed fields. Never use the public status version or clamp signed expireAt.
export async function pq1DeliveryProofInput(uuid: string, response: unknown) {
  const value = Pq1DecryptFetchSchema.parse(response);
  const { meta } = value.deliveryAuth;
  const intent = Pq1UpdateIntentSchema.parse({
    op: 'update',
    uuid,
    ...meta,
    receiverPubFpr: value.receiverPubFpr,
    ...('fileRef' in value ? { fileRef: value.fileRef } : { cipherBundle: value.cipherBundle }),
  });
  const intentHash = await computeIntentHash(intent);
  return {
    intent,
    intentHash,
    challenge: await pq1UpdateChallenge(uuid, intentHash),
    deliveryAuth: value.deliveryAuth,
  };
}

// Authenticate the detached proof against pins from the original link and local key.
// This does not replace replay checks, ciphertext validation or GCM authentication.
export async function verifyPq1DeliveryProof(
  response: unknown,
  pinned: {
    uuid: string;
    receiverPubFpr: string;
    senderAuthFpr: string;
    rpId: string;
    rpOrigin: string;
  }
): Promise<boolean> {
  try {
    const { intent, challenge, deliveryAuth } = await pq1DeliveryProofInput(pinned.uuid, response);
    if (intent.receiverPubFpr !== pinned.receiverPubFpr) return false;
    if (deliveryAuth.adminMode === 'webauthn') {
      const fingerprint = await computeCredentialPublicKeyFingerprint(
        deliveryAuth.signer.publicKey
      );
      return (
        fingerprint === pinned.senderAuthFpr &&
        (await verifyWebAuthnDeliveryProof({
          deliveryAuth,
          expectedChallenge: challenge,
          rpId: pinned.rpId,
          rpOrigin: pinned.rpOrigin,
        }))
      );
    }
    const { softkeyPubJwk } = deliveryAuth.signer;
    const fingerprint = await computeSoftkeyPublicKeyFingerprint(softkeyPubJwk);
    return (
      fingerprint === pinned.senderAuthFpr &&
      (await verifySoftkeyDeliveryProof({
        softkeyPubJwk,
        signatureHex: deliveryAuth.proof.softkeySignature,
        expectedChallengeBytes: decodeBase64Url(challenge),
      }))
    );
  } catch {
    return false;
  }
}

export function parsePq1ShareFragment(hash: string) {
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  if ([...params].length !== 2 || !params.has('k') || !params.has('af'))
    throw new Error('Invalid pq1 share fragment');
  return {
    lockSecretB64u: pq1Bytes(LOCK_SECRET_BYTES).parse(params.get('k')),
    senderAuthFpr: Pq1DigestSchema.parse(params.get('af')),
  };
}

export function validatePq1Links(response: unknown, origin: string, uuid: string) {
  const links = Pq1CreateFinishResponseSchema.parse(response);
  if (
    links.uuid !== uuid ||
    links.shareUrl !== origin + PQ1.SHARE.replace(':uuid', uuid) ||
    links.manageUrl !== origin + PQ1.MANAGE.replace(':uuid', uuid)
  )
    throw new Error('Unexpected pq1 link');
  return links;
}
