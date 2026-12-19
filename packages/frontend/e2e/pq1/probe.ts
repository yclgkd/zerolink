import { argon2idAsync } from '@noble/hashes/argon2.js';
import {
  ARGON2ID,
  CRYPTO_SUITE,
  decodeBase64Url,
  decodeSharePayload,
  deriveMultipartChunkIv,
  encodeBase64Url as encode,
  PQ1,
} from '@zerolink/shared';
import {
  decryptAesGcm,
  decryptAesGcmRaw,
  encryptAesGcm,
  encryptAesGcmRaw,
  toBufferSource,
  unpadPlaintext,
} from '@zerolink/shared/crypto/aes';
import {
  type Pq1LocalKey,
  Pq1LocalKeySchema,
  pq1ContentContext,
  pq1KeyInfo,
  pq1ReceiverFingerprint,
  pq1SeedAad,
  pq1TextAad,
} from '@zerolink/shared/pq1';
import vectors from '../../../../protocol-fixtures/pq1.json';
import { verifyPq1Vectors } from '../../../shared/src/__tests__/helpers/pq1-vectors';

const suite = CRYPTO_SUITE.PQ1;
// Test-only types for WebCrypto methods absent from the project's lib.dom.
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
const kem = crypto.subtle as unknown as NativeKem;
const random = (size: number) => crypto.getRandomValues(new Uint8Array(size));
const decode = (value: string) => Uint8Array.from(decodeBase64Url(value));
const passphrase = 'P0-local-test-only';
const message = new TextEncoder().encode('pq1');

function check(ok: boolean) {
  if (!ok) throw new Error('Native conformance failure');
}

async function derive(base: CryptoKey, salt: Uint8Array, info: Uint8Array, usage: KeyUsage) {
  check(!base.extractable && base.algorithm.name === 'HKDF');
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: Uint8Array.from(salt), info: Uint8Array.from(info) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage]
  );
  check(!key.extractable);
  return key;
}

async function wrapKey(password: string, salt: Uint8Array) {
  const bytes = await argon2idAsync(password, salt, {
    m: ARGON2ID.MEMORY_COST_KB,
    t: ARGON2ID.TIME_COST,
    p: ARGON2ID.PARALLELISM,
    version: 19,
    dkLen: 32,
  });
  try {
    return await crypto.subtle.importKey('raw', toBufferSource(bytes), 'AES-GCM', false, [
      'encrypt',
      'decrypt',
    ]);
  } finally {
    bytes.fill(0);
  }
}

const uuid = vectors.text.intent.uuid;
function store(record?: Pq1LocalKey, abort = false): Promise<Pq1LocalKey> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('zerolink-crypto', 1);
    open.onupgradeneeded = () =>
      open.result.createObjectStore('receiver-keys', { keyPath: 'uuid' });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('receiver-keys', record ? 'readwrite' : 'readonly');
      const keys = tx.objectStore('receiver-keys');
      const request = record ? keys.add(record) : keys.get(uuid);
      tx.oncomplete = () => {
        db.close();
        resolve(record ?? request.result);
      };
      tx.onabort = () => {
        db.close();
        reject(new Error('Storage transaction aborted'));
      };
      if (abort) tx.abort();
    };
  });
}

async function generate(abort = false) {
  check(isSecureContext);
  const pair = await kem.generateKey(suite, true, ['encapsulateKey', 'decapsulateKey']);
  const raw = new Uint8Array(await kem.exportKey('raw-public', pair.publicKey));
  const seed = new Uint8Array(await kem.exportKey('raw-seed', pair.privateKey));
  try {
    check(raw.length === 1216 && seed.length === 32);
    const salt = random(ARGON2ID.SALT_LENGTH);
    const iv = random(12);
    const key = await wrapKey(passphrase, salt);
    const receiverPubFpr = await pq1ReceiverFingerprint(encode(raw));
    const aad = pq1SeedAad(uuid, receiverPubFpr);
    const wrapped = await encryptAesGcmRaw({ key, iv, plaintext: seed, aad });
    await store(
      Pq1LocalKeySchema.parse({
        uuid,
        cryptoSuite: suite,
        receiverPubFpr,
        senderAuthFpr: vectors.senderAuthFpr,
        updatedAt: Date.now(),
        state: 'pending',
        wrappedSeed: {
          format: PQ1.SEED_FORMAT,
          iv: encode(iv),
          encryptedSeed: encode(wrapped.ciphertext),
          kdf: {
            kdfType: 'argon2id',
            version: 19,
            m: ARGON2ID.MEMORY_COST_KB,
            t: ARGON2ID.TIME_COST,
            p: ARGON2ID.PARALLELISM,
            salt: encode(salt),
          },
        },
      }),
      abort
    );
    await recover();
    return encode(raw);
  } finally {
    seed.fill(0);
  }
}

async function send(publicKey: string) {
  const pub = await kem.importKey('raw-public', decode(publicKey), suite, true, ['encapsulateKey']);
  const { ciphertext, sharedKey } = await kem.encapsulateKey(suite, pub, 'HKDF', false, [
    'deriveKey',
  ]);
  check(ciphertext.byteLength === 1120);
  const salt = random(PQ1.SALT_BYTES);
  const iv = random(12);
  const material = {
    cryptoSuite: suite,
    kemCiphertext: encode(new Uint8Array(ciphertext)),
    kdfSalt: encode(salt),
  };
  const ctx = await pq1ContentContext(
    {
      uuid,
      version: 0,
      payloadKind: 'text',
      receiverPubFpr: await pq1ReceiverFingerprint(publicKey),
    },
    material
  );
  const aad = pq1TextAad(ctx);
  const key = await derive(sharedKey, salt, pq1KeyInfo(ctx), 'encrypt');
  const encrypted = await encryptAesGcm({ key, iv, aad, plaintext: message });
  return {
    ...material,
    iv: encode(iv),
    ciphertext: encode(encrypted.ciphertext),
    aad: encode(aad),
  };
}

