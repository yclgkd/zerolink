import { AES_GCM, CRYPTO_SUITE, PQ1 } from '../constants.ts';
import { pq1ContentContext, pq1KeyInfo, pq1ReceiverFingerprint } from '../pq1-protocol.ts';
import { type Pq1Context, Pq1MaterialSchema } from '../pq1-schemas.ts';
import { decodeBase64Url, encodeBase64Url } from '../senderAuth.ts';
import { decryptAesGcmRaw, encryptAesGcmRaw, toBufferSource, wipeBytes } from './aes.ts';

// Keep draft WebCrypto formats and usages local until lib.dom includes them.
interface NativeKem {
  generateKey(name: string, extractable: boolean, usages: string[]): Promise<CryptoKeyPair>;
  importKey(
    format: 'raw-public' | 'raw-seed',
    bytes: Uint8Array,
    name: string,
    extractable: boolean,
    usages: string[]
  ): Promise<CryptoKey>;
  exportKey(format: 'raw-public' | 'raw-seed', key: CryptoKey): Promise<ArrayBuffer>;
  encapsulateKey(
    name: string,
    key: CryptoKey,
    algorithm: string,
    extractable: boolean,
    usages: string[]
  ): Promise<{ ciphertext: ArrayBuffer; sharedKey: CryptoKey }>;
  decapsulateKey(
    name: string,
    key: CryptoKey,
    ciphertext: Uint8Array,
    algorithm: string,
    extractable: boolean,
    usages: string[]
  ): Promise<CryptoKey>;
}
const suite = CRYPTO_SUITE.PQ1;
type Binding = Omit<Pq1Context, 'materialHash'>;

function nativeKem(): NativeKem {
  if (!globalThis.isSecureContext || !globalThis.crypto?.subtle) {
    throw new Error('Native X-Wing requires a secure context');
  }
  return crypto.subtle as unknown as NativeKem;
}

// The caller must wrap or import the seed before returning. Never persist it in the clear.
export async function withXWingReceiver<T>(
  use: (receiverPubRaw: string, seed: Uint8Array) => Promise<T>
): Promise<T> {
  const kem = nativeKem();
  const pair = await kem.generateKey(suite, true, ['encapsulateKey', 'decapsulateKey']);
  const raw = new Uint8Array(await kem.exportKey('raw-public', pair.publicKey));
  if (raw.length !== PQ1.PUBLIC_BYTES) throw new Error('Invalid X-Wing public key');
  const seed = new Uint8Array(await kem.exportKey('raw-seed', pair.privateKey));
  try {
    if (seed.length !== PQ1.SEED_BYTES) throw new Error('Invalid X-Wing seed');
    return await use(encodeBase64Url(raw), seed);
  } finally {
    wipeBytes(seed);
  }
}

function checkPrivateKey(key: CryptoKey) {
  if (key.extractable || key.type !== 'private' || key.algorithm.name !== suite) {
    throw new Error('Invalid X-Wing private key');
  }
}

export async function importXWingSeed(seed: Uint8Array): Promise<CryptoKey> {
  if (seed.length !== PQ1.SEED_BYTES) throw new Error('Invalid X-Wing seed');
  const key = await nativeKem().importKey('raw-seed', seed, suite, false, ['decapsulateKey']);
  checkPrivateKey(key);
  return key;
}

async function derive(
  base: CryptoKey,
  salt: Uint8Array,
  context: Pq1Context,
  usage: 'encrypt' | 'decrypt'
) {
  if (base.extractable || base.algorithm.name !== 'HKDF') throw new Error('Invalid HKDF key');
  const key = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toBufferSource(salt),
      info: toBufferSource(pq1KeyInfo(context)),
    },
    base,
    { name: AES_GCM.ALGORITHM_NAME, length: AES_GCM.KEY_LENGTH_BITS },
    false,
    [usage]
  );
  if (key.extractable) throw new Error('Extractable content key');
  return key;
}

export async function encapsulatePq1(receiverPubRaw: string, binding: Binding) {
  const kem = nativeKem();
  if ((await pq1ReceiverFingerprint(receiverPubRaw)) !== binding.receiverPubFpr) {
    throw new Error('Receiver fingerprint mismatch');
  }
  const pub = await kem.importKey('raw-public', decodeBase64Url(receiverPubRaw), suite, false, [
    'encapsulateKey',
  ]);
  const { ciphertext, sharedKey } = await kem.encapsulateKey(suite, pub, 'HKDF', false, [
    'deriveKey',
  ]);
  const salt = crypto.getRandomValues(new Uint8Array(PQ1.SALT_BYTES));
  const material = Pq1MaterialSchema.parse({
    cryptoSuite: suite,
    kemCiphertext: encodeBase64Url(new Uint8Array(ciphertext)),
    kdfSalt: encodeBase64Url(salt),
  });
  const context = await pq1ContentContext(binding, material);
  return { material, context, key: await derive(sharedKey, salt, context, 'encrypt') };
}

export async function decapsulatePq1(privateKey: CryptoKey, binding: Binding, input: unknown) {
  const kem = nativeKem();
  checkPrivateKey(privateKey);
  const material = Pq1MaterialSchema.parse(input);
  const context = await pq1ContentContext(binding, material);
  const sharedKey = await kem.decapsulateKey(
    suite,
    privateKey,
    decodeBase64Url(material.kemCiphertext),
    'HKDF',
    false,
    ['deriveKey']
  );
  return {
    context,
    key: await derive(sharedKey, decodeBase64Url(material.kdfSalt), context, 'decrypt'),
  };
}

// Use fresh encapsulation to prove a restored private key matches the candidate public key.
export async function verifyXWingReceiver(receiverPubRaw: string, privateKey: CryptoKey) {
  const binding = {
    uuid: 'XWingLocalProbe000001',
    version: 0,
    receiverPubFpr: await pq1ReceiverFingerprint(receiverPubRaw),
    payloadKind: 'text' as const,
  };
  const { material, key } = await encapsulatePq1(receiverPubRaw, binding);
  const iv = crypto.getRandomValues(new Uint8Array(AES_GCM.IV_LENGTH));
  const { ciphertext } = await encryptAesGcmRaw({ key, iv, plaintext: new Uint8Array([1]) });
  const recovered = await decapsulatePq1(privateKey, binding, material);
  const result = await decryptAesGcmRaw({ key: recovered.key, iv, ciphertext });
  if (result.length !== 1 || result[0] !== 1) throw new Error('Receiver key mismatch');
}

// Only coalesce concurrent probes. Browser permissions may change within a session.
let probing: Promise<boolean> | undefined;
export function supportsNativeXWing(): Promise<boolean> {
  probing ??= withXWingReceiver(async (raw, seed) => {
    await verifyXWingReceiver(raw, await importXWingSeed(seed));
    return true;
  })
    .catch(() => false)
    .finally(() => {
      probing = undefined;
    });
  return probing;
}
