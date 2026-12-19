import {
  CRYPTO_SUITE,
  decodeBase64Url,
  decodeSharePayload,
  deriveMultipartChunkIv,
  encodeBase64Url as encode,
} from '@zerolink/shared';
import {
  decryptAesGcm,
  decryptAesGcmRaw,
  encryptAesGcm,
  unpadPlaintext,
} from '@zerolink/shared/crypto/aes';
import {
  decapsulatePq1,
  encapsulatePq1,
  importXWingSeed,
  supportsNativeXWing,
} from '@zerolink/shared/crypto/xwing';
import {
  type Pq1LocalKey,
  Pq1LocalKeySchema,
  pq1ReceiverFingerprint,
  pq1TextAad,
} from '@zerolink/shared/pq1';
import vectors from '../../../../protocol-fixtures/pq1.json';
import { verifyPq1Vectors } from '../../../shared/src/__tests__/helpers/pq1-vectors';
import { createPq1ReceiverKey, recoverPq1ReceiverKey } from '../../src/crypto/pq1-keys';

const suite = CRYPTO_SUITE.PQ1;
const kem = crypto.subtle as unknown as {
  generateKey(name: string, extractable: boolean, usages: string[]): Promise<CryptoKeyPair>;
  exportKey(format: 'raw-seed', key: CryptoKey): Promise<ArrayBuffer>;
};
const random = (size: number) => crypto.getRandomValues(new Uint8Array(size));
const decode = (value: string) => Uint8Array.from(decodeBase64Url(value));
const passphrase = 'P0-local-test-only';
const message = new TextEncoder().encode('pq1');

function check(ok: boolean) {
  if (!ok) throw new Error('Native conformance failure');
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
  const { receiverPubRaw, record } = await createPq1ReceiverKey(
    uuid,
    vectors.senderAuthFpr,
    passphrase,
    Date.now()
  );
  await store(record, abort);
  await recover();
  return receiverPubRaw;
}

async function send(publicKey: string) {
  const { key, context, material } = await encapsulatePq1(publicKey, {
    uuid,
    version: 0,
    payloadKind: 'text',
    receiverPubFpr: await pq1ReceiverFingerprint(publicKey),
  });
  const aad = pq1TextAad(context);
  const iv = random(12);
  const encrypted = await encryptAesGcm({ key, iv, aad, plaintext: message });
  return {
    ...material,
    iv: encode(iv),
    ciphertext: encode(encrypted.ciphertext),
    aad: encode(aad),
  };
}

async function recover(password = passphrase) {
  const record = await store();
  return recoverPq1ReceiverKey(record, password, { uuid, receiverPubFpr: record.receiverPubFpr });
}

type Packet = Awaited<ReturnType<typeof send>>;
async function receive(packet: Packet) {
  const { receiverPubFpr } = Pq1LocalKeySchema.parse(await store());
  const { cryptoSuite, kemCiphertext, kdfSalt } = packet;
  const { key, context } = await decapsulatePq1(
    await recover(),
    { uuid, version: 0, payloadKind: 'text', receiverPubFpr },
    { cryptoSuite, kemCiphertext, kdfSalt }
  );
  check(encode(pq1TextAad(context)) === packet.aad);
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
  await mustFail(() => importXWingSeed(random(31)));
  await mustFail(() => receive({ ...packet, kemCiphertext: encode(random(1119)) }));
}

// Public test keys from draft-connolly-cfrg-xwing-kem-11, Appendix C.
async function fixed() {
  await verifyPq1Vectors();
  const load = async (hex: string, sample: typeof vectors.text | typeof vectors.file) => {
    const seed = Uint8Array.from(hex.match(/../g) ?? [], (v) => Number.parseInt(v, 16));
    const { uuid, version, receiverPubFpr } = sample.intent;
    const isFile = 'fileRef' in sample.intent;
    const { cryptoSuite, kemCiphertext, kdfSalt } =
      'fileRef' in sample.intent ? sample.intent.fileRef : sample.intent.cipherBundle;
    return (
      await decapsulatePq1(
        await importXWingSeed(seed),
        {
          uuid,
          version,
          receiverPubFpr,
          payloadKind: isFile ? 'file' : 'text',
        },
        { cryptoSuite, kemCiphertext, kdfSalt }
      )
    ).key;
  };
  const text = vectors.text.intent.cipherBundle;
  const textKey = await load(
    '7f9c2ba4e88f827d616045507605853ed73b8093f6efbc88eb1a6eacfa66ef26',
    vectors.text
  );
  const padded = await decryptAesGcmRaw({
    key: textKey,
    iv: decode(text.iv),
    aad: decode(text.aad),
    ciphertext: decode(text.ciphertext),
  });
  check(encode(unpadPlaintext(padded)) === encode(message));
  const ref = vectors.file.intent.fileRef;
  const key = await load(
    'badfd6dfaac359a5efbb7bcc4b59d538df9a04302e10c8bc1cbf1a0b3a5120ea',
    vectors.file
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
    check(!(await supportsNativeXWing()));
    check(names.length === 1 && names[0] === suite);
  } finally {
    Reflect.deleteProperty(kem, 'generateKey');
  }
}

const probe = {
  supportsNativeXWing,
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
