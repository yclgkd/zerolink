import vectors from '../../../../../protocol-fixtures/pq1.json';
import { computeIntentHash } from '../../canonical.ts';
import { CRYPTO_SUITE } from '../../constants.ts';
import { deriveMultipartChunkIv } from '../../multipart.ts';
import {
  parseChannelJson,
  pq1ChunkAad,
  pq1ContentContext,
  pq1DeleteChallenge,
  pq1KeyInfo,
  pq1LockKey,
  pq1LockProof,
  pq1ReceiverFingerprint,
  pq1SeedAad,
  pq1TextAad,
  pq1UpdateChallenge,
} from '../../pq1-protocol.ts';
import { Pq1DeleteIntentSchema, Pq1UpdateIntentSchema } from '../../pq1-schemas.ts';
import { ECDSAPublicKeyJWKSchema } from '../../schemas.ts';
import {
  computeSoftkeyPublicKeyFingerprint,
  decodeBase64Url,
  encodeBase64Url,
  sha256Hex,
  verifySoftkeyDeliveryProof,
} from '../../senderAuth.ts';

function check(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) throw new Error(`pq1 vector mismatch: ${label}`);
}

// The same assertions run in a browser, Vitest and the Worker regression suite.
export async function verifyPq1Vectors() {
  const softkeyPubJwk = ECDSAPublicKeyJWKSchema.parse(vectors.softkeyPubJwk);
  check(await computeSoftkeyPublicKeyFingerprint(softkeyPubJwk), vectors.senderAuthFpr, 'sender');
  for (const sample of [vectors.text, vectors.file]) {
    const intent = parseChannelJson(
      JSON.stringify(sample.intent),
      CRYPTO_SUITE.PQ1,
      Pq1UpdateIntentSchema
    );
    const { uuid, version, receiverPubFpr, payloadKind } = intent;
    check(await pq1ReceiverFingerprint(sample.receiverPubRaw), receiverPubFpr, 'receiver');
    check(encodeBase64Url(pq1SeedAad(uuid, receiverPubFpr)), sample.seedAad, 'seed AAD');
    const { lockSecret, lockKey, lockProof, ...fields } = sample.lock;
    check(await pq1LockKey(uuid, lockSecret), lockKey, 'lock key');
    check(await pq1LockProof(lockKey, fields), lockProof, 'lock proof');
    const material = intent.payloadKind === 'file' ? intent.fileRef : intent.cipherBundle;
    const ctx = await pq1ContentContext({ uuid, version, receiverPubFpr, payloadKind }, material);
    check(ctx.materialHash, sample.materialHash, 'material');
    check(encodeBase64Url(pq1KeyInfo(ctx)), sample.info, 'HKDF');
    if (intent.payloadKind === 'text') {
      const bundle = intent.cipherBundle;
      check(encodeBase64Url(pq1TextAad(ctx)), bundle.aad, 'text AAD');
      check(
        await sha256Hex([decodeBase64Url(bundle.ciphertext)]),
        bundle.ciphertextHash,
        'text hash'
      );
    } else {
      const { baseIv, chunkCount, chunkSizeBytes, totalPlaintextBytes, chunks } = intent.fileRef;
      for (const { index, ciphertextHash } of chunks) {
        const object = sample.objects[index];
        if (!object) throw new Error('Missing fixture chunk');
        check(
          encodeBase64Url(
            pq1ChunkAad(ctx, { index, chunkCount, chunkSizeBytes, totalPlaintextBytes })
          ),
          object.aad,
          'chunk AAD'
        );
        check(
          encodeBase64Url(deriveMultipartChunkIv(decodeBase64Url(baseIv), index)),
          object.iv,
          'chunk IV'
        );
        check(await sha256Hex([decodeBase64Url(object.ciphertext)]), ciphertextHash, 'chunk hash');
      }
    }
    check(await computeIntentHash(intent), sample.intentHash, 'update intent');
    check(await pq1UpdateChallenge(uuid, sample.intentHash), sample.challenge, 'update challenge');
    check(
      await verifySoftkeyDeliveryProof({
        softkeyPubJwk,
        signatureHex: sample.softkeySignature,
        expectedChallengeBytes: decodeBase64Url(sample.challenge),
      }),
      true,
      'signature'
    );
  }
  const { intent, intentHash, challengeId, challengeSeed, challenge } = vectors.deletion;
  check(await computeIntentHash(Pq1DeleteIntentSchema.parse(intent)), intentHash, 'delete intent');
  check(
    await pq1DeleteChallenge(intent.uuid, intentHash, challengeId, challengeSeed),
    challenge,
    'delete challenge'
  );
}