async function recover(password = passphrase) {
  const { wrappedSeed: record, receiverPubFpr } = Pq1LocalKeySchema.parse(await store());
  const key = await wrapKey(password, decode(record.kdf.salt));
  const seed = await decryptAesGcmRaw({
    key,
    iv: decode(record.iv),
    ciphertext: decode(record.encryptedSeed),
    aad: pq1SeedAad(uuid, receiverPubFpr),
  });
  try {
    const result = await kem.importKey('raw-seed', seed, suite, false, ['decapsulateKey']);
    check(!result.extractable);
    return result;
  } finally {
    seed.fill(0);
  }
}

async function openKey(
  key: CryptoKey,
  material: { kemCiphertext: string; kdfSalt: string },
  info: string
) {
  const base = await kem.decapsulateKey(suite, key, decode(material.kemCiphertext), 'HKDF', false, [
    'deriveKey',
  ]);
  return derive(base, decode(material.kdfSalt), decode(info), 'decrypt');
}

type Packet = Awaited<ReturnType<typeof send>>;
async function receive(packet: Packet) {
  const { receiverPubFpr } = Pq1LocalKeySchema.parse(await store());
  const ctx = await pq1ContentContext(
    { uuid, version: 0, payloadKind: 'text', receiverPubFpr },
    packet
  );
  check(encode(pq1TextAad(ctx)) === packet.aad);
  const key = await openKey(await recover(), packet, encode(pq1KeyInfo(ctx)));
  const bytes = await decryptAesGcm({
    key,
    iv: decode(packet.iv),
    aad: decode(packet.aad),
    ciphertext: decode(packet.ciphertext),
  });
  check(encode(bytes) === encode(message));
}

async function mustFail(operation: () => Promise<unknown>) {
  try {
    await operation();
  } catch {
    return;
  }
  throw new Error('Unexpected success');
}

async function negative(packet: Packet) {
  await mustFail(() => recover('incorrect'));
  const key = await recover();
  await mustFail(() => kem.exportKey('raw-seed', key));
  for (const field of ['kemCiphertext', 'kdfSalt', 'aad', 'ciphertext'] as const) {
    const changed = decode(packet[field]);
    changed[0] = (changed[0] ?? 0) ^ 1;
    await mustFail(() => receive({ ...packet, [field]: encode(changed) }));
  }
  await mustFail(() => send(encode(random(1215))));
  await mustFail(() => kem.importKey('raw-seed', random(31), suite, false, ['decapsulateKey']));
  await mustFail(() =>
    openKey(key, { ...packet, kemCiphertext: encode(random(1119)) }, vectors.text.info)
  );
}

// Public test keys from draft-connolly-cfrg-xwing-kem-11, Appendix C.
async function fixed() {
  await verifyPq1Vectors();
  const load = (hex: string) =>
    kem.importKey(
      'raw-seed',
      Uint8Array.from(hex.match(/../g) ?? [], (v) => Number.parseInt(v, 16)),
      suite,
      false,
      ['decapsulateKey']
    );
  const text = vectors.text.intent.cipherBundle;
  const textKey = await openKey(
    await load('7f9c2ba4e88f827d616045507605853ed73b8093f6efbc88eb1a6eacfa66ef26'),
    text,
    vectors.text.info
  );
  const padded = await decryptAesGcmRaw({
    key: textKey,
    iv: decode(text.iv),
    aad: decode(text.aad),
    ciphertext: decode(text.ciphertext),
  });
  check(encode(unpadPlaintext(padded)) === encode(message));
  const ref = vectors.file.intent.fileRef;
  const key = await openKey(
    await load('badfd6dfaac359a5efbb7bcc4b59d538df9a04302e10c8bc1cbf1a0b3a5120ea'),
    ref,
    vectors.file.info
  );
  const bytes = new Uint8Array(ref.totalPlaintextBytes);
  for (const [index, chunk] of vectors.file.objects.entries()) {
    const iv = deriveMultipartChunkIv(decode(ref.baseIv), index);
    bytes.set(
      await decryptAesGcmRaw({
        key,
        iv,
        aad: decode(chunk.aad),
        ciphertext: decode(chunk.ciphertext),
      }),
      index * ref.chunkSizeBytes
    );
  }
  const file = decodeSharePayload(bytes);
  check(file.kind === 'file' && encode(file.bytes) === encode(Uint8Array.of(0, 1, 255)));
}

// Simulate an implementation exposing pure ML-KEM but rejecting the hybrid algorithm.
async function mlKemOnly() {
  const original = kem.generateKey.bind(kem);
  const usages = ['encapsulateKey', 'decapsulateKey'];
  await original('ML-KEM-768', false, usages);
  const names: string[] = [];
  Object.defineProperty(kem, 'generateKey', {
    configurable: true,
    value: async (name: string, extractable: boolean, requested: string[]) => {
      names.push(name);
      if (name !== 'ML-KEM-768') throw new DOMException('Unsupported', 'NotSupportedError');
      return original(name, extractable, requested);
    },
  });
  try {
    await mustFail(() => generate());
    check(names.length === 1 && names[0] === suite);
  } finally {
    Reflect.deleteProperty(kem, 'generateKey');
  }
}

const probe = {
  mlKemOnly,
  generate,
  send,
  receive,
  negative,
  fixed,
  recover: async () => {
    await recover();
  },
};
declare global {
  interface Window {
    probe: typeof probe;
  }
}
window.probe = probe;
